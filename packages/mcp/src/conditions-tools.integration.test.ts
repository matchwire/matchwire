import {
  countPublishedJobsInFrame,
  createCandidateProfile,
  createJobPosting,
  createOccupationFromText,
  EMBEDDING_DIMENSIONS,
  getCandidateProfile,
  getOccupationNames,
  getPersonTimeZone,
  impressions,
  jobs,
  listPublishedJobsInFrame,
  markOccupationNormalized,
  occupations,
  organizations,
  setPersonLocale,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { EMBEDDING_MODEL } from "@matchwire/rag";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  frameFromProfile,
  JOB_POSTING_VERSION,
  type JobFrame,
  type JobPosting,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { eq, isNull, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { getPersonTimeZoneTool, setPersonTimeZoneTool } from "./availability-tools";
import {
  countJobsInFrameTool,
  listJobsInFrameTool,
  saveConditionsTool,
  searchOccupationsTool,
} from "./conditions-tools";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";
import { getCandidateProfileTool } from "./profile-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { loadPausedOrganizations, restoreCommunityEdition } from "./testing/paused-organizations";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

/**
 * With a real database, these tools use the same choke points as the web panels:
 * `save_conditions` (section merge through `saveCandidateProfile`),
 * `search_occupations` (the vocabulary choke), `count_jobs_in_frame` (`frameFromProfile` +
 * `countPublishedJobsInFrame`), and the person time-zone pair (the setting
 * choke points). The writes are decided by the credential alone.
 */

const TOOLS = [
  saveConditionsTool,
  searchOccupationsTool,
  countJobsInFrameTool,
  listJobsInFrameTool,
  getPersonTimeZoneTool,
  setPersonTimeZoneTool,
  getCandidateProfileTool,
];

const SRE_URI = "http://data.europa.eu/esco/occupation/test-sre";
const SWE_URI = "http://data.europa.eu/esco/occupation/test-swe";

const baseResume = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith" },
  desiredOccupations: [],
  desiredLocations: ["JP-13"],
});

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let personId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "conditions organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
  ({ personId } = await createCandidateProfile(t.db, { resume: baseResume() }));
});

function context(credential: ToolCredential): ToolContext {
  return {
    db: t.db,
    viewer,
    credential,
  };
}

/** The default caller: the person's own bound god-key (semantics, not authorization, under test). */
function boundContext(): ToolContext {
  return context({ scopes: ["*"], personId, realm: "candidate" });
}

async function connectedClient(ctx: ToolContext = boundContext()) {
  return await connectTools(TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

function envelope(result: ToolCallResult) {
  expect(result.isError).toBe(true);
  return toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error;
}

/** The vocabulary row's number for an ESCO uri — what a `search_occupations` hit carries as `id`. */
async function occupationId(escoUri: string): Promise<string> {
  const [row] = await t.db
    .select({ id: occupations.id })
    .from(occupations)
    .where(eq(occupations.escoUri, escoUri));
  if (row === undefined) throw new Error(`no occupation row for ${escoUri}`);
  return row.id;
}

async function seedVocabulary(): Promise<void> {
  await upsertOccupationVocabulary(t.db, {
    entries: [
      {
        escoUri: SRE_URI,
        names: {
          en: "Site reliability engineer",
          ja: "SRE",
          zhHans: "网站可靠性工程师",
          zhHant: "網站可靠性工程師",
        },
      },
      {
        escoUri: SWE_URI,
        names: {
          en: "Software engineer",
          ja: "Software engineer",
          zhHans: "Software engineer",
          zhHant: "Software engineer",
        },
      },
    ],
  });
}

vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  return { ...actual, getOccupationNames: vi.fn(actual.getOccupationNames) };
});

/**
 * The embedder `search_occupations` hands the meaning-based choke is a
 * deterministic fake (the db-int posture: distances are CONTROLLED, never
 * measured — a row sits at `angleEmbedding(θ)`, the query at `angleEmbedding(0)`,
 * so `embedding <=> query` is exactly `1 - cos θ`). `EMBEDDING_MODEL` stays the
 * real value: a seeded row records it so the choke reads it as the running
 * embedder's. CI never calls an embedding API.
 */
const embedCalls: string[][] = [];
vi.mock("@matchwire/rag", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/rag")>();
  return {
    ...actual,
    embedTexts: vi.fn(async (texts: string[]): Promise<number[][]> => {
      embedCalls.push(texts);
      return texts.map(() => angleEmbedding(0));
    }),
  };
});

/** A unit vector at `radians` from the query vector: cos/sin in the first two axes. */
function angleEmbedding(radians: number): number[] {
  const v = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  v[0] = Math.cos(radians);
  v[1] = Math.sin(radians);
  return v;
}
/** The angle whose cosine distance to the query is `distance`. */
const atDistance = (distance: number): number[] => angleEmbedding(Math.acos(1 - distance));

/** Every seeded row embedded by the running embedder at `distance` from the query (outside the 0.75 threshold by default). */
async function embedAllAt(distance = 1): Promise<void> {
  await t.db.update(occupations).set({
    embedding: atDistance(distance),
    embeddingModel: EMBEDDING_MODEL,
    embeddingDims: EMBEDDING_DIMENSIONS,
  });
}
async function placeAt(id: string, distance: number): Promise<void> {
  await t.db
    .update(occupations)
    .set({
      embedding: atDistance(distance),
      embeddingModel: EMBEDDING_MODEL,
      embeddingDims: EMBEDDING_DIMENSIONS,
    })
    .where(eq(occupations.id, id));
}

const posting = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  ...overrides,
});

/** Seeds a PUBLISHED posting for ONE employer (direct stamp — test-only, the db-int posture). */
async function seedPublishedIn(
  ownerOrganizationId: string,
  overrides: Partial<JobPosting> = {},
  publishedAt: Date = new Date(),
): Promise<string> {
  const created = await createJobPosting(
    t.db,
    { organizationId: ownerOrganizationId },
    { posting: posting(overrides) },
  );
  await t.db.update(jobs).set({ publishedAt }).where(eq(jobs.id, created.jobId));
  return created.jobId;
}

