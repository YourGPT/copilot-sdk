import { textToolOutput } from "../core/tool-output";
/**
 * Google Gemini LLM Adapter
 *
 * Supports: Gemini 2.0, 1.5 Pro, 1.5 Flash, etc.
 * Features: Vision, Audio, Video, PDF, Tools/Function Calling, Google Search Grounding
 */

import type {
  LLMConfig,
  StreamEvent,
  Message,
  WebSearchConfig,
  Citation,
} from "../core/stream-events";
import { generateMessageId, generateToolCallId } from "../core/utils";
import type {
  LLMAdapter,
  ChatCompletionRequest,
  CompletionResult,
} from "./base";
import {
  formatTools,
  logProviderPayload,
  toGeminiSchema,
  parameterToGeminiSchema,
} from "./base";

// ============================================
// Types
// ============================================

/**
 * Google adapter configuration
 */
export interface GoogleAdapterConfig {
  apiKey: string;
  model?: string;
  baseUrl?: string;
  temperature?: number;
  maxTokens?: number;
  /** Safety settings */
  safetySettings?: Array<{
    category: string;
    threshold: string;
  }>;
  /**
   * Enable native Google Search grounding for Gemini.
   * When true, Gemini can search Google to answer questions.
   */
  webSearch?: boolean | WebSearchConfig;
}

/**
 * Gemini content part types
 */
type GeminiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }
  | {
      functionCall: { name: string; args: Record<string, unknown> };
      /** Gemini 3 thought signature; must be replayed with the call it belongs to. */
      thoughtSignature?: string;
    }
  | { functionResponse: { name: string; response: Record<string, unknown> } };

/**
 * Gemini message format
 */
interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

/**
 * Gemini tool format
 */
interface GeminiFunctionDeclaration {
  name: string;
  description: string;
  parameters?: {
    type: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

// ============================================
// Content Conversion
// ============================================

/**
 * Convert attachment to Gemini inline data part
 * Note: Gemini requires base64 data for inline images. URL-based attachments
 * are not directly supported and will be skipped.
 */
function attachmentToGeminiPart(attachment: {
  type: string;
  data?: string;
  url?: string;
  mimeType?: string;
}): GeminiPart | null {
  // Gemini requires base64 data - URL-based attachments not supported
  if (!attachment.data) {
    // TODO: Could fetch URL and convert to base64, but that adds latency
    console.warn(
      "Gemini adapter: URL-based attachments not supported, skipping",
    );
    return null;
  }

  if (attachment.type === "image") {
    // Extract base64 data (remove data URI prefix if present)
    let base64Data = attachment.data;
    if (base64Data.startsWith("data:")) {
      const commaIndex = base64Data.indexOf(",");
      if (commaIndex !== -1) {
        base64Data = base64Data.slice(commaIndex + 1);
      }
    }

    return {
      inlineData: {
        mimeType: attachment.mimeType || "image/png",
        data: base64Data,
      },
    };
  }

  // Support for audio/video if present
  if (attachment.type === "audio" || attachment.type === "video") {
    let base64Data = attachment.data;
    if (base64Data.startsWith("data:")) {
      const commaIndex = base64Data.indexOf(",");
      if (commaIndex !== -1) {
        base64Data = base64Data.slice(commaIndex + 1);
      }
    }

    return {
      inlineData: {
        mimeType:
          attachment.mimeType ||
          (attachment.type === "audio" ? "audio/mp3" : "video/mp4"),
        data: base64Data,
      },
    };
  }

  return null;
}

/**
 * Convert Message to Gemini content format
 */
/**
 * Tool-call id → function name from the assistant messages of a conversation.
 * Gemini's functionResponse must name the function it answers.
 */
function toolNamesFrom(
  messages: ReadonlyArray<{ role?: unknown; tool_calls?: unknown }>,
): Map<string, string> {
  const names = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
    for (const tc of msg.tool_calls as Array<{
      id?: string;
      function?: { name?: string };
    }>) {
      if (tc?.id && tc.function?.name) names.set(tc.id, tc.function.name);
    }
  }
  return names;
}

function thoughtSignatureOf(toolCall: unknown): string | undefined {
  const signature = (
    toolCall as {
      extra_content?: { google?: { thought_signature?: unknown } };
    }
  )?.extra_content?.google?.thought_signature;
  return typeof signature === "string" && signature ? signature : undefined;
}

function messageToGeminiContent(
  msg: Message,
  toolNames: ReadonlyMap<string, string> = new Map(),
): GeminiContent | null {
  // Skip system messages (handled separately)
  if (msg.role === "system") return null;

  const parts: GeminiPart[] = [];

  // Handle tool messages - convert to function response
  if (msg.role === "tool" && msg.tool_call_id) {
    msg = {
      ...msg,
      content: textToolOutput(msg.modelOutput, msg.content ?? ""),
    };
    // Tool results need to be sent as functionResponse
    let responseData: Record<string, unknown>;
    try {
      responseData = JSON.parse(msg.content || "{}");
    } catch {
      responseData = { result: msg.content || "" };
    }

    // The function name comes from the assistant tool call this result answers.
    const toolName =
      toolNames.get(msg.tool_call_id ?? "") ||
      (msg.metadata as { toolName?: string })?.toolName ||
      "tool";

    parts.push({
      functionResponse: {
        name: toolName,
        response: responseData,
      },
    });

    return { role: "user", parts };
  }

  // Add text content
  if (msg.content) {
    parts.push({ text: msg.content });
  }

  // Add attachments (images, audio, video)
  const attachments = msg.metadata?.attachments;
  if (attachments && Array.isArray(attachments)) {
    for (const attachment of attachments) {
      const part = attachmentToGeminiPart(attachment);
      if (part) {
        parts.push(part);
      }
    }
  }

  // Handle assistant messages with tool_calls
  if (msg.role === "assistant" && msg.tool_calls && msg.tool_calls.length > 0) {
    for (const tc of msg.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments);
      } catch {
        // Keep empty args
      }
      // Gemini 3 rejects the follow-up request unless the thought signature it
      // sent with the call comes back on the same functionCall part.
      const thoughtSignature = thoughtSignatureOf(tc);
      parts.push({
        functionCall: {
          name: tc.function.name,
          args,
        },
        ...(thoughtSignature ? { thoughtSignature } : {}),
      });
    }
  }

  if (parts.length === 0) return null;

  return {
    role: msg.role === "assistant" ? "model" : "user",
    parts,
  };
}

