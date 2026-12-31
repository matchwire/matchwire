import {
  ReceiptLogUnavailable,
  ReceiptMetadataUnavailable,
  transportError,
  type TransportError,
} from "@matchwire/evals/quality-collection";
import { Worker, MessageChannel, receiveMessageOnPort } from "node:worker_threads";

type ResponseBytes = {
  status?: number;
  location?: string | null;
  failure?: string;
  error?: TransportError[];
  body: Buffer;
  diagnosticHeaders?: string[];
};

// The quota classification of a failed GitHub response: the subset of the
// harness's `responseFailure` (`packages/harness/src/github-read.ts`) that this
// transport observes — REST only, a `{ message }` body or none, headers already
// sanitized to unique name/value pairs. It is a copy, not an import: a product
// workspace package never depends on `@matchwire/harness` (ADR-0250), because
// that dependency made every harness commit re-hash backend, evals and
// web-e2e (ADR-0062). The classification table and the retry bounds below are
// pinned by this package's own suite; the harness's `github-read.test.ts` pins
// the same header names and message prefix on its side.
type QuotaFailure = {
  kind: "primary" | "secondary" | "quota" | "http";
  remaining: number | null;
  resetAt: number | null;
  retryAt: number | null;
  retryAfter: number | null;
};
const integer = (s: string | undefined) =>
  s !== undefined && /^\d+$/.test(s) && Number.isSafeInteger(Number(s)) ? Number(s) : null;
function quotaFailure(
  status: number,
  headers: string[],
  messageBody: Buffer,
  observedAt: number,
): QuotaFailure {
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
  try {
    const message: unknown = JSON.parse(messageBody.toString())?.message;
    secondary =
      status !== 200 &&
      typeof message === "string" &&
      message.startsWith("You have exceeded a secondary rate limit.");
  } catch {
    /* A malformed body cannot prove secondary quota. */
  }
  const kind =
    (status === 403 || status === 429) && remaining === 0
      ? "primary"
      : [403, 429].includes(status) && secondary
        ? "secondary"
        : status === 429
          ? "quota"
          : "http";
  const needsReset = kind === "primary" || (kind === "secondary" && remaining === 0);
  const invalid =
    (values("retry-after").length > 0 && retryAfter === null) || (needsReset && resetAt === null);
  const retryAt = invalid
    ? null
    : Math.max(retryAfter ?? 0, needsReset ? (resetAt ?? 0) : 0) || null;
  return { kind, remaining, resetAt, retryAt, retryAfter };
}

