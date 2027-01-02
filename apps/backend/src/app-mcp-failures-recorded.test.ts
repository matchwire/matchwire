import { request, type Server } from "node:http";
import {
  type EditionRegistry,
  editionMetadataSlot,
  type HttpRouteContribution,
  httpRouteBundleSlot,
  loadEdition,
  mcpToolBundleSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneHttpRoute,
  oneMcpTool,
  resetEditionState,
} from "@matchwire/edition/testing";
import { createMcpServer, renderHostRefusal, toolErrorEnvelopeOf } from "@matchwire/mcp";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import * as Sentry from "@sentry/node";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "./app";
import { listenForTests } from "./testing/listen-for-tests";

/**
 * The failures an MCP caller hears only as `internal`, or as the entrance's
 * bare 503 and 500, each leave one stderr record and one event — asked of the
 * real app and the real SDK, as app-edition-routes-reported.test.ts asks it:
 * an initialized client, `beforeSend` as the last stop before a transport
 * that sends nothing. A recorder standing in for `captureException` could not
 * see the app forget to hand the tracker to the server it builds.
 *
 * Credential resolution is faked at its seam, and the database is one nothing
 * can be read from.
 */

const ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PERSON = "11111111-1111-4111-8111-111111111111";
const JOB = "22222222-2222-4222-8222-222222222222";
const KEY_SECRET = "unit-secret-key";
const STAFF_SECRET = "unit-secret-staff";
const BOOM_SECRET = "unit-secret-boom";
/** A value a request carries, nowhere in any expectation but its own absence. */
const MARK = "probe-request-mark-3fd07a";

vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(
    () =>
      new Proxy(
        {},
        {
          get() {
            throw new Error("database unreachable");
          },
        },
      ) as never,
  ),
}));
vi.mock("@matchwire/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/mcp")>();
  return {
    ...actual,
    createMcpServer: vi.fn(actual.createMcpServer),
    resolveViewerContext: vi.fn(async (_db: unknown, secret: string) => {
      if (secret === BOOM_SECRET) throw new Error("credential store unreachable");
      const viewer = { organizationId: ORGANIZATION, viewerToken: VIEWER };
      if (secret === "file-test")
        return { viewer, scopes: ["material:write"], personId: PERSON, realm: "candidate" };
      if (secret === KEY_SECRET) {
        return { viewer, scopes: ["*"], personId: null, realm: "employer" };
      }
      if (secret === STAFF_SECRET) {
        return { viewer, scopes: ["*"], personId: PERSON, realm: "employer" };
      }
      return null;
    }),
  };
});

/** Every event the client was about to send. */
const events: Sentry.ErrorEvent[] = [];
const stderr = vi.fn();
let server: Server | undefined;

beforeAll(() => {
  process.env.OPENAI_API_KEY = "";
  delete process.env.MW_PUBLIC_BACKEND_URL;
  delete process.env.MW_PUBLIC_WEB_URL;
  Sentry.init({
    dsn: "https://public@sentry.invalid/1",
    defaultIntegrations: false,
    integrations: [Sentry.linkedErrorsIntegration()],
    skipOpenTelemetrySetup: true,
    sendClientReports: false,
    transport: () => ({ send: async () => ({}), flush: async () => true }),
    beforeSend: (event) => {
      events.push(event);
      return null;
    },
  });
});

beforeEach(() => {
  events.length = 0;
  stderr.mockReset();
  vi.spyOn(console, "error").mockImplementation(stderr);
  vi.spyOn(console, "info").mockImplementation(() => {});
});

afterEach(async () => {
  vi.restoreAllMocks();
  await new Promise<void>((resolve) =>
    server === undefined ? resolve() : server.close(() => resolve()),
  );
  server = undefined;
  resetEditionState();
  await loadEdition({ env: {} });
});

afterAll(async () => {
  await Sentry.close();
});

async function serve(): Promise<string> {
  const listening = await listenForTests(createApp());
  server = listening.server;
  return listening.base;
}

/** The one record written, as its lines, and the one event's tags and message. */
async function theRecord() {
  await Sentry.flush();
  expect(stderr).toHaveBeenCalledOnce();
  expect(events).toHaveLength(1);
  const [written] = stderr.mock.calls[0] ?? [];
  return {
    lines: (written as string).split("\n"),
    tags: events[0]?.tags,
    reported: events[0]?.exception?.values?.at(-1)?.value,
    /** Everything written and everything about to be sent, as one text. */
    everything: `${written}\n${JSON.stringify(events)}`,
  };
}