/**
 * Convert tools to Gemini function declarations
 */
function formatToolsForGemini(
  actions: ChatCompletionRequest["actions"],
): { functionDeclarations: GeminiFunctionDeclaration[] } | undefined {
  if (!actions || actions.length === 0) return undefined;

  return {
    functionDeclarations: actions.map((action) => ({
      name: action.name,
      description: action.description,
      parameters: action.parameters
        ? {
            type: "object",
            properties: Object.fromEntries(
              Object.entries(action.parameters).map(([key, param]) => [
                key,
                parameterToGeminiSchema(param),
              ]),
            ),
            required: Object.entries(action.parameters)
              .filter(([, param]) => param.required)
              .map(([key]) => key),
          }
        : undefined,
    })),
  };
}

// ============================================
// Adapter Implementation
// ============================================

/**
 * Google Gemini LLM Adapter
 */
export class GoogleAdapter implements LLMAdapter {
  readonly provider = "google";
  readonly model: string;

  private client: any; // GoogleGenerativeAI client (lazy loaded)
  private config: GoogleAdapterConfig;

  constructor(config: GoogleAdapterConfig) {
    this.config = config;
    this.model = config.model || "gemini-3.8-flash";
  }

  private async getClient() {
    if (!this.client) {
      // Dynamic import to make @google/generative-ai optional
      const { GoogleGenerativeAI } = await import("@google/generative-ai");
      this.client = new GoogleGenerativeAI(this.config.apiKey);
    }
    return this.client;
  }

