import type { Database } from "@matchwire/db";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { callerOrganization, employerViewer } from "./employer-viewer";
import {
  defineTool,
  NO_SUBJECT,
  registerProductTool,
  type ToolContext,
  ToolRefusedError,
} from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";

const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TOKEN = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

class DbTouchedError extends Error {
  override name = "DbTouchedError";
}

/** A db stand-in that fails loudly: the choke must refuse before ANY query. */
const explodingDb = new Proxy(
  {},
  {
    get() {
      throw new DbTouchedError("a handler reached the db before the organization choke refused");
    },
  },
) as Database;

function contextWith(organization: boolean): ToolContext {
  return {
    db: explodingDb,
    viewer: organization ? { organizationId: ORG, viewerToken: TOKEN } : { viewerToken: TOKEN },
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
}

const employerHandler = vi.fn(async (_input: unknown, ctx: ToolContext) => ({
  organizationId: employerViewer(ctx.viewer).organizationId,
}));

/**
 * A stand-in for the tools that call `employerViewer`: an employer-subject
 * read that reaches for the caller's organization through the choke, with no
 * realm branch of its own.
 */
const organizationReadTool = defineTool({
  kind: "read",
  scope: "search",
  realm: "employer",
  subject: NO_SUBJECT,
  name: "dummy_organization_read",
  title: "Dummy organization read",
  description: "A read that narrows by the caller's own organization.",
  annotations: { readOnlyHint: true, openWorldHint: false },
  inputSchema: { note: z.string() },
  outputSchema: { organizationId: z.string() },
  handler: employerHandler,
});

async function connectedClient(ctx: ToolContext) {
  const server = new McpServer({ name: "test", version: "0.0.0" });
  registerProductTool(server, organizationReadTool, ctx);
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

/**
 * A caller is not a `DisclosureContext` and must not compile as one. Never
 * executed — `pnpm typecheck` is the assertion, and the mutation that proves
 * it is load-bearing is retyping `CallerContext` back to `ViewerContext`:
 * every directive below then reports `TS2578 Unused '@ts-expect-error'`.
 */
export function callerAsDisclosureContextMustNotCompile(): void {
  const ctx = contextWith(true);
  // @ts-expect-error a caller's organization is optional — an org-narrowed read cannot take one
  void personRecordOrganizationConditionLike(ctx.viewer);
  // @ts-expect-error same rule at the seam shape every db reader declares
  void organizationNarrowedRead(ctx.viewer);
  // The two admitted ways past it, both of which DO compile.
  void organizationNarrowedRead(employerViewer(ctx.viewer));
  void bothFacesRead(callerOrganization(ctx.viewer));
  // @ts-expect-error and the both-faces arm still refuses an OMITTED organization
  void bothFacesRead(undefined);
}

/** Stand-in for every `(db, context: DisclosureContext, …)` reader. */
function organizationNarrowedRead(_context: { organizationId: string }): void {}
/** Stand-in for the discriminated-viewer constructor `staffRecordViewer`. */
function personRecordOrganizationConditionLike(_viewer: { organizationId: string }): void {}
/** Stand-in for `getJobPosting` / `recordInterest` / `search`'s widened arm. */
function bothFacesRead(_context: { organizationId: string } | null): void {}

describe("employerViewer", () => {
  it("passes the caller's organization through untouched when there is one", () => {
    expect(employerViewer(contextWith(true).viewer)).toEqual({
      organizationId: ORG,
      viewerToken: TOKEN,
    });
  });

  it("refuses `internal` with no reason slug when the caller resolved without one", () => {
    let thrown: unknown;
    try {
      employerViewer(contextWith(false).viewer);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ToolRefusedError);
    // Reaching this path indicates a server error. A broader grant would not help.
    expect((thrown as ToolRefusedError).payload).toEqual({ code: "internal" });
  });

  it("refuses before the handler reads anything, and answers the `internal` envelope", async () => {
    employerHandler.mockClear();
    const { client, close } = await connectedClient(contextWith(false));
    try {
      const result = await client.callTool({
        name: "dummy_organization_read",
        arguments: { note: "narrow me" },
      });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeOf(result)).toEqual({ error: { code: "internal" } });
      // The handler DID start — the choke is its first statement — but it
      // reached no query: the exploding db proves nothing was read, and the
      // wrapper produced no `structuredContent` from it.
      expect(result.content).not.toContainEqual(
        expect.objectContaining({ text: expect.stringContaining(ORG) }),
      );
    } finally {
      await close();
    }
  });

  it("serves the same tool normally once the caller has an organization", async () => {
    const { client, close } = await connectedClient({
      ...contextWith(true),
      db: {} as Database,
    });
    try {
      const result = await client.callTool({
        name: "dummy_organization_read",
        arguments: { note: "narrow me" },
      });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ organizationId: ORG });
    } finally {
      await close();
    }
  });
});

describe("callerOrganization", () => {
  it("states the organization when the caller has one", () => {
    expect(callerOrganization(contextWith(true).viewer)).toEqual({ organizationId: ORG });
  });

  it("states null — never a guess — when the caller has none", () => {
    expect(callerOrganization(contextWith(false).viewer)).toBeNull();
  });
});
