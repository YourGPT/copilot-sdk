/**
 * Anthropic Provider
 *
 * Modern pattern: anthropic('claude-3-5-sonnet') returns a LanguageModel
 * Legacy pattern: createAnthropic({ apiKey }) returns an AIProvider
 */

// NEW: Modern pattern - anthropic() function
export { anthropic, createAnthropic as createAnthropicModel } from "./provider";
export type { AnthropicProviderOptions } from "./provider";

import { createAnthropicAdapter } from "../../adapters/anthropic";
import { anthropicModelRules } from "../../core/anthropic-parameters";
import {
  createCallableProvider,
  type AIProvider,
  type ProviderCapabilities,
  type AnthropicProviderConfig,
} from "../types";

// ============================================
// Model Definitions
// ============================================

interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  thinking: boolean;
  maxTokens: number;
}

/** Used when a model id is not in the table (new releases). */
export const DEFAULT_ANTHROPIC_MODEL = "claude-opus-5-5";

const CLAUDE_1M: ModelCapabilities = {
  vision: true,
  tools: true,
  thinking: true,
  maxTokens: 1000000,
};
const CLAUDE_200K: ModelCapabilities = { ...CLAUDE_1M, maxTokens: 200000 };

/**
 * Current Claude models (claude.com models overview, November 2026). `maxTokens` is the
 * context window; every model here supports a 128K output (64K on the 200K models).
 * Claude 3.x, Claude Sonnet 4 and Claude Opus 4 / 4.1 are retired on the Claude API.
 */
const ANTHROPIC_MODELS: Record<string, ModelCapabilities> = {
  // Current generation
  "claude-fable-5-2": CLAUDE_1M,
  "claude-opus-5-5": CLAUDE_1M,
  "claude-sonnet-5-5": CLAUDE_1M,
  "claude-haiku-5-5": CLAUDE_1M,

  // Still served
  "claude-fable-5-1": CLAUDE_1M,
  "claude-fable-5": CLAUDE_1M,
  "claude-opus-5": CLAUDE_1M,
  "claude-sonnet-5": CLAUDE_1M,
  "claude-opus-4-8": CLAUDE_1M,
  "claude-opus-4-7": CLAUDE_1M,
  "claude-opus-4-6": CLAUDE_1M,
  "claude-sonnet-4-6": CLAUDE_1M,
  "claude-opus-4-5": CLAUDE_200K,
  "claude-sonnet-4-5": CLAUDE_200K,
  "claude-haiku-4-5": CLAUDE_200K,
};

// ============================================
// Provider Implementation
// ============================================

/**
 * Create an Anthropic provider (callable, Vercel AI SDK style)
 *
 * @example
 * ```typescript
 * const anthropic = createAnthropic({
 *   apiKey: '...',
 *   thinkingBudget: 10000, // Enable extended thinking
 * });
 *
 * // Callable - Vercel AI SDK style
 * const model = anthropic('claude-sonnet-5-5');
 *
 * // Also supports method call (backward compatible)
 * const model2 = anthropic.languageModel('claude-sonnet-5-5');
 *
 * // Check capabilities
 * const caps = anthropic.getCapabilities('claude-sonnet-5-5');
 * ```
 */
export function createAnthropic(
  config: AnthropicProviderConfig = {},
): AIProvider {
  const apiKey = config.apiKey ?? process.env.ANTHROPIC_API_KEY ?? "";

  // Create the callable function
  const providerFn = (modelId: string) => {
    return createAnthropicAdapter({
      apiKey,
      model: modelId,
      baseUrl: config.baseUrl,
      timeout: config.timeout,
      headers: config.headers,
      cacheControl: config.cacheControl,
      thinking:
        config.thinking ??
        (config.thinkingBudget
          ? { type: "enabled", budgetTokens: config.thinkingBudget }
          : undefined),
      effort: config.effort,
    });
  };

  // Get capabilities helper
  const getCapabilities = (modelId: string): ProviderCapabilities => {
    const model =
      ANTHROPIC_MODELS[modelId] ?? ANTHROPIC_MODELS[DEFAULT_ANTHROPIC_MODEL];

    return {
      supportsVision: model.vision,
      supportsTools: model.tools,
      supportsThinking: anthropicModelRules(modelId).thinking,
      supportsStreaming: true,
      supportsPDF: true,
      supportsAudio: false,
      supportsVideo: false,
      maxTokens: model.maxTokens,
      supportedImageTypes: [
        "image/png",
        "image/jpeg",
        "image/gif",
        "image/webp",
      ],
      supportsJsonMode: anthropicModelRules(modelId).structured,
      supportsSystemMessages: true,
    };
  };

  return createCallableProvider(providerFn, {
    name: "anthropic",
    supportedModels: Object.keys(ANTHROPIC_MODELS),
    getCapabilities,
  });
}

// Alias for consistency
export const createAnthropicProvider = createAnthropic;