  async *stream(request: ChatCompletionRequest): AsyncGenerator<StreamEvent> {
    const client = await this.getClient();
    const modelId = request.config?.model || this.model;

    // Check for web search configuration (from request or adapter config)
    const webSearchConfig = request.webSearch ?? this.config.webSearch;

    // Get the generative model
    const model = client.getGenerativeModel({
      model: modelId,
      safetySettings: this.config.safetySettings,
    });

    // Build contents array
    let contents: GeminiContent[] = [];
    let systemInstruction: string | undefined;

    // Handle raw messages (for agent loop)
    if (request.rawMessages && request.rawMessages.length > 0) {
      const toolNames = toolNamesFrom(request.rawMessages);
      // Process raw messages
      for (const msg of request.rawMessages) {
        if (msg.role === "system") {
          systemInstruction = (systemInstruction || "") + (msg.content || "");
          continue;
        }

        const content = messageToGeminiContent(
          msg as unknown as Message,
          toolNames,
        );
        if (content) {
          contents.push(content);
        }
      }

      // Add system prompt if provided
      if (request.systemPrompt && !systemInstruction) {
        systemInstruction = request.systemPrompt;
      }
    } else {
      // Format from Message[]
      const toolNames = toolNamesFrom(request.messages);
      for (const msg of request.messages) {
        if (msg.role === "system") {
          systemInstruction = (systemInstruction || "") + (msg.content || "");
          continue;
        }

        const content = messageToGeminiContent(msg, toolNames);
        if (content) {
          contents.push(content);
        }
      }

      if (request.systemPrompt) {
        systemInstruction = request.systemPrompt;
      }
    }

    // Ensure conversation starts with user
    if (contents.length === 0 || contents[0].role !== "user") {
      // Add an empty user message if needed
      contents = [{ role: "user", parts: [{ text: "" }] }, ...contents];
    }

    // Merge consecutive same-role messages (Gemini requires alternating roles)
    const mergedContents: GeminiContent[] = [];
    for (const content of contents) {
      const last = mergedContents[mergedContents.length - 1];
      if (last && last.role === content.role) {
        last.parts.push(...content.parts);
      } else {
        mergedContents.push({ ...content, parts: [...content.parts] });
      }
    }

    // Prepare tools
    const functionTools = formatToolsForGemini(request.actions);

    // Build tools array - combine function declarations with google search if enabled
    const toolsArray: Array<Record<string, unknown>> = [];

    if (functionTools) {
      toolsArray.push(functionTools);
    }

    // Add Google Search grounding if enabled
    if (webSearchConfig) {
      toolsArray.push({
        google_search: {},
      });
    }

    const messageId = generateMessageId();

    // Emit message start
    yield { type: "message:start", id: messageId };

    const responseFormat = request.config?.responseFormat;
    const geminiSchema = toGeminiSchema(responseFormat);
    const responseFormatGenConfig: Record<string, unknown> = responseFormat
      ? {
          responseMimeType: "application/json",
          ...(geminiSchema ? { responseJsonSchema: geminiSchema } : {}),
        }
      : {};

    try {
      logProviderPayload(
        "google",
        "request payload",
        {
          model: modelId,
          history: mergedContents.slice(0, -1),
          systemInstruction: systemInstruction
            ? { parts: [{ text: systemInstruction }] }
            : undefined,
          tools: toolsArray.length > 0 ? toolsArray : undefined,
          generationConfig: {
            temperature: request.config?.temperature ?? this.config.temperature,
            maxOutputTokens: request.config?.maxTokens ?? this.config.maxTokens,
            ...responseFormatGenConfig,
          },
          messageParts: mergedContents[mergedContents.length - 1]?.parts,
        },
        request.debug,
      );
      // Start chat session with system instruction
      const chat = model.startChat({
        history: mergedContents.slice(0, -1), // All but the last message
        systemInstruction: systemInstruction
          ? { parts: [{ text: systemInstruction }] }
          : undefined,
        tools: toolsArray.length > 0 ? toolsArray : undefined,
        generationConfig: {
          temperature: request.config?.temperature ?? this.config.temperature,
          maxOutputTokens: request.config?.maxTokens ?? this.config.maxTokens,
          ...responseFormatGenConfig,
        },
      });

      // Get the last message content
      const lastMessage = mergedContents[mergedContents.length - 1];

      // Stream response
      const result = await chat.sendMessageStream(lastMessage.parts);

      let currentToolCall: {
        id: string;
        name: string;
        args: Record<string, unknown>;
      } | null = null;

      // Track citations from grounding metadata
      const collectedCitations: Citation[] = [];

      for await (const chunk of result.stream) {
        logProviderPayload("google", "stream chunk", chunk, request.debug);
        // Check for abort
        if (request.signal?.aborted) {
          break;
        }

        const candidate = chunk.candidates?.[0];
        if (!candidate?.content?.parts) continue;

        for (const part of candidate.content.parts) {
          // Handle text content
          if ("text" in part && part.text) {
            yield { type: "message:delta", content: part.text };
          }

          // Handle function calls
          if ("functionCall" in part && part.functionCall) {
            const fc = part.functionCall;
            const toolId = generateToolCallId();
            const thoughtSignature = (part as { thoughtSignature?: string })
              .thoughtSignature;

            // Complete previous tool call if any
            if (currentToolCall) {
              yield {
                type: "action:args",
                id: currentToolCall.id,
                args: JSON.stringify(currentToolCall.args),
              };
              yield {
                type: "action:end",
                id: currentToolCall.id,
                name: currentToolCall.name,
              };
            }

            currentToolCall = {
              id: toolId,
              name: fc.name,
              args: fc.args || {},
            };

            yield {
              type: "action:start",
              id: toolId,
              name: fc.name,
              ...(thoughtSignature
                ? {
                    extra_content: {
                      google: { thought_signature: thoughtSignature },
                    },
                  }
                : {}),
            };
          }
        }

        // Check for finish reason
        if (candidate.finishReason) {
          // Complete any pending tool call
          if (currentToolCall) {
            yield {
              type: "action:args",
              id: currentToolCall.id,
              args: JSON.stringify(currentToolCall.args),
            };
            yield {
              type: "action:end",
              id: currentToolCall.id,
              name: currentToolCall.name,
            };
            currentToolCall = null;
          }
        }

        // Extract grounding metadata (citations) from candidate
        const groundingMetadata = (
          candidate as {
            groundingMetadata?: {
              groundingChunks?: Array<{
                web?: { uri: string; title?: string };
              }>;
              searchEntryPoint?: { renderedContent?: string };
            };
          }
        )?.groundingMetadata;

        if (groundingMetadata?.groundingChunks) {
          for (const chunk of groundingMetadata.groundingChunks) {
            if (chunk.web?.uri) {
              const url = chunk.web.uri;
              const domain = extractDomain(url);
              // Check if we already have this citation
              if (!collectedCitations.some((c) => c.url === url)) {
                collectedCitations.push({
                  index: collectedCitations.length + 1,
                  url,
                  title: chunk.web.title || domain,
                  domain,
                  favicon: domain
                    ? `https://www.google.com/s2/favicons?domain=${domain}&sz=32`
                    : undefined,
                });
              }
            }
          }
        }
      }

      // Get usage from the final response
      let usage:
        | {
            prompt_tokens: number;
            completion_tokens: number;
            total_tokens: number;
          }
        | undefined;

      try {
        const response = await result.response;
        logProviderPayload(
          "google",
          "response payload",
          response,
          request.debug,
        );
        if (response.usageMetadata) {
          usage = {
            prompt_tokens: response.usageMetadata.promptTokenCount || 0,
            completion_tokens: response.usageMetadata.candidatesTokenCount || 0,
            total_tokens: response.usageMetadata.totalTokenCount || 0,
          };
        }

        // Also check final response for grounding metadata
        const finalCandidate = response.candidates?.[0];
        const finalGrounding = (
          finalCandidate as {
            groundingMetadata?: {
              groundingChunks?: Array<{
                web?: { uri: string; title?: string };
              }>;
            };
          }
        )?.groundingMetadata;

        if (finalGrounding?.groundingChunks) {
          for (const chunk of finalGrounding.groundingChunks) {
            if (chunk.web?.uri) {
              const url = chunk.web.uri;
              const domain = extractDomain(url);
              if (!collectedCitations.some((c) => c.url === url)) {
                collectedCitations.push({
                  index: collectedCitations.length + 1,
                  url,
                  title: chunk.web.title || domain,
                  domain,
                  favicon: domain
                    ? `https://www.google.com/s2/favicons?domain=${domain}&sz=32`
                    : undefined,
                });
              }
            }
          }
        }
      } catch {
        // Ignore usage retrieval errors
      }

      // Emit citations if we collected any
      if (collectedCitations.length > 0) {
        yield { type: "citation", citations: collectedCitations };
      }

      // Emit message end
      yield { type: "message:end" };
      yield { type: "done", usage };
    } catch (error) {
      yield {
        type: "error",
        message: error instanceof Error ? error.message : "Unknown error",
        code: "GOOGLE_ERROR",
      };
    }
  }