// Project only bounded response facts; neither messages nor URLs cross the report boundary.
function httpFailure(
  status: number,
  headers: string[],
  body: Buffer,
  observedAt: number,
  api = true,
) {
  if (!api) {
    headers = [];
    body = Buffer.alloc(0);
  }
  const safe: string[] = [];
  const numeric: Record<string, number> = {
    "x-ratelimit-limit": 1000000000,
    "x-ratelimit-remaining": 1000000000,
    "x-ratelimit-reset": 8640000000000,
  };
  for (let i = 0; i < headers.length; i += 2) {
    const name = headers[i],
      value = headers[i + 1];
    if (!name || !value || value.length > 128) continue;
    if (headers.filter((item, index) => index % 2 === 0 && item === name).length !== 1) continue;
    if (name in numeric) {
      if (/^\d{1,13}$/.test(value) && Number(value) <= (numeric[name] ?? -1))
        safe.push(name, value);
    } else if (name === "retry-after") {
      if (
        (/^\d{1,6}$/.test(value) && Number(value) <= 604800) ||
        (Number.isFinite(Date.parse(value)) &&
          new Date(value).toUTCString() === value &&
          Date.parse(value) > observedAt &&
          Date.parse(value) <= observedAt + 604800000)
      )
        safe.push(name, value);
    } else if (
      name === "x-ratelimit-resource" &&
      ["core", "search", "graphql", "integration_manifest", "code_search"].includes(value)
    )
      safe.push(name, value);
    else if (
      name === "x-github-request-id" &&
      /^[A-Fa-f0-9]{1,16}(?::[A-Fa-f0-9]{1,16}){3,5}$/.test(value)
    )
      safe.push(name, value);
  }
  const one = (name: string) => {
    const values = safe.filter((_, i) => i % 2 === 1 && safe[i - 1] === name);
    return values.length === 1 ? (values[0] ?? null) : null;
  };
  const bounded = body.length <= 16384 ? body : Buffer.alloc(0);
  let permission = false;
  let messageBody = Buffer.alloc(0);
  try {
    const message: unknown = JSON.parse(bounded.toString())?.message;
    if (typeof message === "string" && message.length <= 1024)
      messageBody = Buffer.from(JSON.stringify({ message }));
    permission =
      status === 403 &&
      [
        "Resource not accessible by integration",
        "Resource not accessible by personal access token",
      ].includes(message as string);
  } catch {
    /* Missing/malformed JSON proves no permission or secondary-quota reason. */
  }
  const failure = quotaFailure(status, safe, messageBody, observedAt);
  return {
    kind: !api
      ? "unknown"
      : failure.kind === "primary" || failure.kind === "secondary" || failure.kind === "quota"
        ? failure.kind
        : permission
          ? "permission"
          : status === 401
            ? "authentication"
            : "unknown",
    observedAt,
    limit: one("x-ratelimit-limit") === null ? null : Number(one("x-ratelimit-limit")),
    remaining: failure.remaining,
    resetAt: failure.resetAt,
    retryAfter: failure.retryAfter,
    // Missing/invalid retry evidence must not silently become permission to retry.
    retryAt:
      headers.includes("retry-after") && one("retry-after") === null ? null : failure.retryAt,
    resource: one("x-ratelimit-resource"),
    requestId: one("x-github-request-id"),
  };
}

function endpointKind(url: string) {
  const parsed = new URL(url);
  if (parsed.origin !== "https://api.github.com") return "redirect";
  const path = parsed.pathname.replace(/^\/repos\/matchwire\/matchwire(?=\/|$)/, "");
  if (!path) return "repository";
  for (const [kind, pattern] of [
    ["attempt-jobs", /^\/actions\/runs\/\d+\/attempts\/\d+\/jobs$/],
    ["run-attempt", /^\/actions\/runs\/\d+\/attempts\/\d+$/],
    ["run-artifacts", /^\/actions\/runs\/\d+\/artifacts$/],
    ["run", /^\/actions\/runs\/\d+$/],
    ["workflow-runs", /^\/actions\/workflows\/[^/]+\/runs$/],
    ["artifact-download", /^\/actions\/artifacts\/\d+\/zip$/],
    ["job-log", /^\/actions\/jobs\/\d+\/logs$/],
    ["job", /^\/actions\/jobs\/\d+$/],
    ["workflow", /^\/actions\/workflows\/[^/]+$/],
    ["check-run", /^\/check-runs\/\d+$/],
    ["check-annotations", /^\/check-runs\/\d+\/annotations$/],
  ] as const)
    if (pattern.test(path)) return kind;
  return "unknown";
}
type Operation =
  | "listing"
  | "jobs"
  | "metadata"
  | "artifact-api"
  | "artifact-redirect"
  | "log-api"
  | "log-redirect";

