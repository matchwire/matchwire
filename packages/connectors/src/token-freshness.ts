import { type ConnectorProvider, getConnectorCredentials } from "./env";
import { refreshGoogleCalendarAccessToken } from "./google-calendar";
import { GOOGLE_DRIVE_SCOPE, refreshGoogleDriveAccessToken } from "./google-drive";
import { ConnectorApiError, ConnectorAuthRevokedError, type ConnectorDeps } from "./http";

/** A provider answered 401/403 to a bearer request — the retry/invalidate policies key off this. */
export function isConnectorAuthError(error: unknown): error is ConnectorApiError {
  return error instanceof ConnectorApiError && (error.status === 401 || error.status === 403);
}

/**
 * Shared token-freshness core for every connector consumer: serve the stored
 * access token while it is comfortably alive, refresh through the provider
 * when it is not, and translate a dead grant into the caller's invalid mark.
 * Persistence is injected — this package stays database-free; callers wire the
 * hooks to the connection row's choke verbs through {@link connectorTokenStore}.
 * Their FOR UPDATE puts the writes in sequence, but two calls can still refresh
 * at the same time.
 */

/** Refresh a token that dies within this window instead of racing its expiry. */
const CONNECTOR_TOKEN_EXPIRY_SKEW_MS = 60_000;

/**
 * The data scopes a connection must have been GRANTED to be usable, per
 * provider. Google's consent screen lets the user untick individual
 * scopes and still complete the code exchange, so the granted set can be
 * narrower than the requested one; `openid email` are identity companions
 * (`decodeIdTokenIdentity` already requires them), not data scopes. Notion
 * has no scope concept.
 */
export const REQUIRED_CONNECTOR_SCOPES = {
  google_drive: [GOOGLE_DRIVE_SCOPE],
  google_calendar: ["https://www.googleapis.com/auth/calendar.freebusy"],
  notion: [],
} as const satisfies Record<ConnectorProvider, readonly string[]>;

/**
 * Whether a stored space-joined `scope` string covers the provider's required
 * set. `null` (the provider returned no scope) passes — the test is for a
 * SHRUNK grant, never for missing evidence; the empty string is an empty set.
 */
export function connectorScopeSatisfied(
  provider: ConnectorProvider,
  scope: string | null,
): boolean {
  const required = REQUIRED_CONNECTOR_SCOPES[provider];
  if (required.length === 0 || scope === null) return true;
  const granted = new Set(scope.split(/\s+/).filter((entry) => entry !== ""));
  return required.every((entry) => granted.has(entry));
}

/** The token slice of one connection row (either axis — org import or person calendar). */
export interface ConnectorTokenRow {
  provider: ConnectorProvider;
  accessToken: string;
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
  /** The granted scope string saved at connect time; a shrunk grant is invalid without a provider call. */
  scope: string | null;
}

/**
 * The one authorization a row held when a caller judged it: the refresh
 * token when there is one, the access token when there is none. A reconnect
 * replaces the row in place with a new authorization, so a write names the
 * grant it is about and lands only while the row still holds it.
 */
export interface ConnectorGrant {
  accessToken: string;
  refreshToken: string | null;
}

export interface ConnectorTokenStore {
  /**
   * Persist tokens refreshed from `grant`. Answers with the access token the
   * row holds afterwards — the written one, or, when a reconnect replaced
   * the grant and nothing was written, the new connection's — or null when
   * the row is gone. Within one grant the last write wins.
   */
  persistTokens(
    grant: ConnectorGrant,
    tokens: { accessToken: string; accessTokenExpiresAt: Date | null },
  ): Promise<string | null>;
  /**
   * Record that `grant` is dead — reconnecting is the only recovery. Null
   * once marked (or the row is gone); when a reconnect replaced the grant
   * nothing is marked and the answer is the access token the row holds now.
   */
  markInvalid(grant: ConnectorGrant): Promise<string | null>;
}