  /**
   * Non-streaming completion (optional, for debugging)
   */
  async complete(request: ChatCompletionRequest): Promise<CompletionResult> {
    const client = await this.getClient();
    const modelId = request.config?.model || this.model;

    const model = client.getGenerativeModel({
      model: modelId,
      safetySettings: this.config.safetySettings,
    });

    // Build contents (same as stream)
    let contents: GeminiContent[] = [];
    let systemInstruction: string | undefined;
    const toolNames = toolNamesFrom(request.messages);

    for (const msg of request.messages) {
      if (msg.role === "system") {
        systemInstruction = (systemInstruction || "") + (msg.content || "");
        continue;
      }

      const content = messageToGeminiContent(msg, toolNames);
      if (content) {
        contents.push(content);
      }
    }

    if (request.systemPrompt) {
      systemInstruction = request.systemPrompt;
    }

    // Ensure conversation starts with user
    if (contents.length === 0 || contents[0].role !== "user") {
      contents = [{ role: "user", parts: [{ text: "" }] }, ...contents];
    }

    // Merge consecutive same-role messages
    const mergedContents: GeminiContent[] = [];
    for (const content of contents) {
      const last = mergedContents[mergedContents.length - 1];
      if (last && last.role === content.role) {
        last.parts.push(...content.parts);
      } else {
        mergedContents.push({ ...content, parts: [...content.parts] });
      }
    }

    const tools = formatToolsForGemini(request.actions);

    const responseFormat = request.config?.responseFormat;
    const geminiSchema = toGeminiSchema(responseFormat);
    const responseFormatGenConfig: Record<string, unknown> = responseFormat
      ? {
          responseMimeType: "application/json",
          ...(geminiSchema ? { responseJsonSchema: geminiSchema } : {}),
        }
      : {};

    const payload = {
      model: modelId,
      history: mergedContents.slice(0, -1),
      systemInstruction: systemInstruction
        ? { parts: [{ text: systemInstruction }] }
        : undefined,
      tools: tools ? [tools] : undefined,
      generationConfig: {
        temperature: request.config?.temperature ?? this.config.temperature,
        maxOutputTokens: request.config?.maxTokens ?? this.config.maxTokens,
        ...responseFormatGenConfig,
      },
      messageParts: mergedContents[mergedContents.length - 1]?.parts,
    };
    logProviderPayload("google", "request payload", payload, request.debug);
    const chat = model.startChat({
      history: mergedContents.slice(0, -1),
      systemInstruction: systemInstruction
        ? { parts: [{ text: systemInstruction }] }
        : undefined,
      tools: tools ? [tools] : undefined,
      generationConfig: {
        temperature: request.config?.temperature ?? this.config.temperature,
        maxOutputTokens: request.config?.maxTokens ?? this.config.maxTokens,
        ...responseFormatGenConfig,
      },
    });

    const lastMessage = mergedContents[mergedContents.length - 1];
    const result = await chat.sendMessage(lastMessage.parts);
    const response = result.response;
    logProviderPayload("google", "response payload", response, request.debug);

    // Extract content and tool calls
    let textContent = "";
    const toolCalls: CompletionResult["toolCalls"] = [];

    const candidate = response.candidates?.[0];
    if (candidate?.content?.parts) {
      for (const part of candidate.content.parts) {
        if ("text" in part && part.text) {
          textContent += part.text;
        }
        if ("functionCall" in part && part.functionCall) {
          const thoughtSignature = (part as { thoughtSignature?: string })
            .thoughtSignature;
          toolCalls.push({
            id: generateToolCallId(),
            name: part.functionCall.name,
            args: part.functionCall.args || {},
            ...(thoughtSignature
              ? {
                  extra_content: {
                    google: { thought_signature: thoughtSignature },
                  },
                }
              : {}),
          });
        }
      }
    }

    // Map Google's usageMetadata to the SDK's camelCase shape, matching the
    // streaming path above and the other adapters' complete(). Without this,
    // complete() returned no usage, so the non-streaming agent loop accumulated
    // zero tokens and credit deduction was skipped entirely for Gemini models.
    // candidatesTokenCount excludes thinking tokens (Gemini reports those in
    // thoughtsTokenCount), so completion = candidates + thoughts — otherwise
    // thinking-model output is undercounted and prompt+completion != total.
    return {
      content: textContent,
      toolCalls,
      usage: response.usageMetadata
        ? {
            promptTokens: response.usageMetadata.promptTokenCount ?? 0,
            completionTokens:
              (response.usageMetadata.candidatesTokenCount ?? 0) +
              (response.usageMetadata.thoughtsTokenCount ?? 0),
            totalTokens: response.usageMetadata.totalTokenCount ?? 0,
          }
        : undefined,
      rawResponse: response as Record<string, unknown>,
    };
  }
}

/**
 * Create Google Gemini adapter
 */
export function createGoogleAdapter(
  config: GoogleAdapterConfig,
): GoogleAdapter {
  return new GoogleAdapter(config);
}

/**
 * Extract domain from URL
 */
function extractDomain(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.hostname;
  } catch {
    return "";
  }
}
