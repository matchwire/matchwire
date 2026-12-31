import { changeOrgMemberRole, removeOrgMember } from "@matchwire/db";
import { createTestDb, recordingDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler, InMemoryTransport } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedViewer } from "./auth";
import { EMPLOYER_INSTRUCTIONS, EVALUATOR_INSTRUCTIONS } from "./instructions";
import { readSeatSurface, seatSurfaceForRequest } from "./seat-surface";
import { createMcpServer } from "./server";
import {
  type ConfidentialJobWorld,
  seedConfidentialJobWorld,
} from "./testing/confidential-job-world";
import { toolServesRealm } from "./tool";
import { productTools } from "./tools";

/**
 * What a connection is SHOWN, by the seat its person holds on the real roster
 * (ADR-0105): the listing and the first instructions, read the way the two
 * entrances read them — the seat first, then the server built with it.
 */

let t: TestDb;
let world: ConfidentialJobWorld;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  world = await seedConfidentialJobWorld(t.db);
});

const EMPLOYER_TOOLS = productTools
  .filter((tool) => toolServesRealm(tool, "employer"))
  .map((tool) => tool.name)
  .sort();
const EVALUATOR_TOOLS = productTools
  .filter((tool) => tool.evaluatorSeat === true)
  .map((tool) => tool.name)
  .sort();

/** An employer credential of the world's organization, holding what an evaluator's consent grants. */
const credentialOf = (personId: string | null): ResolvedViewer => ({
  viewer: {
    organizationId: world.organizationId,
    viewerToken: crypto.randomUUID(),
  },
  scopes: ["evaluation:read", "evaluation:write", "material:write"],
  personId,
  realm: "employer",
});

/** One fresh connection the way an entrance makes it: read the seat, build the server, ask. */
async function shown(resolved: ResolvedViewer, db: TestDb["db"] = t.db) {
  const server = createMcpServer(resolved, {
    seatSurface: await readSeatSurface(db, resolved),
  });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return {
      instructions: client.getInstructions(),
      tools: (await client.listTools()).tools.map((tool) => tool.name).sort(),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

/**
 * The same connection on revision 2026-07-28, the way the HTTP entrance serves
 * it: each request reads the seat its own body asks for, and gets a server.
 */
async function shownOnCurrentRevision(resolved: ResolvedViewer) {
  const methods: unknown[] = [];
  const transport = new StreamableHTTPClientTransport(new URL("http://mcp.test/mcp"), {
    fetch: async (url, init) => {
      const body: unknown = JSON.parse(String(init?.body));
      methods.push((body as { method?: unknown }).method);
      const server = createMcpServer(resolved, {
        seatSurface: await seatSurfaceForRequest(() => t.db, resolved, body),
      });
      return await createMcpHandler(() => server).fetch(new Request(url, init));
    },
  });
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );
  await client.connect(transport);
  try {
    const instructions = client.getInstructions();
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    expect(methods).toEqual(["server/discover", "tools/list"]);
    return { instructions, tools };
  } finally {
    await client.close();
  }
}

const FULL = { instructions: EMPLOYER_INSTRUCTIONS, tools: EMPLOYER_TOOLS };
const EVALUATOR = {
  instructions: EVALUATOR_INSTRUCTIONS,
  tools: EVALUATOR_TOOLS,
};

describe("the listing and the first instructions, by the seat on the roster", () => {
  it("an evaluator is shown the evaluator's; a member, an admin and an unbound key the hiring team's", async () => {
    expect(EVALUATOR_TOOLS.length).toBeGreaterThan(0);
    expect(await shown(credentialOf(world.evaluator.personId))).toEqual(EVALUATOR);
    expect(await shown(credentialOf(world.assignee.personId))).toEqual(FULL);
    expect(await shown(credentialOf(world.admin.personId))).toEqual(FULL);
    expect(await shown(credentialOf(null))).toEqual(FULL);
  });

  it("a client of revision 2026-07-28 is shown the same, by server/discover", async () => {
    expect(await shownOnCurrentRevision(credentialOf(world.evaluator.personId))).toEqual(EVALUATOR);
    expect(await shownOnCurrentRevision(credentialOf(world.assignee.personId))).toEqual(FULL);
  });

  it("member → evaluator → member under ONE credential: what is shown changes and comes back", async () => {
    const context = { organizationId: world.organizationId };
    const credential = credentialOf(world.colleague.personId);
    expect(await shown(credential)).toEqual(FULL);
    await changeOrgMemberRole(t.db, context, {
      personId: world.colleague.personId,
      role: "evaluator",
    });
    expect(await shown(credential)).toEqual(EVALUATOR);
    await changeOrgMemberRole(t.db, context, {
      personId: world.colleague.personId,
      role: "member",
    });
    expect(await shown(credential)).toEqual(FULL);
  });

  it("a roster that cannot be read, and a person no longer on it, are shown the hiring team's: the narrow surface is said only of a seat that was read", async () => {
    const credential = credentialOf(world.evaluator.personId);
    const unreadable = {
      transaction: () => Promise.reject(new Error("pool exhausted")),
    } as unknown as TestDb["db"];
    expect(await readSeatSurface(unreadable, credential)).toBe("full");
    const unopenable = () => {
      throw new Error("DATABASE_URL is not set");
    };
    expect(await seatSurfaceForRequest(unopenable, credential, { method: "tools/list" })).toBe(
      "full",
    );
    await removeOrgMember(
      t.db,
      { organizationId: world.organizationId },
      { personId: world.evaluator.personId },
    );
    expect(await shown(credential)).toEqual(FULL);
  });
});

describe("what the surface costs a stateless entrance", () => {
  const rpc = (method: string, params: Record<string, unknown> = {}) => ({
    jsonrpc: "2.0",
    id: 1,
    method,
    params,
  });

  it("one roster read — three statements — on initialize, on server/discover and on tools/list, none on tools/call or anything else, none for an unbound key", async () => {
    const statementsOf = async (resolved: ResolvedViewer, body: unknown) => {
      const recorded = recordingDb(t.pool);
      const surface = await seatSurfaceForRequest(() => recorded.db, resolved, body);
      return {
        surface,
        statements: recorded.queries.map((query) => query.toLowerCase()),
      };
    };
    const evaluator = credentialOf(world.evaluator.personId);
    const rosterRead = ["begin", expect.stringContaining('from "org_memberships"'), "commit"];

    for (const body of [
      rpc("initialize"),
      rpc("server/discover"),
      rpc("tools/list"),
      [rpc("ping"), rpc("tools/list")],
    ]) {
      expect(await statementsOf(evaluator, body)).toEqual({
        surface: "evaluator",
        statements: rosterRead,
      });
    }
    // A call spends its own roster read inside the wrapper (seat-walk pins
    // the three statements there); the entrance adds none in front of it.
    const call = rpc("tools/call", {
      name: "get_evaluation_request",
      arguments: {},
    });
    for (const body of [
      call,
      rpc("ping"),
      rpc("prompts/list"),
      { method: "notifications/initialized" },
    ]) {
      expect(await statementsOf(evaluator, body)).toEqual({
        surface: "full",
        statements: [],
      });
    }
    expect(await statementsOf(credentialOf(null), rpc("tools/list"))).toEqual({
      surface: "full",
      statements: [],
    });
  });
});
