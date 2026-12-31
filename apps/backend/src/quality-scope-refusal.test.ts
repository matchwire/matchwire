import { afterEach, expect, it, vi } from "vitest";
import { scopeRefusalObserver } from "./testing/quality-scope-refusal";

const endpoint = "http://127.0.0.1:43210/mcp";
const authorization = "Bearer synthetic-fixture";
const scope = "notification:read";
const challenge = `Bearer error="insufficient_scope", scope="intent:read ${scope}"`;
/** The envelope: what the reader hands on, and what a stored record holds. */
const envelope = {
  error: { code: "forbidden", reason: "insufficient_scope", details: { requiredScope: scope } },
};
/** What the entrance writes: the envelope and one sentence beside it. */
const body = {
  ...envelope,
  message: `This credential lacks the scope the call needs (${scope}).`,
};
const observer = () => scopeRefusalObserver({ endpoint, authorization, scopes: ["intent:read"] });
const signal = () => new AbortController().signal;
function response(
  options: {
    status?: number;
    header?: string;
    body?: string | ReadableStream<Uint8Array>;
    url?: string;
    type?: string;
  } = {},
) {
  const r = new Response(options.body ?? JSON.stringify(body), {
    status: options.status ?? 403,
    headers: {
      "www-authenticate": options.header ?? challenge,
      "content-type": options.type ?? "application/json",
    },
  });
  Object.defineProperty(r, "url", { value: options.url ?? endpoint });
  return r;
}
function post(name = "get_patrol_digest", args = { personId: "synthetic-person" }) {
  return {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  };
}
function call(o = observer(), input = post(), target = endpoint, abort = signal()) {
  return o.observe(
    "get_patrol_digest",
    { personId: "synthetic-person" },
    async () => {
      const r = await o.fetch(target, input);
      if (!r.ok) throw new Error("SDK transport failure");
      return { content: [] };
    },
    abort,
  );
}
afterEach(() => vi.unstubAllGlobals());

it("hands the same bound single POST's scope refusal to the observation caller only", async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
  vi.stubGlobal("fetch", fetch);
  const result = await call();
  // The sentence is not handed on: the observation is the bare envelope, byte
  // for byte.
  expect(result).toEqual({
    isError: true,
    content: [{ type: "text", text: JSON.stringify(envelope) }],
  });
  expect(JSON.stringify(envelope)).toBe(
    '{"error":{"code":"forbidden","reason":"insufficient_scope","details":{"requiredScope":"notification:read"}}}',
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
  const normal = await observer().fetch(endpoint, post());
  expect(normal.status).toBe(403);
  await normal.body?.cancel();
});

it.each([
  ["401", { status: 401 }],
  ["server failure", { status: 500 }],
  ["bare403", { header: "Bearer" }],
  ["wrong challenge error", { header: challenge.replace("insufficient_scope", "invalid_token") }],
  ["duplicate parameter", { header: `${challenge}, error="insufficient_scope"` }],
  ["unparsed junk", { header: `${challenge}, ignored="value"` }],
  ["malformed challenge", { header: `${challenge}"` }],
  ["scope disagreement", { header: challenge.replace(scope, "profile:read") }],
  ["grant narrowed", { header: `Bearer error="insufficient_scope", scope="${scope}"` }],
  ["grant widened", { header: challenge.replace(scope, `${scope} search:read`) }],
  ["duplicate scope", { header: challenge.replace(scope, `${scope} ${scope}`) }],
  [
    "wrong metadata",
    {
      header: `${challenge}, resource_metadata="http://127.0.0.1:43210/.well-known/oauth-protected-resource/mcp/org"`,
    },
  ],
  ["oversize header", { header: " ".repeat(4097) }],
  ["missing body", { body: "" }],
  ["malformed JSON", { body: "{" }],
  ["duplicate error", { body: `{"error":{"code":"internal"},${JSON.stringify(body).slice(1)}` }],
  [
    "duplicate reason",
    { body: JSON.stringify(body).replace('"reason":', '"reason":"invalid_token","reason":') },
  ],
  [
    "escaped duplicate scope",
    {
      body: JSON.stringify(body).replace(
        '"requiredScope":',
        '"required\\u0053cope":"intent:read","requiredScope":',
      ),
    },
  ],
  [
    "wrong reason",
    { body: JSON.stringify(body).replace("insufficient_scope", "persona_mismatch") },
  ],
  ["wrong code", { body: JSON.stringify(body).replace("forbidden", "internal") }],
  ["no sentence", { body: JSON.stringify(envelope) }],
  ["an empty sentence", { body: JSON.stringify({ ...envelope, message: "" }) }],
  ["a sentence that is not text", { body: JSON.stringify({ ...envelope, message: 1 }) }],
  ["a duplicate sentence", { body: `${JSON.stringify(body).slice(0, -1)},"message":"x"}` }],
  ["a member beside the two", { body: JSON.stringify({ ...body, detail: "x" }) }],
  ["unknown scope", { body: JSON.stringify(body).replace(scope, "unknown:read") }],
  ["already granted", { body: JSON.stringify(body).replace(scope, "intent:read") }],
  ["oversize body", { body: " ".repeat(16385) }],
  ["wrong media type", { type: "text/plain" }],
  ["wrong response endpoint", { url: `${endpoint}/other` }],
] as const)("does not normalize %s", async (_name, options) => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => response(options)),
  );
  await expect(call()).rejects.toThrow();
});

