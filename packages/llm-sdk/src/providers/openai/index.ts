/**
 * OpenAI Provider
 *
 * Modern pattern: openai('gpt-4o') returns a LanguageModel
 * Legacy pattern: createOpenAI({ apiKey }) returns an AIProvider
 */

// NEW: Modern pattern - openai() function
export { openai, createOpenAI as createOpenAIModel } from "./provider";
export { openaiDecision } from "./decisions";
export type { OpenAIDecisionProviderOptions } from "./decisions";
export type { OpenAIProviderOptions } from "./provider";

import { createOpenAIAdapter } from "../../adapters/openai";
import { isOpenAIReasoningModel } from "../../core/openai-parameters";
import {
  createCallableProvider,
  type AIProvider,
  type ProviderCapabilities,
  type OpenAIProviderConfig,
} from "../types";

// ============================================
// Model Definitions
// ============================================

interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  audio: boolean;
  jsonMode: boolean;
  maxTokens: number;
}

/** Used when a model id is not in the table (new releases, dated snapshots). */
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

const GPT6_CAPABILITIES: ModelCapabilities = {
  vision: true,
  tools: true,
  audio: false,
  jsonMode: true,
  maxTokens: 1050000,
};

/**
 * Known OpenAI chat models. Context windows are the documented totals (GPT-6 models:
 * 1,050,000 tokens, 128K output). Unknown ids fall back to DEFAULT_OPENAI_MODEL's
 * entry; use the Models API for anything newer than this table.
 */
const OPENAI_MODELS: Record<string, ModelCapabilities> = {
  // GPT-6.2 / 6.1 / 6 (reasoning models)
  "gpt-6.2-astra": GPT6_CAPABILITIES,
  "gpt-6.2-sol": GPT6_CAPABILITIES,
  "gpt-6.1-sol": GPT6_CAPABILITIES,
  "gpt-6.1-terra": GPT6_CAPABILITIES,
  "gpt-6-astra": GPT6_CAPABILITIES,
  "gpt-6-sol": GPT6_CAPABILITIES,
  "gpt-6-luna": GPT6_CAPABILITIES,

  // GPT-5.2
  "gpt-5.2": {
    vision: true,
    tools: true,
    audio: false,
    jsonMode: true,
    maxTokens: 128000,
  },

  // GPT-4o (deprecated: shuts down 14 January 2027; OpenAI names gpt-6-luna as successor)
  "gpt-4o": {
    vision: true,
    tools: true,
    audio: true,
    jsonMode: true,
    maxTokens: 128000,
  },
  "gpt-4o-2024-11-20": {
    vision: true,
    tools: true,
    audio: true,
    jsonMode: true,
    maxTokens: 128000,
  },
  "gpt-4o-2024-08-06": {
    vision: true,
    tools: true,
    audio: false,
    jsonMode: true,
    maxTokens: 128000,
  },
};

// ============================================
// Provider Implementation
// ============================================

/**
 * Create an OpenAI provider (callable, Vercel AI SDK style)
 *
 * @example
 * ```typescript
 * import { createOpenAI } from '@yourgpt/llm-sdk/openai';
 *
 * const openai = createOpenAI({ apiKey: process.env.OPENAI_API_KEY });
 *
 * // Callable - Vercel AI SDK style
 * const model = openai('gpt-6-luna');
 *
 * // Also works with createRuntime (backward compatible)
 * const runtime = createRuntime({
 *   provider: openai,
 *   model: 'gpt-6-luna',
 * });
 *
 * // Check capabilities
 * const caps = openai.getCapabilities('gpt-6-luna');
 * ```
 */
export function createOpenAI(config: OpenAIProviderConfig = {}): AIProvider {
  const apiKey = config.apiKey ?? process.env.OPENAI_API_KEY ?? "";

  // Create the callable function
  const providerFn = (modelId: string) => {
    return createOpenAIAdapter({
      apiKey,
      model: modelId,
      baseUrl: config.baseUrl,
      organization: config.organization,
      project: config.project,
      timeout: config.timeout,
      headers: config.headers,
      reasoningEffort: config.reasoningEffort,
      api: config.api,
      responses: config.responses,
      parameterPolicy: config.parameterPolicy,
      onWarning: config.onWarning,
    });
  };

  // Get capabilities helper
  const getCapabilities = (modelId: string): ProviderCapabilities => {
    const model = OPENAI_MODELS[modelId] ?? OPENAI_MODELS[DEFAULT_OPENAI_MODEL];

    return {
      supportsVision: model.vision,
      supportsTools: model.tools,
      supportsThinking: isOpenAIReasoningModel(modelId),
      supportsStreaming: true,
      supportsPDF: false,
      supportsAudio: model.audio,
      supportsVideo: false,
      maxTokens: model.maxTokens,
      supportedImageTypes: model.vision
        ? ["image/png", "image/jpeg", "image/gif", "image/webp"]
        : [],
      supportedAudioTypes: model.audio
        ? ["audio/mp3", "audio/wav", "audio/webm"]
        : [],
      supportsJsonMode: model.jsonMode,
      supportsSystemMessages: true,
    };
  };

  return createCallableProvider(providerFn, {
    name: "openai",
    supportedModels: Object.keys(OPENAI_MODELS),
    getCapabilities,
  });
}

// Alias for consistency
export const createOpenAIProvider = createOpenAI;

export type {
  OpenAIReasoningEffort,
  OpenAIParameterOptions,
} from "../../core/openai-parameters";

export type {
  OpenAITransportOptions,
  OpenAIResponsesOptions,
  OpenAIResponseItem,
  OpenAIResponseMetadata,
  ProviderMetadata,
} from "../../core/openai-responses";

export { openaiSpeech, openaiTranscription } from "./audio";
export type {
  OpenAIAudioProviderOptions,
  OpenAITranscriptionOptions,
} from "./audio";
export { openaiImage } from "./image";
export type { OpenAIImageOptions } from "./image";
export { openaiRealtime } from "./realtime";
export type { OpenAIMediaProviderOptions } from "./media-http";
