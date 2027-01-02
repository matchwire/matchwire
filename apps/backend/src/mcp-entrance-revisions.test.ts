import { EventEmitter, once } from "node:events";
import { type IncomingMessage, request, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import {
  type EditionRegistry,
  editionMetadataSlot,
  loadEdition,
  mcpToolBundleSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneMcpTool, resetEditionState } from "@matchwire/edition/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp } from "./app";
import { listenForTests } from "./testing/listen-for-tests";

/**
 * The two entrances in both families of MCP revisions, on the real app over
 * HTTP: a client that starts with `initialize` is served as it was before the
 * server knew revision 2026-07-28, and a client of that revision is served in
 * it. Most cases send the bytes themselves, so that no SDK client stands
 * between the test and what a connected client really sends.
 *
 * Credential resolution is faked at its seam. The tool that is called is an
 * edition's fake, which answers with the caller it was given, so a call
 * succeeds without a database.
 */

vi.mock("@modelcontextprotocol/server", async (importOriginal) => {
  const sdk = await importOriginal<typeof import("@modelcontextprotocol/server")>();
  return { ...sdk, createMcpHandler: vi.fn(sdk.createMcpHandler) };
});

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));

const ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
/** The caller each secret stands for. */
const CALLERS: Record<string, string> = {
  first: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  second: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
};

vi.mock("@matchwire/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/mcp")>();
  return {
    ...actual,
    resolveViewerContext: vi.fn(async (_db: unknown, secret: string) => {
      const [realm, caller = ""] = secret.split(":");
      return {
        viewer: { organizationId: ORGANIZATION, viewerToken: CALLERS[caller] },
        scopes: caller === "short" ? [] : ["*"],
        personId: caller === "bound" ? CALLERS.first : null,
        realm,
      };
    }),
  };
});

const CURRENT = "2026-07-28";
const OLDER = ["2024-10-07", "2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25"];
const ENTRANCES = [
  { path: "/mcp", realm: "candidate" },
  { path: "/mcp/org", realm: "employer" },
] as const;
const TOOL = "test-ee-tool";
const CLIENT = { name: "mcp-entrance-revisions-test", version: "0" };

/** What the tool waits for before it answers. */
let gate: () => Promise<void>;
const called = vi.fn();
let server: Server;
let base: string;

beforeAll(async () => {
  await loadInlineEdition((registry: EditionRegistry) => {
    registry.register(editionMetadataSlot, {
      name: "@matchwire/mcp-entrance-revisions-test",
      version: "0.0.1",
    });
    registry.register(mcpToolBundleSlot, [
      {
        ...oneMcpTool(),
        outputSchema: { caller: z.string() },
        handler: async (_input: unknown, context: { viewer: { viewerToken: string } }) => {
          called();
          await gate();
          return { caller: context.viewer.viewerToken };
        },
      },
    ]);
  });
  ({ server, base } = await listenForTests(createApp()));
});

beforeEach(() => {
  gate = async () => {};
  called.mockClear();
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  resetEditionState();
  await loadEdition({ env: {} });
});

type Message = {
  id?: unknown;
  result?: Record<string, unknown> & {
    tools?: { name: string }[];
    prompts?: { name: string }[];
    structuredContent?: unknown;
  };
  error?: { code: number; message: string };
};

/** Send one JSON-RPC message and read the one that answers it. */
async function send(
  path: string,
  secret: string,
  message: object,
  headers: Record<string, string> = {},
): Promise<{ status: number; message: Message | undefined }> {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
  });
  const text = await response.text();
  return {
    status: response.status,
    message: parseMessage(text, response.headers.get("content-type")),
  };
}

function parseMessage(text: string, type?: string | null): Message | undefined {
  const json = type?.startsWith("text/event-stream")
    ? text
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length)
    : text;
  return json ? JSON.parse(json) : undefined;
}

const initialize = (protocolVersion: string) => ({
  id: 1,
  method: "initialize",
  params: { protocolVersion, capabilities: {}, clientInfo: CLIENT },
});

