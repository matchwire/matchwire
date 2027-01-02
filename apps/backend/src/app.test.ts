import { type Server, type IncomingMessage, request } from "node:http";
import { gzipSync } from "node:zlib";
import {
  editionMetadataSlot,
  loadEdition,
  type McpActivity,
  mcpActivitySlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneAfterCommitHook,
  resetEditionState,
} from "@matchwire/edition/testing";
import {
  createMcpServer,
  type HostRefusal,
  hostRefusalBodySchema,
  renderHostRefusal,
  resolveViewerContext,
  toolErrorEnvelopeSchema,
  toolErrorEnvelopeOf,
} from "@matchwire/mcp";
import { IMPORT_DOCUMENT_MAX_BYTES, IMPORT_PASTE_MAX_CHARS } from "@matchwire/schema";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  CLIENT_CAPABILITIES_META_KEY,
  CLIENT_INFO_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bodyParserErrorHandler, createApp } from "./app";
import {
  MATERIAL_REQUEST_BYTES,
  MCP_JSON_BODY_LIMIT_BYTES,
  REST_JSON_BODY_LIMIT_BYTES,
} from "./body-limits";
import { listenForTests } from "./testing/listen-for-tests";

/** What an entrance writes for a refusal: the envelope, and its sentence in English. */
const spoken = (refusal: HostRefusal) => ({ error: refusal, message: renderHostRefusal(refusal) });
const UNAUTHENTICATED = spoken({ code: "forbidden", reason: "unauthenticated" });

/**
 * Bearer auth on `/mcp` preserves the 401 posture while public
 * routes stay public. Credential resolution is mocked at the
 * `resolveViewerContext` seam. The same paths over REAL credentials and a
 * real database live in `app.integration.test.ts` (ADR-0056).
 */

const ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PERSON = "11111111-1111-4111-8111-111111111111";
const VALID_SECRET = "unit-secret-valid";
/** Same grants as VALID_SECRET, candidate face — the realm is the only difference. */
const CANDIDATE_SECRET = "unit-secret-candidate";
/** A person's own connection, whose start and reads the edition is told of. */
const OAUTH_SECRET = "unit-secret-oauth";
const LIMITED_SECRET = "unit-secret-limited";
const BOOM_SECRET = "unit-secret-boom";
const PERSONA_MISMATCH_EN =
  "match forbidden: the person id passed is not the person this connection acts for. Leave the person id out, and the call acts for that person.";

// Spread the real module — `app.ts` composes the Resend webhook receiver's
// pure verifier/classifier from `@matchwire/db` — and fake only the seams
// this suite touches.
vi.mock("@matchwire/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@matchwire/db")>()),
  getDb: vi.fn(() => ({}) as never),
}));
vi.mock("@matchwire/mcp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/mcp")>();
  return {
    ...actual,
    // Spy defaults to the real composition; one test makes it throw through this seam.
    createMcpServer: vi.fn(actual.createMcpServer),
    resolveViewerContext: vi.fn(async (_db: unknown, secret: string) => {
      if (secret === BOOM_SECRET) throw new Error("db unreachable");
      // Use a god-key ResolvedViewer so unit tests exercise
      // route semantics; scope denials are covered in app.integration.test.ts.
      if (secret === VALID_SECRET) {
        return {
          viewer: { organizationId: ORGANIZATION, viewerToken: VIEWER },
          scopes: ["*"],
          personId: null,
          // A bearer secret resolves to the employer face (ADR-0170). The
          // mandatory field is mandatory here too: the route reads it.
          realm: "employer",
        };
      }
      if (secret === CANDIDATE_SECRET) {
        return {
          viewer: { organizationId: ORGANIZATION, viewerToken: VIEWER },
          scopes: ["*"],
          personId: null,
          realm: "candidate",
        };
      }
      if (secret === OAUTH_SECRET) {
        return {
          viewer: { organizationId: ORGANIZATION, viewerToken: VIEWER },
          scopes: ["*"],
          personId: PERSON,
          realm: "candidate",
          mcpPrincipal: { realm: "candidate", accountId: "unit-account", personId: PERSON },
        };
      }
      if (secret === LIMITED_SECRET) {
        return {
          viewer: { organizationId: ORGANIZATION, viewerToken: VIEWER },
          scopes: ["search:read"],
          personId: PERSON,
          realm: "employer",
        };
      }
      return null;
    }),
  };
});

let server: Server;
let base: string;

beforeAll(async () => {
  // Guarantee the "unavailable" paths: no embedder key, no real database.
  process.env.OPENAI_API_KEY = "";
  process.env.DATABASE_URL = "";
  // Unset the developer override so discovery stays disabled for the bare Bearer challenge.
  delete process.env.MW_PUBLIC_BACKEND_URL;
  delete process.env.MW_PUBLIC_WEB_URL;
  ({ server, base } = await listenForTests(createApp()));
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

async function post(path: string, body: unknown, authorization?: string) {
  return await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(authorization === undefined ? {} : { authorization }),
    },
    body: JSON.stringify(body),
  });
}

