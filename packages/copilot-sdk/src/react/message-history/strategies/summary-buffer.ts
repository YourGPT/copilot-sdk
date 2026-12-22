/**
 * Summary Buffer Strategy
 *
 * Everything is sent verbatim until the context nears its limit. Then all but
 * the most recent recentBuffer messages are summarized into a rolling summary,
 * which is injected as the first system message, and the count starts over.
 *
 * Requires a /api/compact endpoint or custom summarizer.
 */

import type {
  DisplayMessage,
  LLMMessage,
  SessionCompactionState,
} from "../types";
import type { UIMessage } from "../../../chat/types/message";
import {
  beforeToolResults,
  isCompactionMarker,
  toDisplayMessage,
  toLLMMessages,
} from "../message-utils";
import { estimateMessagesTokens } from "../token-counter";
import { applySlidingWindow } from "./sliding-window";

/** Summarizing less than this share of the context is not worth a call. */
const MIN_SUMMARIZED_SHARE = 0.1;

export interface SummaryBufferOptions {
  recentBuffer: number;
  tokenBudget: number;
  compactionThreshold: number;
  compactionUrl?: string;
  summarizer?: (messages: LLMMessage[]) => Promise<string>;
}

export interface SummaryBufferResult {
  llmMessages: LLMMessage[];
  newSummary?: string;
  /** Id of the last message the new summary stands for */
  summarizedThrough?: string;
  tokensSaved?: number;
  messagesSummarized?: number;
}

type Summary = Pick<
  SessionCompactionState,
  "rollingSummary" | "summarizedThrough"
>;

const tokensOf = (messages: UIMessage[]) =>
  estimateMessagesTokens(toLLMMessages(messages.map(toDisplayMessage)));

/** Index of the first message no summary stands for: 0 without a summary of this chat. */
function firstOpen(conversation: UIMessage[], summary: Summary): number {
  if (!summary.rollingSummary || !summary.summarizedThrough) return 0;
  return (
    conversation.findIndex(({ id }) => id === summary.summarizedThrough) + 1
  );
}

/**
 * What is sent of a conversation (without its system messages): the summary, if
 * it belongs to this chat, and every message after it. The oldest are left out
 * only when they would not fit at all, for example because summarizing failed.
 */
export function selectHistory<T extends UIMessage>(
  conversation: T[],
  summary: Summary,
  options: Pick<SummaryBufferOptions, "recentBuffer" | "tokenBudget">,
): { summary: string | null; messages: T[] } {
  const start = firstOpen(conversation, summary);
  const used = start > 0 ? summary.rollingSummary : null;
  const open = conversation.slice(start);
  const tokenBudget = options.tokenBudget - (used?.length ?? 0) / 3.5;
  const recentBuffer =
    open.length - beforeToolResults(open, open.length - options.recentBuffer);
  const kept = new Set(
    applySlidingWindow(open.map(toDisplayMessage), {
      tokenBudget,
      recentBuffer,
    }).map(({ id }) => id),
  );
  const messages = open.filter(({ id }) => kept.has(id));
  // A window that opens inside a long run of tool calls: no result without its call.
  while (messages[0]?.role === "tool") messages.shift();
  return { summary: used, messages };
}

/**
 * The messages to summarize now, or null while the context is small enough.
 * The latest user message and what follows it always stay verbatim.
 */
export function messagesToSummarize<T extends UIMessage>(
  conversation: T[],
  summary: Summary,
  options: Pick<SummaryBufferOptions, "recentBuffer"> & {
    maxTokens?: number;
    compactionThreshold?: number;
  },
): T[] | null {
  const start = firstOpen(conversation, summary);
  const lastUser = conversation.map(({ role }) => role).lastIndexOf("user");
  const cut = beforeToolResults(
    conversation,
    Math.min(
      conversation.length - options.recentBuffer,
      lastUser === -1 ? conversation.length : lastUser,
    ),
  );
  if (cut <= start) return null;
  const messages = conversation.slice(start, cut);
  const { maxTokens, compactionThreshold } = options;
  if (maxTokens === undefined || compactionThreshold === undefined)
    return messages;
  const context =
    tokensOf(conversation.slice(start)) +
    (start > 0 ? (summary.rollingSummary?.length ?? 0) / 3.5 : 0);
  return context / maxTokens >= compactionThreshold &&
    tokensOf(messages) / maxTokens >= MIN_SUMMARIZED_SHARE
    ? messages
    : null;
}

/**
 * Build LLM context using summary-buffer strategy.
 * Does NOT trigger compaction — call triggerCompaction() for that.
 * Just injects existing rollingSummary + recent messages.
 */
