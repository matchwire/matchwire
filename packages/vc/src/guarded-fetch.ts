import dns from "node:dns";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import { assertFetchableUrl, UrlGuardError } from "./url-guard";

/**
 * A GET or POST that also checks what the name resolves to. The name is resolved
 * once, every address it resolved to goes through the same rules as the
 * written form of a target ({@link assertFetchableUrl}), and the connection
 * is opened to a checked address itself — the name is used only as the TLS
 * server name, for the certificate and in `Host`. One refused address refuses
 * the whole request, before any connection.
 *
 * Redirects are returned, never followed: the caller walks them and calls
 * this once per hop, so each hop's name is resolved and checked the same way.
 * One connection per request, never reused. A POST's body is a string sent
 * with its `Content-Length`, and it leaves only once a connection is
 * established, so moving on to the next address never sends it twice. The
 * answer's body is handed back as the peer sent it, so an encoded one is a
 * failure rather than something to decode — unless the caller asked for the
 * status only: then the connection closes once the status and headers
 * arrive and no body is handed back, so its encoding does not matter. No
 * timeout of its own: the caller's `signal` bounds the lookup, the
 * connection and the body.
 *
 * In a process that sends https through an environment proxy this fetch
 * refuses without resolving or connecting: behind a proxy the address is the
 * proxy's to choose, and connecting around it would leave the route the
 * deployment chose.
 */

export interface ResolvedAddress {
  address: string;
  family: number;
}

/** Every address of a name. */
export type ResolveAddresses = (hostname: string) => Promise<readonly ResolvedAddress[]>;

export interface GuardedFetchOptions {
  /** Every address of a name. Default: the platform resolver, the one `fetch` uses. */
  lookup?: ResolveAddresses;
  /** Trust anchors for the handshake, in place of the platform's. */
  ca?: string | Buffer;
}

interface GuardedFetchInitBase {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Close at the status and headers and hand back a body-less answer. */
  statusOnly?: boolean;
}

/** A GET carries no body; a POST may carry a string one. */
export type GuardedFetchInit =
  | (GuardedFetchInitBase & { method?: "GET"; body?: never })
  | (GuardedFetchInitBase & { method: "POST"; body?: string });

export type GuardedFetch = (url: string, init?: GuardedFetchInit) => Promise<Response>;

/** A refusal or failure that is not an address-rule refusal (those are {@link UrlGuardError}). */
export class GuardedFetchError extends Error {
  override name = "GuardedFetchError";
  readonly reason: "env_proxy" | "no_usable_address" | "encoded_body" | "no_response";
  constructor(reason: GuardedFetchError["reason"]) {
    super(`guarded fetch failed (${reason})`);
    this.reason = reason;
  }
}

/** Marks an attempt that never had a connection, so the next address may be tried. */
class NotConnected extends Error {}

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

function platformLookup(hostname: string): Promise<readonly ResolvedAddress[]> {
  return new Promise((resolve, reject) => {
    dns.lookup(hostname, { all: true }, (error, addresses) => {
      if (error) reject(error);
      else resolve(addresses);
    });
  });
}

/**
 * Whether Node routes this process's https through `HTTPS_PROXY`
 * (`NODE_USE_ENV_PROXY`, `--use-env-proxy`). Node records that on its global
 * agent as the `proxyEnv` option, which is read first. Where the option is
 * absent only the variable is read, and that narrower reading does not see
 * the flag — so the test pins the option's presence on the Node line this
 * repository runs, and a Node release that drops it goes red there.
 */
export function isEnvProxyInEffect(): boolean {
  const read = (https.globalAgent.options as { proxyEnv?: Record<string, string | undefined> })
    .proxyEnv;
  const env = read ?? (process.env.NODE_USE_ENV_PROXY === "1" ? process.env : undefined);
  return env !== undefined && Boolean(env.https_proxy || env.HTTPS_PROXY);
}

function assertFetchableAddress(entry: ResolvedAddress, raw: string): void {
  const family = net.isIP(entry.address);
  if (family === 0 || family !== entry.family) throw new GuardedFetchError("no_usable_address");
  try {
    assertFetchableUrl(family === 6 ? `https://[${entry.address}]/` : `https://${entry.address}/`);
  } catch {
    throw new UrlGuardError("private_address", raw);
  }
}