/** Seeds a PUBLISHED posting for the suite's own organization. */
async function seedPublished(
  overrides: Partial<JobPosting> = {},
  publishedAt: Date = new Date(),
): Promise<string> {
  return await seedPublishedIn(organizationId, overrides, publishedAt);
}

describe("save_conditions", () => {
  it("an occupation id that names no row refuses the whole call as refused/occupation_unknown naming the numbers, nothing saved", async () => {
    await seedVocabulary();
    const sreId = await occupationId(SRE_URI);
    const ghost = "00000000-0000-4000-8000-00000000c0de";
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredOccupations: [{ id: sreId }, { id: ghost, name: "Ghost" }],
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "occupation_unknown",
        details: { ids: [ghost] },
      });
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.version).toBe(1);
      expect(record?.resume.desiredOccupations).toEqual([]);
    } finally {
      await close();
    }
  });

  it("merges only the passed section — other sections and version discipline hold", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredSalaries: [{ currency: "JPY", min: 7_000_000 }],
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ personId, version: 2 });
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.resume.desiredSalaries).toEqual([
        { currency: "JPY", min: 7_000_000, unit: "YEAR" },
      ]);
      // Untouched sections survive verbatim.
      expect(record?.resume.desiredOccupations).toEqual([]);
      expect(record?.resume.desiredLocations).toEqual(["JP-13"]);
      expect(record?.resume.basics).toEqual({ name: "Hana Smith" });
    } finally {
      await close();
    }
  });

  it("the write boundary takes { id, name? } or { name }: the retired { kind } shape refuses zero-write, and { id } alone saves the number", async () => {
    await seedVocabulary();
    const sreId = await occupationId(SRE_URI);
    const { client, close } = await connectedClient();
    try {
      const retired = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredOccupations: [{ kind: "canonical", uri: SRE_URI, label: "SRE" }],
      });
      expect(retired.isError).toBe(true);
      // The element is a union ({ id, name } | { name }): the
      // refusal names the element's path, not one branch's stray key.
      expect(first(retired.content).text).toMatch(/desiredOccupations\.0: /);
      const nameless = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredOccupations: [{ id: sreId }],
      });
      expect(nameless.isError).not.toBe(true);
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.version).toBe(2);
      expect(record?.resume.desiredOccupations).toEqual([{ id: sreId }]);
    } finally {
      await close();
    }
  });

  it("AC20 — a { name } element becomes a row and is stored by number; two spellings of one key fold to one element; { id, name } is stored by number too; a keyless word refuses before any write", async () => {
    await seedVocabulary();
    const sreId = await occupationId(SRE_URI);
    const userRows = async () =>
      await t.db
        .select({
          id: occupations.id,
          nameJa: occupations.nameJa,
          normalizedAt: occupations.normalizedAt,
        })
        .from(occupations)
        .where(isNull(occupations.escoUri));
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredOccupations: [
          { id: sreId, name: "SRE" },
          { name: "Party planner" },
          { name: "Party　planner" },
        ],
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ personId, version: 2 });
      const stored = (await getCandidateProfile(t.db, personId))?.resume.desiredOccupations ?? [];
      expect(stored).toHaveLength(2);
      expect(stored[0]).toEqual({ id: sreId });
      expect(stored[1]).toEqual({ id: expect.any(String) });
      expect(stored[1]?.id).not.toBe(sreId);
      // One untidied row of record — nobody else's suggestion until the tidy.
      expect(await userRows()).toEqual([
        { id: stored[1]?.id, nameJa: "Party planner", normalizedAt: null },
      ]);

      // The same word again folds onto the same row (no second row).
      const again = await call(client, "save_conditions", {
        personId,
        expectedVersion: 2,
        desiredOccupations: [{ name: "Party planner" }],
      });
      expect(again.isError).not.toBe(true);
      expect((await getCandidateProfile(t.db, personId))?.resume.desiredOccupations).toEqual([
        { id: stored[1]?.id },
      ]);
      expect(await userRows()).toHaveLength(1);

      // A word that folds to nothing is refused before the save; nothing moves.
      const refused = await call(client, "save_conditions", {
        personId,
        expectedVersion: 3,
        desiredOccupations: [{ name: "・" }],
      });
      expect(envelope(refused)).toEqual({ code: "refused", reason: "occupation_text_invalid" });
      expect((await getCandidateProfile(t.db, personId))?.version).toBe(3);
      expect(await userRows()).toHaveLength(1);

      for (const bad of [[{ name: "" }], [{}]]) {
        const rejected = await call(client, "save_conditions", {
          personId,
          expectedVersion: 3,
          desiredOccupations: bad,
        });
        expect(rejected.isError, JSON.stringify(bad)).toBe(true);
      }
      expect((await getCandidateProfile(t.db, personId))?.version).toBe(3);
      const nameless = await call(client, "save_conditions", {
        personId,
        expectedVersion: 3,
        desiredOccupations: [{ id: sreId }],
      });
      expect(nameless.isError).not.toBe(true);
      expect((await getCandidateProfile(t.db, personId))?.resume.desiredOccupations).toEqual([
        { id: sreId },
      ]);
    } finally {
      await close();
    }
  });

  it("a country+region cohabitation folds to the country before storage", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredLocations: ["JP", "JP-13"],
      });
      expect(result.isError).not.toBe(true);
      const record = await getCandidateProfile(t.db, personId);
      // The shared write choke's meaning-preserving fold: the country covers
      // the region, so the contained entry never reaches the store.
      expect(record?.resume.desiredLocations).toEqual(["JP"]);
    } finally {
      await close();
    }
  });

  it("narrowing desiredLocations drops the removed locations' currency row in the same save — the choke prunes for every door", async () => {
    const { client, close } = await connectedClient();
    try {
      const jpy = { currency: "JPY", min: 5_000_000, unit: "YEAR" };
      const usd = { currency: "USD", min: 90_000, unit: "YEAR" };
      const seeded = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredLocations: ["JP", "US"],
        desiredSalaries: [jpy, usd],
      });
      expect(seeded.isError).not.toBe(true);
      const narrowed = await call(client, "save_conditions", {
        personId,
        expectedVersion: 2,
        desiredLocations: ["JP"],
      });
      expect(narrowed.isError).not.toBe(true);
      expect(narrowed.structuredContent).toMatchObject({ personId, version: 3 });
      const profile = await call(client, "get_candidate_profile", { personId });
      expect(profile.structuredContent).toMatchObject({
        version: 3,
        profile: { desiredLocations: ["JP"], desiredSalaries: [jpy] },
      });
    } finally {
      await close();
    }
  });

  it("null desiredOfficeFrequency deletes the preference key", async () => {
    const { client, close } = await connectedClient();
    try {
      const set = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
      });
      expect(set.isError).not.toBe(true);
      const clear = await call(client, "save_conditions", {
        personId,
        expectedVersion: 2,
        desiredOfficeFrequency: null,
      });
      expect(clear.isError).not.toBe(true);
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.resume.desiredOfficeFrequency).toBeUndefined();
      expect(record?.version).toBe(3);
    } finally {
      await close();
    }
  });

  it("a stale expectedVersion refuses with version_conflict and writes nothing", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_conditions", {
        personId,
        expectedVersion: 7,
        desiredSalaries: [{ currency: "JPY", min: 7_000_000 }],
      });
      const error = envelope(result);
      expect(error.code).toBe("version_conflict");
      expect(error.details).toMatchObject({ expectedVersion: 7, latestVersion: 1 });
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.version).toBe(1);
      expect(record?.resume.desiredSalaries).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("an invalid section value (duplicate currency rows) refuses with zero writes", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredSalaries: [
          { currency: "JPY", min: 6_000_000 },
          { currency: "JPY", min: 7_000_000 },
        ],
      });
      // The shared field schema refuses at input validation — a caller bug
      // with safe issues, before any read or write.
      expect(result.isError).toBe(true);
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.version).toBe(1);
      expect(record?.resume.desiredSalaries).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("an off-grid desired-salary min refuses with zero writes — door ② carries the step grid", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        // 5,050,000 is off the JPY 100,000 grid.
        desiredSalaries: [{ currency: "JPY", min: 5_050_000 }],
      });
      expect(result.isError).toBe(true);
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.version).toBe(1);
      expect(record?.resume.desiredSalaries).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("allows the person to save currentSalary or clear it with null", async () => {
    const { client, close } = await connectedClient();
    try {
      const set = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        currentSalary: { currency: "JPY", amount: 6_000_000, provenance: "provided" },
      });
      expect(set.isError).not.toBe(true);
      const stored = await getCandidateProfile(t.db, personId);
      expect(stored?.version).toBe(2);
      expect(stored?.resume.currentSalary).toEqual({
        currency: "JPY",
        amount: 6_000_000,
        provenance: "provided",
      });

      const clear = await call(client, "save_conditions", {
        personId,
        expectedVersion: 2,
        currentSalary: null,
      });
      expect(clear.isError).not.toBe(true);
      const record = await getCandidateProfile(t.db, personId);
      expect(record?.version).toBe(3);
      expect(record?.resume.currentSalary).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe("search_occupations", () => {
  const searchResultSchema = z.object({
    mode: z.enum(["semantic", "exact_only"]),
    hits: z.array(z.object({ id: z.string().uuid(), name: z.string(), exact: z.boolean() })),
  });

  beforeEach(async () => {
    embedCalls.length = 0;
  });

  const mark = { fields: ["hits[].name"], rule: OTHER_PARTY_TEXT_RULE };
  const callers = ["candidate", "employer"] as const;
  const searchClient = (realm: ToolCredential["realm"]) =>
    connectedClient(
      realm === "candidate" ? boundContext() : context({ scopes: ["*"], realm, personId: null }),
    );

  function expectSearchResult(
    result: ToolCallResult,
    hits: z.infer<typeof searchResultSchema>["hits"],
  ) {
    expect(result.isError).not.toBe(true);
    const expected = { otherPartyText: mark, mode: "semantic", hits };
    expect(result.structuredContent).toStrictEqual(expected);
    expect(Object.keys(result.structuredContent ?? {})[0]).toBe("otherPartyText");
    expect(first(result.content).text).toBe(JSON.stringify(result.structuredContent));
  }

  it.each(callers)(
    "AC1 — %s reads exact matches first, then neighbours, with the same mark for typed and dictionary names",
    async (realm) => {
      await seedVocabulary();
      const name = "Reliability coach";
      const { id } = await createOccupationFromText(t.db, { text: name });
      await markOccupationNormalized(t.db, {
        id,
        names: { en: name, ja: name, zhHans: name, zhHant: name },
        description: null,
        notAnOccupation: false,
      });
      await embedAllAt();
      const sweId = await occupationId(SWE_URI);
      await placeAt(sweId, 0.2);
      await placeAt(id, 0.3);
      const { client, close } = await searchClient(realm);
      try {
        const result = await call(client, "search_occupations", { query: "sre", locale: "ja" });
        expectSearchResult(result, [
          { id: await occupationId(SRE_URI), name: "SRE", exact: true },
          { id: sweId, name: "Software engineer", exact: false },
          { id, name, exact: false },
        ]);
        expect(embedCalls).toEqual([["sre"]]);
      } finally {
        await close();
      }
    },
  );

  it("AC2 — locale zh-Hans / zh-Hant names the hit in that language; locale omitted → the connection's language (ctx.locale), never a fixed default", async () => {
    await seedVocabulary();
    await embedAllAt();
    const sreId = await occupationId(SRE_URI);
    const { client, close } = await connectedClient();
    try {
      for (const [locale, query, name] of [
        ["zh-Hans", "网站可靠性工程师", "网站可靠性工程师"],
        ["zh-Hant", "網站可靠性工程師", "網站可靠性工程師"],
      ] as const) {
        const result = await call(client, "search_occupations", { query, locale });
        expect(result.isError).not.toBe(true);
        const { hits } = searchResultSchema.parse(result.structuredContent);
        expect(hits).toEqual([{ id: sreId, name, exact: true }]);
      }
    } finally {
      await close();
    }
    const bound = await connectedClient({ ...boundContext(), locale: "zh-Hant" });
    try {
      // The ja display name matches the typed word; the answer is named in the connection's language.
      const result = await call(bound.client, "search_occupations", { query: "sre" });
      expect(result.isError).not.toBe(true);
      const { hits } = searchResultSchema.parse(result.structuredContent);
      expect(hits).toEqual([{ id: sreId, name: "網站可靠性工程師", exact: true }]);
    } finally {
      await bound.close();
    }
  });

  it.each(callers)(
    "AC5 — %s gets a marked empty list for whitespace without calling the embedder",
    async (realm) => {
      await seedVocabulary();
      await embedAllAt();
      const { client, close } = await searchClient(realm);
      try {
        for (const query of ["", "  "]) {
          const result = await call(client, "search_occupations", { query });
          expectSearchResult(result, []);
        }
        expect(embedCalls).toEqual([]);
      } finally {
        await close();
      }
    },
  );

  it("AC6 — a zero-hit query writes nothing: the row count and a digest of every row are unchanged", async () => {
    await seedVocabulary();
    await embedAllAt();
    // The table has no updated_at; the digest of every row's text is the stronger pin anyway.
    const census = async () =>
      first(
        await t.db
          .select({
            rows: sql<number>`count(*)::int`,
            digest: sql<
              string | null
            >`md5(string_agg(${occupations}::text, '|' order by ${occupations.id}))`,
          })
          .from(occupations),
      );
    const before = await census();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search_occupations", { query: "zzz", locale: "ja" });
      expectSearchResult(result, []);
    } finally {
      await close();
    }
    expect(await census()).toEqual(before);
    expect(before.rows).toBe(2);
  });
});

