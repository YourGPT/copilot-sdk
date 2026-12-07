import { textToolOutput } from "../../core/tool-output";
import { mapOpenAIFinishReason } from "../../core/tool-validation";
/**
 * Google Provider - OpenAI-Compatible
 *
 * Uses OpenAI SDK with Google's OpenAI-compatible endpoint.
 * BaseURL: https://generativelanguage.googleapis.com/v1beta/openai/
 *
 * @example
 * ```ts
 * import { google } from '@yourgpt/llm-sdk/google';
 * import { generateText } from '@yourgpt/llm-sdk';
 *
 * const result = await generateText({
 *   model: google('gemini-3.8-flash'),
 *   prompt: 'Hello!',
 * });
 * ```
 */

import type {
  LanguageModel,
  DoGenerateParams,
  DoGenerateResult,
  StreamChunk,
  ToolCall,
  FinishReason,
  CoreMessage,
} from "../../core/types";
import { toOpenAIResponseFormat } from "../../adapters/base";

// ============================================
// Model Definitions
// ============================================

interface GoogleModelConfig {
  vision: boolean;
  tools: boolean;
  audio: boolean;
  video: boolean;
  maxTokens: number;
}

/** Used when a model id is not in the table (new releases). */
const DEFAULT_GOOGLE_MODEL = "gemini-3.8-flash";

/** 1M-token context; text, image, video, audio and PDF input (Google model pages, November 2026). */
const GEMINI_MULTIMODAL: GoogleModelConfig = {
  vision: true,
  tools: true,
  audio: true,
  video: true,
  maxTokens: 1048576,
};

/**
 * Current Gemini API models (AI Studio models page, November 2026). Gemini 1.x, 2.0 and
 * the 2.5 / 3.x preview snapshots are shut down; gemini-2.5-flash and gemini-2.5-pro
 * are deprecated and route to gemini-3.5-flash-lite / gemini-3.8-flash from
 * 1 December 2026.
 */
const GOOGLE_MODELS: Record<string, GoogleModelConfig> = {
  // Gemini 4
  "gemini-4-carbon": GEMINI_MULTIMODAL,
  "gemini-4-neon": GEMINI_MULTIMODAL,
  "gemini-4-hydrogen": GEMINI_MULTIMODAL,
  "gemini-4-argon": GEMINI_MULTIMODAL,

  // Gemini 3.x (stable)
  "gemini-3.8-flash": GEMINI_MULTIMODAL,
  "gemini-3.6-flash": GEMINI_MULTIMODAL,
  "gemini-3.5-flash-lite": GEMINI_MULTIMODAL,
  "gemini-3.1-flash-lite": GEMINI_MULTIMODAL,

  // Gemini 3.x (preview)
  "gemini-3.1-pro-preview": GEMINI_MULTIMODAL,
  "gemini-3-flash-preview": GEMINI_MULTIMODAL,

  // Gemini 2.5 (deprecated or served until further notice)
  "gemini-2.5-flash": GEMINI_MULTIMODAL,
  "gemini-2.5-pro": GEMINI_MULTIMODAL,
  "gemini-2.5-flash-lite": GEMINI_MULTIMODAL,
};

// ============================================
// Provider Options
// ============================================

export interface GoogleProviderOptions {
  /** API key (defaults to GOOGLE_API_KEY or GEMINI_API_KEY env var) */
  apiKey?: string;
  /** Base URL for API (defaults to Google's OpenAI-compatible endpoint) */
  baseURL?: string;
}

// ============================================
// Provider Implementation
// ============================================

/**
 * Create a Google Gemini language model using OpenAI-compatible API
 *
 * @param modelId - Model ID (e.g., 'gemini-2.0-flash', 'gemini-1.5-pro')
 * @param options - Provider options
 * @returns LanguageModel instance
 *
 * @example
 * ```ts
 * // Basic usage
 * const model = google('gemini-3.8-flash');
 *
 * // With custom options
 * const model = google('gemini-3.1-pro-preview', {
 *   apiKey: 'your-api-key',
 * });
 * ```
 */
