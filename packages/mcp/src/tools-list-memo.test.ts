import { getDb } from "@matchwire/db";
import type { ViewerContext } from "@matchwire/schema";
import { Client, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { listedSurface } from "./listed-surface";
import { createMcpServer } from "./server";
import { registerProductTool, type ToolContext, toolServesRealm } from "./tool";
import { productTools } from "./tools";
import {
  defaultToolsListCaches,
  memoizeToolsList,
  resetToolsListCache,
  type ToolsListCache,
} from "./tools-list-memo";
import { MCP_SERVER_VERSION } from "./version";

vi.mock("@matchwire/rag", () => ({
  search: vi.fn(async () => []),
  matchJobsForPerson: vi.fn(async () => []),
  matchPersonsForJob: vi.fn(async () => []),
  matchDegradation: vi.fn(async () => undefined),
  searchJobsForViewer: vi.fn(async () => []),
  QueryEmbeddingUnavailableError: class extends Error {},
}));
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  getCandidateProfile: vi.fn(),
  getPersonToken: vi.fn(),
  saveCandidateProfile: vi.fn(),
  listCandidateProfiles: vi.fn(async () => []),
  recordImpressions: vi.fn(async () => []),
  ProfileVersionConflictError: class extends Error {},
  // Referenced at module-evaluation time by the tool registry.
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const ORGANIZATION = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const PERSON = "11111111-1111-4111-8111-111111111111";
const OTHER_PERSON = "22222222-2222-4222-8222-222222222222";
const viewer: ViewerContext = { organizationId: ORGANIZATION, viewerToken: VIEWER };
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "employer" };

/** The SDK's own handler, counted: middleware installed after the memo runs inside it. */
function countConversions(server: McpServer) {
  type Middleware = Parameters<typeof server.server.use>[1];
  const spy = vi.fn<Middleware>((request, ctx, next) => next(request, ctx));
  server.server.use("tools/list", spy);
  return spy;
}

/**
 * The tools registrable for this file's realm under this lane's decided edition
 * (community pin, no bundle) — the same realm gate `createMcpServer` runs.
 */
function registrableTools() {
  return productTools.filter((tool) => toolServesRealm(tool, resolved.realm));
}

/**
 * The same registration surface as `createMcpServer` for this file's
 * employer-realm credential — no prompt (the menu is the candidate face's), and
 * the `productTools` walk through the realm gate (ADR-0171), with no edition tool
 * under this lane's community pin — without memoization. It is the
 * un-memoized comparator for the equivalence test and the raw material the spy
 * tests instrument before memoizing themselves, so it has to skip exactly what
 * the production loop skips or the equivalence test measures the wrong thing.
 */
function buildRawServer(): McpServer {
  const server = new McpServer({ name: "matchwire", version: MCP_SERVER_VERSION });
  const ctx: ToolContext = {
    get db() {
      return getDb();
    },
    viewer,
    credential: { scopes: ["*"], personId: null, realm: resolved.realm },
  };
  for (const tool of registrableTools()) {
    registerProductTool(server, tool, ctx);
  }
  return server;
}

