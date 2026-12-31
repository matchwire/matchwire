import type { Server } from "node:http";
import { gzipSync } from "node:zlib";
import { createMemoryRateLimiter, type RateLimitGate } from "@matchwire/cache";
import {
  createMcpServer,
  HOST_REFUSAL_REASONS,
  hostRefusalBodySchema,
  TOOL_ERROR_CODES,
} from "@matchwire/mcp";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { MCP_JSON_BODY_LIMIT_BYTES } from "./body-limits";
import { listenForTests } from "./testing/listen-for-tests";

/**
 * Every refusal the host writes on the two MCP entrances, on the real app
 * over a real listener: one body shape, `{ error, message }`, where `error`
 * is the envelope a tool's refusal carries and `message` is one sentence for
 * a person or their AI.
 *
 * The sentences are written out here in English, and not rendered through the
 * catalog, so this file would see a writer that left the sentence out or took
 * it from somewhere else. Credential resolution is a fake at the
 * `resolveViewerContext` seam.
 */

const VALID_SECRET = "unit-secret-valid";
const LIMITED_SECRET = "unit-secret-limited";
const BOOM_SECRET = "unit-secret-boom";
const ENTRANCES = ["/mcp", "/mcp/org"] as const;
const PING = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
vi.mock("@matchwire/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/mcp")>();
  const caller = (scopes: string[]) => ({
    viewer: {
      organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
    },
    scopes,
    personId: null,
    realm: "employer",
  });
  return {
    ...actual,
    // The real composition, unless a case makes it throw.
    createMcpServer: vi.fn(actual.createMcpServer),
    resolveViewerContext: vi.fn(async (_db: unknown, secret: string) => {
      if (secret === BOOM_SECRET) throw new Error("credential store unreachable");
      if (secret === VALID_SECRET) return caller(["*"]);
      if (secret === LIMITED_SECRET) return caller(["search:read"]);
      return null;
    }),
  };
});

let server: Server;
let base: string;
/** A second app whose limiter has nothing left for any address. */
let emptyServer: Server;
let emptyBase: string;

beforeAll(async () => {
  process.env.OPENAI_API_KEY = "";
  process.env.DATABASE_URL = "";
  delete process.env.MW_PUBLIC_BACKEND_URL;
  delete process.env.MW_PUBLIC_WEB_URL;
  delete process.env.MW_MCP_ALLOWED_ORIGINS;
  ({ server, base } = await listenForTests(
    createApp({ rateLimiter: createMemoryRateLimiter({ requests: 10_000, window: "60 s" }) }),
  ));
  const reset = () => Date.now() + 30_000;
  const empty: RateLimitGate = {
    remaining: async () => ({ limit: 5, remaining: 0, reset: reset() }),
    limit: async () => ({
      success: false,
      limit: 5,
      remaining: 0,
      reset: reset(),
      pending: Promise.resolve(),
    }),
  };
  ({ server: emptyServer, base: emptyBase } = await listenForTests(
    createApp({ rateLimiter: empty }),
  ));
});

afterEach(() => {
  vi.mocked(createMcpServer).mockClear();
});

afterAll(async () => {
  for (const each of [server, emptyServer]) {
    await new Promise<void>((resolve) => each.close(() => resolve()));
  }
});

interface Ask {
  from?: string;
  method?: string;
  secret?: string;
  headers?: Record<string, string>;
  body?: string | Uint8Array;
}

