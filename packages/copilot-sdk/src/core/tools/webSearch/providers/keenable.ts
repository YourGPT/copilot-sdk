/**
 * Keenable Search Provider
 *
 * Keenable is a web search API. It works without an API key (public
 * endpoint) or with one (`X-API-Key`). Opt-in: nothing uses it unless you
 * pass `provider: "keenable"`.
 *
 * Note: requests are logged on the default data policy, with or without a
 * key. See https://docs.keenable.ai/data-privacy
 *
 * @see https://docs.keenable.ai/api-reference/search
 */

import type {
  WebSearchConfig,
  WebSearchParams,
  WebSearchResponse,
  KeenableApiResponse,
  WebSearchProviderInterface,
} from "../types";

const KEENABLE_SEARCH_URL = "https://api.keenable.ai/v1/search";
const KEENABLE_PUBLIC_SEARCH_URL = "https://api.keenable.ai/v1/search/public";

/**
 * Keenable needs no key: without one the public endpoint is used.
 */
export function validateKeenableConfig(_config: WebSearchConfig): void {
  // apiKey is optional
}

/**
 * Search using the Keenable API
 */
export async function searchKeenable(
  params: WebSearchParams,
  config: WebSearchConfig,
): Promise<WebSearchResponse> {
  validateKeenableConfig(config);

  const startTime = Date.now();

  // The API accepts 1-50 results
  const maxResults = Math.min(
    Math.max(params.maxResults ?? config.maxResults ?? 5, 1),
    50,
  );

  const requestBody: Record<string, unknown> = {
    query: params.query,
    max_results: maxResults,
  };

  // Keenable takes one `site` value; extra include domains are not sent
  if (config.includeDomains?.length === 1) {
    requestBody.site = config.includeDomains[0];
  }
  if (config.excludeDomains?.length) {
    requestBody.exclude_domains = config.excludeDomains;
  }

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-Keenable-Title": "yourgpt-copilot-sdk",
  };
  if (config.apiKey) {
    headers["X-API-Key"] = config.apiKey;
  }

  const response = await fetch(
    config.apiKey ? KEENABLE_SEARCH_URL : KEENABLE_PUBLIC_SEARCH_URL,
    {
      method: "POST",
      headers,
      body: JSON.stringify(requestBody),
      signal: config.timeout ? AbortSignal.timeout(config.timeout) : undefined,
    },
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => "Unknown error");
    throw new Error(`Keenable API error (${response.status}): ${errorText}`);
  }

  const data: KeenableApiResponse = await response.json();
  const searchTime = Date.now() - startTime;

  return {
    query: params.query,
    results: (data.results ?? []).map((result) => ({
      title: result.title,
      url: result.url,
      content: result.snippet?.slice(0, 500) ?? "",
      publishedDate: result.published_at,
      domain: extractDomain(result.url),
    })),
    provider: "keenable",
    totalResults: data.results?.length ?? 0,
    searchTime,
  };
}

/**
 * Extract domain from URL
 */
function extractDomain(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/**
 * Keenable provider implementation
 */
export const keenableProvider: WebSearchProviderInterface = {
  search: searchKeenable,
  validateConfig: validateKeenableConfig,
};