describe("public routes need no credential", () => {
  it.each(["/health"])("%s", async (path) => {
    const res = await fetch(`${base}${path}`);
    expect(res.status).toBe(200);
  });

  // The A2A discovery card is permanently absent: no /a2a route exists and
  // none is planned, and a card without its route is forbidden (ADR-0052).
  it("serves no A2A discovery card (no /a2a route exists or is planned)", async () => {
    const res = await fetch(`${base}/.well-known/agent-card.json`);
    expect(res.status).toBe(404);
  });

  // The Stripe receiver is a route the EE module adds to the bundle, not a
  // core route that answers 404 in community: there the path is one that
  // never existed, and its answer is the one every such path gets.
  it("POST /webhooks/stripe is a path that never existed in community", async () => {
    const shape = async (path: string) => {
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      return {
        status: res.status,
        contentType: res.headers.get("content-type"),
        body: (await res.text()).replaceAll(path, "<path>"),
      };
    };
    const receiver = await shape("/webhooks/stripe");
    expect(receiver.status).toBe(404);
    // Not vacuous: the path's spelling was in the body and has been taken out.
    expect(receiver.body).toContain("<path>");
    expect(receiver).toEqual(await shape("/webhooks/never-existed"));
  });
});

describe("RFC 9728 protected-resource metadata", () => {
  const PRM_PATH = "/.well-known/oauth-protected-resource";

  /** Run `fn` with the discovery env pair set, restoring the dark default. */
  async function withDiscoveryEnv(fn: () => Promise<void>, webUrl = "https://app.example") {
    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example";
    process.env.MW_PUBLIC_WEB_URL = webUrl;
    try {
      await fn();
    } finally {
      delete process.env.MW_PUBLIC_BACKEND_URL;
      delete process.env.MW_PUBLIC_WEB_URL;
    }
  }

  it("stays DARK (404) without the env pair — today's behavior exactly", async () => {
    const res = await fetch(`${base}${PRM_PATH}`);
    expect(res.status).toBe(404);
  });

  it("stays DARK when only one origin is configured", async () => {
    process.env.MW_PUBLIC_BACKEND_URL = "https://api.example";
    try {
      const res = await fetch(`${base}${PRM_PATH}`);
      expect(res.status).toBe(404);
    } finally {
      delete process.env.MW_PUBLIC_BACKEND_URL;
    }
  });

  it("serves resource/authorization_servers/scopes_supported when both origins are set", async () => {
    await withDiscoveryEnv(async () => {
      const res = await fetch(`${base}${PRM_PATH}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      const metadata = (await res.json()) as {
        resource: string;
        authorization_servers: string[];
        scopes_supported: string[];
        bearer_methods_supported: string[];
      };
      expect(metadata.resource).toBe("https://api.example/mcp");
      expect(metadata.authorization_servers).toEqual(["https://app.example/api/auth"]);
      expect(metadata.bearer_methods_supported).toEqual(["header"]);
      // The candidate allowlist verbatim — never an employer scope, never `*`.
      expect(metadata.scopes_supported).toContain("profile:read");
      expect(metadata.scopes_supported).not.toContain("offline_access");
      expect(metadata.scopes_supported).not.toContain("posting:write");
      expect(metadata.scopes_supported).not.toContain("*");
    });
  });

  describe("the staff resource's document at the path-suffix URL", () => {
    const ORG_PRM_PATH = "/.well-known/oauth-protected-resource/mcp/org";

    it("stays DARK (404) without the env pair, like the candidate document", async () => {
      const res = await fetch(`${base}${ORG_PRM_PATH}`);
      expect(res.status).toBe(404);
    });

    it("serves the org resource, the staff issuer, and the employer vocabulary when lit", async () => {
      await withDiscoveryEnv(async () => {
        const res = await fetch(`${base}${ORG_PRM_PATH}`);
        expect(res.status).toBe(200);
        expect(res.headers.get("access-control-allow-origin")).toBe("*");
        const metadata = (await res.json()) as {
          resource: string;
          authorization_servers: string[];
          scopes_supported: string[];
        };
        expect(metadata.resource).toBe("https://api.example/mcp/org");
        expect(metadata.authorization_servers).toEqual(["https://app.example/api/org-auth"]);
        // The employer allowlist — never a candidate-only scope, never `*`.
        expect(metadata.scopes_supported).toContain("posting:write");
        expect(metadata.scopes_supported).not.toContain("offline_access");
        expect(metadata.scopes_supported).not.toContain("scim:write");
        expect(metadata.scopes_supported).not.toContain("*");
      });
    });

    it("401s on /mcp/org point at the ORG document; /mcp keeps pointing at the candidate one", async () => {
      await withDiscoveryEnv(async () => {
        const org = await post("/mcp/org", { jsonrpc: "2.0", method: "initialize", id: 1 });
        expect(org.status).toBe(401);
        expect(org.headers.get("www-authenticate")).toBe(
          `Bearer resource_metadata="https://api.example${ORG_PRM_PATH}"`,
        );
        const mcp = await post("/mcp", { jsonrpc: "2.0", method: "initialize", id: 1 });
        expect(mcp.headers.get("www-authenticate")).toBe(
          `Bearer resource_metadata="https://api.example/.well-known/oauth-protected-resource"`,
        );
      });
    });
  });
});

describe("bearer auth on /mcp", () => {
  it("401 + WWW-Authenticate before any MCP handshake when the credential is missing/unknown", async () => {
    for (const path of ["/mcp", "/mcp/org"] as const) {
      for (const header of [undefined, "Bearer never-issued-secret"]) {
        const res = await post(
          path,
          { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
          header,
        );
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
        expect(await res.json()).toEqual(UNAUTHENTICATED);
      }
    }
  });

  it("a GET is answered the same 401 while no credential passes, and 405 only once one has", async () => {
    for (const path of ["/mcp", "/mcp/org"] as const) {
      const get = (authorization?: string) =>
        fetch(`${base}${path}`, {
          headers: {
            accept: "text/event-stream",
            ...(authorization === undefined ? {} : { authorization }),
          },
        });
      for (const header of [undefined, "Bearer never-issued-secret"]) {
        const res = await get(header);
        expect(res.status).toBe(401);
        expect(res.headers.get("www-authenticate")).toBe("Bearer");
        expect(res.headers.get("allow")).toBeNull();
        expect(await res.json()).toEqual(UNAUTHENTICATED);
      }
      vi.mocked(createMcpServer).mockClear();
      const res = await get(`Bearer ${VALID_SECRET}`);
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("POST");
      // Refused before any MCP server is built for it.
      expect(vi.mocked(createMcpServer)).not.toHaveBeenCalled();
    }
  });

  it("each entrance declares its own OAuth store audience at the ONE resolution seam", async () => {
    // The compile-time force (the mandatory third argument) is verified at
    // runtime here: entrance → declaration, exactly the spec's mapping. An
    // unknown secret keeps this cheap — the declaration is made before any
    // resolution outcome exists to branch on.
    vi.mocked(resolveViewerContext).mockClear();
    const body = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };
    await post("/mcp", body, "Bearer never-issued-secret");
    await post("/mcp/org", body, "Bearer never-issued-secret");
    expect(vi.mocked(resolveViewerContext).mock.calls.map((call) => call[2])).toEqual([
      "candidate",
      "employer",
    ]);
  });

  it("a valid EMPLOYER credential reaches the tools on /mcp/org too — the entrance never picks the face", async () => {
    // Bearer keys stay first at every entrance (ADR-0175): same secret, same
    // resolution, both resources answer. Tool-surface identity between the
    // two entrances is pinned in the integration suite (AC6).
    const res = await post(
      "/mcp/org",
      { jsonrpc: "2.0", id: 1, method: "ping" },
      `Bearer ${VALID_SECRET}`,
    );
    expect(res.status).not.toBe(401);
  });

  it("maps a server-construction failure to 500 internal without detail", async () => {
    vi.mocked(createMcpServer).mockImplementationOnce(() => {
      throw new Error("secret internal wiring detail");
    });
    const res = await post(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
      `Bearer ${VALID_SECRET}`,
    );
    expect(res.status).toBe(500);
    const body = await res.text();
    expect(JSON.parse(body)).toEqual(spoken({ code: "internal" }));
    expect(body).not.toContain("secret internal wiring detail");
    expect(body).not.toContain('detail"');
  });

  it("a valid credential reaches the tools", async () => {
    // The surface is realm-split (ADR-0171) and this route builds a server per
    // request, so each face is listed over its own credential — and this is the
    // transport where a mis-keyed `tools/list` memo would surface first. Which
    // tools exist and which read only is the registry's and its committed
    // snapshots' (packages/mcp); what is seen here is what HTTP carries.
    const listTools = async (secret: string) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${secret}` } },
      });
      const client = new Client({ name: "test-client", version: "0.0.0" });
      try {
        await client.connect(transport);
        return (await client.listTools()).tools;
      } finally {
        await client.close();
      }
    };
    // The route is stateless, so each realm owns and closes its complete client
    // lifecycle before the next begins. Holding two transports open only makes
    // this listing sensitive to monorepo-wide CPU pressure; it proves no product
    // behavior because the server deliberately shares no transport state.
    const employerListing = await listTools(VALID_SECRET);
    const candidateListing = await listTools(CANDIDATE_SECRET);
    {
      // Each face gets its own listing, never the other's warm one.
      expect(employerListing.map((tool) => tool.name).sort()).not.toEqual(
        candidateListing.map((tool) => tool.name).sort(),
      );
      const tools = [...employerListing, ...candidateListing];
      for (const tool of tools) {
        expect(tool.outputSchema, `${tool.name} outputSchema over HTTP`).toBeDefined();
      }
      // The listing over HTTP carries the full behavioral-hint object for a
      // write unchanged.
      expect(tools.find((tool) => tool.name === "add_talent_pool_member")?.annotations).toEqual({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
    }
  });

  it.each([
    ["en-US", PERSONA_MISMATCH_EN],
    [
      "ja-JP",
      "渡された個人のIDは、この接続が代理する個人のものではないため、matchを実行できません。IDを省くと、この接続が代理する個人として実行されます。",
    ],
    [
      "zh-CN",
      "传入的个人ID不属于此连接所代表的个人，无法执行match。省略该ID后，将以此连接所代表的个人执行。",
    ],
    [
      "zh-TW",
      "傳入的個人ID不屬於此連線所代表的個人，無法執行match。省略該ID後，將以此連線所代表的個人執行。",
    ],
    [undefined, PERSONA_MISMATCH_EN],
    ["de-DE", PERSONA_MISMATCH_EN],
  ] as const)(
    "localizes product-authored failure text from Accept-Language %s",
    async (acceptLanguage, expectedText) => {
      const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: {
          headers: {
            authorization: `Bearer ${LIMITED_SECRET}`,
            ...(acceptLanguage === undefined ? {} : { "accept-language": acceptLanguage }),
          },
        },
      });
      const client = new Client({ name: "locale-test-client", version: "0.0.0" });
      await client.connect(transport);
      try {
        const result = await client.callTool({
          name: "match",
          arguments: { personId: "22222222-2222-4222-8222-222222222222" },
        });
        expect(result.isError).toBe(true);
        expect(toolErrorEnvelopeOf(result)).toEqual({
          error: {
            code: "forbidden",
            reason: "persona_mismatch",
          },
        });
        const [content] = result.content as Array<{ type: string; text: string }>;
        expect(content?.text).toBe(expectedText);
      } finally {
        await client.close();
      }
    },
  );

  it("a tools/call outside the credential's scope is the HTTP step-up challenge, before any MCP server is built", async () => {
    vi.mocked(createMcpServer).mockClear();
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${LIMITED_SECRET}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "list_job_postings", arguments: {} },
      }),
    });
    expect(res.status).toBe(403);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer error="insufficient_scope", scope="search:read posting:read"',
    );
    expect(await res.json()).toEqual(
      spoken({
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "posting:read" },
      }),
    );
    expect(vi.mocked(createMcpServer)).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a notification (no id)",
      { jsonrpc: "2.0", method: "tools/call", params: { name: "list_job_postings" } },
    ],
    ["a non-string name", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: 5 } }],
    ["no params", { jsonrpc: "2.0", id: 1, method: "tools/call" }],
    ["params that are not an object", { jsonrpc: "2.0", id: 1, method: "tools/call", params: "x" }],
    [
      "another method naming a scope-short tool",
      { jsonrpc: "2.0", id: 1, method: "tools/list", params: { name: "list_job_postings" } },
    ],
    ["an empty batch", []],
    ["a batch of non-objects", [1, "two", null]],
  ])(
    "a body the gate's shape does not match — %s — passes through to the transport (never a 403)",
    async (_label, body) => {
      vi.mocked(createMcpServer).mockClear();
      const res = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${LIMITED_SECRET}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify(body),
      });
      expect(res.status).not.toBe(403);
      expect(res.headers.get("www-authenticate")).toBeNull();
      // The SDK transport took the request: the server was built for it.
      expect(vi.mocked(createMcpServer)).toHaveBeenCalledTimes(1);
      await res.text();
    },
  );
});

