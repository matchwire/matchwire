/**
 * How long one search waits on the embedding provider for its query vector,
 * in milliseconds. One limit covers the first request, the retries the SDK
 * makes and the pauses between them: the place that embeds the query hands
 * `AbortSignal.timeout(QUERY_EMBEDDING_TIMEOUT_MS)` to its embedder, and a
 * passed limit is an embedding failure like any other. It lives here because
 * the occupation search embeds a query too and this package cannot import
 * `@matchwire/rag`. The background embedding (re-index, re-embed, the nightly
 * tidy) has no limit: nobody waits on it, and one call carries many texts.
 */
export const QUERY_EMBEDDING_TIMEOUT_MS = 8_000;

/** What a caller may hand an embedder beside the texts. */
export interface EmbedTextsOptions {
  /** Ends the request to the provider when it fires; the embedder then rejects. */
  abortSignal?: AbortSignal;
}
