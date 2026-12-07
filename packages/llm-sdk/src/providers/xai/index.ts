/**
 * xAI Provider
 *
 * xAI's Grok models are cutting-edge AI models with vision and tool support.
 *
 * Features:
 * - Vision (images)
 * - Tools/Function calling
 * - Real-time information (trained on X/Twitter data)
 * - Ultra-fast inference
 */

// NEW: Modern pattern - xai() function
export { xai, createXAI as createXAIModel } from "./provider";
export type { XAIProviderOptions } from "./provider";

import { createXAIAdapter } from "../../adapters/xai";
import {
  createCallableProvider,
  type AIProvider,
  type ProviderCapabilities,
  type XAIProviderConfig,
} from "../types";

// ============================================
// Model Definitions
// ============================================

interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  maxTokens: number;
  outputTokens: number;
}

/** Used when a model id is not in the table (new releases). */
export const DEFAULT_XAI_MODEL = "grok-4.3";

/**
 * Current xAI models (docs.x.ai models page, November 2026). Grok 2, Grok 3, Grok 4,
 * the Grok 4 Fast / 4.1 Fast variants and grok-code-fast-1 were retired on
 * 15 May 2026; requests for them are redirected to grok-4.3 and billed at its rate.
 */
const XAI_MODELS: Record<string, ModelCapabilities> = {
  // Grok 4.7 (flagship), 4.6, 4.5: 500K context
  "grok-4.7": {
    vision: true,
    tools: true,
    maxTokens: 500000,
    outputTokens: 16384,
  },
  "grok-4.6": {
    vision: true,
    tools: true,
    maxTokens: 500000,
    outputTokens: 16384,
  },
  "grok-4.5": {
    vision: true,
    tools: true,
    maxTokens: 500000,
    outputTokens: 16384,
  },

  // Grok 4.3 and 4.20: 1M context
  "grok-4.3": {
    vision: true,
    tools: true,
    maxTokens: 1000000,
    outputTokens: 16384,
  },
  "grok-4.20-0309-reasoning": {
    vision: true,
    tools: true,
    maxTokens: 1000000,
    outputTokens: 16384,
  },
  "grok-4.20-0309-non-reasoning": {
    vision: true,
    tools: true,
    maxTokens: 1000000,
    outputTokens: 16384,
  },
  "grok-4.20-multi-agent-0309": {
    vision: true,
    tools: true,
    maxTokens: 1000000,
    outputTokens: 16384,
  },
};

// ============================================
// Provider Implementation
// ============================================

/**
 * Create an xAI provider (callable, Vercel AI SDK style)
 *
 * @example
 * ```typescript
 * const xai = createXAI({ apiKey: '...' });
 *
 * // Callable - Vercel AI SDK style
 * const model = xai('grok-4.3');
 *
 * // Also supports method call (backward compatible)
 * const model2 = xai.languageModel('grok-4.3');
 *
 * // Check capabilities
 * const caps = xai.getCapabilities('grok-4.3');
 * ```
 */
export function createXAI(config: XAIProviderConfig = {}): AIProvider {
  const apiKey = config.apiKey ?? process.env.XAI_API_KEY ?? "";

  // Create the callable function
  const providerFn = (modelId: string) => {
    return createXAIAdapter({
      apiKey,
      model: modelId,
      baseUrl: config.baseUrl,
    });
  };

  // Get capabilities helper
  const getCapabilities = (modelId: string): ProviderCapabilities => {
    const model = XAI_MODELS[modelId] ?? XAI_MODELS[DEFAULT_XAI_MODEL];

    return {
      supportsVision: model.vision,
      supportsTools: model.tools,
      supportsThinking: false,
      supportsStreaming: true,
      supportsPDF: false,
      supportsAudio: false,
      supportsVideo: false,
      maxTokens: model.maxTokens,
      supportedImageTypes: model.vision
        ? ["image/png", "image/jpeg", "image/gif", "image/webp"]
        : [],
      // xAI accepts OpenAI-compatible `response_format` on grok-2-1212+.
      supportsJsonMode: true,
      supportsSystemMessages: true,
    };
  };

  return createCallableProvider(providerFn, {
    name: "xai",
    supportedModels: Object.keys(XAI_MODELS),
    getCapabilities,
  });
}

// Alias for consistency
export const createXAIProvider = createXAI;