// `project` arrives as a parameter because the worker evaluates this function's source
// text: an imported binding would not exist there.
async function readOne(
  url: string,
  timeout: number,
  authenticated: boolean,
  headers: (status: number, location: string | null) => void,
  storage: Promise<ArrayBuffer> | undefined,
  project: typeof transportError,
): Promise<ResponseBytes> {
  let status: number | undefined;
  let buffer: ArrayBuffer | undefined;
  let reader: ReadableStreamBYOBReader | undefined;
  try {
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(timeout),
      headers:
        authenticated && new URL(url).origin === "https://api.github.com"
          ? { Authorization: `Bearer ${process.env.GH_TOKEN ?? ""}` }
          : {},
    });
    status = response.status;
    headers(status, response.headers.get("location"));
    let body: Buffer;
    if (!storage) {
      const chunks: Buffer[] = [];
      let bytes = 0;
      const stream = response.body?.getReader();
      if (stream)
        for (;;) {
          const chunk = await stream.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > 8388608) {
            await stream.cancel();
            throw new Error("oversized");
          }
          chunks.push(Buffer.from(chunk.value));
        }
      body = Buffer.concat(chunks);
    } else {
      buffer = await storage;
      let bytes = 0;
      reader = response.body?.getReader({ mode: "byob" });
      if (reader)
        for (;;) {
          const full = bytes === buffer.byteLength;
          const first = new Uint8Array(buffer)[0];
          const chunk = await reader.read(
            new Uint8Array(buffer, full ? 0 : bytes, full ? 1 : buffer.byteLength - bytes),
          );
          if (!chunk.value) throw new Error("body-unavailable");
          buffer = chunk.value.buffer as ArrayBuffer;
          if (full) {
            if (!chunk.done) {
              await reader.cancel();
              throw new Error("oversized");
            }
            new Uint8Array(buffer)[0] = first ?? 0;
            break;
          }
          bytes += chunk.value.byteLength;
          if (chunk.done) break;
        }
      body = Buffer.from(buffer, 0, bytes);
    }
    return {
      status: response.status,
      location: response.headers.get("location"),
      body,
      diagnosticHeaders:
        response.status >= 400
          ? [
              "x-ratelimit-limit",
              "x-ratelimit-remaining",
              "x-ratelimit-reset",
              "x-ratelimit-resource",
              "retry-after",
              "x-github-request-id",
            ].flatMap((name) => {
              const value = response.headers.get(name);
              return value !== null ? [name, value.length <= 128 ? value : ""] : [];
            })
          : undefined,
    };
  } catch (error) {
    if (status === undefined) headers(0, null);
    const failure =
      error instanceof Error && error.message === "oversized"
        ? "oversized"
        : error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
          ? "timeout"
          : "network";
    if (reader) {
      try {
        await reader.cancel();
      } catch {
        /* An errored stream has already discarded its pending BYOB view. */
      }
      reader.releaseLock();
    }
    buffer ??= storage ? await storage : new ArrayBuffer(0);
    if (storage && buffer.byteLength === 0) buffer = new ArrayBuffer(8388608);
    return {
      status,
      failure,
      error: project(error),
      body: Buffer.from(buffer.byteLength ? buffer : new ArrayBuffer(0), 0, 0),
    };
  }
}

