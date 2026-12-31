import type { CredentialRealm } from "@matchwire/db";
import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { ISO_DATETIME_MESSAGE, isoDatetimeInput, isoDatetimeString } from "./datetime";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";

/**
 * Datetime input fields accept
 * offset-bearing ISO 8601 (JST included), keep accepting `Z`, and refuse
 * offset-less or malformed values with the ONE readable message — never the
 * raw `pattern` regex dump the bare `z.iso.datetime()` format issue used to
 * ship to the calling agent.
 *
 * The client-level half runs the REAL wire path DB-free: input validation
 * happens in the MCP SDK (`safeParseAsync` on the declared inputSchema)
 * BEFORE any handler code, so an invalid call never touches the database —
 * the same module mocks as `tool-surface.test.ts` suffice.
 */

// The same DB-free module mocks as server.test.ts / tool-surface.test.ts:
// the tool registry references these at module-evaluation time.
vi.mock("@matchwire/rag", () => ({
  search: vi.fn(),
  matchJobsForPerson: vi.fn(),
  matchPersonsForJob: vi.fn(),
  matchDegradation: vi.fn(),
  searchJobsForViewer: vi.fn(),
  QueryEmbeddingUnavailableError: class extends Error {},
}));
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => ({}) as never),
  SAVED_SEARCH_LIMIT: 50,
  // Referenced at module-evaluation time by the report tools' jobIds input.
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

describe("isoDatetimeString", () => {
  it.each([
    ["UTC minute precision", "2000-02-29T12:34Z"],
    ["positive offset minute precision", "2000-02-29T12:34+09:00"],
    ["negative offset minute precision", "2000-02-29T12:34-04:30"],
    ["UTC Z suffix", "2026-07-15T01:00:00Z"],
    ["JST offset", "2026-07-15T10:00:00+09:00"],
    ["negative offset", "2026-07-14T21:00:00-04:00"],
    ["fractional seconds with offset", "2026-07-15T10:00:00.123+09:00"],
  ])("accepts %s", (_label, value) => {
    expect(isoDatetimeString.safeParse(value).success).toBe(true);
  });

  it.each([
    ["offset-less local datetime", "2026-07-15T10:00:00"],
    ["date only", "2026-07-15"],
    ["free text", "next tuesday"],
    ["out-of-range month", "2026-13-15T10:00:00Z"],
  ])("refuses %s with ONE custom issue carrying the teaching message, no pattern", (_l, value) => {
    const result = isoDatetimeString.safeParse(value);
    expect(result.success).toBe(false);
    if (result.success) throw new Error("unreachable");
    expect(result.error.issues).toHaveLength(1);
    expect(result.error.issues[0]).toMatchObject({ code: "custom", message: ISO_DATETIME_MESSAGE });
    expect(JSON.stringify(result.error.issues)).not.toContain("pattern");
  });

  it("isoDatetimeInput keeps format: date-time and the description on the wire, without pattern", async () => {
    const { z } = await import("zod");
    const schema = z.toJSONSchema(z.object({ at: isoDatetimeInput("when") }), { io: "input" });
    const at = (schema as { properties: Record<string, Record<string, unknown>> }).properties.at;
    expect(at).toMatchObject({ type: "string", format: "date-time", description: "when" });
    expect(at).not.toHaveProperty("pattern");
  });
});

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "employer" };

async function connectedClient(realm: CredentialRealm = resolved.realm) {
  const server = createMcpServer({ ...resolved, realm });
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

const CANDIDACY = "12345678-1234-4123-8123-123456789012";
const PERSON = "12345678-1234-4123-8123-123456789012";

/**
 * Each tool's otherwise-valid arguments with ONE bad datetime injected, plus
 * the realm that is offered it — the composition gate (ADR-0171) means no
 * single credential reaches all three, and a tool the caller's realm does not
 * serve would answer "not found" instead of the validation message under test.
 */
const CASES: {
  tool: string;
  realm: CredentialRealm;
  args: (bad: string) => Record<string, unknown>;
}[] = [
  {
    tool: "propose_interview_slot",
    realm: "employer",
    args: (bad) => ({ candidacyId: CANDIDACY, startsAt: bad }),
  },
  {
    tool: "save_availability",
    realm: "candidate",
    args: (bad) => ({
      personId: PERSON,
      slots: [{ startsAt: bad, endsAt: "2030-01-06T11:00:00Z" }],
    }),
  },
  { tool: "list_notification_deliveries", realm: "employer", args: (bad) => ({ since: bad }) },
];

describe("datetime inputs refuse readably at the wire", () => {
  it.each(
    CASES.flatMap((c) => [
      [c.tool, "offset-less", "2026-07-15T10:00:00", c] as const,
      [c.tool, "malformed", "not-a-datetime", c] as const,
    ]),
  )(
    "%s refuses a %s datetime with the teaching message and NO pattern dump",
    async (_tool, _label, bad, toolCase) => {
      const { client, close } = await connectedClient(toolCase.realm);
      try {
        // The SDK maps the InvalidParams ProtocolError to an isError result — the
        // content text is exactly what a calling agent reads.
        const result = (await client.callTool({
          name: toolCase.tool,
          arguments: toolCase.args(bad),
        })) as {
          isError?: boolean;
          content: { type: string; text: string }[];
        };
        expect(result.isError).toBe(true);
        const text = result.content[0]?.text ?? "";
        expect(text).toContain("Input validation error");
        expect(text).toContain(ISO_DATETIME_MESSAGE);
        expect(text).not.toContain("pattern");
      } finally {
        await close();
      }
    },
  );
});
