import { closeDb, createCandidateProfile } from "@matchwire/db";
import { createTestDb, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";
import { CANDIDATE_ONLY_TOOL_NAMES } from "./testing/candidate-only-tools";
import { PRESUMES_AN_ORGANIZATION } from "./testing/organization-words";
import { toolServesRealm } from "./tool";
import { toolErrorEnvelopeOf } from "./tool-error";
import { productTools } from "./tools";

/**
 * A candidate belongs to no organization (ADR-0070), so no refusal the
 * candidate's connection receives may read as if the caller had one: "no such
 * person in this organization" tells the person's agent that another
 * organization might hold them. The two faces share many refusals; the wording
 * is chosen from the connection's realm where the refusal is rendered
 * (`renderToolError`), and the employer face keeps its own.
 *
 * This walk calls every tool the candidate's connection lists, through the
 * production composition (`createMcpServer`, `getDb()` repointed at the test
 * database), in every supported locale, two ways: on a connection bound to a
 * person who does not exist, and on a connection bound to a real person with
 * every other id naming nothing. Every refusal it receives is read for the
 * words in `testing/organization-words.ts`.
 */

/**
 * The tools both faces list. Pinned by name, so a tool that joins or leaves
 * the candidate face changes this line and the walk's population on purpose.
 */
const BOTH_FACES = [
  "annotate_interest",
  "express_interest",
  "list_notification_deliveries",
  "match",
  "search",
  "search_job_postings",
  "search_occupations",
].sort();

/**
 * The tools that answer a connection bound to a person who does not exist
 * without a refusal: reads and writes that do nothing for an unknown person.
 * Every other tool the candidate face lists is walked to its refusal.
 */
const ANSWERS_AN_UNKNOWN_PERSON = [
  "get_disclosure_ledger",
  "get_drafting_instructions",
  "get_notification_preferences",
  "get_patrol_digest",
  "get_person_time_zone",
  "get_private_conditions",
  "list_availability",
  "list_candidate_suggestions",
  "list_conversations",
  "list_material_disclosure_events",
  "list_material_disclosures",
  "list_material_requests",
  "list_materials",
  "list_notification_deliveries",
  "list_person_interests",
  "list_person_webhook_deliveries",
  "list_person_webhook_endpoints",
  "list_refusals",
  "list_selections",
  "match",
  "recommend_jobs",
  "remove_refusal", // An unknown row yields { removed: false }.
  "search_occupations",
];

/** An id no row holds. */
const ABSENT = "00000000-0000-4000-8000-00000000dead";

/** The inputs that name the person the connection is bound to. */
const SUBJECT_FIELDS = new Set(["personId", "actorPersonId"]);

/** A time a month ahead, so a slot never lies in the past. */
const later = (hours = 0) => new Date(Date.now() + (30 * 24 + hours) * 3_600_000).toISOString();

/**
 * The inputs the smallest generated one does not pass, for tools whose own
 * check asks for one field of several or an order between two: laid over the
 * generated input, so the call reaches the tool's refusals.
 */
const INPUT_OVERRIDES: Record<string, (personId: string) => Record<string, unknown>> = {
  add_refusal: () => ({ organizationId: ABSENT }),
  match: (personId) => ({ personId }),
  register_material: () => ({ pastedText: "x" }),
  save_availability: () => ({ slots: [{ startsAt: later(), endsAt: later(1) }] }),
  set_person_time_zone: () => ({ timeZone: "Asia/Tokyo" }),
  share_material: () => ({ materialId: ABSENT }),
  update_person_webhook_endpoint: () => ({ kinds: ["profile_view"] }),
  withdraw_from_selection: () => ({ candidacyId: ABSENT }),
};

let t: TestDb;
let previousUrl: string | undefined;
let realPersonId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
  await truncateAll(t.db);
  ({ personId: realPersonId } = await createCandidateProfile(t.db, {
    resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
  }));
});

afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});

function candidateConnection(personId: string): ResolvedViewer {
  return {
    viewer: { viewerToken: crypto.randomUUID() },
    scopes: ["*"],
    personId,
    realm: "candidate",
  };
}