export function buildSummaryBufferContext(
  displayMessages: DisplayMessage[],
  compactionState: SessionCompactionState,
  options: SummaryBufferOptions,
): LLMMessage[] {
  // Always include system/compaction messages
  const systemMessages = displayMessages.filter(
    (m) => m.role === "system" || isCompactionMarker(m),
  );
  const conversationMessages = displayMessages.filter(
    (m) => m.role !== "system" && !isCompactionMarker(m),
  );

  const { summary, messages: recentMessages } = selectHistory(
    conversationMessages,
    compactionState,
    options,
  );

  const result: LLMMessage[] = [];

  // 1. Inject working memory (always first)
  if (compactionState.workingMemory.length > 0) {
    result.push({
      role: "system",
      content: `[Working memory — always active]\n${compactionState.workingMemory.join("\n")}`,
    });
  }

  // 2. Inject the rolling summary if this chat has one
  if (summary) {
    result.push({
      role: "system",
      content: `[Previous conversation summary]\n${summary}`,
    });
  }

  // 3. System messages
  result.push(...toLLMMessages(systemMessages));

  // 4. Messages no summary stands for, verbatim
  result.push(...toLLMMessages(recentMessages));

  return result;
}

/**
 * Determine if compaction should fire based on current token usage.
 */
export function shouldCompact(
  currentTokens: number,
  maxTokens: number,
  threshold: number,
): boolean {
  return currentTokens / maxTokens >= threshold;
}

/**
 * Run compaction: summarize older messages, on top of what the chat's summary
 * already stands for, and return the new rolling summary.
 * Called by useMessageHistory when threshold is crossed.
 */
export async function runCompaction(
  displayMessages: DisplayMessage[],
  compactionState: SessionCompactionState,
  options: SummaryBufferOptions,
): Promise<SummaryBufferResult> {
  const { recentBuffer, compactionUrl, summarizer } = options;

  const conversationMessages = displayMessages.filter(
    (m) => m.role !== "system" && !isCompactionMarker(m),
  );

  const toSummarize = messagesToSummarize(
    conversationMessages,
    compactionState,
    { recentBuffer },
  );
  if (!toSummarize) {
    return { llmMessages: toLLMMessages(displayMessages) };
  }
  const existingSummary =
    firstOpen(conversationMessages, compactionState) > 0
      ? compactionState.rollingSummary
      : null;
  const summarizedThrough = toSummarize[toSummarize.length - 1].id;

  const llmToSummarize = toLLMMessages(toSummarize);
  const originalTokens = estimateMessagesTokens(llmToSummarize);

  let newSummary: string;

  if (summarizer) {
    newSummary = await summarizer(
      existingSummary
        ? [
            {
              role: "system",
              content: `[Previous conversation summary]\n${existingSummary}`,
            },
            ...llmToSummarize,
          ]
        : llmToSummarize,
    );
  } else if (compactionUrl) {
    newSummary = await fetchSummary(compactionUrl, {
      messages: llmToSummarize,
      existingSummary,
      workingMemory: compactionState.workingMemory,
    });
  } else {
    // Fallback: plain concatenation (no LLM summarization)
    newSummary = buildFallbackSummary(llmToSummarize, existingSummary);
  }

  const summaryTokens = Math.ceil(newSummary.length / 3.5);
  const tokensSaved = Math.max(0, originalTokens - summaryTokens);

  return {
    llmMessages: buildSummaryBufferContext(
      displayMessages,
      { ...compactionState, rollingSummary: newSummary, summarizedThrough },
      options,
    ),
    newSummary,
    summarizedThrough,
    tokensSaved,
    messagesSummarized: toSummarize.length,
  };
}

async function fetchSummary(
  url: string,
  body: {
    messages: LLMMessage[];
    existingSummary: string | null;
    workingMemory: string[];
  },
): Promise<string> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

  if (!res.ok) {
    throw new Error(`Compaction endpoint returned ${res.status}`);
  }

  const data = await res.json();
  if (!data?.summary) {
    throw new Error("Compaction endpoint did not return { summary: string }");
  }

  return data.summary as string;
}

function buildFallbackSummary(
  messages: LLMMessage[],
  existingSummary: string | null,
): string {
  const lines = messages
    .filter((m) => m.role === "user" || m.role === "assistant")
    .map((m) => `${m.role}: ${(m.content ?? "").slice(0, 200)}`)
    .join("\n");

  return existingSummary
    ? `${existingSummary}\n\n[Additional context]\n${lines}`
    : lines;
}
