import type { CredentialRealm } from "@matchwire/db";
import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ResolvedViewer } from "./auth";
import { boundPersonFields, withoutProperty, withoutUuidPatterns } from "./listed-surface";
import type { SeatSurface } from "./seat-surface";
import { createMcpServer } from "./server";
import { BOUND_PERSON_SENTENCE, toolServesRealm } from "./tool";
import { productTools } from "./tools";
import { resetToolsListCache } from "./tools-list-memo";

// The same DB-free module mocks as tool-surface.test.ts: the registry reads
// these at module evaluation, and a listing needs no database.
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
  JOB_POSTING_KEYED_FETCH_MAX_IDS: 500,
}));

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const PERSON = "11111111-1111-4111-8111-111111111111";
const REALMS = ["candidate", "employer"] as const satisfies readonly CredentialRealm[];

type Json = Record<string, unknown>;

async function listed(realm: CredentialRealm, personId: string | null, seatSurface?: SeatSurface) {
  const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId, realm };
  const server = createMcpServer(resolved, { seatSurface });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    await server.close();
  }
}

/**
 * Every object anywhere in `value` that holds `format: "uuid"` and a
 * `pattern`. It follows every key, unlike the walk under test, which follows
 * the keywords that hold a schema: a keyword that walk does not know shows
 * here.
 */
function uuidPatternsIn(value: unknown, path = "$"): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((member, index) => uuidPatternsIn(member, `${path}[${index}]`));
  }
  if (typeof value !== "object" || value === null) return [];
  const node = value as Json;
  const here = node.format === "uuid" && "pattern" in node ? [path] : [];
  return here.concat(
    Object.entries(node).flatMap(([key, member]) => uuidPatternsIn(member, `${path}.${key}`)),
  );
}

beforeEach(() => {
  resetToolsListCache();
});

describe("withoutUuidPatterns", () => {
  const UUID = { type: "string", format: "uuid", pattern: "^[0-9a-f-]{36}$" };
  const LISTED_UUID = { type: "string", format: "uuid" };

  it("drops the pattern beside format uuid wherever a schema can stand", () => {
    expect(
      withoutUuidPatterns({
        type: "object",
        properties: {
          id: { ...UUID, description: "An id." },
          ids: { type: "array", items: UUID },
          maybe: { anyOf: [UUID, { type: "null" }] },
          byName: { type: "object", additionalProperties: UUID, propertyNames: UUID },
          pair: { type: "array", prefixItems: [UUID] },
          either: { oneOf: [UUID], allOf: [UUID], not: UUID },
        },
        $defs: { ref: UUID },
      }),
    ).toEqual({
      type: "object",
      properties: {
        id: { ...LISTED_UUID, description: "An id." },
        ids: { type: "array", items: LISTED_UUID },
        maybe: { anyOf: [LISTED_UUID, { type: "null" }] },
        byName: {
          type: "object",
          additionalProperties: LISTED_UUID,
          propertyNames: LISTED_UUID,
        },
        pair: { type: "array", prefixItems: [LISTED_UUID] },
        either: { oneOf: [LISTED_UUID], allOf: [LISTED_UUID], not: LISTED_UUID },
      },
      $defs: { ref: LISTED_UUID },
    });
  });

  it("keeps every other pattern, and a property or a value that only looks like one", () => {
    const schema = {
      type: "object",
      properties: {
        at: { type: "string", format: "date-time", pattern: "^\\d{4}-" },
        text: { type: "string", pattern: "^\\S(.*\\S)?$" },
        // Properties named like the two keywords: the names are data.
        format: { type: "string", enum: ["uuid"] },
        pattern: { type: "string" },
        sample: { const: { format: "uuid", pattern: "kept" } },
        fallback: { type: "object", default: { format: "uuid", pattern: "kept" } },
      },
    };
    const before = JSON.stringify(schema);
    // The same object: nothing was copied, so nothing was changed.
    expect(withoutUuidPatterns(schema)).toBe(schema);
    expect(JSON.stringify(schema)).toBe(before);
  });

  it("leaves its argument as it was", () => {
    const schema = { type: "object", properties: { id: { ...UUID } } };
    const before = JSON.stringify(schema);
    expect(withoutUuidPatterns(schema)).not.toBe(schema);
    expect(JSON.stringify(schema)).toBe(before);
  });
});