describe("the activity of a person's connection", () => {
  const CLIENT = { name: "app-test", version: "0" };
  const older = (method: string, params: object = {}) => ({
    headers: {},
    body: { method, params },
  });
  const current = (method: string, params: object = {}) => ({
    headers: { "mcp-protocol-version": "2026-07-28", "mcp-method": method },
    body: {
      method,
      params: {
        ...params,
        _meta: {
          [PROTOCOL_VERSION_META_KEY]: "2026-07-28",
          [CLIENT_INFO_META_KEY]: CLIENT,
          [CLIENT_CAPABILITIES_META_KEY]: {},
        },
      },
    },
  });
  const initialize = older("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: CLIENT,
  });
  const nameless = { ...current("tools/list"), headers: { "mcp-protocol-version": "2026-07-28" } };

  afterEach(async () => {
    resetEditionState();
    await loadEdition({ env: {} });
  });

  it.each([
    ["initialize", initialize, 200, ["initialized"]],
    ["a server/discover", current("server/discover"), 200, ["initialized"]],
    ["a tools/list of revision 2026-07-28", current("tools/list"), 200, ["initialized"]],
    [
      "an older tools/list, which follows its initialize",
      older("tools/list", { _meta: { progressToken: 1 } }),
      200,
      [],
    ],
    ["a prompts/list", current("prompts/list"), 200, []],
    ["an initialize that fails", older("initialize"), 200, []],
    ["a tools/list that is refused", nameless, 400, []],
  ])("%s", async (_label, { headers, body }, status, announced) => {
    const hook = oneAfterCommitHook<McpActivity>();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "@matchwire/app-test", version: "0.0.1" });
      registry.register(mcpActivitySlot, [hook]);
    });
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${OAUTH_SECRET}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, ...body }),
    });
    expect(res.status).toBe(status);
    await res.text();
    // Told after the answer has left, so give a wrong one the time to arrive.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(hook.calls.map((call) => call.event)).toEqual(announced);
  });
});