/** One owned worker; only the consuming caller receives ownership of raw bytes. */
export function collectionRequester(
  width: 2 | 4 = 4,
  // Reads the reservation ledger's deadlines; the waits themselves stay on the real clock.
  now: () => number = () => performance.now(),
) {
  if (width !== 2 && width !== 4) throw new Error("transport-width");
  const signal = new Int32Array(new SharedArrayBuffer(16));
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(
    `
    const { workerData } = require('node:worker_threads');
    const { port, signal } = workerData;
    const project = (${transportError.toString()});
    const read = (${readOne.toString()});
    const grants = new Map();
    port.on('message', async (message) => {
      if (message.consume) { grants.get(message.id)(message.buffer); grants.delete(message.id); return; }
      const { id, url, timeout, authenticated, deferred } = message;
      const state = message.state ?? signal;
      const storage = deferred ? new Promise(resolve => grants.set(id, resolve)) : undefined;
      Atomics.store(state, 2, 1);
      const result = await read(url, timeout, authenticated, (status, location) => { Atomics.store(state, 1, status); port.postMessage({ id, headers: { status, location } }); Atomics.store(state, 3, 1); Atomics.notify(state, 3); }, storage, project);
      port.postMessage({ id, ...result }, deferred ? [result.body.buffer] : []);
      Atomics.store(state, 0, 1); Atomics.notify(state, 0);
    });
  `,
    { eval: true, execArgv: [], workerData: { port: port2, signal }, transferList: [port2] },
  );
  worker.on("error", () => undefined);
  let closing: Promise<number> | undefined,
    sequence = 0;
  let storage: ArrayBuffer | undefined;
  let held: Buffer | undefined;
  const replies = new Map<number, ResponseBytes>();
  const headers = new Map<number, { status: number; location: string | null }>();
  const tickets = new Map<
    number,
    {
      id: number;
      state: Int32Array;
      url: string;
      timeout: number;
      authenticated: boolean;
      sent: boolean;
      consumed: boolean;
      deadline: number;
      queuedDeadline: number;
    }
  >();
  const close = () => {
    port1.close();
    closing ??= worker.terminate();
    return closing;
  };
  const start = (ticket: typeof tickets extends Map<number, infer T> ? T : never) => {
    if (closing) throw new Error("transport-closed");
    if ([...tickets.values()].filter((t) => t.sent && !t.consumed).length >= width)
      throw new Error("transport-network-owned");
    const started = now();
    const timeout = Math.min(ticket.timeout, ticket.queuedDeadline - started);
    if (timeout <= 0) throw Object.assign(new Error("transport-timeout"), { code: "ETIMEDOUT" });
    ticket.deadline = started + timeout;
    ticket.sent = true;
    port1.postMessage({ ...ticket, timeout: Math.max(1, Math.floor(timeout)), deferred: true });
  };
  const waitSignal = (state: Int32Array, index: number, timeout: number) => {
    const deadline = performance.now() + timeout;
    while (Atomics.load(state, index) === 0) {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || Atomics.wait(state, index, 0, remaining) === "timed-out") {
        void close();
        throw Object.assign(new Error("transport-timeout"), {
          code: "ETIMEDOUT",
          status: Atomics.load(state, 1) || undefined,
        });
      }
    }
  };
  const drain = () => {
    for (let item = receiveMessageOnPort(port1); item; item = receiveMessageOnPort(port1)) {
      const { id: received, ...response } = item.message;
      if (response.headers) {
        headers.set(received, response.headers);
        continue;
      }
      replies.set(received, {
        ...response,
        body: Buffer.from(response.body.buffer, response.body.byteOffset, response.body.byteLength),
      });
    }
  };
  const wait = (id: number, state: Int32Array, timeout: number) => {
    waitSignal(state, 0, timeout);
    drain();
    headers.delete(id);
    const response = replies.get(id);
    replies.delete(id);
    if (!response) throw new Error("transport-response");
    return response;
  };
  return {
    close,
    [Symbol.asyncDispose]: async () => {
      await close();
    },
    prepare: (url: string, timeout: number, authenticated: boolean, queueTimeout = timeout) => {
      if (!storage && !held) storage = new ArrayBuffer(8388608);
      const ticket = {
        id: ++sequence,
        state: new Int32Array(new SharedArrayBuffer(16)),
        url,
        timeout,
        authenticated,
        sent: false,
        consumed: false,
        deadline: now() + timeout,
        queuedDeadline: now() + queueTimeout,
      };
      tickets.set(ticket.id, ticket);
      // Leave one slot available for a dependent page or redirect.
      if ([...tickets.values()].filter((t) => t.sent && !t.consumed).length < width - 1)
        start(ticket);
      return {
        facts: () => ({
          started: Atomics.load(ticket.state, 2) === 1,
          status: Atomics.load(ticket.state, 1) || undefined,
        }),
        headers: () => {
          if (!ticket.sent) start(ticket);
          waitSignal(ticket.state, 3, Math.max(0, ticket.deadline - now()));
          drain();
          const result = headers.get(ticket.id);
          if (!result) throw new Error("transport-headers");
          return result;
        },
        take: () => {
          if (closing) throw new Error("transport-closed");
          if (!storage || held) throw new Error("transport-body-owned");
          if (!ticket.sent) start(ticket);
          if ([...tickets.values()].filter((t) => t.sent && !t.consumed).length < width) {
            const next = [...tickets.values()].find((t) => !t.sent && t.queuedDeadline > now());
            if (next) start(next);
          }
          port1.postMessage({ consume: true, id: ticket.id, buffer: storage }, [storage]);
          storage = undefined;
          const result = wait(ticket.id, ticket.state, Math.max(0, ticket.deadline - now()));
          ticket.consumed = true;
          held = result.body;
          return result;
        },
      };
    },
    release: (body: Buffer) => {
      if (body !== held) throw new Error("transport-body-owner");
      storage = body.buffer as ArrayBuffer;
      held = undefined;
    },
    send: (url: string, timeout: number, authenticated: boolean): ResponseBytes => {
      if (closing) throw new Error("transport-closed");
      Atomics.store(signal, 0, 0);
      Atomics.store(signal, 1, 0);
      Atomics.store(signal, 2, 0);
      const id = ++sequence;
      port1.postMessage({ id, url, timeout, authenticated });
      return wait(id, signal, timeout);
    },
  };
}