async function connect(server: McpServer) {
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

beforeEach(() => {
  resetToolsListCache();
});

describe("memoizeToolsList", () => {
  it("serves repeated listTools calls from the cache with identical responses", async () => {
    const server = buildRawServer();
    memoizeToolsList(server, {});
    const spy = countConversions(server);
    const { client, close } = await connect(server);
    try {
      // Concurrent first calls share one conversion…
      const [first, second] = await Promise.all([client.listTools(), client.listTools()]);
      // …and a later call is a pure cache hit.
      const third = await client.listTools();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(first.tools).toHaveLength(registrableTools().length);
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
      expect(JSON.stringify(third)).toBe(JSON.stringify(first));
    } finally {
      await close();
    }
  });

  it("returns the un-memoized McpServer's response, shaped once for the surface", async () => {
    // Also the SDK-drift tripwire: if an SDK update changes the tools/list
    // output shape, the memoized copy diverging from the live conversion
    // fails HERE first. A connection bound to nobody is listed every tool and
    // every field, so its shape is the uuid rule alone.
    const plain = await connect(buildRawServer());
    const memoized = await connect(createMcpServer(resolved));
    try {
      const rawResult = await plain.client.listTools();
      await memoized.client.listTools(); // warm the cache
      const cached = await memoized.client.listTools(); // pure cache hit
      expect(JSON.stringify(cached)).toBe(
        JSON.stringify({ ...rawResult, tools: listedSurface()(rawResult.tools) }),
      );
    } finally {
      await plain.close();
      await memoized.close();
    }
  });

  it("adds no list to a server that has none, and keeps nothing of the refusal", async () => {
    const server = new McpServer({ name: "matchwire", version: MCP_SERVER_VERSION });
    const cache: ToolsListCache = {};
    memoizeToolsList(server, cache);
    const { client, close } = await connect(server);
    try {
      await expect(client.request({ method: "tools/list" })).rejects.toMatchObject({
        code: ProtocolErrorCode.MethodNotFound,
      });
      expect(cache.promise).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("shares one warm cache across createMcpServer instances of the SAME realm and binding", async () => {
    const a = await connect(createMcpServer({ ...resolved, personId: PERSON }));
    try {
      const first = await a.client.listTools();
      const warm = defaultToolsListCaches.employer.promise;
      expect(warm).toBeDefined();
      // A second instance bound to a DIFFERENT person reuses the same promise
      // object — which person is enforced per call, never in the listing, so
      // it is deliberately not part of the key.
      const b = await connect(createMcpServer({ ...resolved, personId: OTHER_PERSON }));
      try {
        const second = await b.client.listTools();
        expect(defaultToolsListCaches.employer.promise).toBe(warm);
        expect(JSON.stringify(second)).toBe(JSON.stringify(first));
      } finally {
        await b.close();
      }
    } finally {
      await a.close();
    }
  });

  it.each(["candidate", "employer"] as const)(
    "never hands the %s listing of a bound connection to one bound to nobody, or the reverse",
    async (realm) => {
      const bound = await connect(createMcpServer({ ...resolved, realm, personId: PERSON }));
      const unbound = await connect(createMcpServer({ ...resolved, realm, personId: null }));
      try {
        // Warm the bound slot first: a shared slot would hand it to the other.
        const narrow = await bound.client.listTools();
        expect(defaultToolsListCaches[realm].promise).toBeDefined();
        expect(defaultToolsListCaches[`${realm}Unbound`].promise).toBeUndefined();
        const wide = await unbound.client.listTools();
        expect(defaultToolsListCaches[`${realm}Unbound`].promise).not.toBe(
          defaultToolsListCaches[realm].promise,
        );
        expect(JSON.stringify(wide)).not.toBe(JSON.stringify(narrow));
        // …and each warm slot keeps answering its own connection.
        expect(JSON.stringify(await bound.client.listTools())).toBe(JSON.stringify(narrow));
        expect(JSON.stringify(await unbound.client.listTools())).toBe(JSON.stringify(wide));
      } finally {
        await bound.close();
        await unbound.close();
      }
    },
  );

  it("never shares a warm cache ACROSS realms", async () => {
    const employer = await connect(createMcpServer(resolved));
    try {
      await employer.client.listTools();
      const warmEmployer = defaultToolsListCaches.employerUnbound.promise;
      expect(warmEmployer).toBeDefined();
      // The candidate slots are untouched by the employer listing: a realm
      // gets its own conversion or none at all, never the other's.
      expect(defaultToolsListCaches.candidate.promise).toBeUndefined();
      expect(defaultToolsListCaches.candidateUnbound.promise).toBeUndefined();
      const candidate = await connect(
        createMcpServer({ viewer, scopes: ["*"], personId: PERSON, realm: "candidate" }),
      );
      try {
        await candidate.client.listTools();
        expect(defaultToolsListCaches.candidate.promise).toBeDefined();
        expect(defaultToolsListCaches.candidate.promise).not.toBe(warmEmployer);
        expect(defaultToolsListCaches.employerUnbound.promise).toBe(warmEmployer);
      } finally {
        await candidate.close();
      }
    } finally {
      await employer.close();
    }
  });

  it("the evaluator surface has a slot of its own: neither listing is ever handed to the other", async () => {
    const bound: ResolvedViewer = {
      viewer,
      scopes: ["*"],
      personId: PERSON,
      realm: "employer",
    };
    const evaluator = await connect(createMcpServer(bound, { seatSurface: "evaluator" }));
    const full = await connect(createMcpServer(bound));
    try {
      // Warm the narrow slot first: a shared slot would hand it to the member.
      const narrow = await evaluator.client.listTools();
      expect(defaultToolsListCaches.employer.promise).toBeUndefined();
      const wide = await full.client.listTools();
      expect(wide.tools).toHaveLength(registrableTools().length);
      expect(narrow.tools.length).toBeLessThan(wide.tools.length);
      // …and the warm wide slot is not what the evaluator gets next.
      expect(JSON.stringify(await evaluator.client.listTools())).toBe(JSON.stringify(narrow));
    } finally {
      await evaluator.close();
      await full.close();
    }
  });

  it("evicts a rejected first call so the next call retries and succeeds", async () => {
    const server = buildRawServer();
    const cache: ToolsListCache = {};
    memoizeToolsList(server, cache);
    const spy = countConversions(server).mockRejectedValueOnce(
      new Error("transient conversion failure"),
    );
    const { client, close } = await connect(server);
    try {
      await expect(client.listTools()).rejects.toThrow();
      expect(cache.promise).toBeUndefined();
      const retried = await client.listTools();
      expect(spy).toHaveBeenCalledTimes(2);
      expect(retried.tools).toHaveLength(registrableTools().length);
      expect(cache.promise).toBeDefined();
    } finally {
      await close();
    }
  });
});