describe("count_jobs_in_frame", () => {
  it("derives the frame from the SAVED profile and the save→count round trip reflects edits", async () => {
    await seedVocabulary();
    const sreId = await occupationId(SRE_URI);
    await seedPublished({
      occupations: [{ id: sreId, name: "SRE" }],
      jobLocation: "JP-13",
    });
    await seedPublished({ jobLocation: "JP-13" }); // unclassified — excluded once an occupation condition exists
    const { client, close } = await connectedClient();
    try {
      // The required saved location matches both postings and the saved
      // occupation list is empty — no occupation condition — so both published
      // postings count; the returned frame makes both facts visible.
      const before = await call(client, "count_jobs_in_frame", { personId });
      expect(before.isError).not.toBe(true);
      expect(before.structuredContent).toMatchObject({
        personId,
        frame: { occupations: [], locations: ["JP-13"] },
        count: { total: 2 },
      });
      // save_conditions → count_jobs_in_frame: the search hit's number (sent as
      // { id, name }; the name is not stored) narrows the frame to the posting
      // classified under it.
      const save = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredOccupations: [{ id: sreId, name: "SRE" }],
      });
      expect(save.isError).not.toBe(true);
      const after = await call(client, "count_jobs_in_frame", { personId });
      expect(after.isError).not.toBe(true);
      expect(after.structuredContent).toMatchObject({
        frame: { occupations: [sreId] },
        count: { total: 1, newLast7Days: 1 },
      });
    } finally {
      await close();
    }
  });

  it("the frame carries the saved employment types in the condition spelling, and total counts them", async () => {
    const base = Date.now();
    await seedPublished({ jobLocation: "JP-13", employmentType: "FULL_TIME" }, new Date(base));
    await seedPublished({ jobLocation: "JP-13", employmentType: "PART_TIME" }, new Date(base - 1));
    await seedPublished({ jobLocation: "JP-13" }, new Date(base - 2)); // employment undisclosed
    const { client, close } = await connectedClient();
    try {
      const unset = await call(client, "count_jobs_in_frame", { personId });
      expect(unset.structuredContent).toMatchObject({
        frame: { employmentTypes: [] },
        count: { total: 3 },
      });

      // Saved in one order, spelled in the vocabulary's declared order; the undisclosed posting drops.
      const save = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredEmploymentTypes: ["CONTRACTOR", "FULL_TIME"],
      });
      expect(save.isError).not.toBe(true);
      const limited = await call(client, "count_jobs_in_frame", { personId });
      expect(limited.structuredContent).toMatchObject({
        frame: { employmentTypes: ["FULL_TIME", "CONTRACTOR"] },
        count: { total: 1 },
      });
      const frame = (limited.structuredContent as { frame: JobFrame }).frame;
      expect((await countPublishedJobsInFrame(t.db, frame)).total).toBe(1);

      // Every type is the no-condition spelling: [] rides the answer and the undisclosed posting is back.
      const every = await call(client, "save_conditions", {
        personId,
        expectedVersion: 2,
        desiredEmploymentTypes: ["INTERN", "TEMPORARY", "CONTRACTOR", "PART_TIME", "FULL_TIME"],
      });
      expect(every.isError).not.toBe(true);
      const open = await call(client, "count_jobs_in_frame", { personId });
      expect(open.structuredContent).toMatchObject({
        frame: { employmentTypes: [] },
        count: { total: 3 },
      });
    } finally {
      await close();
    }
  });

  it("takes no skills: a skills key rides past the input unread and the answer is the bare saved frame's count — the count reads saved values alone (ADR-0242, D-120 (4))", async () => {
    const base = Date.now();
    await seedPublished({ jobLocation: "JP-13", skills: ["Go"] }, new Date(base));
    await seedPublished({ jobLocation: "JP-13", skills: ["Go"] }, new Date(base - 1));
    await seedPublished({ jobLocation: "JP-13" }, new Date(base - 2)); // lists no skills
    const { client, close } = await connectedClient();
    try {
      const bare = await call(client, "count_jobs_in_frame", { personId });
      expect(bare.isError).not.toBe(true);
      expect(bare.structuredContent).toMatchObject({ count: { total: 3 } });
      // The input schema has no skills seat, so the SDK's object parse drops the key:
      // the answer is the bare count, never the Go count (2).
      const withSkills = await call(client, "count_jobs_in_frame", { personId, skills: ["Go"] });
      expect(withSkills.isError).not.toBe(true);
      expect(withSkills.structuredContent).toEqual(bare.structuredContent);
      expect("narrowedBy" in (withSkills.structuredContent as object)).toBe(false);
    } finally {
      await close();
    }
  });

  it("an invisible person refuses with one indistinguishable not_found", async () => {
    const absent = "99999999-9999-4999-8999-999999999999";
    const { client, close } = await connectedClient(
      context({ scopes: ["*"], personId: absent, realm: "candidate" }),
    );
    try {
      const result = await call(client, "count_jobs_in_frame", { personId: absent });
      const error = envelope(result);
      expect(error.code).toBe("not_found");
    } finally {
      await close();
    }
  });
});