/** A request of revision 2026-07-28: each one names its revision and its client. */
function current(method: string, params: Record<string, unknown> = {}) {
  return {
    message: {
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: CURRENT,
          [CLIENT_INFO_META_KEY]: CLIENT,
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    },
    headers: {
      "mcp-protocol-version": CURRENT,
      "mcp-method": method,
      ...(typeof params.name === "string" ? { "mcp-name": params.name } : {}),
    } as Record<string, string>,
  };
}

it("reports an unreadable staff roster without ending the subscription as revoked", async () => {
  // The fake database has no roster, so a bound caller's membership read fails.
  const { message, headers } = current("events/list");
  message.params._meta[CLIENT_CAPABILITIES_META_KEY] = {
    extensions: { "io.modelcontextprotocol/events": {} },
  };
  const answer = await send("/mcp/org", "employer:bound", message, headers);
  expect(answer.message?.error?.code).toBe(-32603);
});

const CALL = { name: TOOL, arguments: {} };
const names = (items: { name: string }[] | undefined) => items?.map((item) => item.name).sort();

/** fetch decodes gzip automatically. Read the bytes before a client can decode them. */
async function rawPost(
  path: string,
  secret: string,
  body: object,
  headers: Record<string, string>,
  encoding?: string,
  signal?: AbortSignal,
) {
  const req = request(base + path, {
    method: "POST",
    signal,
    headers: {
      authorization: `Bearer ${secret}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(encoding === undefined ? {} : { "accept-encoding": encoding }),
      ...headers,
    },
  });
  const response = once(req, "response");
  req.end(JSON.stringify(body));
  const [res] = (await response) as [IncomingMessage];
  const chunks: Buffer[] = [];
  for await (const chunk of res) chunks.push(chunk);
  return { status: res.statusCode, headers: res.headers, bytes: Buffer.concat(chunks) };
}

function listRequest(revision: string, params = {}) {
  const { message, headers } =
    revision === CURRENT
      ? current("tools/list", params)
      : {
          message: { id: 1, method: "tools/list", params },
          headers: { "mcp-protocol-version": revision },
        };
  return { body: { jsonrpc: "2.0", ...message }, headers };
}

describe.each(ENTRANCES)("tool list transfer on $path", ({ path, realm }) => {
  it.each(["2025-11-25", CURRENT])("negotiates only a successful list in %s", async (revision) => {
    // Each family starts with a separate cold memo slot. A warm slot ignores the cursor.
    const older = revision !== CURRENT;
    const secret = `${realm}:${older ? "bound" : "first"}`;
    const { body, headers } = listRequest(revision);
    const post = (request: object, encoding?: string) =>
      rawPost(path, secret, request, headers, encoding);
    const failed = await post(listRequest(revision, { cursor: 3 }).body, "gzip");
    expect(failed.status).toBe(200);
    expect(failed.headers["content-encoding"]).toBeUndefined();
    expect(failed.headers.vary).toBeUndefined();
    expect(parseMessage(failed.bytes.toString(), failed.headers["content-type"])?.error?.code).toBe(
      -32602,
    );
    let length: number | undefined;
    for (const [id, encoding] of [
      [1, "gzip"],
      [2, "*"],
    ] as const) {
      const msg = { ...body, id };
      // Both IDs occupy one byte. Supply the previous length on the warm hit.
      server.prependOnceListener("request", (_req, res) => {
        res.setHeader("Vary", "Origin");
        if (length !== undefined) res.setHeader("Content-Length", length);
      });
      const zipped = await post(msg, encoding);
      expect(zipped.status).toBe(200);
      expect(zipped.headers["content-encoding"]).toBe("gzip");
      expect(zipped.headers["content-length"]).toBeUndefined();
      expect(zipped.headers.vary).toBe("Origin, Accept-Encoding");
      expect(zipped.headers["content-type"]).toContain(
        older ? "text/event-stream" : "application/json",
      );
      if (older) expect(zipped.headers["cache-control"]).toBe("no-cache, no-transform");
      const decoded = gunzipSync(zipped.bytes);
      length = decoded.length;
      const plain = await post(msg, "identity");
      expect(plain.headers.vary).toBe("Accept-Encoding");
      expect(plain.headers["content-encoding"]).toBeUndefined();
      expect(decoded.equals(plain.bytes)).toBe(true);
      expect(zipped.bytes.length).toBeLessThan(decoded.length * 0.3);
      const answer = parseMessage(decoded.toString(), zipped.headers["content-type"]);
      expect(answer?.id).toBe(id);
      expect(names(answer?.result?.tools)).toContain(TOOL);
    }
    for (const encoding of [undefined, "", "br", "gzip;q=0, *;q=1", "gzip;q=0.3, identity;q=0.9"]) {
      const plain = await post(body, encoding);
      expect(plain.status).toBe(200);
      expect(plain.headers.vary).toBe("Accept-Encoding");
      expect(plain.headers["content-encoding"]).toBeUndefined();
    }
    server.prependOnceListener("request", (_req, res) => res.setHeader("Vary", "*"));
    expect((await post(body, "gzip")).headers.vary).toBe("*");
    server.prependOnceListener("request", (_req, res) =>
      res.setHeader("Content-Encoding", "identity"),
    );
    const encoded = await post(body, "gzip");
    expect(encoded.headers["content-encoding"]).toBe("identity");
    expect(encoded.headers.vary).toBeUndefined();
  });

  it("leaves refusals, batches, notifications, calls and discovery alone", async () => {
    const { body, headers } = listRequest(CURRENT);
    const older = listRequest("2025-11-25");
    const call = current("tools/call", CALL);
    const discovery = current("server/discover");
    for (const [payload, sent, status] of [
      [{ ...body, params: {} }, headers, 400],
      [[older.body], older.headers, 200],
      [{ jsonrpc: "2.0", method: "tools/list" }, older.headers, 202],
      [{ jsonrpc: "2.0", ...call.message }, call.headers, 200],
      [{ jsonrpc: "2.0", ...discovery.message }, discovery.headers, 200],
    ] as const) {
      const answer = await rawPost(path, `${realm}:first`, payload, sent, "gzip");
      expect(answer.status).toBe(status);
      expect(answer.headers["content-encoding"]).toBeUndefined();
      expect(answer.headers.vary).toBeUndefined();
    }
    const refused = await rawPost(
      path,
      `${realm}:short`,
      { jsonrpc: "2.0", ...call.message },
      call.headers,
      "gzip",
    );
    expect(refused.status).toBe(403);
    expect(refused.headers["content-encoding"]).toBeUndefined();
  });
});

it("cancels the SDK reader when the client leaves before the first bytes", async () => {
  const { body, headers } = listRequest("2025-11-25");
  const stream = new EventEmitter();
  const cancelled = once(stream, "cancel");
  const controller = new AbortController();
  const sdk = await vi.importActual<typeof import("@modelcontextprotocol/server")>(
    "@modelcontextprotocol/server",
  );
  vi.mocked(createMcpHandler).mockImplementationOnce((...args) => ({
    ...sdk.createMcpHandler(...args),
    fetch: async () =>
      new Response(
        new ReadableStream(
          {
            pull() {
              stream.emit("read");
            },
            cancel() {
              stream.emit("cancel");
            },
          },
          { highWaterMark: 0 },
        ),
      ),
  }));
  const pending = rawPost("/mcp", "candidate:first", body, headers, "gzip", controller.signal);
  await once(stream, "read");
  controller.abort();
  await expect(pending).rejects.toMatchObject({ code: "ABORT_ERR" });
  await cancelled;
  const again = await rawPost("/mcp", "candidate:first", body, headers, "gzip");
  expect(again.headers["content-encoding"]).toBe("gzip");
  expect(gunzipSync(again.bytes).toString()).toContain(TOOL);
});

describe.each(ENTRANCES)("the MCP entrance $path", ({ path, realm }) => {
  const secret = `${realm}:first`;
  const ask = (method: string, params?: Record<string, unknown>) => {
    const { message, headers } = current(method, params);
    return send(path, secret, message, headers);
  };

  it.each(OLDER)("a client of revision %s connects, lists and calls", async (revision) => {
    const started = await send(path, secret, initialize(revision));
    expect(started.status).toBe(200);
    expect(started.message?.result).toMatchObject({
      protocolVersion: revision,
      serverInfo: { name: "matchwire", title: "matchwire" },
    });

    // The header is as old as revision 2025-06-18; the ones before it send none.
    const headers = revision >= "2025-06-18" ? { "mcp-protocol-version": revision } : undefined;
    const ready = await send(path, secret, { method: "notifications/initialized" }, headers);
    expect(ready).toEqual({ status: 202, message: undefined });

    const listed = await send(path, secret, { id: 2, method: "tools/list" }, headers);
    expect(listed.status).toBe(200);
    expect(names(listed.message?.result?.tools)).toContain(TOOL);
    // What only the current revision knows is not sent to an older client.
    expect(Object.keys(listed.message?.result ?? {})).toEqual(["tools"]);

    const answer = await send(path, secret, { id: 3, method: "tools/call", params: CALL }, headers);
    expect(answer.status).toBe(200);
    expect(answer.message?.id).toBe(3);
    expect(answer.message?.result?.structuredContent).toEqual({ caller: CALLERS.first });
    expect(Object.keys(answer.message?.result ?? {}).sort()).toEqual([
      "content",
      "structuredContent",
    ]);
  });

  it("an initialize that asks for revision 2026-07-28 is answered with 2025-11-25", async () => {
    const started = await send(path, secret, initialize(CURRENT));
    expect(started.status).toBe(200);
    expect(started.message?.result?.protocolVersion).toBe("2025-11-25");
  });

  it("a client of revision 2026-07-28 discovers, lists and calls, and may keep the lists five minutes", async () => {
    const kept = { cacheScope: "private", ttlMs: 300_000 };
    const discovered = await ask("server/discover");
    expect(discovered.status).toBe(200);
    expect(discovered.message?.result).toMatchObject({ supportedVersions: [CURRENT], ...kept });

    const listed = await ask("tools/list");
    expect(listed.status).toBe(200);
    expect(listed.message?.result).toMatchObject(kept);

    const answer = await ask("tools/call", CALL);
    expect(answer.status).toBe(200);
    expect(answer.message?.result?.structuredContent).toEqual({ caller: CALLERS.first });
    expect(answer.message?.result).not.toHaveProperty("ttlMs");
  });

  it("both families are shown the same tools and the same instructions", async () => {
    const older = { "mcp-protocol-version": "2025-11-25" };
    const started = await send(path, secret, initialize("2025-11-25"));
    const discovered = await ask("server/discover");
    expect(discovered.message?.result?.instructions).toBe(started.message?.result?.instructions);
    expect(started.message?.result?.capabilities).not.toHaveProperty("extensions");
    expect(discovered.message?.result?.capabilities).toEqual({
      ...(started.message?.result?.capabilities as object),
      extensions: { "io.modelcontextprotocol/events": {} },
    });
    expect((await ask("events/list")).message?.error?.code).toBe(-32021);
    const legacy = await send(
      path,
      `${realm}:short`,
      { id: 3, method: "events/list", params: {} },
      older,
    );
    expect(legacy.message?.error?.code).toBe(-32601);

    const before = await send(path, secret, { id: 2, method: "tools/list" }, older);
    const now = await ask("tools/list");
    expect(now.message?.result?.tools).toEqual(before.message?.result?.tools);
  });

  it("the SDK's own client, left to choose, speaks 2026-07-28", async () => {
    const client = new Client(CLIENT, { versionNegotiation: { mode: "auto" } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}${path}`), {
        requestInit: { headers: { authorization: `Bearer ${secret}` } },
      }),
    );
    try {
      expect(client.getNegotiatedProtocolVersion()).toBe(CURRENT);
      expect(names((await client.listTools()).tools)).toContain(TOOL);
      expect((await client.callTool(CALL)).structuredContent).toEqual({ caller: CALLERS.first });
    } finally {
      await client.close();
    }
  });

  it("a request of 2026-07-28 without its envelope or its method header is 400 and calls nothing", async () => {
    const { message, headers } = current("tools/call", CALL);
    const { "mcp-method": _method, ...unnamed } = headers;
    const bare = { ...message, params: CALL };
    for (const [body, sent] of [
      [bare, headers],
      [message, unnamed],
    ] as const) {
      const refused = await send(path, secret, body, sent);
      expect(refused.status).toBe(400);
      expect(refused.message?.error?.code).toEqual(expect.any(Number));
    }
    expect(called).not.toHaveBeenCalled();
  });

  it("a subscription is refused at once, because no list here changes", async () => {
    const refused = await ask("subscriptions/listen", {
      notifications: { toolsListChanged: true },
    });
    // Read to its end: a stream left open would never resolve this.
    expect(refused.message?.error?.code).toBe(-32603);
  });

  it.each(["2025-11-25", CURRENT])(
    "two calls of revision %s at the same time each see their own caller",
    async (revision) => {
      let waiting = 0;
      let release = () => {};
      const both = new Promise<void>((resolve) => {
        release = resolve;
      });
      gate = async () => {
        waiting += 1;
        if (waiting === 2) release();
        await both;
      };
      const { message, headers } =
        revision === CURRENT
          ? current("tools/call", CALL)
          : {
              message: { id: 1, method: "tools/call", params: CALL },
              headers: { "mcp-protocol-version": revision },
            };
      const answers = await Promise.all(
        ["first", "second"].map((who) => send(path, `${realm}:${who}`, message, headers)),
      );
      expect(answers.map((answer) => answer.message?.result?.structuredContent)).toEqual([
        { caller: CALLERS.first },
        { caller: CALLERS.second },
      ]);
    },
  );
});