describe("the /mcp transport seat", () => {
  // The seat sits behind the guard, so only a credential that resolved reaches
  // it. An answer from the MCP transport means the parser let the request
  // through; a 413 would hide the application's own response.
  const postRaw = async (path: string, body: string) =>
    await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${VALID_SECRET}`,
      },
      body,
    });

  /** A `register_material` `tools/call` whose paste is `char` × `count`. */
  const pasteCall = (char: string, count: number) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "register_material",
        arguments: { personId: PERSON, pastedText: char.repeat(count) },
      },
    });

  /** Valid JSON of exactly `target` bytes. */
  const bodyOfExactly = (target: number) =>
    JSON.stringify({ p: "x".repeat(target - Buffer.byteLength(JSON.stringify({ p: "" }))) });

  it.each([
    ["BMP CJK", "あ"],
    ["a C0 control character", String.fromCharCode(1)],
  ])("carries a paste of %s at the full ceiling to the MCP server", async (_label, char) => {
    for (const path of ["/mcp", "/mcp/org"] as const) {
      const body = pasteCall(char, IMPORT_PASTE_MAX_CHARS);
      // The point of the fixture: it is over `REST_JSON_BODY_LIMIT_BYTES`,
      // which is also body-parser's default, so a parser left at the default
      // would refuse it. An ASCII-sized test could never have caught this.
      expect(Buffer.byteLength(body)).toBeGreaterThan(REST_JSON_BODY_LIMIT_BYTES);
      expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MCP_JSON_BODY_LIMIT_BYTES);
      const res = await postRaw(path, body);
      // The transport answered the call itself: a JSON-RPC message for id 1.
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('"id":1');
    }
  });

  it("wires the seat to MCP_JSON_BODY_LIMIT_BYTES to the byte", async () => {
    // Read this for exactly what it pins: express's real behavior against the
    // CONSTANT, both sides parameterized — so it stays green if the constant
    // moves, and moving it is caught one layer down, where
    // `body-limits.test.ts` pins the constant to its derivation. A floor
    // ("180 KB gets through") would pin neither: it survives a 10 MB seat.
    // At the limit the body is the transport's to judge: it is not a JSON-RPC
    // message, and the transport says so in its own shape.
    const atLimit = await postRaw("/mcp", bodyOfExactly(MCP_JSON_BODY_LIMIT_BYTES));
    expect(atLimit.status).toBe(400);
    expect(await atLimit.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32600 } });
    expect(
      await postRaw("/mcp", bodyOfExactly(MCP_JSON_BODY_LIMIT_BYTES + 1)).then((r) => r.status),
    ).toBe(413);
  });
});

describe("the body parsers the running app actually mounts", () => {
  /**
   * Every body-parser layer in the REAL app, read off express's own router
   * rather than off the source text.
   *
   * This is the half that no CALL SPELLING can dodge — but read that
   * precisely: it sees what express itself sees, which is a layer whose
   * `name` the parser factory set. A parser wrapped in a function of your own
   * (`app.use((q,s,n) => gate(q,s,n))`) mounts as `<anonymous>` and is invisible
   * here; that residue is real and is named rather than papered over.
   *
   * What bounds it: the sweep (`scripts/body-parser-limits.test.mjs`) fails a
   * parser that states no limit, and the byte-boundary test above fails when a
   * JSON parser with another limit than the entrance's own runs before it on
   * `/mcp`.
   */
  const parserLayers = () => {
    const app = createApp() as unknown as {
      _router?: { stack: unknown[] };
      router?: { stack: unknown[] };
    };
    const found: Array<{ name: string; path: string }> = [];
    // Two nestings, not one. A ROUTE's sub-stack hangs off `layer.route.stack`
    // and its layers' own regexps are route-RELATIVE, so the route path is
    // carried down. A mounted ROUTER's sub-stack hangs off `layer.handle.stack`
    // instead — a different field entirely.
    const walk = (stack: unknown[], mount: string | null) => {
      for (const entry of stack) {
        const layer = entry as {
          name?: string;
          regexp?: { source?: string };
          handle?: { stack?: unknown[] };
          route?: { path?: string; stack?: unknown[] };
        };
        const own = mount ?? String(layer.regexp?.source ?? "?");
        if (typeof layer.name === "string" && /Parser$/.test(layer.name)) {
          found.push({ name: layer.name, path: own });
        }
        if (layer.route?.stack) walk(layer.route.stack, String(layer.route.path ?? "?"));
        if (layer.handle?.stack) walk(layer.handle.stack, own);
      }
    };
    walk(app._router?.stack ?? app.router?.stack ?? [], null);
    return found;
  };

  it("mounts exactly these parsers, in this order, at these paths", () => {
    // `_router` and `layer.regexp` are express internals. express 5 — already
    // in this lockfile as the web app's server — moves `_router` to `router`
    // and drops `regexp`, so a parser outside a route would be listed at "?".
    // When this goes red with "?" paths or an empty list, fix the WALK above;
    // do not update the expected strings to match, which is how this guard
    // would be retired by accident.
    // Identity, not a count: a parser mounted anywhere the router reaches —
    // top level, inside a route, inside a mounted Router — changes this list,
    // and so does a parser mounted outside a route, which would read a body
    // before any guard: the app mounts none. An entrance's own sits inside
    // its route, behind its guard. What it does NOT bind is the limit VALUE;
    // the byte-boundary test above holds the one that both entrances share.
    expect(parserLayers()).toEqual([
      { name: "rawParser", path: "/webhooks/resend" },
      { name: "rawParser", path: "/webhooks/twilio/sms-status" },
      { name: "jsonParser", path: "/mcp" },
      { name: "jsonParser", path: "/mcp/org" },
    ]);
  });
});

describe("the terminal body-parser error envelope", () => {
  // Fired with a credential that resolves, like the transport-seat suite
  // above: an entrance parses a body only behind its guard. What each test
  // pins is IDENTITY — the whole body IS the envelope, and on an entrance the
  // envelope and its one sentence — which subsumes every negative phrasing
  // ("no HTML fragment", "no stack frame", "no absolute path") at once.
  const postRaw = async (path: string, body: string, headers: Record<string, string> = {}) =>
    await fetch(`${base}${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${VALID_SECRET}`,
        ...headers,
      },
      body,
    });

  /** Valid JSON of exactly `target` bytes. */
  const bodyOfExactly = (target: number) =>
    JSON.stringify({ p: "x".repeat(target - Buffer.byteLength(JSON.stringify({ p: "" }))) });

  /** Assert json+envelope, and that the vocabulary is the MCP one. */
  const expectEnvelope = async (res: Response, path: string, refusal: HostRefusal) => {
    expect(res.headers.get("content-type")).toContain("application/json");
    const parsed = await res.json();
    // An entrance adds its sentence; every other seat answers the envelope alone.
    const entrance = path === "/mcp" || path === "/mcp/org";
    expect(parsed).toEqual(entrance ? spoken(refusal) : { error: refusal });
    // The machine check behind the identity pin: the wire shape conforms to
    // the SAME closed schema `registerProductTool` emits on the MCP surface.
    const schema = entrance ? hostRefusalBodySchema : toolErrorEnvelopeSchema;
    expect(() => schema.parse(parsed)).not.toThrow();
  };

  it.each([["/mcp", MCP_JSON_BODY_LIMIT_BYTES]] as const)(
    "answers an over-limit body on %s as the 413 envelope",
    async (path, limit) => {
      const res = await postRaw(path, bodyOfExactly(limit + 1));
      expect(res.status).toBe(413);
      await expectEnvelope(res, path, { code: "refused", reason: "payload_too_large" });
    },
  );

  it.each(["/mcp"] as const)("answers broken JSON on %s as the 400 envelope", async (path) => {
    const res = await postRaw(path, "{broken");
    expect(res.status).toBe(400);
    await expectEnvelope(res, path, { code: "refused", reason: "malformed_json" });
  });

  it("answers an unsupported charset as the 415 envelope", async () => {
    const res = await postRaw("/mcp", '{"query":"x"}', {
      "content-type": "application/json; charset=shift_jis",
    });
    expect(res.status).toBe(415);
    await expectEnvelope(res, "/mcp", { code: "refused", reason: "unsupported_media_type" });
  });

  it("answers an unsupported content-encoding as the same 415 envelope", async () => {
    const res = await postRaw("/mcp", '{"query":"x"}', { "content-encoding": "lzma" });
    expect(res.status).toBe(415);
    await expectEnvelope(res, "/mcp", { code: "refused", reason: "unsupported_media_type" });
  });

  // A body that names a content-encoding but does not decompress fails in
  // zlib, inside the parser, so every seat that reads a body answers it: the
  // raw webhook seats before their own authentication, for any body, and the
  // entrances behind their guard, for a body that says it is JSON.
  const BODY_READING_ROUTES = [
    "/webhooks/resend",
    "/webhooks/twilio/sms-status",
    "/mcp",
    "/mcp/org",
  ] as const;
  const UNDECODABLE_BODIES: ReadonlyArray<readonly [string, string, Uint8Array | string]> = [
    ["an empty body that claims gzip", "gzip", ""],
    ["an empty body that claims deflate", "deflate", ""],
    ["a body that claims gzip but is not compressed", "gzip", '{"query":"x"}'],
    ["a gzip body cut short", "gzip", gzipSync('{"query":"x"}').subarray(0, 12)],
    // A zlib header asking for a preset dictionary nobody supplies.
    ["a deflate body that needs a dictionary", "deflate", Uint8Array.of(0x78, 0x20, 0, 0, 0, 1)],
  ];

  describe.each(BODY_READING_ROUTES)("%s", (path) => {
    it.each(UNDECODABLE_BODIES)(
      "answers %s as the 400 malformed_body envelope",
      async (_label, encoding, body) => {
        const res = await fetch(`${base}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "content-encoding": encoding,
            authorization: `Bearer ${VALID_SECRET}`,
          },
          body,
        });
        expect(res.status).toBe(400);
        await expectEnvelope(res, path, { code: "refused", reason: "malformed_body" });
      },
    );
  });

  it("still decompresses a gzip body that is whole", async () => {
    // The control: the same seat, a body that inflates. It reaches the MCP
    // transport, which answers in its own shape that the body is no JSON-RPC
    // message, so the 400s above are about the bytes.
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "content-encoding": "gzip",
        accept: "application/json, text/event-stream",
        authorization: `Bearer ${VALID_SECRET}`,
      },
      body: gzipSync('{"query":"x"}'),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ jsonrpc: "2.0", error: { code: -32600 } });
  });

  // The exported handler driven directly (the spec's unit-test seam): the
  // wire cannot conveniently manufacture an unknown error or a half-written
  // response, so these two branches are pinned off the wire.
  const resStub = (headersSent = false) => {
    const record: { status?: number; body?: unknown } = {};
    const res = {
      headersSent,
      status(code: number) {
        record.status = code;
        return this;
      },
      json(payload: unknown) {
        record.body = payload;
        return this;
      },
    };
    return { res: res as never, record };
  };

  it("maps an unknown error to 500 internal and never reflects err.status", () => {
    // The forged status is the point: reflecting `err.status` would let any
    // throw pick its own response status. The fixed map answers 500.
    const err = Object.assign(new Error("boom at /Users/nobody/secret/app.ts:42"), {
      status: 403,
    });
    const { res, record } = resStub();
    const next = vi.fn();
    bodyParserErrorHandler(err, {} as never, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(record.status).toBe(500);
    // Identity: no message, no stack, no path rides along.
    expect(record.body).toEqual({ error: { code: "internal" } });
  });

  it.each(["Z_MEM_ERROR", "Z_STREAM_ERROR"])(
    "keeps zlib's %s, the server's own failure, at 500 internal",
    (code) => {
      const err = Object.assign(new Error("zlib failed"), { code, status: 400 });
      const { res, record } = resStub();
      bodyParserErrorHandler(err, {} as never, res, vi.fn());
      expect(record.status).toBe(500);
      expect(record.body).toEqual({ error: { code: "internal" } });
    },
  );

  it("keeps a zlib data error the parser did not pass on at 500 internal", () => {
    // Without body-parser's 400 mark it is a route's own failure, not a body.
    const err = Object.assign(new Error("incorrect header check"), { code: "Z_DATA_ERROR" });
    const { res, record } = resStub();
    bodyParserErrorHandler(err, {} as never, res, vi.fn());
    expect(record.status).toBe(500);
    expect(record.body).toEqual({ error: { code: "internal" } });
  });

  it("reads body-parser's type before a zlib code", () => {
    // An error carrying both is body-parser's: its `type` names the failure.
    const err = Object.assign(new Error("too large"), {
      type: "entity.too.large",
      code: "Z_BUF_ERROR",
    });
    const { res, record } = resStub();
    bodyParserErrorHandler(err, {} as never, res, vi.fn());
    expect(record.status).toBe(413);
    expect(record.body).toEqual({ error: { code: "refused", reason: "payload_too_large" } });
  });

  it("delegates to next(err) after headersSent without writing anything", () => {
    const err = new Error("arrived after the response started");
    const { res, record } = resStub(true);
    const next = vi.fn();
    bodyParserErrorHandler(err, {} as never, res, next);
    expect(next).toHaveBeenCalledExactlyOnceWith(err);
    expect(record.status).toBeUndefined();
    expect(record.body).toBeUndefined();
  });
});

