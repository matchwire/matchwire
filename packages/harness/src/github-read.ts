// Bounded gh response envelopes; only sanitized HTTP facts cross the failure boundary.
import { spawnSync } from "node:child_process";
import { HTTPParser } from "http-parser-js";

// Time fields are UTC epoch milliseconds; an unknown bound never authorizes retry.
// `target` is the read that failed (the caller's path without its query) and
// `shape` is how: the service `answered` a status, was `silent` (no response
// arrived), or sent something `unreadable`. `reason` is one of this package's
// own fixed words; no response body, header value or stderr reaches any field.
export type ReadFailure = {
  kind: "primary" | "secondary" | "quota" | "http" | "unreadable" | "storage";
  host: string;
  status: number | null;
  observedAt: number;
  remaining: number | null;
  resetAt: number | null;
  retryAt: number | null;
  retryAfter: number | null;
  target: string;
  shape: "answered" | "silent" | "unreadable";
  reason: string | null;
};
export const STORAGE_TARGET = "artifact storage";
export const readTarget = (path: string) => path.split(/[?#]/)[0] || "(no path)";
// The one definition of an exhausted quota: the primary limit, a secondary
// limit, or a 429 that names neither. `retryAt` is when it may be read again,
// or null when the answer did not say.
export const quotaExhausted = (failure: ReadFailure | null | undefined): boolean =>
  failure?.kind === "primary" || failure?.kind === "secondary" || failure?.kind === "quota";
export class GitHubReadError extends Error {
  readonly failure: ReadFailure;
  constructor(failure: ReadFailure) {
    const quota = quotaExhausted(failure);
    const storage = failure.kind === "storage";
    const subject = storage ? STORAGE_TARGET : "GitHub";
    const target = storage ? "" : ` for ${failure.target}`;
    const reason = failure.reason === null ? "" : ` (${failure.reason})`;
    super(
      quota
        ? `GitHub quota exhausted; ${failure.retryAt === null ? "retry timing unknown" : `retry no earlier than ${new Date(failure.retryAt).toISOString()}`}`
        : failure.shape === "answered"
          ? `${subject} answered ${failure.status}${target}`
          : failure.shape === "silent"
            ? `${subject} gave no response${target}${reason}`
            : `${subject} response unreadable${target}${reason}`,
    );
    this.name = "GitHubReadError";
    this.failure = failure;
  }
}
// The one definition of a failure worth reading again later: GitHub answered a
// server error, or did not answer at all. Quota has its own definition above
// and its own waits (ADR-0007 for the merge tools, ADR-0087 for a watcher), a
// 4xx is an answer about the request, an unreadable response is not known to
// pass, and artifact storage keeps its single in-place retry.
export const transient = (failure: ReadFailure | null | undefined): boolean =>
  failure?.kind === "http"
    ? [500, 502, 503, 504].includes(failure.status ?? 0)
    : failure?.kind === "unreadable" && failure.shape === "silent";
const integer = (s: string | undefined) =>
  s !== undefined && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null;
export function responseFailure(
  status: number | null,
  headers: string[],
  body: Buffer,
  host: string,
  observedAt = Date.now(),
  storage = false,
  target: string = storage ? STORAGE_TARGET : host,
): ReadFailure {
  const values = (name: string) =>
    headers.filter((_, i) => i % 2 === 1 && headers[i - 1]?.toLowerCase() === name);
  const one = (name: string) => {
    const v = values(name);
    return v.length > 0 && new Set(v).size === 1 ? v[0] : undefined;
  };
  const remaining = integer(one("x-ratelimit-remaining"));
  const reset = integer(one("x-ratelimit-reset"));
  const resetAt =
    reset !== null &&
    Number.isSafeInteger(reset * 1000) &&
    reset * 1000 > observedAt &&
    reset * 1000 <= 8.64e15
      ? reset * 1000
      : null;
  const retry = one("retry-after");
  const seconds = integer(retry);
  const date = retry === undefined ? NaN : Date.parse(retry);
  const bound =
    seconds !== null
      ? observedAt + seconds * 1000
      : Number.isFinite(date) && new Date(date).toUTCString() === retry
        ? date
        : NaN;
  const retryAfter =
    Number.isSafeInteger(bound) && bound > observedAt && bound <= 8.64e15 ? bound : null;
  let secondary = false;
  let graphqlPrimary = false;
  try {
    const json = JSON.parse(body.toString());
    const errors =
      [200, 403, 429].includes(status ?? 0) && Array.isArray(json?.errors) ? json.errors : [];
    graphqlPrimary = errors.some(
      (e: { type?: unknown; message?: unknown }) =>
        e?.type === "RATE_LIMITED" ||
        (remaining === 0 &&
          typeof e?.message === "string" &&
          e.message.startsWith("API rate limit exceeded")),
    );
    secondary =
      errors.some(
        (e: { message?: unknown }) =>
          typeof e?.message === "string" &&
          e.message.startsWith("You have exceeded a secondary rate limit."),
      ) ||
      (status !== 200 &&
        typeof json?.message === "string" &&
        json.message.startsWith("You have exceeded a secondary rate limit."));
  } catch {
    /* A malformed body cannot prove secondary quota. */
  }
  const kind = storage
    ? "storage"
    : graphqlPrimary || ((status === 403 || status === 429) && remaining === 0)
      ? "primary"
      : [200, 403, 429].includes(status ?? 0) && secondary
        ? "secondary"
        : status === 429
          ? "quota"
          : status === null
            ? "unreadable"
            : "http";
  const needsReset = kind === "primary" || (kind === "secondary" && remaining === 0);
  const invalid =
    (values("retry-after").length > 0 && retryAfter === null) || (needsReset && resetAt === null);
  const retryAt = invalid
    ? null
    : Math.max(retryAfter ?? 0, needsReset ? (resetAt ?? 0) : 0) || null;
  // A 2xx that still failed (GraphQL errors) is an answer nobody can use.
  const usable = status !== null && (kind !== "http" || status < 200 || status >= 300);
  return {
    kind,
    host,
    status,
    observedAt,
    remaining,
    resetAt,
    retryAt,
    retryAfter,
    target,
    shape: usable ? "answered" : "unreadable",
    reason: usable || status === null ? null : "errors in the answer",
  };
}
// A failure with no status to report. Target and reason are required: a throw
// that does not name its read does not compile. `silent` marks the failures
// where no response arrived at all.
export function unreadable(
  target: string,
  reason: string,
  { host = "github.com", storage = false, silent = false } = {},
) {
  return new GitHubReadError({
    ...responseFailure(null, [], Buffer.alloc(0), host, Date.now(), storage, target),
    shape: silent ? "silent" : "unreadable",
    reason,
  });
}

// gh writes an LF status line, CRLF headers and an already decoded body.
// Feed only headers to the HTTP parser: Transfer-Encoding no longer frames the body.
export function decodeEnvelope(bytes: Buffer, target = "envelope", host = "github.com") {
  const boundary = bytes.indexOf("\r\n\r\n");
  if (boundary < 0 || boundary > 80 * 1024) throw unreadable(target, "header boundary", { host });
  const parser = new HTTPParser(HTTPParser.RESPONSE);
  let status = 0;
  let headers: string[] = [];
  parser[HTTPParser.kOnHeadersComplete] = (info) => {
    status = info.statusCode;
    headers = info.headers;
    return 1;
  };
  const result = parser.execute(bytes.subarray(0, boundary + 4));
  if (result instanceof Error || !status || parser.finish() instanceof Error)
    throw unreadable(target, "status line", { host });
  return { status, headers, body: bytes.subarray(boundary + 4) };
}
// One process's answers to its own GETs, so that the next identical question is
// asked conditionally (docs/decisions/0087). GitHub is still asked every time:
// the remembered body is returned only for a 304 to the validator it was stored
// under, and a 304 does not draw on the primary quota. It lives in memory only,
// is never shared between processes, and holds no token: one process reads
// under one, and a caller that reads under two keeps one memory per token.
export type ReadMemory = {
  recall: (key: string) => { etag: string; body: Buffer } | undefined;
  keep: (key: string, etag: string, body: Buffer) => void;
  forget: (key: string) => void;
};
/** Entries and bytes one memory holds before the oldest answers are dropped. */
export const MEMORY_ENTRIES = 512;
export const MEMORY_BYTES = 128 * 1024 * 1024;
// A validator as GitHub writes it, weak or strong; anything else is not remembered.
const VALIDATOR = /^(?:W\/)?"[\x21\x23-\x7e]{1,200}"$/;
const opaque = (etag: string) => etag.replace(/^W\//, "");
export function readMemory({
  maxEntries = MEMORY_ENTRIES,
  maxBytes = MEMORY_BYTES,
} = {}): ReadMemory {
  // Insertion order is age: a stored or confirmed answer moves to the end.
  const entries = new Map<string, { etag: string; body: Buffer }>();
  let bytes = 0;
  const forget = (key: string) => {
    const entry = entries.get(key);
    if (entry) bytes -= entry.body.length;
    entries.delete(key);
  };
  return {
    recall: (key) => entries.get(key),
    forget,
    keep: (key, etag, body) => {
      forget(key);
      if (body.length > maxBytes) return;
      entries.set(key, { etag, body });
      bytes += body.length;
      for (const oldest of entries.keys()) {
        if (entries.size <= maxEntries && bytes <= maxBytes) break;
        forget(oldest);
      }
    },
  };
}
export function githubRead(
  path: string,
  accept = "application/vnd.github+json",
  env: NodeJS.ProcessEnv = process.env,
  maxBuffer = 64 * 1024 * 1024,
  fields: Record<string, string> = {},
  // Conditional reads need a cached validator from the caller.
  memory?: ReadMemory,
): Buffer {
  const target = readTarget(path);
  const host = env.GH_HOST || "github.com";
  if (!/^[a-zA-Z0-9.-]+$/.test(host)) throw unreadable(target, "invalid GH_HOST");
  // A read with fields is a POST (GraphQL): it has no validator to send.
  const remembering =
    memory !== undefined && path !== "graphql" && Object.keys(fields).length === 0
      ? memory
      : undefined;
  const key = `${host}\n${accept}\n${path}`;
  const remembered = remembering?.recall(key);
  const result = spawnSync(
    "gh",
    [
      "api",
      path,
      "-H",
      `Accept: ${accept}`,
      ...(remembered === undefined ? [] : ["-H", `If-None-Match: ${remembered.etag}`]),
      "--include",
      ...Object.entries(fields).flatMap(([key, value]) => ["-f", `${key}=${value}`]),
    ],
    {
      timeout: 30000,
      maxBuffer,
      env: { ...env, GH_DEBUG: "" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ETIMEDOUT") throw unreadable(target, "timed out", { host, silent: true });
  if (code === "ENOBUFS") throw unreadable(target, "response too large", { host });
  if (result.error) throw unreadable(target, "gh did not run", { host });
  if (result.signal) throw unreadable(target, "gh was stopped", { host });
  // gh prints nothing when no response arrived and exits 1; any other status
  // without output (4 is a missing login) is gh's own refusal, not a silence.
  if (!result.stdout?.length)
    throw result.status === 1
      ? unreadable(target, "gh printed nothing", { host, silent: true })
      : unreadable(target, `gh exit ${result.status} without output`, { host });
  const response = decodeEnvelope(result.stdout, target, host);
  const answered = () =>
    new GitHubReadError(
      responseFailure(
        response.status,
        response.headers,
        response.body,
        host,
        Date.now(),
        false,
        target,
      ),
    );
  const ok = response.status >= 200 && response.status < 300;
  if (path === "graphql" || fields.query !== undefined) {
    // A gateway's 5xx can be an HTML page: its status is the answer, not its body.
    if (!ok) throw answered();
    let payload: { errors?: unknown };
    try {
      payload = JSON.parse(response.body.toString());
    } catch {
      throw unreadable(target, "body is not JSON", { host });
    }
    if (
      payload?.errors !== undefined &&
      (!Array.isArray(payload.errors) || payload.errors.length > 0)
    )
      throw answered();
  }
  const validators = response.headers.filter(
    (_, i) => i % 2 === 1 && response.headers[i - 1]?.toLowerCase() === "etag",
  );
  // gh exits 1 on a 304. It is the answer to the validator sent with this very
  // request, and to nothing else: without one, with a body, or under another
  // validator it is an answer nobody can use — never an empty success, and
  // never a reason to reach for what was remembered.
  if (remembering !== undefined && response.status === 304) {
    if (remembered === undefined)
      throw unreadable(target, "not modified without a remembered answer", { host });
    if (response.body.length > 0) throw unreadable(target, "not modified with a body", { host });
    if (validators.some((etag) => opaque(etag) !== opaque(remembered.etag)))
      throw unreadable(target, "not modified under another validator", { host });
    remembering.keep(key, remembered.etag, remembered.body);
    return Buffer.from(remembered.body);
  }
  if (result.status !== 0 && ok) throw unreadable(target, "gh failed on a 2xx answer", { host });
  if (!ok) throw answered();
  if (remembering !== undefined) {
    const [etag] = validators;
    if (response.status === 200 && validators.length === 1 && etag && VALIDATOR.test(etag))
      remembering.keep(key, etag, Buffer.from(response.body));
    else remembering.forget(key);
  }
  return response.body;
}