/** The shared bounded ingress boundary; cache hits do not consume requests. */
export function collectionTransport(
  now = Date.now,
  supplied?: ReturnType<typeof collectionRequester>["send"],
  bounded = false,
  width: 2 | 4 = 4,
) {
  let requester: ReturnType<typeof collectionRequester> | undefined;
  const send: ReturnType<typeof collectionRequester>["send"] =
    supplied ??
    ((...args) => {
      requester ??= collectionRequester(width);
      return requester.send(...args);
    });
  const started = now(),
    deadline = started + 120000;
  let requests = 0,
    unstartedRequests = 0,
    confirmedRequests = 0,
    phase = "current",
    // The generic name of a failure nothing more specific names; a report of a session
    // that recorded no failure says "none" instead.
    reason = "read-failed";
  let failurePhase: string | undefined;
  let operation: Operation | undefined, status: number | undefined;
  let endpoint = "unknown";
  let http: ReturnType<typeof httpFailure> | undefined;
  // The exception behind a response-less or body-cut read, as the reader projects it.
  let errors: TransportError[] | undefined;
  let diagnostic:
    | {
        operation: Operation | "unknown";
        status: number | "unknown";
        phase: string;
        reason: string;
        endpoint: string;
        http?: ReturnType<typeof httpFailure>;
        error?: TransportError[];
        job?: ReceiptMetadataUnavailable["job"];
      }
    | undefined;
  // One immediate re-read per URL of a read GitHub failed to answer: a rejection that
  // observed no response, or a 500, 502, 503 or 504 without Retry-After. Any other status,
  // a self-aborted read and an exhausted boundary never earn one. The record names what
  // the first read died of: its exception, or its status.
  const reread = new Set<string>();
  const retried: {
    phase: string;
    operation: Operation;
    endpoint: string;
    error?: TransportError[];
    status?: number;
  }[] = [];
  // The harness's `transient` statuses (`packages/harness/src/github-read.ts`), copied for
  // the reason the quota classification above is (ADR-0250).
  const unanswered = (code: number | undefined) =>
    code !== undefined && [500, 502, 503, 504].includes(code);
  let firstFailure: typeof diagnostic;
  type Entry = {
    ticket: ReturnType<ReturnType<typeof collectionRequester>["prepare"]>;
    phase: string;
    kind: Operation;
    endpoint: string;
    reported: boolean;
  };
  const pending = new Map<string, Entry>();
  const virtual = new WeakSet<Buffer>();
  const completedApi = new Map<
    string,
    {
      result: ResponseBytes;
      phase: string;
      operation: Operation;
      endpoint: string;
      http: typeof http;
    }
  >();
  const release = (body: Buffer) => {
    if (virtual.delete(body)) return;
    if (bounded) requester?.release(body);
  };
  // The refused publisher rides with the tuple, so a blocked attempt's record names the job.
  const observeFailure = (job?: ReceiptMetadataUnavailable["job"]) => {
    diagnostic = {
      operation: operation ?? "unknown",
      status: status ?? "unknown",
      phase,
      reason,
      endpoint,
      ...(http ? { http } : {}),
      ...(errors?.length ? { error: errors } : {}),
      ...(job ? { job } : {}),
    };
    firstFailure ??= diagnostic;
  };
  const counts: Record<string, number> = {};
  const fail = (value: string): never => {
    reason = value;
    failurePhase = phase;
    observeFailure();
    throw Object.assign(new Error("collection-incomplete"), {
      reason: value,
      ...(errors?.length ? { error: errors } : {}),
    });
  };
  const check = (maximum = 30000) => {
    if (reason === "request-budget") return fail("request-budget");
    const remaining = deadline - now();
    if (remaining <= 0) return fail("deadline");
    return Math.min(maximum, remaining);
  };
  const begin = (kind: Operation, maximum = 30000) => {
    operation = kind;
    status = undefined;
    http = undefined;
    errors = undefined;
    const timeout = check(maximum);
    if (requests >= 2000) return fail("request-budget");
    requests++;
    const key = `${phase}:${kind}`;
    counts[key] = (counts[key] ?? 0) + 1;
    return timeout;
  };
  const prepare = (url: string, authenticated: boolean, kind: Operation) => {
    const existing = pending.get(url);
    if (existing) return existing;
    endpoint = endpointKind(url);
    const timeout = begin(kind, kind.startsWith("log-") ? 10000 : 30000);
    requester ??= collectionRequester(width);
    const entry = {
      ticket: requester.prepare(url, timeout, authenticated, check(120000)),
      phase,
      kind,
      endpoint,
      reported: false,
    };
    pending.set(url, entry);
    return entry;
  };
  const attempt = <T>(entry: Entry | undefined, action: () => T): T => {
    if (entry) {
      phase = entry.phase;
      operation = entry.kind;
      endpoint = entry.endpoint;
      status = undefined;
      http = undefined;
      errors = undefined;
    }
    try {
      check();
      return action();
    } catch (error) {
      if (!(error instanceof Error && error.message === "collection-incomplete"))
        errors = transportError(error);
      const observed = (error as { status?: unknown }).status;
      if (
        typeof observed === "number" &&
        Number.isInteger(observed) &&
        observed >= 100 &&
        observed <= 599
      ) {
        status = observed;
        if (!entry?.reported) confirmedRequests++;
        if (entry) entry.reported = true;
      }
      check();
      return fail((error as { code?: string }).code === "ETIMEDOUT" ? "timeout" : "network");
    }
  };
  const once = (url: string, authenticated: boolean, kind: Operation) => {
    const prior = completedApi.get(url);
    if (prior) {
      completedApi.delete(url);
      phase = prior.phase;
      operation = prior.operation;
      endpoint = prior.endpoint;
      status = prior.result.status;
      http = prior.http;
      check();
      return prior.result;
    }
    const entry = bounded ? prepare(url, authenticated, kind) : undefined;
    endpoint = entry?.endpoint ?? endpointKind(url);
    if (entry) {
      phase = entry.phase;
      operation = entry.kind;
      status = undefined;
      http = undefined;
      errors = undefined;
    }
    const timeout = entry ? check() : begin(kind);
    const result = attempt(entry, () =>
      entry ? entry.ticket.take() : send(url, timeout, authenticated),
    );
    pending.delete(url);
    if (result.status !== undefined) confirmedRequests++;
    status = result.status;
    try {
      if (result.failure) errors = result.error;
      check();
    } catch (error) {
      release(result.body);
      throw error;
    }
    if (!result.failure && status !== undefined && status >= 400)
      http = httpFailure(
        status,
        result.diagnosticHeaders ?? [],
        result.body,
        now(),
        endpoint !== "redirect",
      );
    return result;
  };
  const read = (url: string, authenticated: boolean, kind: Operation) => {
    let result = once(url, authenticated, kind);
    const headers = result.diagnosticHeaders ?? [];
    if (
      !reread.has(url) &&
      (result.failure
        ? result.failure === "network" && result.status === undefined
        : unanswered(result.status) &&
          !headers.some((name, i) => i % 2 === 0 && name === "retry-after"))
    ) {
      try {
        if (result.failure) errors = result.error;
        check();
        if (requests >= 2000) fail("request-budget");
      } finally {
        release(result.body);
      }
      reread.add(url);
      retried.push({
        phase,
        operation: operation ?? kind,
        endpoint,
        ...(result.status !== undefined
          ? { status: result.status }
          : { error: result.error ?? [] }),
      });
      result = once(url, authenticated, kind);
    }
    if (result.failure) {
      errors = result.error;
      release(result.body);
      return fail(["timeout", "oversized"].includes(result.failure) ? result.failure : "network");
    }
    return result;
  };
  const urlFor = (path: string) => {
    const reject = () => {
      operation = undefined;
      status = undefined;
      http = undefined;
      errors = undefined;
      endpoint = "unknown";
      return fail("source");
    };
    if (!/^repos\/matchwire\/matchwire(?:\/|$)/.test(path)) return reject();
    const url = new URL(path, "https://api.github.com/");
    if (
      url.origin !== "https://api.github.com" ||
      !(
        url.pathname === "/repos/matchwire/matchwire" ||
        url.pathname.startsWith("/repos/matchwire/matchwire/")
      )
    )
      return reject();
    return url.href;
  };
  const success = (result: ReturnType<typeof send>) => {
    if (result.status !== 200) {
      release(result.body);
      return fail(http && http.kind !== "unknown" ? http.kind : "http");
    }
    return result.body;
  };
  return {
    [Symbol.asyncDispose]: async () => {
      await requester?.close();
      for (const entry of pending.values()) {
        const facts = entry.ticket.facts();
        if (!facts.started) {
          requests--;
          unstartedRequests++;
          const key = `${entry.phase}:${entry.kind}`;
          counts[key] = (counts[key] ?? 1) - 1;
        } else if (facts.status !== undefined && !entry.reported) confirmedRequests++;
      }
      pending.clear();
    },
    release,
    check,
    failure: (error: unknown) => {
      if (reason !== "read-failed") return;
      if (error instanceof ReceiptLogUnavailable) {
        const http = error.http;
        reason =
          http.failure ??
          ([http.apiStatus, http.redirectStatus].some((s) => s === 401)
            ? "authentication"
            : "http");
        failurePhase = phase;
        operation = http.redirectStatus !== undefined ? "log-redirect" : "log-api";
        status = http.redirectStatus ?? http.apiStatus;
        errors = http.error;
        observeFailure();
        return;
      }
      const message = error instanceof Error ? error.message : "";
      failurePhase = phase;
      if (
        ["artifact-not-found", "artifact-expired", "storage-capacity-exceeded", "timeout"].includes(
          message,
        )
      )
        reason = message;
      else if (message !== "collection-incomplete") reason = "read-failed";
      // A reader's own exception is named the way a dead read's is, so the record says
      // which binding or enumeration refused; the transport's wrapper already carried its.
      // A refusal names itself with a kebab-case code; any other message (a filesystem or
      // library sentence) may carry private text, so only its class is kept.
      if (message !== "collection-incomplete")
        errors = transportError(error).map(({ message: text, ...link }) =>
          text !== undefined && /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(text)
            ? { ...link, message: text }
            : link,
        );
      observeFailure(error instanceof ReceiptMetadataUnavailable ? error.job : undefined);
    },
    phase: (value: string) => {
      phase = value;
    },
    report: () => ({
      collection: "incomplete",
      phase: failurePhase ?? phase,
      reason: firstFailure ? reason : "none",
      requests,
      reservedRequests: requests + unstartedRequests,
      unstartedRequests,
      confirmedRequests,
      unknownRequests: requests - confirmedRequests,
      operation: diagnostic?.operation ?? "unknown",
      status: diagnostic?.status ?? "unknown",
      firstFailure,
      endpoint: diagnostic?.endpoint ?? "unknown",
      ...(diagnostic?.http ? { http: diagnostic.http } : {}),
      ...(diagnostic?.error ? { error: diagnostic.error } : {}),
      ...(retried.length ? { retried } : {}),
      counts,
      milliseconds: now() - started,
    }),
    get: (path: string): unknown => {
      const body = success(
        read(
          urlFor(path),
          true,
          path.includes("/workflows/") ? "listing" : path.includes("/jobs?") ? "jobs" : "metadata",
        ),
      );
      try {
        return JSON.parse(body.toString());
      } catch {
        return fail("invalid-metadata");
      } finally {
        release(body);
      }
    },
    download: (path: string) => {
      let result = read(urlFor(path), true, "artifact-api");
      if (result.status === 302) {
        const url =
          result.location && URL.canParse(result.location) ? new URL(result.location) : undefined;
        release(result.body);
        if (url?.protocol !== "https:" || url.username || url.password)
          return fail("invalid-redirect");
        result = read(url.href, false, "artifact-redirect");
      }
      return success(result);
    },
    ownedRequest: async (
      input: string | URL,
      _init?: RequestInit,
    ): Promise<{ status: number; headers: Headers; body: Buffer; release: () => void }> => {
      const url = String(input),
        api = new URL(url).origin === "https://api.github.com";
      const result = read(url, api, api ? "log-api" : "log-redirect");
      if (result.status !== undefined && result.status >= 400) {
        reason = http && http.kind !== "unknown" ? http.kind : "http";
        failurePhase = phase;
        observeFailure();
      }
      return {
        status: result.status ?? 0,
        headers: new Headers(result.location ? { location: result.location } : {}),
        body: result.body,
        release: () => release(result.body),
      };
    },
    fetch: (async (input, init) => {
      const url = String(input);
      endpoint = endpointKind(url);
      const kind: Operation = url.startsWith("https://api.github.com/")
        ? "log-api"
        : "log-redirect";
      let timeout = begin(kind, 10000);
      let response: Response;
      for (;;) {
        try {
          response = await fetch(input, {
            ...init,
            redirect: "manual",
            signal: AbortSignal.any([
              ...(init?.signal ? [init.signal] : []),
              AbortSignal.timeout(timeout),
            ]),
          });
        } catch (error) {
          errors = transportError(error);
          const aborted =
            error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name);
          check();
          if (aborted || reread.has(url)) return fail(aborted ? "timeout" : "network");
          if (requests >= 2000) return fail("request-budget");
          reread.add(url);
          retried.push({ phase, operation: kind, endpoint, error: errors });
          timeout = begin(kind, 10000);
          continue;
        }
        if (!unanswered(response.status) || response.headers.has("retry-after") || reread.has(url))
          break;
        confirmedRequests++;
        status = response.status;
        check();
        if (requests >= 2000) return fail("request-budget");
        await response.body?.cancel().catch(() => undefined);
        reread.add(url);
        retried.push({
          phase,
          operation: kind,
          endpoint,
          status: response.status,
        });
        timeout = begin(kind, 10000);
      }
      confirmedRequests++;
      status = response.status;
      check();
      if (response.status >= 400) {
        const headers = [
          "x-ratelimit-limit",
          "x-ratelimit-remaining",
          "x-ratelimit-reset",
          "x-ratelimit-resource",
          "retry-after",
          "x-github-request-id",
        ].flatMap((name) => {
          const value = response.headers.get(name);
          return value !== null ? [name, value.length <= 128 ? value : ""] : [];
        });
        const observedAt = now();
        const chunks: Buffer[] = [];
        let bytes = 0;
        const record = () => {
          check();
          http = httpFailure(
            response.status,
            headers,
            bytes <= 16384 ? Buffer.concat(chunks) : Buffer.alloc(0),
            observedAt,
            endpoint !== "redirect",
          );
          reason = http.kind === "unknown" ? "http" : http.kind;
          failurePhase = phase;
          observeFailure();
        };
        if (!response.body) record();
        else
          return new Response(
            response.body.pipeThrough(
              new TransformStream({
                transform(chunk, controller) {
                  bytes += chunk.byteLength;
                  if (bytes <= 16384) chunks.push(Buffer.from(chunk));
                  controller.enqueue(chunk);
                },
                flush: record,
              }),
            ),
            {
              status: response.status,
              statusText: response.statusText,
              headers: response.headers,
            },
          );
      }
      return response;
    }) as typeof fetch,
  };
}