describe("larger candidate file calls", () => {
  const headers = {
    "content-type": "application/json",
    authorization: `Bearer ${OAUTH_SECRET}`,
    accept: "application/json, text/event-stream",
  };
  const call = (base64: string) => ({
    jsonrpc: "2.0",
    method: "tools/call",
    id: 1,
    params: { name: "register_material", arguments: { file: { name: "cv.pdf", base64 } } },
  });
  const postFile = (body: NonNullable<RequestInit["body"]>, path = "/mcp", extra = {}) =>
    fetch(base + path, { method: "POST", headers: { ...headers, ...extra }, body });
  const full = JSON.stringify(call("A".repeat(MCP_JSON_BODY_LIMIT_BYTES)));
  it("admits one full PDF up to the exact request limit and reports memory use", async ({
    onTestFinished,
  }) => {
    vi.stubEnv("S3_BUCKET", undefined);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const pdf = Buffer.alloc(IMPORT_DOCUMENT_MAX_BYTES, 32);
    pdf.write("%PDF-1.4\n");
    pdf.write("%%EOF", pdf.length - 5);
    const body = JSON.stringify(call(pdf.toString("base64"))).padEnd(MATERIAL_REQUEST_BYTES);
    const before = process.memoryUsage.rss();
    const response = await postFile(body);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("cannot store documents");
    console.log("Maximum PDF request RSS delta (bytes)", process.memoryUsage.rss() - before);
    expect((await postFile(`${body} `)).status).toBe(413);
  });
  it("takes a large file that the SDK client sends, with and without progress", async ({
    onTestFinished,
  }) => {
    vi.stubEnv("S3_BUCKET", undefined);
    const client = new Client({ name: "test-client", version: "0.0.0" });
    onTestFinished(async () => {
      vi.unstubAllEnvs();
      await client.close();
    });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${OAUTH_SECRET}` } },
      }),
    );
    const pdf = Buffer.alloc(MCP_JSON_BODY_LIMIT_BYTES, 32);
    pdf.write("%PDF-1.4\n");
    pdf.write("%%EOF", pdf.length - 5);
    const params = {
      name: "register_material",
      arguments: { file: { name: "cv.pdf", base64: pdf.toString("base64") } },
    };
    for (const options of [{}, { onprogress: () => {} }]) {
      const result = await client.callTool(params, options);
      expect(JSON.stringify(result.content)).toContain("cannot store documents");
    }
  });
  it("keeps other requests at the ordinary limit", async () => {
    const other = full.replace("register_material", "list_materials");
    for (const body of [
      other,
      `[${full}]`,
      full.replace('"file":', '"url":"https://example.org","file":'),
      full.padEnd(full.length + 16384),
    ])
      expect((await postFile(body)).status).toBe(413);
    expect((await postFile(full, "/mcp/org")).status).toBe(413);
    for (const secret of [CANDIDATE_SECRET, LIMITED_SECRET])
      expect((await postFile(full, "/mcp", { authorization: `Bearer ${secret}` })).status).toBe(
        413,
      );
    expect((await postFile(gzipSync(full), "/mcp", { "content-encoding": "gzip" })).status).toBe(
      413,
    );
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = request(`${base}/mcp`, { method: "POST", headers }, (res) => {
        res.resume();
        resolve(res.statusCode);
      }).on("error", reject);
      req.write(full);
      req.end();
    });
    expect(status).toBe(413);
  });
  it("refuses a concurrent upload and returns the slot on disconnect", async () => {
    const started = new Promise<IncomingMessage>((resolve) =>
      server.once("request", (req) => req.once("resume", () => resolve(req))),
    );
    const first = request(`${base}/mcp`, {
      method: "POST",
      headers: { ...headers, "content-length": String(full.length) },
    }).on("error", () => {});
    first.write("{");
    const incoming = await started;
    try {
      const busy = await postFile(full);
      expect(busy.status).toBe(429);
      expect(busy.headers.get("retry-after")).toBe("1");
    } finally {
      const closed = new Promise<void>((resolve) => incoming.once("close", resolve));
      first.destroy();
      await closed;
    }
    expect((await postFile(full)).status).toBe(200);
  });
});
