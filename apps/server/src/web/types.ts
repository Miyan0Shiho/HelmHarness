export interface WebSearchItem {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly summary: string;
  readonly content: string;
  readonly rerankScore: number;
  readonly siteName: string | null;
  readonly siteIcon: string | null;
  readonly date: string | null;
  readonly authority: number;
}

export interface WebSearchResponse {
  readonly kind: 'search';
  readonly query: string;
  readonly oriQuestion: string | null;
  readonly requestedCount: number;
  readonly needContent: boolean;
  readonly requestUrl: string;
  readonly endpointOrigin: string;
  /** RFC 3339 timestamp captured after the API response arrived. */
  readonly retrievedAt: string;
  readonly results: readonly WebSearchItem[];
  /** Number of lower-ranked results omitted to keep structuredContent within the runtime limit. */
  readonly omittedResults: number;
  /** True when result text or lower-ranked results were shortened. */
  readonly truncated: boolean;
}

export interface WebFetchResponse {
  readonly kind: 'fetch';
  readonly targetUrl: string;
  readonly requestUrl: string;
  readonly endpointOrigin: string;
  /** RFC 3339 timestamp captured after the API response arrived. */
  readonly retrievedAt: string;
  readonly title: string;
  /** Page content as Markdown. The Fetch API does not expose target status/final URL. */
  readonly content: string;
  /** True when the formatted tool output was shortened. */
  readonly truncated: boolean;
}