/** What a grant-bound row write did; `landed: false` = the row holds another grant, nothing written. */
export interface ConnectorGrantWrite {
  landed: boolean;
  row: { id: string; accessToken: string };
}

/**
 * The store over one connection row's two grant-bound choke verbs. A write
 * that did not land is logged by row id and that fact alone — never a token.
 */
export function connectorTokenStore(writes: {
  persist(
    grant: ConnectorGrant,
    tokens: { accessToken: string; accessTokenExpiresAt: Date | null },
  ): Promise<ConnectorGrantWrite | null>;
  mark(grant: ConnectorGrant): Promise<ConnectorGrantWrite | null>;
}): ConnectorTokenStore {
  const replaced = (write: ConnectorGrantWrite): string => {
    console.info(
      `connector-token: write skipped, the connection was replaced (connection ${write.row.id})`,
    );
    return write.row.accessToken;
  };
  return {
    persistTokens: async (grant, tokens) => {
      const write = await writes.persist(grant, tokens);
      if (write === null) return null;
      return write.landed ? write.row.accessToken : replaced(write);
    },
    markInvalid: async (grant) => {
      const write = await writes.mark(grant);
      return write === null || write.landed ? null : replaced(write);
    },
  };
}

const REFRESHERS: Partial<Record<ConnectorProvider, typeof refreshGoogleDriveAccessToken>> = {
  google_drive: refreshGoogleDriveAccessToken,
  google_calendar: refreshGoogleCalendarAccessToken,
};

/**
 * A usable access token, or null when the grant is dead or the row is gone
 * (each caller has its own word for that). Transient refresh failures (network, 5xx)
 * bubble for the caller's retry discipline. Providers without refresh
 * (Notion) always serve the stored token — theirs never expire.
 *
 * `options.force` is the retry after a 401 or 403: the stored token was just
 * REFUSED upstream, so serve a freshly refreshed one — or null when this
 * row has no refresh path (the caller marks the connection invalid after a 401 only).
 *
 * A row whose granted `scope` lacks the provider's required data scope is
 * dead on arrival: the provider would answer 403, which the connector treats as a
 * per-resource refusal and never marks — so the mark happens HERE, before
 * any expiry check or network call.
 *
 * Every store write names the grant this row held. When a reconnect replaced
 * it meanwhile, nothing is written, the token the old grant minted is
 * dropped, and the call goes on with the token the row holds now — what a
 * call started after the reconnect would have served.
 */
export async function freshConnectorAccessToken(
  row: ConnectorTokenRow,
  store: ConnectorTokenStore,
  deps: ConnectorDeps = {},
  options: { force?: boolean } = {},
): Promise<string | null> {
  const grant: ConnectorGrant = { accessToken: row.accessToken, refreshToken: row.refreshToken };
  if (!connectorScopeSatisfied(row.provider, row.scope)) return await store.markInvalid(grant);
  const expiresAt = row.accessTokenExpiresAt;
  const alive =
    expiresAt === null || expiresAt.getTime() - Date.now() > CONNECTOR_TOKEN_EXPIRY_SKEW_MS;
  if (alive && options.force !== true) return row.accessToken;
  const refresh = REFRESHERS[row.provider];
  if (refresh === undefined || row.refreshToken === null) {
    // No refresh path: routinely serve the stored token and let the API
    // answer honestly; a FORCED caller already saw the refusal — null.
    return options.force === true ? null : row.accessToken;
  }
  const credentials = getConnectorCredentials(row.provider);
  let rotated: { accessToken: string; accessTokenExpiresAt: Date | null };
  try {
    rotated = await refresh(
      {
        clientId: credentials.clientId,
        clientSecret: credentials.clientSecret,
        refreshToken: row.refreshToken,
      },
      deps,
    );
  } catch (error) {
    if (error instanceof ConnectorAuthRevokedError) return await store.markInvalid(grant);
    throw error;
  }
  return await store.persistTokens(grant, rotated);
}