async function callMatch(base: string, path: string, secret: string) {
  const transport = new StreamableHTTPClientTransport(new URL(`${base}${path}`), {
    requestInit: { headers: { authorization: `Bearer ${secret}` } },
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(transport);
  try {
    return await client.callTool({ name: "match", arguments: { jobId: JOB, query: MARK } });
  } finally {
    await client.close();
  }
}

// Which stage a tool call failed at is the registry's own (packages/mcp);
// what is seen here is that the app handed its tracker to the server it built.
it("a tool call answered internal: the answer stands, with one record and one event", async () => {
  const result = await callMatch(await serve(), "/mcp/org", KEY_SECRET);
  expect(result.isError).toBe(true);
  expect(toolErrorEnvelopeOf(result)).toEqual({ error: { code: "internal" } });
  expect((result.content as Array<{ text: string }>)[0]?.text).toBe("match failed");

  const { lines, tags, reported, everything } = await theRecord();
  expect(lines.slice(0, 2)).toEqual([
    "mcp internal failure: handler tool=match",
    "Error: database unreachable",
  ]);
  expect(tags).toEqual({ mcp_stage: "handler", mcp_tool: "match" });
  expect(reported).toBe("database unreachable");
  expect(everything).not.toContain(MARK);
  expect(everything).not.toContain(KEY_SECRET);
});

describe("the entrance cannot resolve the credential", () => {
  it.each(["/mcp", "/mcp/org"])(
    "%s: 503 as before, with one record and one event",
    async (path) => {
      const res = await fetch(`${await serve()}${path}?probe=${MARK}`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${BOOM_SECRET}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { note: MARK },
        }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({
        error: { code: "unavailable", reason: "auth_unavailable" },
        message: renderHostRefusal({ code: "unavailable", reason: "auth_unavailable" }),
      });

      const { lines, tags, everything } = await theRecord();
      expect(lines.slice(0, 2)).toEqual([
        `mcp internal failure: auth route=${path}`,
        "Error: credential store unreachable",
      ]);
      expect(tags).toEqual({ mcp_stage: "auth", mcp_route: path });
      expect(everything).not.toContain(MARK);
      expect(everything).not.toContain(BOOM_SECRET);
    },
  );
});

describe("the server cannot be built or handed the request", () => {
  const ask = (base: string, headers: Record<string, string>, message: object) =>
    fetch(`${base}/mcp?probe=${MARK}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${KEY_SECRET}`,
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...message }),
    });
  const CLIENT = { name: "test-client", version: "0.0.0" };
  const initialize = (base: string) =>
    ask(
      base,
      {},
      {
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: CLIENT },
      },
    );
  const discover = (base: string) =>
    ask(
      base,
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
      {
        method: "server/discover",
        params: {
          _meta: {
            [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
            [CLIENT_INFO_META_KEY]: CLIENT,
            [CLIENT_CAPABILITIES_META_KEY]: {},
          },
        },
      },
    );

  it.each([
    ["the server cannot be built", "initialize", initialize, "build"],
    ["the server cannot be built", "server/discover", discover, "build"],
    ["the server cannot be connected", "initialize", initialize, "connect"],
    ["the server cannot be connected", "server/discover", discover, "connect"],
  ])(
    "%s for %s: 500 internal as before, with one record and one event",
    async (_label, _method, send, stage) => {
      const real = vi.mocked(createMcpServer).getMockImplementation();
      vi.mocked(createMcpServer).mockImplementationOnce((...built) => {
        const mcp = real?.(...built);
        if (stage === "build" || mcp === undefined) throw new Error("wiring broke");
        const connect = async () => {
          throw new Error("wiring broke");
        };
        return Object.assign(mcp, { connect });
      });
      const res = await send(await serve());
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: { code: "internal" },
        message: renderHostRefusal({ code: "internal" }),
      });

      const { lines, tags, everything } = await theRecord();
      expect(lines.slice(0, 2)).toEqual([
        "mcp internal failure: server route=/mcp",
        "Error: wiring broke",
      ]);
      expect(tags).toEqual({ mcp_stage: "server", mcp_route: "/mcp" });
      expect(everything).not.toContain(MARK);
    },
  );

  it("after the response is begun: nothing more is written to it, and the record is still made", async () => {
    let release = () => {};
    const received = new Promise<void>((resolve) => {
      release = resolve;
    });
    // A server whose connection swaps the transport's own request handling
    // for one whose answer begins and then breaks off.
    vi.mocked(createMcpServer).mockImplementationOnce(
      () =>
        ({
          close: async () => {},
          connect: async (transport: { handleRequest: unknown }) => {
            let begun = false;
            transport.handleRequest = async () =>
              new Response(
                new ReadableStream({
                  async pull(controller) {
                    if (begun) {
                      await received;
                      controller.error(new Error("stream broke"));
                      return;
                    }
                    begun = true;
                    controller.enqueue(new TextEncoder().encode("begun"));
                  },
                }),
              );
          },
        }) as never,
    );
    const res = await initialize(await serve());
    expect(res.status).toBe(200);
    const reader = res.body?.getReader();
    expect(new TextDecoder().decode((await reader?.read())?.value)).toBe("begun");
    release();
    // Cut off, not ended: the client can tell that the answer is not whole.
    await expect(reader?.read()).rejects.toThrow();

    const { lines, tags } = await theRecord();
    expect(lines.slice(0, 2)).toEqual([
      "mcp internal failure: server route=/mcp",
      "Error: stream broke",
    ]);
    expect(tags).toEqual({ mcp_stage: "server", mcp_route: "/mcp" });
  });
});