describe("prompts, which only the candidate entrance has", () => {
  const older = { "mcp-protocol-version": "2025-11-25" };

  it("/mcp lists and gives them in both families", async () => {
    const before = await send("/mcp", "candidate:first", { id: 2, method: "prompts/list" }, older);
    const listing = current("prompts/list");
    const now = await send("/mcp", "candidate:first", listing.message, listing.headers);
    expect(names(before.message?.result?.prompts)?.length).toBeGreaterThan(0);
    expect(now.message?.result?.prompts).toEqual(before.message?.result?.prompts);
    expect(now.message?.result).toMatchObject({ cacheScope: "private", ttlMs: 300_000 });

    const [name = ""] = names(before.message?.result?.prompts) ?? [];
    const getting = current("prompts/get", { name });
    const got = await send("/mcp", "candidate:first", getting.message, getting.headers);
    expect(got.status).toBe(200);
    expect(got.message?.result?.messages).toHaveLength(1);
  });

  it("/mcp/org answers that it has no such method, and the client goes on", async () => {
    const before = await send(
      "/mcp/org",
      "employer:first",
      { id: 2, method: "prompts/list" },
      older,
    );
    expect(before.status).toBe(200);
    expect(before.message?.error).toMatchObject({ code: -32601, message: "Method not found" });
    const listing = current("prompts/list");
    const now = await send("/mcp/org", "employer:first", listing.message, listing.headers);
    expect(now.status).toBe(404);
    expect(now.message?.error).toMatchObject({ code: -32601, message: "Method not found" });

    for (const mode of ["legacy", "auto"] as const) {
      const client = new Client(CLIENT, { versionNegotiation: { mode } });
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${base}/mcp/org`), {
          requestInit: { headers: { authorization: "Bearer employer:first" } },
        }),
      );
      try {
        // Asked past the client's own check, which would send nothing.
        await expect(
          client.request({ method: "prompts/list" }, z.unknown() as never),
        ).rejects.toThrow(/Method not found/);
        expect(names((await client.listTools()).tools)).toContain(TOOL);
      } finally {
        await client.close();
      }
    }
  });
});
