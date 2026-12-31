/**
 * The one HTTP core every provider module rides (ADR-0148). Its invariant is
 * PINNING, not filtering: a request can only be constructed against the
 * constant provider hosts below, redirects are never followed (`manual` — a
 * 3xx is refused as an API error), every request times out, and every read
 * body is byte-capped. The user-input SSRF guard (`assertFetchableUrl`) is
 * deliberately not used here — nothing on this path is user-supplied, and
 * pinning is stricter: an access token can never be sent to a derived host.
 */

const CONNECTOR_PINNED_HOSTS = [
  "accounts.google.com",
  "oauth2.googleapis.com",
  "www.googleapis.com",
  "api.notion.com",
] as const;

const CONNECTOR_FETCH_TIMEOUT_MS = 30_000;
/** Response byte cap — the import lane's `IMPORT_FETCH_MAX_BYTES` twin. */
export const CONNECTOR_FETCH_MAX_BYTES = 2 * 1024 * 1024;

/** The minimal fetch surface the connector paths need (tests inject a fake). */
export type ConnectorFetchFn = (
  url: string,
  init: {
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    redirect: "manual";
    signal: AbortSignal;
  },
) => Promise<{
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

export type ConnectorResponse = Awaited<ReturnType<ConnectorFetchFn>>;

export interface ConnectorDeps {
  fetchImpl?: ConnectorFetchFn;
}

/**
 * The provider did not give what was asked for; the CALLER maps this to its failure vocabulary.
 * `status` can still be 200: a body that is not JSON, or one without a usable id_token or calendar.
 */
export class ConnectorApiError extends Error {
  override name = "ConnectorApiError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(`connector API answered ${status}: ${message}`);
  }
}

/** The provider says the grant itself is dead (`invalid_grant`) — only reconnecting recovers. */
export class ConnectorAuthRevokedError extends Error {
  override name = "ConnectorAuthRevokedError";
  constructor() {
    super("connector authorization revoked upstream");
  }
}

/** A response body exceeded {@link CONNECTOR_FETCH_MAX_BYTES}. */
export class ConnectorContentTooLargeError extends Error {
  override name = "ConnectorContentTooLargeError";
  constructor() {
    super("connector response over the size cap");
  }
}

/**
 * Refuse any target off the pinned provider hosts BEFORE a request exists.
 * This throws a plain Error: hitting it is a programming error (URLs are
 * built from module constants), never a runtime condition to map.
 */
export function assertPinnedConnectorUrl(raw: string): URL {
  const url = new URL(raw);
  const pinned = (CONNECTOR_PINNED_HOSTS as readonly string[]).includes(url.hostname);
  if (url.protocol !== "https:" || !pinned) {
    throw new Error(`connector fetch must stay on a pinned provider host: ${url.href}`);
  }
  return url;
}

/** One pinned, timed-out, redirect-refusing request. Network errors bubble to the caller. */
export async function connectorRequest(
  url: string,
  init: { method: "GET" | "POST"; headers: Record<string, string>; body?: string },
  deps: ConnectorDeps = {},
): Promise<ConnectorResponse> {
  assertPinnedConnectorUrl(url);
  const fetchImpl = deps.fetchImpl ?? (fetch as unknown as ConnectorFetchFn);
  const response = await fetchImpl(url, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.timeout(CONNECTOR_FETCH_TIMEOUT_MS),
  });
  const isRedirect = response.status >= 300 && response.status < 400;
  if (isRedirect) {
    // A redirect off the pinned host would carry the bearer header with it.
    throw new ConnectorApiError(response.status, "redirects are refused on connector paths");
  }
  return response;
}

/**
 * Read a text body under the byte cap (declared content-length first, then
 * the measured quantity — a chunked body without content-length is bounded
 * by the request timeout, the import URL lane's posture).
 */
export async function readConnectorText(response: ConnectorResponse): Promise<string> {
  assertDeclaredLength(response);
  const body = await response.text();
  if (Buffer.byteLength(body, "utf8") > CONNECTOR_FETCH_MAX_BYTES) {
    throw new ConnectorContentTooLargeError();
  }
  return body;
}

/** Read a binary body under the byte cap. */
export async function readConnectorBytes(response: ConnectorResponse): Promise<Uint8Array> {
  assertDeclaredLength(response);
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength > CONNECTOR_FETCH_MAX_BYTES) throw new ConnectorContentTooLargeError();
  return new Uint8Array(buffer);
}

/** Read + parse a JSON body under the byte cap; a 2xx with unparseable JSON is an API error. */
export async function readConnectorJson(response: ConnectorResponse): Promise<unknown> {
  const body = await readConnectorText(response);
  try {
    return JSON.parse(body) as unknown;
  } catch {
    throw new ConnectorApiError(response.status, "response is not JSON");
  }
}

function assertDeclaredLength(response: ConnectorResponse): void {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > CONNECTOR_FETCH_MAX_BYTES) throw new ConnectorContentTooLargeError();
}