describe("withoutProperty", () => {
  it("drops the property and its entry in required", () => {
    expect(
      withoutProperty({ type: "object", properties: { a: {}, b: {} }, required: ["a", "b"] }, "a"),
    ).toEqual({ type: "object", properties: { b: {} }, required: ["b"] });
    expect(
      withoutProperty({ type: "object", properties: { a: {} }, required: ["a"] }, "a"),
    ).toEqual({ type: "object", properties: {} });
  });

  it("returns a schema without the property as it is", () => {
    const schema = { type: "object", properties: { b: {} } };
    expect(withoutProperty(schema, "a")).toBe(schema);
  });
});

describe.each(REALMS)("the %s entrance's listing", (realm) => {
  it("lists no uuid with a pattern, in any input or output schema", async () => {
    for (const personId of [PERSON, null]) {
      resetToolsListCache();
      const tools = await listed(realm, personId);
      expect(tools.length).toBeGreaterThan(0);
      // The walk finds a uuid at all: an empty walk would pass the next line.
      expect(JSON.stringify(tools)).toContain('"format":"uuid"');
      expect(
        tools.flatMap(({ name, inputSchema, outputSchema }) =>
          uuidPatternsIn({ inputSchema, outputSchema }, name),
        ),
      ).toEqual([]);
    }
  });

  it("lists a bound connection each input schema of an unbound one, minus the person field the server fills", async () => {
    const bound = await listed(realm, PERSON);
    const unbound = await listed(realm, null);
    expect(bound.map((tool) => tool.name)).toEqual(unbound.map((tool) => tool.name));

    // Read from the wire and not from the registry: the fields that the
    // unbound listing marks with the sentence are the ones a bound one loses.
    const marked = new Map<string, string>();
    for (const { name, inputSchema } of unbound) {
      for (const [field, schema] of Object.entries(inputSchema.properties ?? {})) {
        const description = (schema as { description?: unknown }).description;
        if (typeof description === "string" && description.endsWith(BOUND_PERSON_SENTENCE)) {
          marked.set(name, field);
        }
      }
    }
    expect(marked.size).toBeGreaterThan(0);
    expect(
      new Map(boundPersonFields(productTools.filter((tool) => toolServesRealm(tool, realm)))),
    ).toEqual(marked);

    for (const [index, tool] of bound.entries()) {
      const wide = unbound[index];
      if (wide === undefined) throw new Error(`no unbound listing of ${tool.name}`);
      const field = marked.get(tool.name);
      const expected = structuredClone(wide.inputSchema) as Json & {
        properties?: Json;
        required?: string[];
      };
      if (field !== undefined) {
        expect(Object.keys(expected.properties ?? {})).toContain(field);
        delete expected.properties?.[field];
        // A field listed as optional stands in no `required` list.
        expect(expected.required ?? []).not.toContain(field);
      }
      expect(tool.inputSchema, tool.name).toEqual(expected);
      expect(Object.keys(tool.inputSchema.properties ?? {}), tool.name).toEqual(
        Object.keys(expected.properties ?? {}),
      );
      // Nothing but the input schema differs.
      expect({ ...tool, inputSchema: null }, tool.name).toEqual({ ...wide, inputSchema: null });
    }
  });
});

describe("a text and the field its reader is not listed", () => {
  it.each([
    ["candidate", undefined],
    ["employer", undefined],
    ["employer", "evaluator"],
  ] as const)(
    "nothing listed to a bound %s connection (seat: %s) holds its hidden field's name: no property, no description",
    async (realm, seatSurface) => {
      const fields = boundPersonFields(productTools);
      const tools = await listed(realm, PERSON, seatSurface);
      expect(tools.some((tool) => fields.has(tool.name))).toBe(true);
      const naming = tools
        .filter(({ name, description, inputSchema }) => {
          const field = fields.get(name);
          return (
            field !== undefined &&
            new RegExp(`\\b${field}\\b`).test(JSON.stringify({ description, inputSchema }))
          );
        })
        .map((tool) => `${tool.name}: ${fields.get(tool.name)}`);
      expect(naming).toEqual([]);
    },
  );
});

describe("boundPersonFields", () => {
  it("keeps the field listed on a tool that fills the person for some calls only", () => {
    const tool = productTools.find((candidate) => boundPersonFields([candidate]).size === 1);
    if (tool === undefined) throw new Error("no tool with a required person field");
    const sometimes = { ...tool, subject: { ...tool.subject, fillWhen: () => true } };
    expect(boundPersonFields([sometimes as typeof tool]).size).toBe(0);
  });
});