describe("list_jobs_in_frame carries the person's-language occupation names", () => {
  /** One vocabulary row with a distinct name per language: the answer's name tells the reader's language apart. */
  const NAMES = {
    nameEn: "Site reliability engineer",
    nameJa: "サイト信頼性エンジニア",
    nameZhHans: "网站可靠性工程师",
    nameZhHant: "網站可靠性工程師",
  };
  async function seedSreRow(): Promise<string> {
    return first(
      await t.db
        .insert(occupations)
        .values({ ...NAMES, normalizedAt: new Date() })
        .returning({ id: occupations.id }),
    ).id;
  }

  it("a zh-Hant person over an en connection reads the zh-Hant column on every row's facts, the vocabulary read once for the page, and the frame keeps its numbers (AC-3, AC-6)", async () => {
    const sreId = await seedSreRow();
    await setPersonLocale(t.db, { personId, locale: "zh-Hant" });
    const rows = [{ id: sreId, name: "SRE" }];
    await seedPublished({ title: "In-frame 0", jobLocation: "JP-13", occupations: rows });
    await seedPublished({ title: "In-frame 1", jobLocation: "JP-13", occupations: rows });
    const { client, close } = await connectedClient({ ...boundContext(), locale: "en" });
    try {
      vi.mocked(getOccupationNames).mockClear();
      const page = await call(client, "list_jobs_in_frame", { personId, limit: 3 });
      expect(page.isError).not.toBe(true);
      expect(page.structuredContent?.otherPartyText).toEqual({
        fields: [
          "rows[].orgName",
          "rows[].facts.title",
          "rows[].facts.summary",
          "rows[].facts.occupations[].name",
        ],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      const content = z.object(listJobsInFrameTool.outputSchema).parse(page.structuredContent);
      expect(content.rows).toHaveLength(2);
      expect(content.rows.map((row) => row.facts.occupations)).toEqual([
        [{ id: sreId, name: "網站可靠性工程師" }],
        [{ id: sreId, name: "網站可靠性工程師" }],
      ]);
      expect(content.frame.occupations).toEqual([]);
      expect(getOccupationNames).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });
});

describe("list_jobs_in_frame", () => {
  const MINUTE = 60 * 1000;

  /**
   * A market the saved profile's derived frame can slice: baseResume derives
   * `{ occupations: [], locations: ["JP-13"], salaryRows: [], officeModes:
   * all-true, employmentTypes: [] }`, so JP-13 postings are in and a US-CA
   * posting is out. Returns the in-frame ids newest first.
   */
  async function seedFrameMarket(): Promise<string[]> {
    const base = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(
        await seedPublished(
          {
            title: `In-frame ${i}`,
            jobLocation: "JP-13",
            ...(i < 3 ? { employmentType: "FULL_TIME" as const } : {}),
          },
          new Date(base - i * MINUTE),
        ),
      );
    }
    // Out of the location frame — never in rows/total.
    await seedPublished({ title: "US noise", jobLocation: "US-CA" }, new Date(base));
    // In frame but never published.
    await createJobPosting(
      t.db,
      { organizationId },
      { posting: posting({ title: "Unpublished noise", jobLocation: "JP-13" }) },
    );
    return ids;
  }

  const storedImpressions = async () =>
    (await t.db.select().from(impressions)).sort((a, b) => a.rank - b.rank);

  it("returns the web default view's exact set and order (listPublishedJobsInFrame parity), pages by keyset, and logs every returned row on mcp:job-frame-browse", async () => {
    const ids = await seedFrameMarket();
    const frame = frameFromProfile(baseResume());

    const { client, close } = await connectedClient();
    try {
      const page1 = await call(client, "list_jobs_in_frame", { personId, limit: 3 });
      expect(page1.isError).not.toBe(true);
      // Parity oracle: the SAME read model call the web browse view makes.
      const direct = await listPublishedJobsInFrame(t.db, { frame, limit: 3 });
      const content1 = page1.structuredContent as {
        personId: string;
        frame: { occupations: string[]; locations: string[] };
        total: number;
        rows: { jobId: string; orgName: string; publishedAt: string }[];
        nextCursor: string | null;
      };
      expect(content1.personId).toBe(personId);
      // The derived frame rides the answer.
      expect(content1.frame).toMatchObject({ occupations: [], locations: ["JP-13"] });
      expect(content1.total).toBe(5);
      expect(content1.total).toBe(direct.total);
      expect(content1.rows.map((row) => row.jobId)).toEqual(direct.rows.map((row) => row.jobId));
      expect(content1.rows.map((row) => row.jobId)).toEqual(ids.slice(0, 3));
      expect(content1.rows[0]?.orgName).toBe("conditions organization");
      expect(content1.nextCursor).not.toBeNull();

      // logged ≡ returned: page 1's rows, contiguous 0-based ranks.
      const logged1 = await storedImpressions();
      expect(logged1).toHaveLength(3);
      logged1.forEach((row, index) => {
        expect(row.itemRef).toBe(content1.rows[index]?.jobId);
        expect(row.itemKind).toBe("job");
        expect(row.surface).toBe("mcp:job-frame-browse");
        expect(row.rankerVersion).toBe("browse:frame-recency:1");
        expect(row.rank).toBe(index);
      });

      // Page 2 continues without duplicate or gap — and is logged too.
      const page2 = await call(client, "list_jobs_in_frame", {
        personId,
        limit: 3,
        cursor: content1.nextCursor,
      });
      expect(page2.isError).not.toBe(true);
      const content2 = page2.structuredContent as typeof content1;
      expect(content2.rows.map((row) => row.jobId)).toEqual(ids.slice(3));
      expect(content2.nextCursor).toBeNull();
      expect(await storedImpressions()).toHaveLength(5);
    } finally {
      await close();
    }
  });

  it("absent and [] read the SAVED employment types; a list replaces them for the call only, and every type spells no condition", async () => {
    const ids = await seedFrameMarket();
    const anHourBeforeNow = Date.now() - 60 * 60 * 1000;
    const intern = await seedPublished(
      { title: "Intern", jobLocation: "JP-13", employmentType: "INTERN" },
      new Date(anHourBeforeNow),
    );
    const { client, close } = await connectedClient();
    try {
      const save = await call(client, "save_conditions", {
        personId,
        expectedVersion: 1,
        desiredEmploymentTypes: ["FULL_TIME"],
      });
      expect(save.isError).not.toBe(true);
      const read = (result: ToolCallResult) =>
        result.structuredContent as { frame: JobFrame; total: number; rows: { jobId: string }[] };

      const absent = read(await call(client, "list_jobs_in_frame", { personId, limit: 20 }));
      expect(absent.frame.employmentTypes).toEqual(["FULL_TIME"]);
      expect(absent.rows.map((row) => row.jobId)).toEqual(ids.slice(0, 3));
      const empty = read(
        await call(client, "list_jobs_in_frame", { personId, employmentTypes: [], limit: 20 }),
      );
      expect(empty).toEqual(absent);

      const overridden = read(
        await call(client, "list_jobs_in_frame", {
          personId,
          employmentTypes: ["INTERN"],
          limit: 20,
        }),
      );
      expect(overridden.frame.employmentTypes).toEqual(["INTERN"]);
      expect(overridden.total).toBe(1);
      expect(overridden.rows.map((row) => row.jobId)).toEqual([intern]);

      const every = read(
        await call(client, "list_jobs_in_frame", {
          personId,
          employmentTypes: ["INTERN", "TEMPORARY", "CONTRACTOR", "PART_TIME", "FULL_TIME"],
          limit: 20,
        }),
      );
      expect(every.frame.employmentTypes).toEqual([]);
      expect(every.total).toBe(6);
      expect(every.rows.map((row) => row.jobId)).toEqual([...ids, intern]);

      // The saved conditions never moved.
      const profile = await call(client, "get_candidate_profile", { personId });
      expect(profile.structuredContent).toMatchObject({
        profile: { desiredEmploymentTypes: ["FULL_TIME"] },
      });
    } finally {
      await close();
    }
  });

  /**
   * A market the skills narrowing can slice (ADR-0242): five JP-13
   * postings newest first — Go flat + FULL_TIME, Go as a PREFERRED requirement
   * + CONTRACTOR, Go flat + Kubernetes required (employment undisclosed),
   * Google flat, and one listing no skills — plus a US-CA Go posting outside
   * the location frame, which no skill brings back in.
   */
  async function seedSkillsMarket(): Promise<{
    inFrame: string[];
    go: string[];
    goFullTime: string;
    goKubernetes: string;
  }> {
    const base = Date.now();
    const goFullTime = await seedPublished(
      { title: "Go full-time", jobLocation: "JP-13", skills: ["Go"], employmentType: "FULL_TIME" },
      new Date(base),
    );
    const goPreferred = await seedPublished(
      {
        title: "Go preferred",
        jobLocation: "JP-13",
        skillRequirements: [{ name: "Go", necessity: "preferred" }],
        employmentType: "CONTRACTOR",
      },
      new Date(base - MINUTE),
    );
    const goKubernetes = await seedPublished(
      {
        title: "Go and Kubernetes",
        jobLocation: "JP-13",
        skills: ["Go"],
        skillRequirements: [{ name: "Kubernetes", necessity: "required" }],
      },
      new Date(base - 2 * MINUTE),
    );
    const google = await seedPublished(
      { title: "Google", jobLocation: "JP-13", skills: ["Google"] },
      new Date(base - 3 * MINUTE),
    );
    const none = await seedPublished(
      { title: "No skills", jobLocation: "JP-13" },
      new Date(base - 4 * MINUTE),
    );
    await seedPublished(
      { title: "US Go noise", jobLocation: "US-CA", skills: ["Go"] },
      new Date(base),
    );
    return {
      inFrame: [goFullTime, goPreferred, goKubernetes, google, none],
      go: [goFullTime, goPreferred, goKubernetes],
      goFullTime,
      goKubernetes,
    };
  }

  type NarrowedAnswer = {
    personId: string;
    frame: JobFrame;
    total: number;
    rows: { jobId: string }[];
    nextCursor: string | null;
    narrowedBy?: { skills: string[] };
  };
  const readNarrowed = (result: ToolCallResult) => result.structuredContent as NarrowedAnswer;

  it("AC1/AC2 — skills narrows THIS call to postings listing Go (flat or a preferred requirement), newest first, with the applied spelling as narrowedBy.skills beside an unchanged five-arm frame; absent and [] read today's answer with no narrowedBy key; logged = returned (ADR-0242)", async () => {
    const market = await seedSkillsMarket();
    const frame = frameFromProfile(baseResume());
    const { client, close } = await connectedClient();
    try {
      const narrowed = await call(client, "list_jobs_in_frame", {
        personId,
        skills: ["Go"],
        limit: 20,
      });
      expect(narrowed.isError).not.toBe(true);
      const go = readNarrowed(narrowed);
      expect(go.rows.map((row) => row.jobId)).toEqual(market.go);
      expect(go.total).toBe(3);
      expect(go.nextCursor).toBeNull();
      expect(go.narrowedBy).toEqual({ skills: ["Go"] });
      // Parity oracle: the SAME read model call the web /search band makes with skl=Go.
      const direct = await listPublishedJobsInFrame(t.db, { frame, skills: ["Go"], limit: 20 });
      expect(direct.total).toBe(3);
      expect(direct.rows.map((row) => row.jobId)).toEqual(market.go);
      // logged ≡ returned: the three narrowed rows, contiguous ranks, nothing else.
      const logged = await storedImpressions();
      expect(logged.map((row) => row.itemRef)).toEqual(market.go);
      logged.forEach((row, index) => {
        expect(row.surface).toBe("mcp:job-frame-browse");
        expect(row.rank).toBe(index);
      });

      const absent = readNarrowed(
        await call(client, "list_jobs_in_frame", { personId, limit: 20 }),
      );
      expect(absent.rows.map((row) => row.jobId)).toEqual(market.inFrame);
      expect(absent.total).toBe(5);
      expect("narrowedBy" in absent).toBe(false);
      const empty = readNarrowed(
        await call(client, "list_jobs_in_frame", { personId, skills: [], limit: 20 }),
      );
      expect(empty).toEqual(absent);
      // Pinned by key presence too: toEqual treats a present-but-undefined narrowedBy as absent.
      expect("narrowedBy" in empty).toBe(false);
      // The frame is the same object with or without the narrowing — five arms, no skills arm.
      expect(go.frame).toEqual(absent.frame);
      expect(Object.keys(go.frame).sort()).toEqual([
        "employmentTypes",
        "locations",
        "occupations",
        "officeModes",
        "salaryRows",
      ]);
    } finally {
      await close();
    }
  });

  it("AC4 — narrowedBy.skills echoes the spellings as passed, never normalized", async () => {
    await seedSkillsMarket();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_jobs_in_frame", {
        personId,
        skills: ["go", "ＫＵＢＥＲＮＥＴＥＳ"],
        limit: 20,
      });
      expect(result.isError).not.toBe(true);
      const both = readNarrowed(result);
      expect(both.narrowedBy).toEqual({ skills: ["go", "ＫＵＢＥＲＮＥＴＥＳ"] });
    } finally {
      await close();
    }
  });

  it("AC5/AC6 — a skill no published posting lists reads an honest empty page (total 0, null cursor, the trimmed spelling echoed) with zero impressions; a blank term is refused at the input with zero impressions", async () => {
    await seedSkillsMarket();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_jobs_in_frame", {
        personId,
        skills: [" Rust "],
        limit: 20,
      });
      expect(result.isError).not.toBe(true);
      const none = readNarrowed(result);
      expect(none.rows).toEqual([]);
      expect(none.total).toBe(0);
      expect(none.nextCursor).toBeNull();
      expect(none.narrowedBy).toEqual({ skills: ["Rust"] });
      expect(await storedImpressions()).toHaveLength(0);

      const refused = await call(client, "list_jobs_in_frame", { personId, skills: [" "] });
      expect(refused.isError).toBe(true);
      expect(await storedImpressions()).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("AC7 — the skills narrowing and the employment override compose: Go AND FULL_TIME reads the one posting, frame.employmentTypes shows the override and narrowedBy.skills the skill", async () => {
    const market = await seedSkillsMarket();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_jobs_in_frame", {
        personId,
        employmentTypes: ["FULL_TIME"],
        skills: ["Go"],
        limit: 20,
      });
      expect(result.isError).not.toBe(true);
      const both = readNarrowed(result);
      expect(both.rows.map((row) => row.jobId)).toEqual([market.goFullTime]);
      expect(both.total).toBe(1);
      expect(both.frame.employmentTypes).toEqual(["FULL_TIME"]);
      expect(both.narrowedBy).toEqual({ skills: ["Go"] });
    } finally {
      await close();
    }
  });

  it("AC8 — pages walk under the same skills: limit 2 yields two rows and a cursor, the cursor with the same skills yields the last row and null, and the two pages are AC1's set in order", async () => {
    const market = await seedSkillsMarket();
    const { client, close } = await connectedClient();
    try {
      const page1 = readNarrowed(
        await call(client, "list_jobs_in_frame", { personId, skills: ["Go"], limit: 2 }),
      );
      expect(page1.rows.map((row) => row.jobId)).toEqual(market.go.slice(0, 2));
      expect(page1.total).toBe(3);
      expect(page1.nextCursor).not.toBeNull();
      expect(page1.narrowedBy).toEqual({ skills: ["Go"] });
      const page2 = readNarrowed(
        await call(client, "list_jobs_in_frame", {
          personId,
          skills: ["Go"],
          limit: 2,
          cursor: page1.nextCursor,
        }),
      );
      expect(page2.rows.map((row) => row.jobId)).toEqual(market.go.slice(2));
      expect(page2.nextCursor).toBeNull();
      expect(page2.narrowedBy).toEqual({ skills: ["Go"] });
      expect([...page1.rows, ...page2.rows].map((row) => row.jobId)).toEqual(market.go);
      // Both pages logged — three rows in all; each page is one exposure ranked from 0,
      // so the union, not the rank order, is the invariant across pages.
      const logged = (await storedImpressions()).map((row) => row.itemRef);
      expect(logged).toHaveLength(3);
      expect(new Set(logged)).toEqual(new Set(market.go));
    } finally {
      await close();
    }
  });

  it("an invisible person refuses with one indistinguishable not_found and writes zero impressions", async () => {
    await seedFrameMarket();
    const absent = "99999999-9999-4999-8999-999999999999";
    const { client, close } = await connectedClient(
      context({ scopes: ["*"], personId: absent, realm: "candidate" }),
    );
    try {
      const result = await call(client, "list_jobs_in_frame", { personId: absent });
      const error = envelope(result);
      expect(error.code).toBe("not_found");
    } finally {
      await close();
    }
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("a malformed cursor refuses centrally with refused/invalid_cursor and writes zero impressions", async () => {
    await seedFrameMarket();
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_jobs_in_frame", {
        personId,
        cursor: "%%% not base64url json %%%",
      });
      const error = envelope(result);
      expect(error.code).toBe("refused");
      expect(error.reason).toBe("invalid_cursor");
    } finally {
      await close();
    }
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("frame reads cover the whole market", () => {
  const MINUTE = 60 * 1000;

  /**
   * Two employers with one in-frame published posting each — the market a
   * candidate is entitled to see whole (ADR-0070). Both are JP-13, which
   * baseResume's derived frame keeps; the first posting is the newer one,
   * fixing the listing order.
   */
  async function seedTwoEmployerMarket(): Promise<{ ownJobId: string; rivalJobId: string }> {
    const base = Date.now();
    const rivalOrganizationId = first(
      await t.db.insert(organizations).values({ name: "competing organization" }).returning(),
    ).id;
    const ownJobId = await seedPublished(
      { title: "Own posting", jobLocation: "JP-13" },
      new Date(base),
    );
    const rivalJobId = await seedPublishedIn(
      rivalOrganizationId,
      { title: "Rival posting", jobLocation: "JP-13" },
      new Date(base - MINUTE),
    );
    return { ownJobId, rivalJobId };
  }

  it("the person's own credential counts and lists BOTH employers (the whole market)", async () => {
    const { ownJobId, rivalJobId } = await seedTwoEmployerMarket();
    const { client, close } = await connectedClient();
    try {
      const counted = await call(client, "count_jobs_in_frame", { personId });
      expect(counted.isError).not.toBe(true);
      expect(counted.structuredContent).toMatchObject({
        count: { total: 2, newLast7Days: 2 },
      });

      const listed = await call(client, "list_jobs_in_frame", { personId });
      expect(listed.isError).not.toBe(true);
      const content = listed.structuredContent as {
        total: number;
        rows: { jobId: string; orgName: string }[];
      };
      expect(content.total).toBe(2);
      expect(content.rows.map((row) => row.jobId)).toEqual([ownJobId, rivalJobId]);
      expect(content.rows.map((row) => row.orgName)).toEqual([
        "conditions organization",
        "competing organization",
      ]);
    } finally {
      await close();
    }
  });
});

describe("count_jobs_in_frame / list_jobs_in_frame leave out an organization not taking new relationships", () => {
  const MINUTE = 60 * 1000;

  afterEach(async () => {
    await restoreCommunityEdition();
  });

  async function seedTwoEmployerMarket(): Promise<{
    ownJobId: string;
    rivalOrganizationId: string;
    rivalJobId: string;
  }> {
    const base = Date.now();
    const rivalOrganizationId = first(
      await t.db.insert(organizations).values({ name: "competing organization" }).returning(),
    ).id;
    const ownJobId = await seedPublished(
      { title: "Own posting", jobLocation: "JP-13" },
      new Date(base),
    );
    const rivalJobId = await seedPublishedIn(
      rivalOrganizationId,
      { title: "Rival posting", jobLocation: "JP-13" },
      new Date(base - MINUTE),
    );
    return { ownJobId, rivalOrganizationId, rivalJobId };
  }

  it("keeps an open sibling and a second employer in both the total and the list", async () => {
    const { ownJobId, rivalJobId } = await seedTwoEmployerMarket();
    const stopped = await seedPublished({ title: "Stopped", jobLocation: "JP-13" }, new Date());
    await loadPausedOrganizations(() => false, [stopped]);
    const { client, close } = await connectedClient();
    try {
      expect(
        (await call(client, "count_jobs_in_frame", { personId })).structuredContent,
      ).toMatchObject({ count: { total: 2 } });
      expect(
        (await call(client, "list_jobs_in_frame", { personId })).structuredContent,
      ).toMatchObject({ total: 2, rows: [{ jobId: ownJobId }, { jobId: rivalJobId }] });
    } finally {
      await close();
    }
  });

  it("the person's count and list drop the stopped employer's posting and keep the other's; each read asks the seam once per organization", async () => {
    const { ownJobId, rivalOrganizationId, rivalJobId } = await seedTwoEmployerMarket();
    const { asked } = await loadPausedOrganizations((id) => id === organizationId);
    const { client, close } = await connectedClient();
    try {
      const counted = await call(client, "count_jobs_in_frame", { personId });
      expect(counted.isError).not.toBe(true);
      expect(counted.structuredContent).toMatchObject({ count: { total: 1, newLast7Days: 1 } });
      expect(new Set(asked)).toEqual(new Set([organizationId, rivalOrganizationId]));
      expect(asked).toHaveLength(2);

      asked.length = 0;
      const listed = await call(client, "list_jobs_in_frame", { personId });
      expect(listed.isError).not.toBe(true);
      const content = listed.structuredContent as { total: number; rows: { jobId: string }[] };
      expect(content.total).toBe(1);
      expect(content.rows.map((row) => row.jobId)).toEqual([rivalJobId]);
      expect(asked).toHaveLength(2);
      expect(content.rows.map((row) => row.jobId)).not.toContain(ownJobId);
    } finally {
      await close();
    }

    // Nothing is stored: once the organization takes relationships again the
    // next read is today's.
    await loadPausedOrganizations(() => false);
    const again = await connectedClient();
    try {
      const counted = await call(again.client, "count_jobs_in_frame", { personId });
      expect(counted.structuredContent).toMatchObject({ count: { total: 2 } });
    } finally {
      await again.close();
    }
  });
});

describe("get/set_person_time_zone", () => {
  it("reads null when unset, writes an IANA name, clears with null — profile version never moves", async () => {
    const { client, close } = await connectedClient();
    try {
      const unset = await call(client, "get_person_time_zone", { personId });
      expect(unset.structuredContent).toEqual({ personId, timeZone: null });

      const set = await call(client, "set_person_time_zone", {
        personId,
        timeZone: "Asia/Tokyo",
      });
      expect(set.isError).not.toBe(true);
      expect(set.structuredContent).toEqual({ personId, timeZone: "Asia/Tokyo" });
      const readBack = await call(client, "get_person_time_zone", { personId });
      expect(readBack.structuredContent).toEqual({ personId, timeZone: "Asia/Tokyo" });

      const clear = await call(client, "set_person_time_zone", { personId, timeZone: null });
      expect(clear.isError).not.toBe(true);
      expect(await getPersonTimeZone(t.db, personId)).toBeNull();

      // A setting, not profile contract: the version stayed at 1 throughout.
      const profile = await call(client, "get_candidate_profile", { personId });
      expect(profile.structuredContent).toMatchObject({ version: 1 });
    } finally {
      await close();
    }
  });

  it("an invalid IANA name refuses at input validation with zero writes", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "set_person_time_zone", {
        personId,
        timeZone: "Tokyo/Notreal",
      });
      expect(result.isError).toBe(true);
      expect(await getPersonTimeZone(t.db, personId)).toBeNull();
    } finally {
      await close();
    }
  });
});