/**
 * Resolves the name of a target that already passed {@link assertFetchableUrl}
 * once and returns every address it resolved to, each put through the same
 * rules as the written form. One refused address refuses the whole answer;
 * an empty answer is a failure. The caller connects to one of these addresses
 * itself and resolves nothing again. `raw` is the target as the caller was
 * given it, carried on a refusal.
 */
export async function resolveFetchableAddresses(
  url: URL,
  raw: string,
  options: { lookup?: ResolveAddresses; signal?: AbortSignal } = {},
): Promise<readonly ResolvedAddress[]> {
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = await untilAborted(
    (options.lookup ?? platformLookup)(hostname),
    options.signal,
  );
  if (addresses.length === 0) throw new GuardedFetchError("no_usable_address");
  for (const entry of addresses) assertFetchableAddress(entry, raw);
  return addresses;
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return work;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function toResponse(
  incoming: import("node:http").IncomingMessage,
  statusOnly: boolean | undefined,
): Response {
  const status = incoming.statusCode ?? 0;
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of Array.isArray(value) ? value : [value ?? ""]) headers.append(name, item);
  }
  if (statusOnly === true) {
    incoming.destroy();
    return new Response(null, { status, headers });
  }
  const encoding = String(incoming.headers["content-encoding"] ?? "identity");
  if (encoding.trim().toLowerCase() !== "identity") throw new GuardedFetchError("encoded_body");
  if (NULL_BODY_STATUSES.has(status)) {
    incoming.destroy();
    return new Response(null, { status, headers });
  }
  return new Response(Readable.toWeb(incoming) as ReadableStream<Uint8Array>, { status, headers });
}

function requestOnce(
  url: URL,
  entry: ResolvedAddress,
  init: GuardedFetchInit,
  ca: string | Buffer | undefined,
  attemptCapMs: number | undefined,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    let connected = false;
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const length =
      init.body === undefined
        ? undefined
        : { "content-length": String(Buffer.byteLength(init.body)) };
    const request = https.request(
      {
        agent: false,
        host: entry.address,
        port: url.port === "" ? 443 : Number(url.port),
        path: `${url.pathname}${url.search}`,
        method: init.method ?? "GET",
        servername: net.isIP(hostname) === 0 ? hostname : undefined,
        // Set last, so they replace a caller's `Host` and `Content-Length` in any spelling.
        headers: { ...init.headers, ...length, host: url.host },
        signal: init.signal,
        ca,
      },
      (incoming) => {
        try {
          resolve(toResponse(incoming, init.statusOnly));
        } catch (error) {
          incoming.destroy();
          reject(error);
        }
      },
    );
    const cap =
      attemptCapMs === undefined
        ? undefined
        : setTimeout(() => request.destroy(new NotConnected()), attemptCapMs);
    request.once("socket", (socket) => {
      socket.once("connect", () => {
        connected = true;
        clearTimeout(cap);
      });
    });
    request.on("error", (error) => {
      clearTimeout(cap);
      const neverConnected = !connected && init.signal?.aborted !== true;
      reject(neverConnected ? new NotConnected("not connected", { cause: error }) : error);
    });
    // A request that ends without a response or an error (an upgrade, say) still settles.
    request.once("close", () => {
      clearTimeout(cap);
      reject(new GuardedFetchError("no_response"));
    });
    request.end(init.body);
  });
}

export function createGuardedFetch(options: GuardedFetchOptions = {}): GuardedFetch {
  const lookup = options.lookup ?? platformLookup;
  return async function guardedFetch(raw, init = {}) {
    const url = assertFetchableUrl(raw);
    if (isEnvProxyInEffect()) throw new GuardedFetchError("env_proxy");
    init.signal?.throwIfAborted();
    const addresses = await resolveFetchableAddresses(url, raw, { lookup, signal: init.signal });
    let failure: unknown;
    for (const [index, entry] of addresses.entries()) {
      const isLast = index === addresses.length - 1;
      const cap = isLast ? undefined : net.getDefaultAutoSelectFamilyAttemptTimeout();
      try {
        return await requestOnce(url, entry, init, options.ca, cap);
      } catch (error) {
        if (!(error instanceof NotConnected)) throw error;
        failure = error.cause ?? error;
      }
    }
    throw failure;
  };
}

/** The guarded fetch on the platform resolver and the platform's trust anchors. */
export const guardedFetch: GuardedFetch = createGuardedFetch();