function ask(path: string, { from = base, method = "POST", secret, headers, body }: Ask = {}) {
  return fetch(`${from}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(secret === undefined ? {} : { authorization: `Bearer ${secret}` }),
      ...headers,
    },
    ...(method === "POST" ? { body: body ?? PING } : {}),
  });
}

const SCOPE_SHORT_CALL = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "list_job_postings", arguments: {} },
});

/** The same call in revision 2026-07-28, whose requests name the revision and the client. */
const SCOPE_SHORT_CALL_CURRENT = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: {
    name: "list_job_postings",
    arguments: {},
    _meta: {
      [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
      [CLIENT_INFO_META_KEY]: { name: "host-refusal-test", version: "0" },
      [CLIENT_CAPABILITIES_META_KEY]: {},
    },
  },
});
const SCOPE_SHORT = {
  status: 403,
  error: {
    code: "forbidden",
    reason: "insufficient_scope",
    details: { requiredScope: "posting:read" },
  },
  message:
    "This credential lacks the scope the call needs (posting:read). Authorize the connection again with that scope, or use a key that holds it.",
  headers: {
    "www-authenticate": 'Bearer error="insufficient_scope", scope="search:read posting:read"',
  },
};

interface Row {
  label: string;
  ask: Ask;
  status: number;
  error: { code: string; reason?: string; details?: Record<string, unknown> };
  /** The sentence, or what it must match where it holds a number that varies. */
  message: string | RegExp;
  /** Headers the answer must carry. */
  headers?: Record<string, string | RegExp>;
  before?: () => void;
}

const UNAUTHENTICATED =
  "No valid credential came with this request. Connect again, or send a current access token or key in the Authorization header.";

const ROWS: Row[] = [
  {
    label: "no credential",
    ask: {},
    status: 401,
    error: { code: "forbidden", reason: "unauthenticated" },
    message: UNAUTHENTICATED,
    headers: { "www-authenticate": "Bearer", "ratelimit-limit": "10000" },
  },
  {
    label: "a credential that does not resolve",
    ask: { secret: "never-issued" },
    status: 401,
    error: { code: "forbidden", reason: "unauthenticated" },
    message: UNAUTHENTICATED,
    headers: { "www-authenticate": "Bearer" },
  },
  {
    label: "a credential that could not be checked",
    ask: { secret: BOOM_SECRET },
    status: 503,
    error: { code: "unavailable", reason: "auth_unavailable" },
    message:
      "The server could not check the credential just now. Nothing is wrong with the request; retry in a moment.",
  },
  {
    label: "a budget that is used up",
    ask: { from: "empty", secret: VALID_SECRET },
    status: 429,
    // The wait is the one `Retry-After` names; the case below reads it there.
    error: { code: "unavailable", reason: "rate_limited", details: { retryAfterSeconds: 30 } },
    message: /^Too many requests in a short time\. Wait (\d+) seconds, then retry\.$/,
    headers: { "retry-after": /^(29|30)$/, "ratelimit-limit": "5", "ratelimit-remaining": "0" },
  },
  {
    label: "an origin that is not allowed",
    ask: { secret: VALID_SECRET, headers: { origin: "http://evil.example" } },
    status: 403,
    error: { code: "forbidden", reason: "origin_not_allowed" },
    message:
      "This server does not accept requests from this page's origin. Connect with an MCP client, or ask the server's operator to allow the origin.",
  },
  {
    label: "a method the entrance does not take",
    ask: { secret: VALID_SECRET, method: "PUT" },
    status: 405,
    error: { code: "refused", reason: "method_not_allowed", details: { allow: "POST" } },
    message: "This address takes only POST requests. Send MCP messages with POST.",
    headers: { allow: "POST" },
  },
  {
    label: "a credential short of the tool's scope",
    ask: { secret: LIMITED_SECRET, body: SCOPE_SHORT_CALL },
    ...SCOPE_SHORT,
  },
  {
    label: "a credential short of the tool's scope, in revision 2026-07-28",
    ask: {
      secret: LIMITED_SECRET,
      headers: {
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "list_job_postings",
      },
      body: SCOPE_SHORT_CALL_CURRENT,
    },
    ...SCOPE_SHORT,
  },
  {
    label: "a body that is not JSON",
    ask: { secret: VALID_SECRET, body: '{"jsonrpc":' },
    status: 400,
    error: { code: "refused", reason: "malformed_json" },
    message: "The request body is not valid JSON. Correct it and send the request again.",
  },
  {
    label: "a body over the limit",
    ask: { secret: VALID_SECRET, body: `"${"x".repeat(MCP_JSON_BODY_LIMIT_BYTES)}"` },
    status: 413,
    error: { code: "refused", reason: "payload_too_large" },
    message: "The request body is larger than this server accepts. Send less in one request.",
  },
  {
    label: "a character set the server cannot read",
    ask: {
      secret: VALID_SECRET,
      headers: { "content-type": "application/json; charset=x-no-such-charset" },
    },
    status: 415,
    error: { code: "refused", reason: "unsupported_media_type" },
    message:
      "This server cannot read the character set or content encoding of the request body. Send it as UTF-8 JSON without compression.",
  },
  {
    label: "a content encoding the server cannot read",
    ask: { secret: VALID_SECRET, headers: { "content-encoding": "x-no-such-encoding" } },
    status: 415,
    error: { code: "refused", reason: "unsupported_media_type" },
    message:
      "This server cannot read the character set or content encoding of the request body. Send it as UTF-8 JSON without compression.",
  },
  {
    label: "a body that does not decompress",
    ask: {
      secret: VALID_SECRET,
      headers: { "content-encoding": "gzip" },
      body: gzipSync(PING).subarray(0, 12),
    },
    status: 400,
    error: { code: "refused", reason: "malformed_body" },
    message:
      "The request body does not decompress with the content encoding it names. Send it uncompressed, or compress it correctly.",
  },
  {
    label: "a server that could not be built",
    ask: { secret: VALID_SECRET },
    before: () => {
      vi.mocked(createMcpServer).mockImplementationOnce(() => {
        throw new Error("registry exploded with a secret detail");
      });
    },
    status: 500,
    error: { code: "internal" },
    message:
      "The server could not handle this request because of a fault of its own. Retry it; if it keeps failing, tell the server's operator.",
  },
];

describe.each(ENTRANCES)("every refusal the host writes on %s", (path) => {
  it.each(ROWS)("$label: $status in the one shape, with the headers it had", async (row) => {
    row.before?.();
    const res = await ask(path, {
      ...row.ask,
      from: row.ask.from === "empty" ? emptyBase : base,
    });
    expect(res.status).toBe(row.status);
    expect(res.headers.get("content-type")).toMatch(/^application\/json\b/);
    for (const [name, value] of Object.entries(row.headers ?? {})) {
      if (typeof value === "string") expect(res.headers.get(name), name).toBe(value);
      else expect(res.headers.get(name), name).toMatch(value);
    }
    const text = await res.text();
    const body = JSON.parse(text) as { error: Row["error"]; message: string };
    // Exactly the two members, the envelope first.
    expect(Object.keys(body)).toEqual(["error", "message"]);
    expect(hostRefusalBodySchema.parse(body)).toEqual(body);
    expect(TOOL_ERROR_CODES).toContain(body.error.code);
    if (typeof row.message === "string") {
      expect(body.error).toEqual(row.error);
      expect(body.message).toBe(row.message);
    } else {
      // The one refusal whose detail is a number of seconds: the header, the
      // detail and the sentence name the same wait.
      const wait = Number(res.headers.get("retry-after"));
      expect(body.error).toEqual({ ...row.error, details: { retryAfterSeconds: wait } });
      expect(row.message.exec(body.message)?.[1]).toBe(String(wait));
    }
    // Nothing of the failure itself reaches the caller.
    expect(text).not.toContain("exploded");
    expect(text).not.toContain("unreachable");
  });

  it.each([
    [
      "ja",
      "この認証情報には、この呼び出しに必要なスコープ（posting:read）がありません。そのスコープを付けて接続を認可し直すか、そのスコープを持つキーを使ってください。",
    ],
    [
      "ja-JP,ja;q=0.9,en;q=0.8",
      "この認証情報には、この呼び出しに必要なスコープ（posting:read）がありません。そのスコープを付けて接続を認可し直すか、そのスコープを持つキーを使ってください。",
    ],
    [
      "de-DE",
      "This credential lacks the scope the call needs (posting:read). Authorize the connection again with that scope, or use a key that holds it.",
    ],
  ])(
    "a token short of scope is told which scope, in the request's language (%s)",
    async (acceptLanguage, sentence) => {
      const res = await ask(path, {
        secret: LIMITED_SECRET,
        body: SCOPE_SHORT_CALL,
        headers: { "accept-language": acceptLanguage },
      });
      expect(res.status).toBe(403);
      const body = (await res.json()) as { error: unknown; message: string };
      expect(body.message).toBe(sentence);
      // The language changes the sentence and nothing a caller branches on.
      expect(body.error).toEqual({
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "posting:read" },
      });
      expect(vi.mocked(createMcpServer)).not.toHaveBeenCalled();
    },
  );

  it("the 401 speaks the request's language too, before anything about the caller is known", async () => {
    const res = await ask(path, { headers: { "accept-language": "zh-TW" } });
    expect(res.status).toBe(401);
    expect(((await res.json()) as { message: string }).message).toBe(
      "此請求沒有有效的認證資訊。請重新連接，或在Authorization標頭中傳送有效的存取權杖或金鑰。",
    );
  });
});

describe("the table of refusals", () => {
  it("holds every reason the host writes, and the refusal without one", () => {
    expect([...new Set(ROWS.flatMap((row) => row.error.reason ?? []))].sort()).toEqual(
      [...HOST_REFUSAL_REASONS].sort(),
    );
    expect(ROWS.some((row) => row.error.code === "internal")).toBe(true);
  });
});

describe("a route that is not an MCP entrance", () => {
  it("answers the envelope alone: the sentence is the entrances'", async () => {
    // The Resend receiver reads its body with a parser of its own; a body
    // that claims gzip and does not inflate fails there and reaches the
    // terminal handler, as a broken body on any route outside the entrances
    // does.
    const res = await ask("/webhooks/resend", {
      headers: { "content-encoding": "gzip" },
      body: "",
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: { code: "refused", reason: "malformed_body" } });
  });
});
