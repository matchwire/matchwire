import type { ConnectorDeps } from "./http";

/** What a code exchange yields, provider-normalized. */
export interface ConnectorTokenSet {
  accessToken: string;
  /** null for providers without refresh (Notion). */
  refreshToken: string | null;
  /** null for tokens that never expire (Notion). */
  accessTokenExpiresAt: Date | null;
  scope: string | null;
  /** Providers whose exchange already names the account (Notion's workspace) fill this. */
  accountLabel: string | null;
}

/** One picker hit: the provider's file/page id + its display name at pick time. */
export interface ConnectorSearchResult {
  ref: string;
  label: string;
}

/**
 * The provider module boundary the web tier drives uniformly. Content
 * fetching is deliberately NOT here — its result shape is provider-specific
 * and only the worker consumes it (`fetchGoogleDriveFileContent` /
 * `fetchNotionPageText`).
 */
export interface ImportConnectorModule {
  authorizeUrl(input: { clientId: string; redirectUri: string; state: string }): string;
  exchangeCode(
    input: { clientId: string; clientSecret: string; code: string; redirectUri: string },
    deps?: ConnectorDeps,
  ): Promise<ConnectorTokenSet>;
  /** The connection card's `account_label` — fetched (Drive) or read off the exchange (Notion). */
  resolveAccountLabel(tokens: ConnectorTokenSet, deps?: ConnectorDeps): Promise<string>;
  /** Absent for providers whose tokens never expire. */
  refreshAccessToken?(
    input: { clientId: string; clientSecret: string; refreshToken: string },
    deps?: ConnectorDeps,
  ): Promise<{ accessToken: string; accessTokenExpiresAt: Date | null }>;
  /** Absent for providers without a revoke API; always best-effort. */
  revokeToken?(input: { token: string }, deps?: ConnectorDeps): Promise<void>;
  search(
    input: { accessToken: string; query: string },
    deps?: ConnectorDeps,
  ): Promise<ConnectorSearchResult[]>;
}