describe("a client that leaves before its answer", () => {
  it.each(["legacy", "auto"] as const)(
    "is no failure of the server: nothing is recorded (version negotiation: %s)",
    async (mode) => {
      let release = () => {};
      const answered = new Promise<void>((resolve) => {
        release = resolve;
      });
      const handler = vi.fn(async () => {
        await answered;
        return {};
      });
      await loadInlineEdition((registry: EditionRegistry) => {
        registry.register(editionMetadataSlot, {
          name: "@matchwire/app-mcp-failures-recorded-test",
          version: "0.0.1",
        });
        registry.register(mcpToolBundleSlot, [{ ...oneMcpTool(), handler }]);
      });
      const client = new Client(
        { name: "test-client", version: "0.0.0" },
        { versionNegotiation: { mode } },
      );
      await client.connect(
        new StreamableHTTPClientTransport(new URL(`${await serve()}/mcp/org`), {
          requestInit: { headers: { authorization: `Bearer ${KEY_SECRET}` } },
        }),
      );
      const call = client.callTool({ name: "test-ee-tool", arguments: {} });
      const left = expect(call).rejects.toThrow();
      await vi.waitFor(() => expect(handler).toHaveBeenCalledOnce());
      await client.close();
      await left;
      release();
      // Long enough for the answer to meet the connection that is gone.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await Sentry.flush();
      expect(stderr).not.toHaveBeenCalled();
      expect(events).toEqual([]);
    },
  );
});

it.each([
  ["a Host header that is no address", "/mcp", "not an address"],
  [
    "a request target that carries its own address",
    "http://example.com:8080/mcp",
    "example.com:8080",
  ],
])("%s is answered, and is no failure of the server", async (_label, path, host) => {
  const { port } = new URL(await serve());
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  const status = await new Promise((resolve, reject) => {
    request(
      {
        port,
        host: "127.0.0.1",
        path,
        method: "POST",
        headers: {
          host,
          authorization: `Bearer ${KEY_SECRET}`,
          accept: "application/json, text/event-stream",
          "content-type": "application/json",
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    )
      .on("error", reject)
      .end(body);
  });
  expect(status).toBe(200);
  await Sentry.flush();
  expect(stderr).not.toHaveBeenCalled();
  expect(events).toEqual([]);
});

describe("a bearer route the EE module added", () => {
  /** Boot a module with one bearer route and ask it with `secret`. */
  async function ask(secret: string) {
    const fake = oneHttpRoute();
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, {
        name: "@matchwire/app-mcp-failures-recorded-test",
        version: "0.0.1",
      });
      registry.register(httpRouteBundleSlot, [
        { ...fake, access: { kind: "bearer", scope: "search:read", oauthStores: "both" } },
      ] as readonly HttpRouteContribution[]);
    });
    const res = await fetch(`${await serve()}/test-ee-route?probe=${MARK}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify({ note: MARK }),
    });
    return { res, calls: fake.calls };
  }

  it.each([
    ["the credential cannot be resolved", BOOM_SECRET, "auth", "credential store unreachable"],
    ["the seat of the staff member cannot be read", STAFF_SECRET, "seat", "database unreachable"],
  ])("%s: 503 as before, with one record and one event", async (_label, secret, stage, message) => {
    const { res, calls } = await ask(secret);
    expect(res.status).toBe(503);
    // A bundle route: the same envelope, without an entrance's sentence.
    expect(await res.text()).toBe('{"error":{"code":"unavailable","reason":"auth_unavailable"}}');
    expect(calls).toEqual([]);

    const { lines, tags, everything } = await theRecord();
    // The route as the bundle declared it: the method and the mounted path.
    expect(lines.slice(0, 2)).toEqual([
      `mcp internal failure: ${stage} route=POST /test-ee-route`,
      `Error: ${message}`,
    ]);
    expect(tags).toEqual({ mcp_stage: stage, mcp_route: "POST /test-ee-route" });
    expect(everything).not.toContain(MARK);
    expect(everything).not.toContain(secret);
  });
});

it("records a failed file registration without the name or document", async ({
  onTestFinished,
}) => {
  vi.stubEnv("S3_BUCKET", undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const client = new Client({ name: "file-test", version: "0.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${await serve()}/mcp`), {
      requestInit: { headers: { authorization: "Bearer file-test" } },
    }),
  );
  const base64 = Buffer.from(JSON.stringify({ basics: { name: MARK } })).toString("base64");
  try {
    const result = await client.callTool({
      name: "register_material",
      arguments: { file: { name: `${MARK}.json`, base64 } },
    });
    expect(toolErrorEnvelopeOf(result)).toEqual({ error: { code: "internal" } });
    const { everything, reported } = await theRecord();
    expect(reported).toBe("material registration failed");
    for (const marker of [MARK, base64])
      expect(JSON.stringify([everything, result])).not.toContain(marker);
  } finally {
    await client.close();
  }
});
