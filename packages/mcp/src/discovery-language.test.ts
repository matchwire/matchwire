import type { CredentialRealm } from "@matchwire/db";
import type { ViewerContext } from "@matchwire/schema";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import {
  CANDIDATE_INSTRUCTIONS,
  EMPLOYER_INSTRUCTIONS,
  EVALUATOR_INSTRUCTIONS,
} from "./instructions";
import type { ResolvedViewer } from "./auth";
import { createMcpServer } from "./server";
import {
  CANDIDATE_ONLY_TOOL_COUNT,
  CANDIDATE_ONLY_TOOL_NAMES,
} from "./testing/candidate-only-tools";
import { productTools } from "./tools";

/**
 * The discovery surface — everything `tools/list`, `prompts/list`,
 * `prompts/get`, and the initialize instructions serve an external agent —
 * is ONE locale-independent, English-only surface whose vocabulary is the
 * schema itself (field names, enum values, route paths). No locale's
 * product nouns may ride it: they drift once the catalogs move (the
 * catalogs own locale rendering; MCP's own locale layer covers only error
 * and display text). This sweep is absolute — no baseline, no carve-outs;
 * localized error catalogs (`tool-text.ts`) and functional Japanese data
 * (lint lexicons, rendered message content) are not discovery and are not
 * swept here.
 */
const CJK_PATTERN =
  // CJK punctuation, hiragana, katakana (+ phonetic extensions), unified
  // ideographs, and full-width/half-width forms.
  /[　-〿぀-ヿㇰ-ㇿ一-鿿＀-￯]/u;

function assertEnglishOnly(label: string, text: string): void {
  const match = CJK_PATTERN.exec(text);
  expect(
    match,
    `${label} must be English-only, found ${JSON.stringify(match?.[0])} in: ${text.slice(
      Math.max(0, (match?.index ?? 0) - 40),
      (match?.index ?? 0) + 40,
    )}`,
  ).toBeNull();
}

// Same DB-free module mocks as server.test.ts — the surface must enumerate in
// the unit lane without a configured database.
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

const viewer: ViewerContext = {
  organizationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  viewerToken: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
};
const resolved: ResolvedViewer = { viewer, scopes: ["*"], personId: null, realm: "employer" };

// The sweep covers the FULL core registry under the lane's community pin: no
// bundle adds to the wire (the tool-surface census posture).

