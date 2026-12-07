/**
 * Google Provider
 *
 * Modern pattern: google('gemini-3.8-flash') returns a LanguageModel
 * Legacy pattern: createGoogle({ apiKey }) returns an AIProvider
 *
 * Features:
 * - Vision (images)
 * - Audio input
 * - Video input
 * - PDF documents
 * - Tools/Function calling
 * - Massive context windows (up to 2M tokens)
 */

// NEW: Modern pattern - google() function
export { google, createGoogle as createGoogleModel } from "./provider";
export type { GoogleProviderOptions } from "./provider";

import { createOpenAIAdapter } from "../../adapters/openai";
import {
  createCallableProvider,
  type AIProvider,
  type ProviderCapabilities,
  type GoogleProviderConfig,
} from "../types";

// Gemini OpenAI-compatible endpoint
const GEMINI_BASE_URL =
  "https://generativelanguage.googleapis.com/v1beta/openai/";

// ============================================
// Model Definitions
// ============================================

interface ModelCapabilities {
  vision: boolean;
  tools: boolean;
  audio: boolean;
  video: boolean;
  pdf: boolean;
  maxTokens: number;
  outputTokens: number;
}

/** Used when a model id is not in the table (new releases). */
export const DEFAULT_GOOGLE_MODEL = "gemini-3.8-flash";

/** 1M-token context, 65,536 output tokens; text, image, video, audio and PDF input (Google model pages, November 2026). */
const GEMINI_MULTIMODAL: ModelCapabilities = {
  vision: true,
  tools: true,
  audio: true,
  video: true,
  pdf: true,
  maxTokens: 1048576,
  outputTokens: 65536,
};

/**
 * Current Gemini API models (AI Studio models page, November 2026). Gemini 1.x, 2.0 and
 * the 2.5 / 3.x preview snapshots are shut down; gemini-2.5-flash and gemini-2.5-pro
 * are deprecated and route to gemini-3.5-flash-lite / gemini-3.8-flash from
 * 1 December 2026.
 */
const GOOGLE_MODELS: Record<string, ModelCapabilities> = {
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
// Provider Implementation
// ============================================

/**
 * Create a Google provider (callable, Vercel AI SDK style)
 *
 * @example
 * ```typescript
 * const google = createGoogle({ apiKey: '...' });
 *
 * // Callable - Vercel AI SDK style
 * const model = google('gemini-3.8-flash');
 *
 * // Also supports method call (backward compatible)
 * const model2 = google.languageModel('gemini-3.8-flash');
 *
 * // Check capabilities
 * const caps = google.getCapabilities('gemini-3.8-flash');
 * if (caps.supportsVideo) {
 *   // Show video upload button
 * }
 * ```
 */
export function createGoogle(config: GoogleProviderConfig = {}): AIProvider {
  const apiKey = config.apiKey ?? process.env.GOOGLE_API_KEY ?? "";

  // Create the callable function
  const providerFn = (modelId: string) => {
    return createOpenAIAdapter({
      apiKey,
      model: modelId,
      baseUrl: config.baseUrl || GEMINI_BASE_URL,
    });
  };

  // Get capabilities helper
  const getCapabilities = (modelId: string): ProviderCapabilities => {
    const model = GOOGLE_MODELS[modelId] ?? GOOGLE_MODELS[DEFAULT_GOOGLE_MODEL];

    return {
      supportsVision: model.vision,
      supportsTools: model.tools,
      supportsThinking: /^gemini-(3|4)/.test(modelId),
      supportsStreaming: true,
      supportsPDF: model.pdf,
      supportsAudio: model.audio,
      supportsVideo: model.video,
      maxTokens: model.maxTokens,
      supportedImageTypes: model.vision
        ? [
            "image/png",
            "image/jpeg",
            "image/gif",
            "image/webp",
            "image/heic",
            "image/heif",
          ]
        : [],
      supportedAudioTypes: model.audio
        ? [
            "audio/mp3",
            "audio/wav",
            "audio/aiff",
            "audio/aac",
            "audio/ogg",
            "audio/flac",
          ]
        : [],
      supportedVideoTypes: model.video
        ? [
            "video/mp4",
            "video/mpeg",
            "video/mov",
            "video/avi",
            "video/webm",
            "video/mkv",
          ]
        : [],
      supportsJsonMode: true,
      supportsSystemMessages: true,
    };
  };

  return createCallableProvider(providerFn, {
    name: "google",
    supportedModels: Object.keys(GOOGLE_MODELS),
    getCapabilities,
  });
}

// Alias for consistency
export const createGoogleProvider = createGoogle;