export function google(
  modelId: string,
  options: GoogleProviderOptions = {},
): LanguageModel {
  const apiKey =
    options.apiKey ?? process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY;
  const baseURL =
    options.baseURL ??
    "https://generativelanguage.googleapis.com/v1beta/openai/";

  // Lazy-load OpenAI client (Google uses OpenAI-compatible API)
  let client: any = null;
  async function getClient(): Promise<any> {
    if (!client) {
      const { default: OpenAI } = await import("openai");
      client = new OpenAI({
        apiKey,
        baseURL,
      });
    }
    return client;
  }

  // Get model config
  const modelConfig =
    GOOGLE_MODELS[modelId] ?? GOOGLE_MODELS[DEFAULT_GOOGLE_MODEL];

  return {
    provider: "google",
    modelId,

    capabilities: {
      supportsVision: modelConfig.vision,
      supportsTools: modelConfig.tools,
      supportsStreaming: true,
      supportsJsonMode: true,
      supportsThinking: /^gemini-(3|4)/.test(modelId),
      supportsPDF: true,
      maxTokens: modelConfig.maxTokens,
      supportedImageTypes: modelConfig.vision
        ? ["image/png", "image/jpeg", "image/gif", "image/webp"]
        : [],
    },

    async doGenerate(params: DoGenerateParams): Promise<DoGenerateResult> {
      const client = await getClient();

      const messages = formatMessagesForGoogle(params.messages);

      const response = await client.chat.completions.create({
        model: modelId,
        messages,
        tools: params.tools as any,
        temperature: params.temperature,
        max_tokens: params.maxTokens,
        response_format: toOpenAIResponseFormat(params.responseFormat),
      });

      const choice = response.choices[0];
      const message = choice.message;

      // Parse tool calls
      const toolCalls: ToolCall[] = (message.tool_calls ?? []).map(
        (tc: any) => ({
          id: tc.id,
          name: tc.function.name,
          args: JSON.parse(tc.function.arguments || "{}"),
          // Gemini's thought signature; the next request is rejected without it.
          ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
        }),
      );

      return {
        text: message.content ?? "",
        toolCalls,
        finishReason: mapOpenAIFinishReason(
          choice.finish_reason,
          toolCalls.length > 0,
        ),
        usage: {
          promptTokens: response.usage?.prompt_tokens ?? 0,
          completionTokens: response.usage?.completion_tokens ?? 0,
          totalTokens: response.usage?.total_tokens ?? 0,
        },
        rawResponse: response,
      };
    },

    async *doStream(params: DoGenerateParams): AsyncGenerator<StreamChunk> {
      const client = await getClient();

      const messages = formatMessagesForGoogle(params.messages);

      const stream = await client.chat.completions.create({
        model: modelId,
        messages,
        tools: params.tools as any,
        temperature: params.temperature,
        max_tokens: params.maxTokens,
        response_format: toOpenAIResponseFormat(params.responseFormat),
        stream: true,
      });

      // Track current tool call being built
      let currentToolCall: {
        id: string;
        name: string;
        arguments: string;
        extra_content?: Record<string, unknown>;
      } | null = null;
      const emitToolCall = (call: NonNullable<typeof currentToolCall>) => ({
        type: "tool-call" as const,
        toolCall: {
          id: call.id,
          name: call.name,
          args: JSON.parse(call.arguments || "{}"),
          ...(call.extra_content ? { extra_content: call.extra_content } : {}),
        },
      });
      // Gemini can end a tool-calling turn with "stop"; report it as the tool turn it is.
      let madeToolCalls = false;

      let totalPromptTokens = 0;
      let totalCompletionTokens = 0;

      for await (const chunk of stream) {
        // Check abort
        if (params.signal?.aborted) {
          yield { type: "error", error: new Error("Aborted") };
          return;
        }

        const choice = chunk.choices[0];
        const delta = choice?.delta;

        // Text content
        if (delta?.content) {
          yield { type: "text-delta", text: delta.content };
        }

        // Tool calls
        if (delta?.tool_calls) {
          for (const tc of delta.tool_calls) {
            if (tc.id) {
              // New tool call - emit previous if exists
              if (currentToolCall) {
                madeToolCalls = true;
                yield emitToolCall(currentToolCall);
              }
              currentToolCall = {
                id: tc.id,
                name: tc.function?.name ?? "",
                arguments: tc.function?.arguments ?? "",
                ...(tc.extra_content
                  ? { extra_content: tc.extra_content }
                  : {}),
              };
            } else if (currentToolCall) {
              // Append arguments; a signature can arrive on a later chunk.
              if (tc.function?.arguments)
                currentToolCall.arguments += tc.function.arguments;
              if (tc.extra_content)
                currentToolCall.extra_content = tc.extra_content;
            }
          }
        }

        // Finish reason
        if (choice?.finish_reason) {
          // Emit pending tool call
          if (currentToolCall) {
            madeToolCalls = true;
            yield emitToolCall(currentToolCall);
            currentToolCall = null;
          }

          // Usage from final chunk (if available)
          if (chunk.usage) {
            totalPromptTokens = chunk.usage.prompt_tokens;
            totalCompletionTokens = chunk.usage.completion_tokens;
          }

          yield {
            type: "finish",
            finishReason: mapOpenAIFinishReason(
              choice.finish_reason,
              madeToolCalls,
            ),
            usage: {
              promptTokens: totalPromptTokens,
              completionTokens: totalCompletionTokens,
              totalTokens: totalPromptTokens + totalCompletionTokens,
            },
          };
        }
      }
    },
  };
}

// ============================================
// Helper Functions
// ============================================

/**
 * Format CoreMessage[] for Google's OpenAI-compatible API
 */
function formatMessagesForGoogle(messages: CoreMessage[]): any[] {
  return messages.map((msg) => {
    switch (msg.role) {
      case "system":
        return { role: "system", content: msg.content };

      case "user":
        if (typeof msg.content === "string") {
          return { role: "user", content: msg.content };
        }
        // Handle multimodal content
        return {
          role: "user",
          content: msg.content.map((part) => {
            if (part.type === "text") {
              return { type: "text", text: part.text };
            }
            if (part.type === "image") {
              const imageData =
                typeof part.image === "string"
                  ? part.image
                  : Buffer.from(part.image).toString("base64");
              const url = imageData.startsWith("data:")
                ? imageData
                : `data:${part.mimeType ?? "image/png"};base64,${imageData}`;
              return { type: "image_url", image_url: { url, detail: "auto" } };
            }
            return { type: "text", text: "" };
          }),
        };

      case "assistant":
        const assistantMsg: any = {
          role: "assistant",
          content: msg.content,
        };
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          assistantMsg.tool_calls = msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.args),
            },
            // Replay Gemini's thought signature with the call it belongs to.
            ...(tc.extra_content ? { extra_content: tc.extra_content } : {}),
          }));
        }
        return assistantMsg;

      case "tool":
        return {
          role: "tool",
          tool_call_id: msg.toolCallId,
          content: textToolOutput(msg.modelOutput, msg.content),
        };

      default:
        return msg;
    }
  });
}

// Also export as createGoogle for backward compatibility
export { google as createGoogle };