async function connectedClient(realm: CredentialRealm = resolved.realm, evaluator = false) {
  const server = createMcpServer(
    { ...resolved, realm, personId: evaluator ? "11111111-1111-4111-8111-111111111111" : null },
    evaluator ? { seatSurface: "evaluator" } : {},
  );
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

/** Aggregate every `tools/list` page — the sweep covers the WHOLE surface. */
async function listAllTools(client: Client) {
  const tools: Awaited<ReturnType<Client["listTools"]>>["tools"] = [];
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

function pinCandidateOnlyNames(swept: string[]) {
  expect(CANDIDATE_ONLY_TOOL_NAMES.length).toBeGreaterThanOrEqual(CANDIDATE_ONLY_TOOL_COUNT);
  // Literal names too: derivation alone would collapse to an empty list if
  // every tool were flipped to `realm: "both"`, and `arrayContaining([])`
  // passes unconditionally.
  expect(CANDIDATE_ONLY_TOOL_NAMES).toEqual(
    expect.arrayContaining(["list_materials", "register_material", "retry_material_import"]),
  );
  expect(swept).toEqual(expect.arrayContaining([...CANDIDATE_ONLY_TOOL_NAMES]));
}

/**
 * Every listing, including the evaluator subset, read through a server. Both sweeps
 * below walk this one list, so its pins stand once for both.
 */
async function toolsOfBothFaces() {
  const asCandidate = await connectedClient("candidate");
  const asEmployer = await connectedClient("employer");
  const evaluator = await connectedClient("employer", true);
  try {
    const restricted = await listAllTools(evaluator.client);
    expect(restricted.length).toBeGreaterThan(0);
    expect(restricted.map((t) => t.name).sort()).toEqual(
      productTools
        .filter((t) => t.evaluatorSeat === true)
        .map((t) => t.name)
        .sort(),
    );
    const tools = [
      ...(await listAllTools(asEmployer.client)),
      ...(await listAllTools(asCandidate.client)),
      ...restricted,
    ];
    const swept = [...new Set(tools.map((t) => t.name))];
    // The anti-vacuity half. A `for` over a narrowed set passes just as
    // quietly as one over an empty set, and a cardinality floor alone cannot
    // catch the narrowing that matters here: the employer face alone carries a
    // large share of the tools, so any floor low enough to be stable is one the
    // single-face sweep already cleared. Pin the candidate-only names by
    // IDENTITY, against the set actually swept rather than a constant beside
    // it — the same discipline as `tool-surface.test.ts`.
    pinCandidateOnlyNames(swept);
    // And the whole registry, so a face that stops registering anything is
    // caught as well as one that is never asked. The core registry is the
    // same in every edition, so the community pin sweeps all of it.
    expect([...swept].sort()).toEqual(productTools.map((tool) => tool.name).sort());
    return tools;
  } finally {
    await asCandidate.close();
    await asEmployer.close();
    await evaluator.close();
  }
}

/** Every prompt of the candidate face, the only one that serves a prompt menu (ADR-0171). */
async function promptsWithMessages() {
  const { client, close } = await connectedClient("candidate");
  try {
    const prompts: Awaited<ReturnType<Client["listPrompts"]>>["prompts"] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listPrompts(cursor === undefined ? undefined : { cursor });
      prompts.push(...page.prompts);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    expect(prompts.length).toBeGreaterThan(0);
    const read = [];
    for (const prompt of prompts) {
      const result = await client.getPrompt({ name: prompt.name, arguments: {} });
      read.push({
        name: prompt.name,
        surface: `${prompt.title ?? ""} ${prompt.description ?? ""} ${JSON.stringify(prompt.arguments ?? [])}`,
        messages: result.messages
          .map((message) => (message.content.type === "text" ? message.content.text : ""))
          .join("\n"),
      });
    }
    return read;
  } finally {
    await close();
  }
}

// Inspect only authored prose. A literal enum, URL or a path into a result
// can legitimately carry vocabulary that would mislead in an instruction.
// A table name followed by .id was the most common leak. Tables use
// plurals. A reference such as thread.agreement.id is a result path.
const INTERNAL =
  /\b(?:MW-\d+|ADR-\d+|DORMANT|keyset|resolveInterestState|deriveJobFacts|officeFrequencyRemoteModes|created_at|state_changed_at|choke point|threads?|[a-z_]+s\.id|[a-z_]+_versions?\.[a-z_]+|(?:persons|jobs|organizations|threads|interests|candidacies|agreements|notification_deliveries)\.[a-z_]+|(?:weak|strong) verbs?|(?:un)?star(?:s|red|ring)?|seats?|candidac(?:y|ies)|rooms?|conversations?|rows?)\b|§/i;

function checkProse(label: string, text: string) {
  const prose = text
    .replace(/https?:\/\/\S+/gu, "")
    .replace(/([a-z_]+)["`]\s*\.\s*["`](?=[a-z_])/giu, "$1.")
    .replace(
      /"candidacy"|\bthread(?= to a chat)|\b(?:rows|candidacies|conversations|threads)\[\]|\b(?:candidacy|thread)\.(?=\w)/g,
      "",
    );
  expect(prose, label).not.toMatch(INTERNAL);
  expect(prose, label).not.toMatch(
    /\b(?:job_versions|published_at|availability_signals|verification_annotations|candidacy_transitions|MOBILITY_LEVELS|EDUCATION_LEVELS|jobLocationsOf|jobPostingSchema|SQL|read[ -]model|projectors?|major-\d+ additive|legacy memos|pre-precompute|version 2 adds|kept for shape stability|windlessly|(?:weak|strong) states?)\b/i,
  );
}

function checkSchema(label: string, schema: unknown): number {
  if (!schema || typeof schema !== "object") return 0;
  let count = 0;
  for (const [key, value] of Object.entries(schema)) {
    const field = `${label}.${key}`;
    if (
      label.endsWith(".properties") &&
      value &&
      typeof value === "object" &&
      (/(?:^ids?$|Ids?$|_ids?$)/u.test(key) || ("format" in value && value.format === "uuid"))
    ) {
      expect(
        "description" in value &&
          typeof value.description === "string" &&
          value.description.trim().length > 0,
        field,
      ).toBe(true);
    }
    if ((key === "title" || key === "description") && typeof value === "string") {
      checkProse(field, value);
      count++;
    } else count += checkSchema(field, value);
  }
  return count;
}

/**
 * An employer connection omits candidate-only tools (ADR-0171). Check
 * both realms and use the same names and {@link CANDIDATE_ONLY_TOOL_COUNT}
 * as `tool-surface.test.ts` so neither test can silently skip those tools.
 */
describe("the discovery surface is English-only", () => {
  it("all three instruction variants", () => {
    assertEnglishOnly("CANDIDATE_INSTRUCTIONS", CANDIDATE_INSTRUCTIONS);
    assertEnglishOnly("EMPLOYER_INSTRUCTIONS", EMPLOYER_INSTRUCTIONS);
    assertEnglishOnly("EVALUATOR_INSTRUCTIONS", EVALUATOR_INSTRUCTIONS);
    for (const instructions of [
      CANDIDATE_INSTRUCTIONS,
      EMPLOYER_INSTRUCTIONS,
      EVALUATOR_INSTRUCTIONS,
    ])
      checkProse("instructions", instructions);
  });

  it("every tool's wire surface (BOTH realm faces), schemas included", async () => {
    // Swept through a server, not off `productTools` directly: the assertion
    // covers the SDK's JSON Schema rendering of `inputSchema`/`outputSchema`,
    // and zod's `.describe()` text does not survive a plain stringify of a
    // registry entry — measured on `list_materials`, 17 of the 18 per-field
    // descriptions the wire carries are absent from `JSON.stringify(entry)`.
    // The ban sweeps in `tool-surface.test.ts` read names only, which is why
    // the same trap takes the opposite prescription there.
    let inputs = 0;
    let outputs = 0;
    for (const tool of await toolsOfBothFaces()) {
      checkProse(tool.name, tool.title ?? "");
      checkProse(tool.name, tool.description ?? "");
      inputs += checkSchema(`${tool.name}.input`, tool.inputSchema);
      outputs += checkSchema(`${tool.name}.output`, tool.outputSchema);
      assertEnglishOnly(
        `tool ${tool.name}`,
        JSON.stringify({
          name: tool.name,
          title: tool.title,
          description: tool.description,
          inputSchema: tool.inputSchema,
          outputSchema: tool.outputSchema,
          annotations: tool.annotations,
        }),
      );
    }
    expect(inputs).toBeGreaterThan(0);
    expect(outputs).toBeGreaterThan(0);
  });

  it("every prompt's surface and rendered messages", async () => {
    for (const prompt of await promptsWithMessages()) {
      assertEnglishOnly(`prompt ${prompt.name} surface`, prompt.surface);
      assertEnglishOnly(`prompt ${prompt.name} messages`, prompt.messages);
      checkProse(prompt.name, prompt.surface);
      checkProse(prompt.name, prompt.messages);
    }
  });
});

/**
 * A tool's title and description, a prompt and the instructions insert no
 * explanation with a dash (`docs/domain-conventions.md`). Field descriptions
 * keep the form "name — meaning", so the schemas are not read here.
 */
const DASH_PATTERN = /[—―–]/;

function assertNoDash(label: string, text: string): void {
  const match = DASH_PATTERN.exec(text);
  expect(
    match,
    `${label} must not insert an explanation with a dash: ${text.slice(
      Math.max(0, (match?.index ?? 0) - 40),
      (match?.index ?? 0) + 40,
    )}`,
  ).toBeNull();
}

describe("the discovery surface inserts no explanation with a dash", () => {
  it("tool titles and descriptions (BOTH realm faces), prompts and the instructions variants", async () => {
    assertNoDash("CANDIDATE_INSTRUCTIONS", CANDIDATE_INSTRUCTIONS);
    assertNoDash("EMPLOYER_INSTRUCTIONS", EMPLOYER_INSTRUCTIONS);
    assertNoDash("EVALUATOR_INSTRUCTIONS", EVALUATOR_INSTRUCTIONS);
    for (const tool of await toolsOfBothFaces()) {
      assertNoDash(`tool ${tool.name}`, `${tool.title ?? ""} ${tool.description ?? ""}`);
    }
    for (const prompt of await promptsWithMessages()) {
      assertNoDash(`prompt ${prompt.name} surface`, prompt.surface);
      assertNoDash(`prompt ${prompt.name} messages`, prompt.messages);
    }
  });
});
