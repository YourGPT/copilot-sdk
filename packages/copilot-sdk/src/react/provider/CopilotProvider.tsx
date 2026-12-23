"use client";

/**
 * The messages of a chat with the compaction marker added at the end, swapped for
 * another one, or taken out (`null`). Messages form a tree: a marker without a
 * parent would start a new branch and hide the chat, and the messages after it
 * have to follow when it changes. Branches that are not on screen are kept.
 */
function withMarker(
  chat: { messages: UIMessage[]; getAllMessages(): UIMessage[] },
  marker: UIMessage | null,
): UIMessage[] {
  const shown = chat.messages;
  const shownIds = new Set(shown.map((m) => m.id));
  // The last child of a fork is the one on screen, so what is shown goes last.
  const all = [
    ...chat.getAllMessages().filter((m) => !shownIds.has(m.id)),
    ...shown,
  ];
  const old = all.find((m) => m.id === COMPACTING_MARKER_ID);
  if (!old) {
    const last = shown[shown.length - 1];
    return marker ? [...all, { ...marker, parentId: last?.id ?? null }] : all;
  }
  const parentId = marker ? marker.id : old.parentId;
  return all.flatMap((m) => {
    if (m === old) return marker ? [{ ...marker, parentId: old.parentId }] : [];
    return m.parentId === old.id ? [{ ...m, parentId }] : [m];
  });
}

/**
 * CopilotProvider - React context provider for Copilot SDK
 *
 * This provider uses ChatWithTools for coordinated chat + tool execution.
 * All internal wiring is handled by the chat package (framework-agnostic).
 */

import React, {
  createContext,
  useContext,
  useRef,
  useCallback,
  useMemo,
  useEffect,
  useLayoutEffect,
  useSyncExternalStore,
  useState,
} from "react";

import type {
  Message,
  ToolsConfig,
  ToolDefinition,
  ActionDefinition,
  MessageAttachment,
  PermissionLevel,
  ToolOptimizationConfig,
  ContextUsage,
} from "../../core";

import type { MCPServerConfig } from "../../mcp/types";
import type { Resolvable } from "../../core/utils/resolvable";
import { createLogger } from "../../core/utils/logger";

import type {
  UIMessage,
  ToolExecution,
  StreamChunk,
  YourGPTConfig,
} from "../../chat";

import {
  ReactChatWithTools,
  type ReactChatWithToolsConfig,
} from "../internal/ReactChatWithTools";
import {
  addNode,
  removeNode,
  printTree,
  type ContextTreeNode,
} from "../utils/context-tree";
import { useMCPTools } from "../hooks/useMCPTools";
import { toolSetSignature } from "../utils/tool-signature";
import {
  MessageHistoryContext,
  defaultMessageHistoryConfig,
  useMessageHistoryContext,
} from "../message-history/context";
import { useMessageHistory } from "../message-history/useMessageHistory";
import type { MessageHistoryConfig } from "../message-history/types";
import {
  toDisplayMessage,
  toLLMMessages,
} from "../message-history/message-utils";
import {
  applySelectivePrune,
  selectHistory,
} from "../message-history/strategies";
import { estimateMessagesTokens } from "../message-history/token-counter";
import { SkillProvider } from "../skill/SkillProvider";
import type { SkillDefinition } from "../../skill-system/types";

// ============================================
// Internal MCP Connection Component
// ============================================

function MCPConnection({ config }: { config: MCPServerConfig }) {
  useMCPTools({
    name: config.name,
    transport: config.transport,
    url: config.url,
    headers: config.headers,
    autoConnect: true,
    prefixToolNames: config.prefixToolNames ?? true,
    timeout: config.timeout,
  });
  return null;
}

// ============================================
// MessageHistoryBridge — wires useMessageHistory into AbstractChat.buildRequest()
// ============================================

const COMPACTING_MARKER_ID = "__compacting-in-progress__";

