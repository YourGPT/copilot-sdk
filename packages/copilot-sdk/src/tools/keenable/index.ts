/**
 * Keenable Search Tool
 *
 * Tree-shakeable import for the Keenable web search provider.
 * Only imports Keenable code - no other providers bundled.
 *
 * Keenable works without an API key (public endpoint). Pass `apiKey` to
 * use the keyed endpoint. Requests are logged on the default data policy,
 * with or without a key: https://docs.keenable.ai/data-privacy
 *
 * @example
 * ```typescript
 * import { keenableSearch } from '@yourgpt/copilot-sdk/tools/keenable';
 *
 * const webSearch = keenableSearch({
 *   apiKey: process.env.KEENABLE_API_KEY, // optional
 * });
 *
 * const runtime = createRuntime({
 *   tools: [webSearch],
 * });
 * ```
 *
 * @see https://docs.keenable.ai/api-reference/search
 * @module @yourgpt/copilot-sdk/tools/keenable
 */

import type { ToolDefinition } from "../../core/types/tools";
import { failure } from "../../core/types/tools";
import {
  searchKeenable,
  keenableProvider,
} from "../../core/tools/webSearch/providers/keenable";
import {
  formatSearchResultsForAI,
  summarizeSearchResults,
} from "../../core/tools/webSearch";
import type { WebSearchResponse } from "../../core/tools/webSearch/types";

// Re-export provider for direct access
export { keenableProvider };

/**
 * Keenable search configuration
 */
export interface KeenableSearchConfig {
  /** Keenable API key (optional - without one the public endpoint is used) */
  apiKey?: string;
  /** Maximum number of results (default: 5) */
  maxResults?: number;
  /** Only include results from this one domain (a single entry) */
  includeDomains?: string[];
  /** Exclude results from these domains */
  excludeDomains?: string[];
  /** Request timeout in milliseconds */
  timeout?: number;
}

/**
 * Search parameters passed to the tool
 */
interface KeenableSearchParams {
  /** The search query */
  query: string;
  /** Maximum number of results (overrides config) */
  maxResults?: number;
}

/**
 * Create a Keenable web search tool
 *
 * @param config - Keenable configuration (API key optional)
 * @returns A configured tool definition ready to use
 *
 * @example
 * ```typescript
 * import { keenableSearch } from '@yourgpt/copilot-sdk/tools/keenable';
 *
 * // Keyless
 * const webSearch = keenableSearch({ maxResults: 5 });
 *
 * // With an API key
 * const keyed = keenableSearch({ apiKey: process.env.KEENABLE_API_KEY });
 * ```
 */
export function keenableSearch(
  config: KeenableSearchConfig = {},
): ToolDefinition<KeenableSearchParams> {
  return {
    name: "web_search",
    description: `Search the web using Keenable for current information. Use this when the user asks about:
- Recent events, news, or current affairs
- Real-time data (prices, weather, stocks, sports scores)
- Information that might have changed after your training cutoff
- Facts that need verification with current sources
- Research topics that require up-to-date information`,

    location: "server",

    title: (args) => `Searching for "${args.query}"`,
    executingTitle: (args) => `Searching the web for "${args.query}"...`,
    completedTitle: (args) => `Found results for "${args.query}"`,

    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "The search query to find relevant information",
        },
        maxResults: {
          type: "number",
          description:
            "Maximum number of results to return (default: 5, max: 10)",
          minimum: 1,
          maximum: 10,
        },
      },
      required: ["query"],
    },

    needsApproval: false,
    aiResponseMode: "full",

    handler: async (params) => {
      try {
        const response: WebSearchResponse = await searchKeenable(
          {
            query: params.query,
            maxResults: params.maxResults ?? config.maxResults ?? 5,
          },
          {
            provider: "keenable",
            apiKey: config.apiKey,
            includeDomains: config.includeDomains,
            excludeDomains: config.excludeDomains,
            timeout: config.timeout,
          },
        );

        const aiContext = formatSearchResultsForAI(response);

        return {
          success: true,
          message: summarizeSearchResults(response),
          data: response,
          _aiContext: aiContext,
        };
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : "Web search failed";
        return failure(errorMessage);
      }
    },
  };
}