it.each([
  ["/mcp", "/.well-known/oauth-protected-resource"],
  ["/mcp/org", "/.well-known/oauth-protected-resource/mcp/org"],
])(
  "accepts the actual metadata path for %s with noncanonical JSON formatting",
  async (resource, metadata) => {
    const url = `http://127.0.0.1:43210${resource}`;
    const o = scopeRefusalObserver({ endpoint: url, authorization, scopes: ["intent:read"] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        response({
          url,
          header: `${challenge}, resource_metadata="http://127.0.0.1:43210${metadata}"`,
          body: JSON.stringify(body, null, 2),
        }),
      ),
    );
    await expect(call(o, post(), url)).resolves.toMatchObject({ isError: true });
  },
);

it("rejects the candidate metadata path with a spurious resource suffix", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      response({
        header: `${challenge}, resource_metadata="http://127.0.0.1:43210/.well-known/oauth-protected-resource/mcp"`,
      }),
    ),
  );
  await expect(call()).rejects.toThrow();
});

it.each(["name", "args", "method", "id", "actor", "endpoint"])(
  "rejects unbound %s before sending",
  async (kind) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => response());
    vi.stubGlobal("fetch", fetch);
    const input = post();
    const wire = JSON.parse(input.body);
    if (kind === "name") wire.params.name = "other";
    if (kind === "args") wire.params.arguments.personId = "other";
    if (kind === "id") wire.id = null;
    if (kind === "method") wire.method = "tools/list";
    if (kind === "actor") input.headers.authorization = "Bearer other";
    input.body = JSON.stringify(wire);
    await expect(
      call(observer(), input, kind === "endpoint" ? `${endpoint}/other` : endpoint),
    ).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("does not mix simultaneous call contexts or their delayed responses", async () => {
  let release: (() => void) | undefined;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (++started === 1) {
        await paused;
        return response();
      }
      return response({ header: "Bearer" });
    }),
  );
  const o = observer();
  const first = call(o);
  await expect(call(o)).rejects.toThrow();
  release?.();
  await expect(first).resolves.toMatchObject({ isError: true });
  expect(started).toBe(2);
});

it("cancels and joins an unfinished body without turning it into a refusal", async () => {
  const cancelled = vi.fn();
  const abort = new AbortController();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      response({
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{"));
            queueMicrotask(() => abort.abort());
          },
          cancel: cancelled,
        }),
      }),
    ),
  );
  await expect(call(observer(), post(), endpoint, abort.signal)).rejects.toThrow();
  expect(cancelled).toHaveBeenCalledTimes(1);
});

it("preserves communication failure and refuses any second POST in one operation", async () => {
  const fetch = vi.fn(async () => {
    throw new Error("unavailable");
  });
  vi.stubGlobal("fetch", fetch);
  const o = observer();
  await expect(
    o.observe(
      "get_patrol_digest",
      { personId: "synthetic-person" },
      async () => {
        await o.fetch(endpoint, post()).catch(() => {});
        await o.fetch(endpoint, post());
        return { content: [] };
      },
      signal(),
    ),
  ).rejects.toThrow("duplicate observation request");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("R2: reads the entrance's exact 401 as a refusal only while SQL says the connection is revoked", async () => {
  const refused = {
    error: { code: "forbidden", reason: "unauthenticated" },
    message: "No valid credential came with this request.",
  };
  const unauthorized = (options: Parameters<typeof response>[0] = {}) =>
    response({ status: 401, body: JSON.stringify(refused), ...options });
  const observing = (revoked?: () => Promise<boolean>) =>
    scopeRefusalObserver({ endpoint, authorization, scopes: ["intent:read"], revoked });
  const revoked = vi.fn(async () => true);
  vi.stubGlobal(
    "fetch",
    vi.fn<typeof globalThis.fetch>(async () => unauthorized()),
  );
  const observed = await call(observing(revoked));
  expect(observed).toEqual({
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify({ error: { code: "forbidden", reason: "connection_revoked" } }),
      },
    ],
  });
  expect(revoked).toHaveBeenCalledTimes(1);
  // The same answer for a connection that still stands, or that nobody can ask about,
  // stays the transport failure it always was.
  await expect(call(observing(async () => false))).rejects.toThrow("SDK transport failure");
  await expect(call(observing())).rejects.toThrow("SDK transport failure");
  await expect(
    call(
      observing(async () => {
        throw new Error("unreadable");
      }),
    ),
  ).rejects.toThrow("unreadable");
  // Any other 401 is not the entrance's answer, whatever SQL says.
  for (const other of [
    unauthorized({ body: JSON.stringify({ ...refused, detail: "expired" }) }),
    unauthorized({
      body: JSON.stringify({
        ...refused,
        error: { ...refused.error, details: { why: "expired" } },
      }),
    }),
    unauthorized({
      body: JSON.stringify({ ...refused, error: { code: "forbidden", reason: "invalid_token" } }),
    }),
    unauthorized({
      body: JSON.stringify({ ...refused, error: { code: "refused", reason: "unauthenticated" } }),
    }),
    unauthorized({ body: JSON.stringify({ error: refused.error }) }),
    unauthorized({ body: JSON.stringify({ ...refused, message: "" }) }),
    // The body this entrance wrote before it spoke the envelope.
    unauthorized({ body: JSON.stringify({ error: "unauthorized" }) }),
    unauthorized({ body: JSON.stringify({ error: "invalid_token" }) }),
    unauthorized({ body: "unauthorized" }),
    unauthorized({ body: "x".repeat(17 * 1024) }),
    unauthorized({ type: "text/plain" }),
    unauthorized({ url: "http://127.0.0.1:43210/other" }),
  ]) {
    vi.stubGlobal(
      "fetch",
      vi.fn<typeof globalThis.fetch>(async () => other),
    );
    const asked = vi.fn(async () => true);
    await expect(call(observing(asked))).rejects.toThrow("SDK transport failure");
    expect(asked).not.toHaveBeenCalled();
  }
});