async function connect(resolved: ResolvedViewer, locale: SupportedLocale) {
  const server = createMcpServer(resolved, { locale });
  const client = new Client({ name: "test-client", version: "0.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

type ListedTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

async function listedTools(client: Client): Promise<ListedTool[]> {
  const tools: ListedTool[] = [];
  let cursor: string | undefined;
  do {
    const page = await client.request({
      method: "tools/list",
      ...(cursor === undefined ? {} : { params: { cursor } }),
    });
    tools.push(...page.tools);
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  return tools;
}

interface JsonSchema {
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  const?: unknown;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  minItems?: number;
  minLength?: number;
  minimum?: number;
}

/**
 * The smallest input the listed schema admits: every required field, ids
 * naming nothing except the bound person, the first value of each choice.
 * A tool whose own refinement rejects it answers with the input's issues,
 * which the walk reads like any other answer.
 */
function inputFor(schema: JsonSchema, personId: string, field = ""): unknown {
  if (schema.const !== undefined) return schema.const;
  if (schema.enum !== undefined) return schema.enum[0];
  const branch = schema.anyOf?.[0] ?? schema.oneOf?.[0];
  if (branch !== undefined) return inputFor(branch, personId, field);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case "object": {
      const input: Record<string, unknown> = {};
      for (const name of schema.required ?? []) {
        const property = schema.properties?.[name];
        if (property !== undefined) input[name] = inputFor(property, personId, name);
      }
      return input;
    }
    case "array":
      return Array.from({ length: schema.minItems ?? 0 }, () =>
        inputFor(schema.items ?? {}, personId, field),
      );
    case "string": {
      if (schema.format === "uuid") return SUBJECT_FIELDS.has(field) ? personId : ABSENT;
      if (schema.format === "date-time") return later();
      if (schema.format === "date") return later().slice(0, 10);
      if (schema.format === "uri" || schema.format === "url") return "https://example.com/hook";
      if (schema.format === "email") return "person@example.com";
      return "x".repeat(Math.max(schema.minLength ?? 1, 1));
    }
    case "integer":
    case "number":
      return schema.minimum ?? 1;
    case "boolean":
      return true;
    case "null":
      return null;
    default:
      return {};
  }
}

interface Refusal {
  tool: string;
  connection: string;
  text: string;
  envelope: unknown;
}

/** Every tool the candidate face lists, called on one connection; the refusals it answers with. */
async function walk(
  connection: string,
  personId: string,
  locale: SupportedLocale,
): Promise<{ listed: string[]; refusals: Refusal[] }> {
  const { client, close } = await connect(candidateConnection(personId), locale);
  try {
    const tools = await listedTools(client);
    const refusals: Refusal[] = [];
    for (const tool of tools) {
      const result = await client.request({
        method: "tools/call",
        params: {
          name: tool.name,
          arguments: {
            ...(inputFor(tool.inputSchema as JsonSchema, personId) as object),
            ...INPUT_OVERRIDES[tool.name]?.(personId),
          },
        },
      });
      if (result.isError !== true) continue;
      const [first] = result.content;
      refusals.push({
        tool: tool.name,
        connection,
        text: first?.type === "text" ? first.text : "",
        envelope: toolErrorEnvelopeOf(result),
      });
    }
    return { listed: tools.map((tool) => tool.name), refusals };
  } finally {
    await close();
  }
}

describe("no refusal the candidate's connection receives presumes the caller's organization", () => {
  const candidateFace = () =>
    productTools
      .filter((tool) => toolServesRealm(tool, "candidate"))
      .map((tool) => tool.name)
      .sort();

  it.each(SUPPORTED_LOCALES)("%s", async (locale) => {
    const unknown = await walk("a person who does not exist", crypto.randomUUID(), locale);
    const real = await walk("a real person naming absent ids", realPersonId, locale);
    for (const walked of [unknown, real]) {
      // The population is the composition's own listing, pinned by identity:
      // the registry's candidate face, the tools only it lists and the ones
      // both faces list.
      expect(walked.listed.sort()).toEqual(candidateFace());
      expect(walked.listed.filter((name) => !CANDIDATE_ONLY_TOOL_NAMES.includes(name))).toEqual(
        BOTH_FACES,
      );
      // Every call passed its input check: an answer without the envelope is
      // the input's issues, and the walk would have read nothing of the tool.
      expect(walked.refusals.filter((refusal) => refusal.envelope === undefined)).toEqual([]);
    }
    // Every tool that refuses an unknown person was walked to that refusal.
    const refusing = new Set(unknown.refusals.map((refusal) => refusal.tool));
    expect(unknown.listed.filter((name) => !refusing.has(name))).toEqual(ANSWERS_AN_UNKNOWN_PERSON);

    const presuming = [...unknown.refusals, ...real.refusals].filter((refusal) =>
      PRESUMES_AN_ORGANIZATION[locale].some((words) => refusal.text.includes(words)),
    );
    expect(presuming).toEqual([]);
  });
});