function MessageHistoryBridge({
  chatRef,
}: {
  chatRef: React.MutableRefObject<InstanceType<
    typeof ReactChatWithTools
  > | null>;
}) {
  const { compactionState, isCompacting } = useMessageHistory();
  const ctx = useMessageHistoryContext();

  const prevCompactionCountRef = useRef(compactionState.compactionCount);

  // While older messages are summarized → show a loading indicator
  useEffect(() => {
    const chat = chatRef.current;
    if (!chat) return;
    const shown = chat.messages.some((m) => m.id === COMPACTING_MARKER_ID);
    if (isCompacting === shown) return;
    if (!isCompacting) {
      // Still there: the summary failed, or another chat was opened meanwhile.
      if (compactionState.compactionCount <= prevCompactionCountRef.current)
        chat.setMessages(withMarker(chat, null));
      return;
    }
    const loading: UIMessage = {
      id: COMPACTING_MARKER_ID,
      role: "system",
      content: "Compacting conversation…",
      createdAt: new Date(),
      metadata: { type: "compaction-marker", compacting: true },
    };
    chat.setMessages(withMarker(chat, loading));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isCompacting]);

  // When compaction count increases → replace loader with permanent marker
  useEffect(() => {
    if (compactionState.compactionCount <= prevCompactionCountRef.current)
      return;
    prevCompactionCountRef.current = compactionState.compactionCount;
    const chat = chatRef.current;
    if (!chat) return;
    const done: UIMessage = {
      id: `compaction-marker-${Date.now()}`,
      role: "system",
      content: `Conversation compacted — context window refreshed`,
      createdAt: new Date(),
      metadata: { type: "compaction-marker", compacting: false },
    };
    chat.setMessages(withMarker(chat, done));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [compactionState.compactionCount]);

  // Keep latest compaction state + config in refs so the transform
  // (called synchronously inside AbstractChat) always sees fresh values.
  const compactionStateRef = useRef(compactionState);
  compactionStateRef.current = compactionState;
  const configRef = useRef(ctx.config);
  configRef.current = ctx.config;

  useEffect(() => {
    const chat = chatRef.current;
    if (!chat) return;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (chat as any).setRequestMessageTransform((shownMessages: UIMessage[]) => {
      // Markers are for the screen only. One can sit between a tool call and its
      // result, where providers accept nothing else.
      const allMessages = shownMessages.filter(
        (m) => m.metadata?.type !== "compaction-marker",
      );
      if (allMessages.length === 0) return allMessages;

      // Find the last user message — everything from here is the "current turn"
      // (user msg + any assistant tool-calls + tool results).
      // This is ALWAYS kept verbatim so we never send an invalid payload.
      let lastUserIdx = -1;
      for (let i = allMessages.length - 1; i >= 0; i--) {
        if (allMessages[i].role === "user") {
          lastUserIdx = i;
          break;
        }
      }

      // No user message at all — pass through untouched (safety valve)
      if (lastUserIdx === -1) return allMessages;

      const historyMessages = allMessages.slice(0, lastUserIdx);
      const currentTurn = allMessages.slice(lastUserIdx);

      // Nothing to compact
      if (historyMessages.length === 0) return allMessages;

      const cfg = configRef.current;

      // Replace what a summary stands for, keeping UIMessage format.
      //
      // WHY NOT buildSummaryBufferContext here:
      // buildSummaryBufferContext returns LLMMessage[] (snake_case: tool_calls,
      // tool_call_id). The optimizer's transformMessages() only reads camelCase
      // (toolCalls, toolCallId), so mixing LLMMessage into this array causes it
      // to silently strip tool call data → "Missing call_id" API errors.
      // The optimizer must own the UIMessage → RequestMessage conversion.
      const cs = compactionStateRef.current;
      const recentBuffer = cfg.recentBuffer ?? 10;
      let conversation = historyMessages.filter((m) => m.role !== "system");
      if (cfg.strategy === "selective-prune") {
        const pruned = applySelectivePrune(
          conversation.map(toDisplayMessage),
          recentBuffer,
        );
        conversation = conversation.map((m, i) =>
          m.role === "tool" && pruned[i].content !== m.content
            ? { ...m, content: pruned[i].content ?? "", modelOutput: undefined }
            : m,
        );
      }
      const { summary, messages: openMessages } = selectHistory(
        conversation,
        cs,
        {
          recentBuffer,
          tokenBudget:
            (cfg.maxContextTokens ?? 128000) -
            (cfg.reserveForResponse ?? 4096) -
            estimateMessagesTokens(
              toLLMMessages(currentTurn.map(toDisplayMessage)),
            ),
        },
      );

      const windowedHistory: UIMessage[] = [];

      // 1. Working memory (always first)
      if (cs.workingMemory.length > 0) {
        windowedHistory.push({
          id: "working-memory",
          role: "system",
          content: `[Working memory — always active]\n${cs.workingMemory.join("\n")}`,
          createdAt: new Date(),
        } as UIMessage);
      }

      // 2. Rolling summary replaces older history
      if (summary) {
        windowedHistory.push({
          id: "rolling-summary",
          role: "system",
          content: `[Previous conversation summary]\n${summary}`,
          createdAt: new Date(),
        } as UIMessage);
      }

      // 3. System messages (e.g. injected context)
      const systemMsgs = historyMessages.filter((m) => m.role === "system");
      windowedHistory.push(...systemMsgs);

      // 4. The conversation since then
      windowedHistory.push(...openMessages);

      return [...windowedHistory, ...currentTurn];
    });
    return () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (chatRef.current as any)?.setRequestMessageTransform(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return null;
}

// ============================================
// Types
// ============================================

export interface CopilotProviderProps {
  children: React.ReactNode;
  /**
   * Runtime API endpoint URL
   * Can be static string or getter function for dynamic resolution.
   */
  runtimeUrl: Resolvable<string>;
  /** System prompt sent with each request */
  systemPrompt?: string;
  /** @deprecated Use useTools() hook instead */
  tools?: ToolsConfig;
  /** Thread ID for conversation persistence */
  threadId?: string;
  /**
   * Called once before the first message on a new thread to create a session.
   * The returned value IS the thread ID — session and thread are the same identity.
   * Only called when `threadId` is not set. If `threadId` is provided, this is skipped.
   * Takes priority over `yourgptConfig`.
   *
   * @example
   * ```tsx
   * onCreateSession={async () => {
   *   const res = await fetch('/api/sessions', { method: 'POST', headers })
   *   return (await res.json()).id
   * }}
   * ```
   */
  onCreateSession?: () => string | Promise<string>;
  /**
   * Called when a new session/thread ID is assigned (new thread created).
   * Use this to persist the session ID in your storage layer.
   */
  onThreadChange?: (id: string) => void;
  /**
   * YourGPT config — enables automatic session creation with zero boilerplate.
   * The SDK calls YourGPT's createSession API before the first message and
   * uses the returned session_uid as `threadId`.
   *
   * @example
   * ```tsx
   * yourgptConfig={{ apiKey: "your-api-key", widgetUid: widgetUid }}
   * ```
   */
  yourgptConfig?: YourGPTConfig;
  /** Initial messages to populate the chat */
  initialMessages?: UIMessage[];
  /** Callback when messages change */
  onMessagesChange?: (messages: Message[]) => void;
  /** Callback when an error occurs */
  onError?: (error: Error) => void;
  /**
   * Custom error message extractor for non-2xx API responses.
   * Receives the HTTP status and parsed response body.
   * Return a string to override the default message, or null to use the default.
   *
   * @example
   * parseError: (status, body) => body?.errors?.[0]?.message ?? body?.detail ?? null
   */
  parseError?: (status: number, body: unknown) => string | null | undefined;
  /** Enable/disable streaming (default: true) */
  streaming?: boolean;
  /**
   * Custom headers to send with each request
   * Can be static object or getter function for dynamic resolution.
   */
  headers?: Resolvable<Record<string, string>>;
  /**
   * Additional body properties to include in each request
   * Can be static object or getter function for dynamic resolution.
   */
  body?: Resolvable<Record<string, unknown>>;
  /** Enable debug logging */
  debug?: boolean;
  /** Max tool execution iterations (default: 20) */
  maxIterations?: number;
  /** Custom message when max iterations reached (sent to AI as tool result) */
  maxIterationsMessage?: string;
  /** MCP servers to connect to automatically */
  mcpServers?: MCPServerConfig[];
  /** Optional prompt/tool optimization controls (tool profiles, context budgets, etc.) */
  optimization?: ToolOptimizationConfig;
  /**
   * Context window management config. Controls compaction strategy, token budgets,
   * session persistence, and working memory.
   * @default strategy: 'none' — current behaviour, zero breaking changes
   */
  messageHistory?: MessageHistoryConfig;
  /**
   * Convenience prop to pre-register inline skills.
   * Wraps children with <SkillProvider skills={skills}>.
   * Only inline skills (source.type === "inline") are supported client-side.
   */
  skills?: SkillDefinition[];
}

// ============================================
// MessageMetaStore — reactive per-message key-value store
// ============================================

export type StreamChunkWithMessageId = StreamChunk & { messageId?: string };
export type StreamEventHandler = (chunk: StreamChunkWithMessageId) => void;

/**
 * Reactive store for custom per-message metadata.
 * Powers useMessageMeta() — consumers write any shape they want,
 * all components reading the same messageId react automatically.
 */
export class MessageMetaStore {
  private store = new Map<string, Record<string, unknown>>();
  private listeners = new Set<() => void>();
  // Stable empty object — returned for unknown messageIds so useSyncExternalStore
  // sees the same reference and doesn't trigger infinite re-renders.
  private static readonly EMPTY: Record<string, unknown> = {};

  subscribe = (cb: () => void): (() => void) => {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  };

  getSnapshot = (): Map<string, Record<string, unknown>> => this.store;

  getMeta = (messageId: string): Record<string, unknown> =>
    this.store.get(messageId) ?? MessageMetaStore.EMPTY;

  setMeta = (messageId: string, meta: Record<string, unknown>): void => {
    this.store.set(messageId, meta);
    this.listeners.forEach((cb) => cb());
  };

  updateMeta = (
    messageId: string,
    updater: (prev: Record<string, unknown>) => Record<string, unknown>,
  ): void => {
    const prev = this.store.get(messageId) ?? {};
    this.store.set(messageId, updater(prev));
    this.listeners.forEach((cb) => cb());
  };

  clear = (): void => {
    this.store.clear();
    this.listeners.forEach((cb) => cb());
  };
}

export interface CopilotContextValue {
  // Chat state
  messages: UIMessage[];
  status: "ready" | "submitted" | "streaming" | "error";
  error: Error | null;
  isLoading: boolean;
  /** True from when stop() is called until the next sendMessage(). */
  wasStopped: boolean;

  // Chat actions
  sendMessage: (
    content: string,
    attachments?: MessageAttachment[],
  ) => Promise<void>;
  stop: () => void;
  clearMessages: () => void;
  setMessages: (messages: UIMessage[]) => void;
  regenerate: (messageId?: string) => Promise<void>;

  // Branching actions
  switchBranch: (messageId: string) => void;
  getBranchInfo: (
    messageId: string,
  ) => import("../../chat/branching").BranchInfo | null;
  editMessage: (messageId: string, newContent: string) => Promise<void>;
  hasBranches: boolean;
  /** Get ALL messages across all branches (for persistence). Visible path only when no branches. */
  getAllMessages: () => UIMessage[];

  // Tool execution
  registerTool: (tool: ToolDefinition) => void;
  unregisterTool: (name: string) => void;
  registeredTools: ToolDefinition[];
  /** Read the active registry immediately, including registrations since the last chat render. */
  getRegisteredTools?: () => ToolDefinition[];
  toolExecutions: ToolExecution[];
  pendingApprovals: ToolExecution[];
  approveToolExecution: (
    id: string,
    extraData?: Record<string, unknown>,
    permissionLevel?: PermissionLevel,
  ) => void;
  rejectToolExecution: (
    id: string,
    reason?: string,
    permissionLevel?: PermissionLevel,
  ) => void;

  // Actions
  registerAction: (action: ActionDefinition) => void;
  unregisterAction: (name: string) => void;
  registeredActions: ActionDefinition[];

  // AI Context (for useAIContext hook)
  addContext: (context: string, parentId?: string) => string;
  removeContext: (id: string) => void;

  // System Prompt
  setSystemPrompt: (prompt: string) => void;

  // Context stats (reactive — updates when useAIContext adds/removes context)
  /** Total characters currently registered in the AI context tree (system prompt contribution). */
  contextChars: number;
  /**
   * Live prompt context usage snapshot — updated on every message send.
   * Includes token counts and percentages for systemPrompt, history, toolResults, tools buckets.
   * null until the first message is sent.
   */
  contextUsage: ContextUsage | null;

  // Skills (for SkillProvider — sends inline skills to server on every request)
  setInlineSkills: (
    skills: Array<{
      name: string;
      description: string;
      content: string;
      strategy?: string;
    }>,
  ) => void;

  // Agent loop iteration (increments each time the AI calls a tool batch; resets on sendMessage)
  agentIteration: number;

  // Config
  threadId?: string;
  /**
   * Switch to a different thread (or start a new one).
   * Pass the session/thread ID from persistence to reuse it (no new session call),
   * or null to start a fresh thread (new session created on first sendMessage).
   */
  setActiveThread: (id: string | null) => void;
  /**
   * Force a new session to be created on the next sendMessage.
   * Call when the current session has expired or credits are exhausted.
   */
  renewSession: () => void;
  /** Current session creation status */
  sessionStatus: "idle" | "creating" | "ready" | "error";
  /**
   * Runtime URL configuration.
   * Can be a static string or getter function (matches what was passed to provider).
   */
  runtimeUrl: Resolvable<string>;
  toolsConfig?: ToolsConfig;

  // ── Headless primitives ──────────────────────────────────────────────────

  /**
   * Subscribe to raw stream chunks as they arrive.
   * Returns an unsubscribe function. Use useCopilotEvent() for the hook API.
   *
   * @example
   * ```ts
   * const unsub = subscribeToStreamEvents((chunk) => {
   *   if (chunk.type === 'thinking:delta') { ... }
   * })
   * return unsub // cleanup
   * ```
   */
  subscribeToStreamEvents: (handler: StreamEventHandler) => () => void;

  /**
   * Reactive per-message metadata store.
   * Use useMessageMeta(messageId) for the hook API.
   */
  messageMeta: MessageMetaStore;
}

// ============================================
// Context
// ============================================

const CopilotContext = createContext<CopilotContextValue | null>(null);

export function useCopilot(): CopilotContextValue {
  const context = useContext(CopilotContext);
  if (!context) {
    throw new Error("useCopilot must be used within CopilotProvider");
  }
  return context;
}

// ============================================
// Provider Component
// ============================================

// Layout effects do not run on the server; fall back to a passive effect there.
const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

// A tool whose content differs on every render (a Date or a timestamp in its
// description, for example) re-registers on every render and loops. In
// development, name the tool before React's update-depth error does.
const REGISTRATION_BURST_WINDOW_MS = 1000;
const REGISTRATION_BURST_LIMIT = 25;

/** Replace an array's contents in place, keeping its identity. */
function replaceContents<T>(target: T[], source: readonly T[]): void {
  target.length = 0;
  target.push(...source);
}

export function CopilotProvider(props: CopilotProviderProps) {
  const {
    children,
    runtimeUrl,
    systemPrompt,
    tools: toolsConfig,
    threadId,
    onCreateSession,
    onThreadChange,
    yourgptConfig,
    initialMessages,
    onMessagesChange,
    onError,
    parseError,
    streaming,
    headers,
    body,
    debug = false,
    maxIterations,
    maxIterationsMessage,
    mcpServers,
    optimization,
    messageHistory,
    skills,
  } = props;
  const isThreadIdControlled = Object.prototype.hasOwnProperty.call(
    props,
    "threadId",
  );

  // ── Headless primitives ──────────────────────────────────────────────────

  // Stream event listeners — Set of handlers subscribed via useCopilotEvent()
  const streamListenersRef = useRef<Set<StreamEventHandler>>(new Set());

  const subscribeToStreamEvents = useCallback(
    (handler: StreamEventHandler): (() => void) => {
      streamListenersRef.current.add(handler);
      return () => streamListenersRef.current.delete(handler);
    },
    [],
  );

  // Per-message metadata store — stable instance, never re-created
  const messageMetaStoreRef = useRef<MessageMetaStore>(new MessageMetaStore());

  // Debug logger — scoped to "provider" namespace
  const debugLog = useCallback(
    (action: string, data?: unknown) => {
      createLogger("provider", () => debug ?? false)(action, data);
    },
    [debug],
  );

  // Warn about deprecated tools config
  useEffect(() => {
    if (
      toolsConfig &&
      (toolsConfig.screenshot || toolsConfig.console || toolsConfig.network)
    ) {
      console.warn(
        "[Copilot SDK] The `tools` prop is deprecated. Use the `useTools` hook instead.",
      );
    }
  }, [toolsConfig]);

  // ============================================
  // Tool Executions State (for React reactivity)
  // ============================================
  const [toolExecutions, setToolExecutions] = useState<ToolExecution[]>([]);
  const [sessionStatus, setSessionStatus] = useState<
    "idle" | "creating" | "ready" | "error"
  >(() => (threadId ? "ready" : "idle"));
  const [agentIteration, setAgentIteration] = useState(0);
  // Track the ACTUAL thread/session ID assigned by the chat instance.
  // This is different from the `threadId` prop — it updates reactively when
  // onCreateSession fires and a new session ID is assigned.
  const [actualThreadId, setActualThreadId] = useState<string | undefined>(
    threadId,
  );
  const lastControlledThreadIdRef = useRef<{
    controlled: boolean;
    value: string | undefined;
  }>({
    controlled: isThreadIdControlled,
    value: threadId,
  });

  // ============================================
  // ChatWithTools Instance
  // ============================================

  const chatRef = useRef<ReactChatWithTools | null>(null);

  // Initialize chat on first render
  // If disposed (React StrictMode), revive instead of recreate to preserve tools
  if (chatRef.current !== null && chatRef.current.disposed) {
    chatRef.current.revive();
    debugLog("Revived disposed instance (React StrictMode)");
  }

  if (chatRef.current === null) {
    const uiInitialMessages = initialMessages;

    chatRef.current = new ReactChatWithTools(
      {
        runtimeUrl,
        systemPrompt,
        threadId,
        onCreateSession,
        yourgptConfig,
        initialMessages: uiInitialMessages,
        streaming,
        headers,
        body,
        parseError,
        debug,
        maxIterations,
        maxIterationsMessage,
        optimization,
      },
      {
        onToolExecutionsChange: (executions) => {
          debugLog("Tool executions changed:", executions.length);
          setToolExecutions(executions);
          // Sync the agent loop iteration count at the same time — it increments
          // once per executeToolCalls() call, which is what triggers this callback.
          setAgentIteration(chatRef.current?.iteration ?? 0);
        },
        onApprovalRequired: (execution) => {
          debugLog("Tool approval required:", execution.name);
        },
        onContextUsageChange: (usage) => {
          setContextUsage(usage);
        },
        onError: (error) => {
          if (error) onError?.(error);
        },
        onThreadChange: (id) => {
          debugLog("Thread/session ID assigned:", id);
          setActualThreadId(id);
          onThreadChange?.(id);
        },
        onSessionStatusChange: (status) => {
          debugLog("Session status:", status);
          setSessionStatus(status);
        },
        onStreamChunk: (chunk) => {
          // Broadcast to all useCopilotEvent() subscribers
          if (streamListenersRef.current.size > 0) {
            for (const handler of streamListenersRef.current) {
              handler(chunk);
            }
          }
        },
      },
    );
  }

  // ============================================
  // System Prompt Reactivity
  // ============================================

  // Watch for systemPrompt prop changes and update chat
  useEffect(() => {
    if (chatRef.current && systemPrompt !== undefined) {
      chatRef.current.setSystemPrompt(systemPrompt);
      debugLog("System prompt updated from prop");
    }
  }, [systemPrompt, debugLog]);

  // ============================================
  // Headers & Body Reactivity
  // ============================================

  // Watch for headers prop changes and update chat
  useEffect(() => {
    if (chatRef.current && headers !== undefined) {
      chatRef.current.setHeaders(headers);
      debugLog("Headers config updated from prop");
    }
  }, [headers, debugLog]);

  // Watch for body prop changes
  useEffect(() => {
    if (chatRef.current && body !== undefined) {
      chatRef.current.setBody(body);
      debugLog("Body config updated from prop");
    }
  }, [body, debugLog]);

  // Watch for runtimeUrl prop changes
  useEffect(() => {
    if (chatRef.current && runtimeUrl !== undefined) {
      chatRef.current.setUrl(runtimeUrl);
      debugLog("URL config updated from prop");
    }
  }, [runtimeUrl, debugLog]);

  // Keep the chat instance aligned with controlled threadId prop changes.
  useEffect(() => {
    const prev = lastControlledThreadIdRef.current;
    const controlChanged = prev.controlled !== isThreadIdControlled;
    const valueChanged = prev.value !== threadId;

    if (!controlChanged && !valueChanged) {
      return;
    }

    lastControlledThreadIdRef.current = {
      controlled: isThreadIdControlled,
      value: threadId,
    };

    if (!isThreadIdControlled) {
      return;
    }

    chatRef.current?.setActiveThread(threadId ?? null);
    setActualThreadId(threadId);
    setSessionStatus(threadId ? "ready" : "idle");
    debugLog("Thread/session synced from prop", { threadId });
  }, [debugLog, isThreadIdControlled, threadId]);

  // Stable snapshot callbacks for useSyncExternalStore
  // getServerSnapshot must return a cached/stable value to avoid infinite loops
  const EMPTY_MESSAGES = useRef<UIMessage[]>([]);
  const getMessagesSnapshot = useCallback(() => chatRef.current!.messages, []);
  const getServerMessagesSnapshot = useCallback(
    () => EMPTY_MESSAGES.current,
    [],
  );
  const getStatusSnapshot = useCallback(() => chatRef.current!.status, []);
  const getErrorSnapshot = useCallback(() => chatRef.current!.error, []);

  // Subscribe to chat state with useSyncExternalStore
  const messages = useSyncExternalStore(
    chatRef.current.subscribe,
    getMessagesSnapshot,
    getServerMessagesSnapshot,
  );

  const status = useSyncExternalStore(
    chatRef.current.subscribe,
    getStatusSnapshot,
    () => "ready" as const,
  );

  const errorFromChat = useSyncExternalStore(
    chatRef.current.subscribe,
    getErrorSnapshot,
    () => undefined,
  );
  const error = errorFromChat ?? null;

  const isLoading = status === "streaming" || status === "submitted";

  // ============================================
  // Actions
  // ============================================

  const setActiveThread = useCallback((id: string | null) => {
    chatRef.current?.setActiveThread(id);
    // Sync React state: known ID → expose it; null (new thread) → clear until onThreadChange fires
    setActualThreadId(id ?? undefined);
  }, []);

  const renewSession = useCallback(() => {
    chatRef.current?.renewSession();
    setActualThreadId(undefined);
    setSessionStatus("idle");
  }, []);

  // What the active tools look like, by content. Registering updates this only
  // when it actually changes: a component that re-registers the same tool on
  // every render (an inline definition, or registerTool in an effect without
  // deps) must not re-render the provider, or the re-render registers again
  // and the two loop forever. An unregister/register pair in one effect flush
  // nets out to the same string, and React skips it. The exposed array is
  // still brought up to date on every registration (see registeredTools), so
  // a re-registration that only brings new closures is never served stale.
  const [toolsSignature, setToolsSignature] = useState("");
  const exposedToolsRef = useRef<ToolDefinition[]>([]);
  const syncTools = useCallback((registered?: ToolDefinition) => {
    const tools = chatRef.current?.tools ?? [];
    replaceContents(exposedToolsRef.current, tools);
    setToolsSignature(toolSetSignature(tools, registered));
  }, []);

  const registrationBursts = useRef(
    new Map<string, { count: number; since: number }>(),
  );
  const warnOnRegistrationBurst = useCallback((name: string) => {
    const now = Date.now();
    const bursts = registrationBursts.current;
    const burst = bursts.get(name);
    if (!burst || now - burst.since > REGISTRATION_BURST_WINDOW_MS) {
      bursts.set(name, { count: 1, since: now });
      return;
    }
    burst.count += 1;
    if (burst.count === REGISTRATION_BURST_LIMIT) {
      console.warn(
        `[copilot-sdk] Tool "${name}" was registered ${REGISTRATION_BURST_LIMIT} times ` +
          `within ${REGISTRATION_BURST_WINDOW_MS}ms. Something in its config changes on ` +
          "every render (a Date, a timestamp or a random value in the description or " +
          "resultConfig, for example). Keep tool content stable across renders and " +
          "read changing values through a ref inside the handler.",
      );
    }
  }, []);

  const registerTool = useCallback(
    (tool: ToolDefinition) => {
      chatRef.current?.registerTool(tool);
      if (process.env.NODE_ENV !== "production") {
        warnOnRegistrationBurst(tool.name);
      }
      syncTools(tool);
    },
    [syncTools, warnOnRegistrationBurst],
  );

  const unregisterTool = useCallback(
    (name: string) => {
      chatRef.current?.unregisterTool(name);
      syncTools();
    },
    [syncTools],
  );

  const approveToolExecution = useCallback(
    (
      id: string,
      extraData?: Record<string, unknown>,
      permissionLevel?: PermissionLevel,
    ) => {
      chatRef.current?.approveToolExecution(id, extraData, permissionLevel);
    },
    [],
  );

  const rejectToolExecution = useCallback(
    (id: string, reason?: string, permissionLevel?: PermissionLevel) => {
      chatRef.current?.rejectToolExecution(id, reason, permissionLevel);
    },
    [],
  );

  // The tools exposed to consumers. A new array only when the tool set's
  // content changes, so identity-keyed memos and effects re-run only then. Its
  // contents are refreshed on every registration (see syncTools), so a tool
  // handed between two components under one name, or re-registered from an
  // effect keyed on state, always exposes the latest closures.
  const registeredTools = useMemo(
    () => chatRef.current?.tools ?? [],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [toolsSignature],
  );
  useIsomorphicLayoutEffect(() => {
    // Child effects that register run after this: point them at the array this
    // commit exposes, and fold in anything registered since it was computed.
    exposedToolsRef.current = registeredTools;
    replaceContents(registeredTools, chatRef.current?.tools ?? []);
  }, [registeredTools]);
  const getRegisteredTools = useCallback(
    () => chatRef.current?.tools ?? [],
    [],
  );
  const pendingApprovals = useMemo(
    () => toolExecutions.filter((e) => e.approvalStatus === "required"),
    [toolExecutions],
  );

  // ============================================
  // Actions Registration (for UI actions like buttons)
  // ============================================

  const actionsRef = useRef<Map<string, ActionDefinition>>(new Map());
  const [actionsVersion, setActionsVersion] = useState(0);

  const registerAction = useCallback((action: ActionDefinition) => {
    actionsRef.current.set(action.name, action);
    setActionsVersion((v) => v + 1);
  }, []);

  const unregisterAction = useCallback((name: string) => {
    actionsRef.current.delete(name);
    setActionsVersion((v) => v + 1);
  }, []);

  const registeredActions = useMemo(
    () => Array.from(actionsRef.current.values()),
    [actionsVersion],
  );

  // ============================================
  // AI Context Tree (for useAIContext hook)
  // ============================================

  const contextTreeRef = useRef<ContextTreeNode[]>([]);
  const contextIdCounter = useRef(0);
  const [contextChars, setContextChars] = useState(0);
  const [contextUsage, setContextUsage] = useState<ContextUsage | null>(null);

  const addContext = useCallback(
    (context: string, parentId?: string): string => {
      const id = `ctx-${++contextIdCounter.current}`;
      contextTreeRef.current = addNode(
        contextTreeRef.current,
        { id, value: context, parentId },
        parentId,
      );
      // Update chat's context
      const contextString = printTree(contextTreeRef.current);
      chatRef.current?.setContext(contextString);
      setContextChars(contextString.length);
      debugLog("Context added:", id);
      return id;
    },
    [debugLog],
  );

  const removeContext = useCallback(
    (id: string): void => {
      contextTreeRef.current = removeNode(contextTreeRef.current, id);
      // Update chat's context
      const contextString = printTree(contextTreeRef.current);
      chatRef.current?.setContext(contextString);
      setContextChars(contextString.length);
      debugLog("Context removed:", id);
    },
    [debugLog],
  );

  // ============================================
  // System Prompt
  // ============================================

  const setSystemPrompt = useCallback(
    (prompt: string): void => {
      chatRef.current?.setSystemPrompt(prompt);
      debugLog("System prompt updated via function");
    },
    [debugLog],
  );

  const setInlineSkills = useCallback(
    (
      skills: Array<{
        name: string;
        description: string;
        content: string;
        strategy?: string;
      }>,
    ): void => {
      chatRef.current?.setInlineSkills(skills);
      debugLog("Inline skills updated", { count: skills.length });
    },
    [debugLog],
  );

  // ============================================
  // Chat Actions
  // ============================================

  const sendMessage = useCallback(
    async (content: string, attachments?: MessageAttachment[]) => {
      debugLog("Sending message:", content);
      setAgentIteration(0); // reset before each new user message
      setWasStopped(false); // reset for new run
      await chatRef.current?.sendMessage(content, attachments);
    },
    [debugLog],
  );

  const [wasStopped, setWasStopped] = useState(false);

  const stop = useCallback(() => {
    setWasStopped(true);
    chatRef.current?.stop();
  }, []);

  const clearMessages = useCallback(() => {
    chatRef.current?.clearMessages();
  }, []);

  const setMessages = useCallback((messages: UIMessage[]) => {
    chatRef.current?.setMessages(messages);
  }, []);

  const regenerate = useCallback(async (messageId?: string) => {
    await chatRef.current?.regenerate(messageId);
  }, []);

  const switchBranch = useCallback((messageId: string) => {
    chatRef.current?.switchBranch(messageId);
  }, []);

  const getBranchInfo = useCallback(
    (messageId: string) => chatRef.current?.getBranchInfo(messageId) ?? null,
    [],
  );

  const editMessage = useCallback(
    async (messageId: string, newContent: string) => {
      await chatRef.current?.sendMessage(newContent, undefined, {
        editMessageId: messageId,
      });
    },
    [],
  );

  const getHasBranchesSnapshot = useCallback(
    () => chatRef.current!.hasBranches,
    [],
  );
  const hasBranches = useSyncExternalStore(
    chatRef.current.subscribe,
    getHasBranchesSnapshot,
    () => false,
  );

  const getAllMessages = useCallback(
    () => chatRef.current?.getAllMessages?.() ?? [],
    [],
  );

  // ============================================
  // Callbacks
  // ============================================

  // Notify external callbacks
  useEffect(() => {
    if (onMessagesChange && messages.length > 0) {
      // Use getAllMessages() to persist all branches, not just the visible path
      const allUIMessages = chatRef.current?.getAllMessages?.() ?? messages;
      const coreMessages: Message[] = allUIMessages.map((m) => ({
        id: m.id,
        role: m.role,
        content: m.content,
        created_at: m.createdAt,
        tool_calls: m.toolCalls,
        tool_call_id: m.toolCallId,
        parent_id: m.parentId,
        children_ids: m.childrenIds,
        metadata: {
          attachments: m.attachments,
          thinking: m.thinking,
        },
      }));
      onMessagesChange(coreMessages);
    }
  }, [messages, onMessagesChange]);

  useEffect(() => {
    if (error && onError) {
      onError(error);
    }
  }, [error, onError]);

  // Cleanup
  useEffect(() => {
    return () => {
      chatRef.current?.dispose();
    };
  }, []);

  // ============================================
  // Context Value
  // ============================================

  const contextValue = useMemo<CopilotContextValue>(
    () => ({
      // Chat state
      messages,
      status,
      error,
      isLoading,
      wasStopped,

      // Chat actions
      sendMessage,
      stop,
      clearMessages,
      setMessages,
      regenerate,

      // Branching
      switchBranch,
      getBranchInfo,
      editMessage,
      hasBranches,
      getAllMessages,

      // Tool execution
      registerTool,
      unregisterTool,
      registeredTools,
      getRegisteredTools,
      toolExecutions,
      pendingApprovals,
      approveToolExecution,
      rejectToolExecution,
      agentIteration,

      // Actions
      registerAction,
      unregisterAction,
      registeredActions,

      // AI Context
      addContext,
      removeContext,
      contextChars,
      contextUsage,

      // System Prompt
      setSystemPrompt,

      // Skills
      setInlineSkills,

      // Config
      threadId: actualThreadId,
      setActiveThread,
      renewSession,
      sessionStatus,
      runtimeUrl,
      toolsConfig,

      // Headless primitives
      subscribeToStreamEvents,
      messageMeta: messageMetaStoreRef.current,
    }),
    [
      messages,
      status,
      error,
      isLoading,
      wasStopped,
      sendMessage,
      stop,
      clearMessages,
      setMessages,
      regenerate,
      switchBranch,
      getBranchInfo,
      editMessage,
      hasBranches,
      getAllMessages,
      registerTool,
      unregisterTool,
      registeredTools,
      getRegisteredTools,
      toolExecutions,
      pendingApprovals,
      approveToolExecution,
      rejectToolExecution,
      agentIteration,
      registerAction,
      unregisterAction,
      registeredActions,
      addContext,
      removeContext,
      contextChars,
      contextUsage,
      setSystemPrompt,
      setInlineSkills,
      actualThreadId,
      setActiveThread,
      renewSession,
      sessionStatus,
      runtimeUrl,
      toolsConfig,
    ],
  );

  const messageHistoryContextValue = React.useMemo(
    () => ({
      config: { ...defaultMessageHistoryConfig, ...messageHistory },
      tokenUsage: {
        current: 0,
        max: messageHistory?.maxContextTokens ?? 128000,
        percentage: 0,
        isApproaching: false,
      },
      compactionState: {
        rollingSummary: null,
        lastCompactionAt: null,
        compactionCount: 0,
        totalTokensSaved: 0,
        workingMemory: [],
        displayMessageCount: 0,
        llmMessageCount: 0,
      },
    }),
    [messageHistory],
  );

  return (
    <MessageHistoryContext.Provider value={messageHistoryContextValue}>
      <CopilotContext.Provider value={contextValue}>
        {mcpServers?.map((config) => (
          <MCPConnection key={config.name} config={config} />
        ))}
        {messageHistory?.strategy && messageHistory.strategy !== "none" && (
          <MessageHistoryBridge chatRef={chatRef} />
        )}
        {skills ? (
          <SkillProvider skills={skills}>{children}</SkillProvider>
        ) : (
          children
        )}
      </CopilotContext.Provider>
    </MessageHistoryContext.Provider>
  );
}
