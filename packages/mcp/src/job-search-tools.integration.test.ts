import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createCandidateProfile,
  getOccupationNames,
  impressions,
  jobs,
  occupations,
  organizations,
  orgMemberships,
  persons,
  saveJobPeople,
  setJobAssigneeOnly,
  setPersonLocale,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  setRecruitmentForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  candidateProfileSchema,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
  jobSearchHitSchema,
  matchProposalSchema,
  STRING_SHORT_MAX_LENGTH,
  type ViewerContext,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { asc, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import { loadPausedOrganizations, restoreCommunityEdition } from "./testing/paused-organizations";
import type { ToolContext } from "./tool";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

/**
 * With a real database, the candidate-direction read tools
 * `search_job_postings` and `recommend_jobs` remain thin seam callers:
 * published-only visibility,
 * facet narrowing, exposure-or-fail impressions with the `mcp:*` surfaces,
 * embedding-down degradation as a stable `ToolRefusedError`, and no existence
 * oracle for `personId`.
 *
 * The only fake is the embedder — an OpenAI-compatible embeddings stub wired
 * via `OPENAI_BASE_URL` BEFORE the dynamic import of the tool registry
 * because `@ai-sdk/openai` captures the environment at module load, so
 * `search_job_postings` runs the seam's REAL query-embedding path. Chunk
 * indexing uses the injected fake directly (`reindexJob(…, fakeEmbedder)`).
 */

vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  return { ...actual, getOccupationNames: vi.fn(actual.getOccupationNames) };
});

/** The refusal each face reads: it names the browse tool that this face can call. */
const JOB_SEARCH_UNAVAILABLE = {
  candidate:
    "free-word job search is temporarily unavailable; retry later, or browse published postings " +
    "with list_jobs_in_frame",
  employer:
    "free-word job search is temporarily unavailable; retry later, or browse your organization's " +
    "postings with list_job_postings",
};

/** Deterministic unit vector on a text-derived axis (identical text → aligned). */
function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

const fakeEmbedder = {
  embed: async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor),
};

/** Failure toggle + request counter: the degradation and no-seam-call assertions. */
let stubFailing = false;
let stubRequestCount = 0;

/** OpenAI-compatible /embeddings stub, so the seam's real embed path works key-free. */
function startEmbeddingsStub(): Promise<Server> {
  const stub = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk: string) => {
      body += chunk;
    });
    req.on("end", () => {
      stubRequestCount += 1;
      if (stubFailing) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: "stubbed embedder outage" } }));
        return;
      }
      const { input } = JSON.parse(body) as { input: string[] };
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          object: "list",
          data: input.map((text, index) => ({
            object: "embedding",
            embedding: embeddingFor(text),
            index,
          })),
          model: "stub",
          usage: { prompt_tokens: 0, total_tokens: 0 },
        }),
      );
    });
  });
  return new Promise((resolve) => stub.listen(0, "127.0.0.1", () => resolve(stub)));
}

function posting(description: string, overrides: Partial<JobPosting> = {}): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Role",
    description,
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });
}

function resume(summary: string): CandidateProfile {
  return candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Aiko Tanaka", summary },
    // An education entry alone satisfies the readiness check.
    education: [{ institution: "University of Tokyo" }],
    // The entry gate reads desired locations too; conditions are
    // not chunked, so the retrieval corpus is unchanged.
    desiredLocations: ["JP"],
    mobility: "open_to_move",
    openToWork: true,
  });
}

let t: TestDb;
let embeddingsStub: Server;
let organizationId: string;
let viewer: ViewerContext;
// Imported DYNAMICALLY after OPENAI_BASE_URL points at the stub: the OpenAI
// provider captures the env when its module loads, and both the tool registry
// and the reindex helpers pull it in at import time.
let productTools: typeof import("./tools").productTools;
let toolErrorEnvelopeOf: typeof import("./tool-error").toolErrorEnvelopeOf;
let reindexJob: typeof import("@matchwire/rag").reindexJob;
let reindexPerson: typeof import("@matchwire/rag").reindexPerson;
let precomputeAllForTest: typeof import("@matchwire/rag/testing").precomputeAllForTest;
let MATCH_RANKER_VERSION: typeof import("@matchwire/rag").MATCH_RANKER_VERSION;

beforeAll(async () => {
  t = await createTestDb();
  embeddingsStub = await startEmbeddingsStub();
  const { port } = embeddingsStub.address() as AddressInfo;
  process.env.OPENAI_BASE_URL = `http://127.0.0.1:${port}`;
  process.env.OPENAI_API_KEY = "stub-key";
  ({ MATCH_RANKER_VERSION, reindexJob, reindexPerson } = await import("@matchwire/rag"));
  ({ precomputeAllForTest } = await import("@matchwire/rag/testing"));
  ({ productTools } = await import("./tools"));
  ({ toolErrorEnvelopeOf } = await import("./tool-error"));
});

afterAll(async () => {
  await new Promise<void>((resolve) => embeddingsStub.close(() => resolve()));
  await t.drop();
});

beforeEach(async () => {
  stubFailing = false;
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "job-search organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

async function seedJob(
  doc: JobPosting,
  options: { organization?: string; published?: boolean } = {},
) {
  const organization = options.organization ?? organizationId;
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organization,
        title: doc.title,
        posting: doc,
        publishedAt: (options.published ?? true) ? new Date() : null,
      })
      .returning(),
  );
  await reindexJob(t.db, { organizationId: organization, jobId: job.id }, fakeEmbedder);
  return job;
}

async function seedPerson(doc: CandidateProfile, options: { index?: boolean } = {}) {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name: doc.basics.name ?? "", resume: doc })
      .returning(),
  );
  if (options.index ?? true) {
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder);
  }
  return person;
}

/** Warm every seeded owner's stored ranking (`recommend_jobs` reads `match_rankings`, ADR-0072). */
async function warm() {
  await precomputeAllForTest(t.db);
}

async function connectedClient(overrides: Partial<ToolContext> = {}) {
  const ctx: ToolContext = {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
    ...overrides,
  };
  return await connectTools(productTools, ctx);
}

/** The person's own connection: the only one that may ask what they are recommended. */
const asPerson = (personId: string): Pick<ToolContext, "credential"> => ({
  credential: { scopes: ["*"], personId, realm: "candidate" },
});

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

const hitsOf = (result: ToolCallResult) =>
  z.object({ hits: z.array(jobSearchHitSchema) }).parse(result.structuredContent).hits;

const proposalsOf = (result: ToolCallResult) =>
  z.object({ proposals: z.array(matchProposalSchema) }).parse(result.structuredContent).proposals;

async function storedImpressions() {
  return await t.db.select().from(impressions).orderBy(asc(impressions.rank));
}

describe("search_job_postings: published-only visibility (the market is the whole install)", () => {
  it("returns every employer's published jobs — never a draft or an unpublished-after-indexing job", async () => {
    const text = "Build the data platform with Python.";
    const visible = await seedJob(posting(text));
    // Draft: zero chunks (reindex treats it as a missing owner).
    await seedJob(posting(text), { published: false });
    // Unpublished AFTER indexing: chunks still present, publishedAt null.
    const stale = await seedJob(posting(text));
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, stale.id));
    // Another employer's published job with identical text: a market result
    // like any other (ADR-0070 — the candidate belongs to no organization).
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const otherEmployers = await seedJob(posting(text), { organization: otherOrg });

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search_job_postings", { query: text });
      expect(result.isError).toBeFalsy();
      const hits = hitsOf(result);
      expect(new Set(hits.map((hit) => hit.jobId))).toEqual(
        new Set([visible.id, otherEmployers.id]),
      );
      expect(hits.map((hit) => hit.jobId)).not.toContain(stale.id);
      expect(hits[0]?.score).toBeGreaterThan(0);
      expect(hits[0]?.score).toBeLessThanOrEqual(1);
      expect(hits[0]?.snippet).toBe(text);
    } finally {
      await close();
    }
    expect(new Set((await storedImpressions()).map((row) => row.itemRef))).toEqual(
      new Set([visible.id, otherEmployers.id]),
    );
  });
});

describe("search_job_postings carries the posting's contact", () => {
  it("a hit's job.contact is the published document's contact, verbatim; a contact-less posting carries none", async () => {
    const text = "Operate the payments platform in Go.";
    const contact = {
      phone: "03-1234-5678",
      email: "hr@example.com",
      note: "Direct recruiting contact",
    };
    const stated = await seedJob(posting(text, { contact }));
    const silent = await seedJob(posting(text));

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search_job_postings", { query: text });
      expect(result.isError).toBeFalsy();
      const hits = hitsOf(result);
      expect(hits.find((hit) => hit.jobId === stated.id)?.job.contact).toEqual(contact);
      const silentHit = hits.find((hit) => hit.jobId === silent.id);
      expect(silentHit).toBeDefined();
      expect(silentHit?.job.contact).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe("search_job_postings leaves out an organization not taking new relationships", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it("as the person: the stopped employer's posting is gone and unlogged, the other's stays, the seam is asked once per employer; as an employer key: today's set, no seam read", async () => {
    const text = "Build the data platform with Python.";
    const visible = await seedJob(posting(text));
    const stoppedOrg = first(
      await t.db.insert(organizations).values({ name: "stopped organization" }).returning(),
    ).id;
    const hidden = await seedJob(posting(text), { organization: stoppedOrg });
    const sibling = await seedJob(posting(text));
    const { asked } = await loadPausedOrganizations((id) => id === stoppedOrg, [sibling.id]);

    const person = await connectedClient({
      credential: { scopes: ["*"], personId: null, realm: "candidate" },
    });
    try {
      const result = await call(person.client, "search_job_postings", { query: text });
      expect(result.isError).toBeFalsy();
      expect(hitsOf(result).map((hit) => hit.jobId)).toEqual([visible.id]);
      expect(new Set(asked)).toEqual(new Set([organizationId, stoppedOrg]));
      expect(asked).toHaveLength(2);
      expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([visible.id]);
    } finally {
      await person.close();
    }

    asked.length = 0;
    const employer = await connectedClient();
    try {
      const result = await call(employer.client, "search_job_postings", { query: text });
      expect(new Set(hitsOf(result).map((hit) => hit.jobId))).toEqual(
        new Set([visible.id, hidden.id, sibling.id]),
      );
      // The postings are two companies', so the staff member's agent reads
      // another party's text too, behind the mark.
      expect(result.structuredContent?.otherPartyText).toEqual({
        fields: ["hits"],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      expect(asked).toEqual([]);
    } finally {
      await employer.close();
    }
  });
});

describe("search_job_postings: the skills facet over MCP (ADR-0242)", () => {
  const text = "Backend platform role in Tokyo.";

  it('facets.skills ["Go"] keeps postings listing Go flat or as a PREFERRED requirement; "Google" and skill-less postings fall out; logged = returned', async () => {
    const flat = await seedJob(posting(text, { skills: ["Go"] }));
    const welcomed = await seedJob(
      posting(text, { skillRequirements: [{ name: "Go", necessity: "preferred" }] }),
    );
    await seedJob(posting(text, { skills: ["Google"] }));
    await seedJob(posting(text));
    const expected = [flat.id, welcomed.id].sort((a, b) => a.localeCompare(b));

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search_job_postings", {
        query: text,
        facets: { skills: ["Go"] },
      });
      expect(result.isError).toBeFalsy();
      expect(hitsOf(result).map((hit) => hit.jobId)).toEqual(expected);
    } finally {
      await close();
    }
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual(expected);
  });

  it('["Go", "Kubernetes"] is ALL-OF and normalized-exact: only the posting listing both stays, whatever the spelling', async () => {
    const both = await seedJob(
      posting(text, {
        skills: ["Go"],
        skillRequirements: [{ name: "Kubernetes", necessity: "required" }],
      }),
    );
    await seedJob(posting(text, { skills: ["Go"] }));
    await seedJob(posting(text, { skills: ["Kubernetes"] }));

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search_job_postings", {
        query: text,
        facets: { skills: ["go", "ＫＵＢＥＲＮＥＴＥＳ"] },
      });
      expect(result.isError).toBeFalsy();
      expect(hitsOf(result).map((hit) => hit.jobId)).toEqual([both.id]);
      // A blank term is a caller bug: refused at the schema, never a silent match-nothing.
      const refused = await call(client, "search_job_postings", {
        query: text,
        facets: { skills: [" "] },
      });
      expect(refused.isError).toBe(true);
    } finally {
      await close();
    }
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([both.id]);
  });
});

describe("search_job_postings impression truthfulness (ADR-0072)", () => {
  it("the rows one call logs carry the mcp:job-search surface and the caller's viewer token", async () => {
    const text = "Impression twin posting.";
    const twinA = await seedJob(posting(text));
    const twinB = await seedJob(posting(text));
    const expected = [twinA.id, twinB.id].sort((a, b) => a.localeCompare(b));

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search_job_postings", { query: text });
      expect(result.isError).toBeFalsy();
      expect(hitsOf(result).map((hit) => hit.jobId)).toEqual(expected);
    } finally {
      await close();
    }

    const rows = await storedImpressions();
    expect(new Set(rows.map((row) => row.surface))).toEqual(new Set(["mcp:job-search"]));
    expect(new Set(rows.map((row) => row.viewerToken))).toEqual(new Set([viewer.viewerToken]));
  });
});

describe("embedding-down degradation", () => {
  it("search_job_postings refuses with the stable message verbatim and zero impressions; recommend_jobs still succeeds", async () => {
    const text = "Kept running while the embedder is down.";
    const job = await seedJob(posting(text));
    const person = await seedPerson(resume(text));
    await warm();
    stubFailing = true;

    const { client, close } = await connectedClient(asPerson(person.id));
    try {
      const refused = await call(client, "search_job_postings", { query: text });
      expect(refused.isError).toBe(true);
      // The stable ToolRefusedError message, NOT the generic failure — an
      // agent can tell the degradation from a caller bug.
      expect(first(refused.content).text).toBe(JOB_SEARCH_UNAVAILABLE.candidate);
      expect(await storedImpressions()).toHaveLength(0);

      // recommend_jobs is embedding-free (stored vectors): unaffected.
      const recommended = await call(client, "recommend_jobs", { personId: person.id });
      expect(recommended.isError).toBeFalsy();
      expect(proposalsOf(recommended).map((proposal) => proposal.itemRef)).toEqual([job.id]);
    } finally {
      await close();
    }
  });

  it("search refuses the same way: the sentence search_job_postings answers with, code unavailable, zero impressions", async () => {
    const text = "Searched while the embedder is down.";
    await seedJob(posting(text));
    await warm();
    stubFailing = true;

    const { client, close } = await connectedClient();
    try {
      const fromJobSearch = await call(client, "search_job_postings", { query: text });
      const refused = await call(client, "search", { query: text });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toBe(JOB_SEARCH_UNAVAILABLE.employer);
      expect(first(refused.content).text).toBe(first(fromJobSearch.content).text);
      expect(toolErrorEnvelopeOf(refused)).toEqual({ error: { code: "unavailable" } });
      expect(toolErrorEnvelopeOf(refused)).toEqual(toolErrorEnvelopeOf(fromJobSearch));
      // The cause word is for the server's log; the caller reads the code only.
      expect(JSON.stringify(refused)).not.toContain("provider_");
      expect(JSON.stringify(refused)).not.toContain("embedding unavailable");
      expect(await storedImpressions()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("input guards (caller bugs stop before the seam)", () => {
  it.each([
    ["empty query", { query: "" }],
    // Over the ADR-0153 SHORT ceiling: rejected at the input boundary, never
    // truncated and never embedded.
    ["over-ceiling query", { query: "a".repeat(STRING_SHORT_MAX_LENGTH + 1) }],
    ["unknown facet key", { query: "x", facets: { bogus: true } }],
    // The legacy scalar salary facet dies loudly at the boundary:
    // never silently reinterpreted under the new { currency, min } semantics.
    ["legacy scalar minBaseSalary", { query: "x", facets: { minBaseSalary: 8_000_000 } }],
    ["limit 0", { query: "x", limit: 0 }],
    ["limit 51", { query: "x", limit: 51 }],
  ])("rejects %s with no seam call and no impressions", async (_label, args) => {
    await seedJob(posting("Guarded posting."));
    const requestsBefore = stubRequestCount;

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search_job_postings", args);
      expect(result.isError).toBe(true);
      // A surfaced VALIDATION error (the SDK's Zod issues), never the generic
      // server failure — the caller bug is diagnosed at the tool boundary.
      expect(first(result.content).text).not.toBe("search_job_postings failed");
    } finally {
      await close();
    }
    // No embedding request = the seam was never entered.
    expect(stubRequestCount).toBe(requestsBefore);
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("search rejects an over-ceiling query the same way: Zod input reject, no seam call, no impressions (ADR-0153)", async () => {
    await seedJob(posting("Guarded posting."));
    const requestsBefore = stubRequestCount;

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "search", {
        query: "a".repeat(STRING_SHORT_MAX_LENGTH + 1),
      });
      expect(result.isError).toBe(true);
      expect(first(result.content).text).not.toBe("search failed");
    } finally {
      await close();
    }
    expect(stubRequestCount).toBe(requestsBefore);
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("recommend_jobs", () => {
  it("returns ≤limit ranked proposals for an indexed person and logs them on mcp:job-recommend; an unpublished-after-indexing job appears nowhere", async () => {
    const text = "Realtime ingestion pipelines in TypeScript.";
    const person = await seedPerson(resume(text));
    const published = await seedJob(posting(text));
    // Unpublished after indexing: chunks still present, dropped by the belt.
    const retracted = await seedJob(posting(text));
    await warm();
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, retracted.id));

    const { client, close } = await connectedClient(asPerson(person.id));
    try {
      const result = await call(client, "recommend_jobs", { personId: person.id, limit: 5 });
      expect(result.isError).toBeFalsy();
      const proposals = proposalsOf(result);
      expect(proposals.length).toBeLessThanOrEqual(5);
      expect(proposals.map((proposal) => proposal.itemRef)).toEqual([published.id]);
    } finally {
      await close();
    }

    const rows = await storedImpressions();
    expect(rows.map((row) => row.itemRef)).toEqual([published.id]);
    expect(rows[0]?.surface).toBe("mcp:job-recommend");
    expect(rows[0]?.rankerVersion).toBe(MATCH_RANKER_VERSION);
    expect(rows[0]?.viewerToken).toBe(viewer.viewerToken);
  });

  it("empty answers are indistinguishable: chunk-less and nonexistent personIds each yield { proposals: [] } with zero impressions", async () => {
    const text = "Published matching job.";
    await seedJob(posting(text));
    const chunkless = await seedPerson(resume(text), { index: false });

    for (const personId of [chunkless.id, crypto.randomUUID()]) {
      const { client, close } = await connectedClient(asPerson(personId));
      try {
        const result = await call(client, "recommend_jobs", { personId });
        expect(result.isError).toBeFalsy();
        expect(proposalsOf(result)).toEqual([]);
      } finally {
        await close();
      }
    }
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("recommend_jobs and match leave out the jobs that take no new interest", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it.each(["recommend_jobs", "match"])(
    "%s as the person: a stopped company's job, a stopped job and a job on hold take no place from an open one at any limit, and none is logged",
    async (tool) => {
      const text = "Realtime ingestion pipelines in TypeScript.";
      const person = await seedPerson(resume(text));
      const stoppedOrg = first(
        await t.db.insert(organizations).values({ name: "stopped organization" }).returning(),
      ).id;
      await seedJob(posting(text), { organization: stoppedOrg });
      const stopped = await seedJob(posting(text));
      const onHold = await seedJob(posting(text));
      const open = await seedJob(posting("Keeps the ledger tidy."));
      await warm();
      await setRecruitmentForTest(t.db, { organizationId, jobId: onHold.id }, "on_hold");
      const { asked } = await loadPausedOrganizations((id) => id === stoppedOrg, [stopped.id]);

      const { client, close } = await connectedClient(asPerson(person.id));
      try {
        for (const limit of [10, 2, 1]) {
          asked.length = 0;
          const result = await call(client, tool, { personId: person.id, limit });
          expect(result.isError).toBeFalsy();
          expect(
            proposalsOf(result).map((proposal) => proposal.itemRef),
            `limit ${limit}`,
          ).toEqual([open.id]);
          expect(asked.sort()).toEqual([organizationId, stoppedOrg].sort());
        }
      } finally {
        await close();
      }
      expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([
        open.id,
        open.id,
        open.id,
      ]);
    },
  );
});

describe("recommend_jobs empty-result degradation", () => {
  const BROWSE_INSTEAD = "retry later, or browse published postings with list_jobs_in_frame";
  const RECOMMEND_JOBS_DEGRADED = `job recommendations are temporarily degraded: the matching index is not ready; ${BROWSE_INSTEAD}`;
  const RECOMMEND_JOBS_COMPUTING = `job recommendations are temporarily degraded: the recommendations are still being computed; ${BROWSE_INSTEAD}`;
  const MATCH_COMPUTING =
    "matching is temporarily degraded: the match rankings are still being computed; retry later";

  it("the employer-side match tool (jobId arm) speaks its OWN precompute_pending message", async () => {
    const text = "Indexed job, ranking not yet computed.";
    const job = await seedJob(posting(text));
    await seedPerson(resume(text));
    // Indexed on both sides, NOT warmed.
    const { client, close } = await connectedClient();
    try {
      const pending = await call(client, "match", { jobId: job.id });
      expect(pending.isError).toBeFalsy();
      expect(pending.structuredContent).toEqual({
        otherPartyText: {
          fields: [
            "proposals[].candidate",
            "proposals[].job.occupations[].name",
            "proposals[].rationale",
            "proposals[].explanation.sections[].snippet",
          ],
          rule: OTHER_PARTY_TEXT_RULE,
        },
        proposals: [],
        degradation: { reason: "precompute_pending", message: MATCH_COMPUTING },
      });
    } finally {
      await close();
    }
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("precompute_pending: an indexed corpus whose stored ranking is not computed yet yields the in-band degradation with its OWN stable message and zero impressions; warming fills it", async () => {
    const text = "Indexed, not yet ranked.";
    const job = await seedJob(posting(text));
    const person = await seedPerson(resume(text));
    // Both sides indexed, NOT warmed: the serve has no stored rows to read.

    const { client, close } = await connectedClient(asPerson(person.id));
    try {
      const pending = await call(client, "recommend_jobs", { personId: person.id });
      expect(pending.isError).toBeFalsy();
      expect(pending.structuredContent).toEqual({
        otherPartyText: {
          fields: [
            "proposals[].candidate.desiredOccupations[].name",
            "proposals[].job",
            "proposals[].rationale",
            "proposals[].explanation.sections[].snippet",
          ],
          rule: OTHER_PARTY_TEXT_RULE,
        },
        proposals: [],
        degradation: { reason: "precompute_pending", message: RECOMMEND_JOBS_COMPUTING },
      });
      expect(await storedImpressions()).toHaveLength(0);

      await warm();
      const computed = await call(client, "recommend_jobs", { personId: person.id });
      expect(computed.isError).toBeFalsy();
      expect(proposalsOf(computed).map((proposal) => proposal.itemRef)).toEqual([job.id]);
      expect(computed.structuredContent).not.toHaveProperty("degradation");
    } finally {
      await close();
    }
  });

  it("index_pending: a published-but-unindexed corpus yields the in-band degradation with the stable message verbatim and zero impressions", async () => {
    // Published WITHOUT chunks (no reindex): the pending state.
    await t.db.insert(jobs).values({
      organizationId: organizationId,
      title: "Unindexed",
      posting: posting("Not yet indexed."),
      publishedAt: new Date(),
    });
    const person = await seedPerson(resume("Waiting for the index."), { index: false });

    const { client, close } = await connectedClient(asPerson(person.id));
    try {
      const result = await call(client, "recommend_jobs", { personId: person.id });
      // In-band: an empty proposal set is a legitimate answer, NOT an isError.
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        otherPartyText: {
          fields: [
            "proposals[].candidate.desiredOccupations[].name",
            "proposals[].job",
            "proposals[].rationale",
            "proposals[].explanation.sections[].snippet",
          ],
          rule: OTHER_PARTY_TEXT_RULE,
        },
        proposals: [],
        degradation: { reason: "index_pending", message: RECOMMEND_JOBS_DEGRADED },
      });
    } finally {
      await close();
    }
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("genuine empty (no published jobs at all) keeps the bare { proposals: [] } — no degradation field", async () => {
    const person = await seedPerson(resume("Indexed person, empty organization."));

    const { client, close } = await connectedClient(asPerson(person.id));
    try {
      const result = await call(client, "recommend_jobs", { personId: person.id });
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        otherPartyText: {
          fields: [
            "proposals[].candidate.desiredOccupations[].name",
            "proposals[].job",
            "proposals[].rationale",
            "proposals[].explanation.sections[].snippet",
          ],
          rule: OTHER_PARTY_TEXT_RULE,
        },
        proposals: [],
      });
    } finally {
      await close();
    }
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("occupation references ride in the reader's saved language", () => {
  /** One vocabulary row with a distinct name per language: the answer's name tells the reader's language apart. */
  async function seedSreRow(): Promise<string> {
    return first(
      await t.db
        .insert(occupations)
        .values({
          nameEn: "Site reliability engineer",
          nameJa: "サイト信頼性エンジニア",
          nameZhHans: "网站可靠性工程师",
          nameZhHant: "網站可靠性工程師",
          normalizedAt: new Date(),
        })
        .returning({ id: occupations.id }),
    ).id;
  }
  const ZH_HANT = (id: string) => [{ id, name: "網站可靠性工程師" }];

  it("recommend_jobs / match (person direction) / search_job_postings: a zh-Hant person over an en connection reads the zh-Hant column on both sides of every proposal and on every hit, the vocabulary read once per answer (AC-3, AC-6)", async () => {
    const text = "Operate the observability platform in Go.";
    const sreId = await seedSreRow();
    const person = await seedPerson({
      ...resume(text),
      desiredOccupations: [{ id: sreId, name: "SRE" }],
    });
    await setPersonLocale(t.db, { personId: person.id, locale: "zh-Hant" });
    await seedJob(posting(text, { occupations: [{ id: sreId, name: "SRE" }] }));
    await seedJob(posting(text, { occupations: [{ id: sreId, name: "SRE" }] }));
    await warm();
    const { client, close } = await connectedClient({
      credential: { scopes: ["*"], personId: person.id, realm: "candidate" },
      locale: "en",
    });
    try {
      for (const [tool, args] of [
        ["recommend_jobs", { personId: person.id, limit: 5 }],
        ["match", { personId: person.id, limit: 5 }],
      ] as const) {
        vi.mocked(getOccupationNames).mockClear();
        const result = await call(client, tool, args);
        expect(result.isError, tool).toBeFalsy();
        const proposals = proposalsOf(result);
        expect(proposals, tool).toHaveLength(2);
        for (const proposal of proposals) {
          expect(proposal.candidate.desiredOccupations, tool).toEqual(ZH_HANT(sreId));
          expect(proposal.job.occupations, tool).toEqual(ZH_HANT(sreId));
        }
        expect(getOccupationNames, tool).toHaveBeenCalledTimes(1);
      }
      vi.mocked(getOccupationNames).mockClear();
      const result = await call(client, "search_job_postings", { query: text });
      expect(result.isError).toBeFalsy();
      const hits = hitsOf(result);
      expect(hits).toHaveLength(2);
      for (const hit of hits) expect(hit.job.occupations).toEqual(ZH_HANT(sreId));
      expect(getOccupationNames).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
    // The stored documents keep the typed word: the read is a display, not a write.
    const storedJobs = await t.db.select({ posting: jobs.posting }).from(jobs);
    for (const row of storedJobs) {
      expect(row.posting.occupations).toEqual([{ id: sreId, name: "SRE" }]);
    }
  });

  it("match (job direction): a zh-Hant staff member over an en connection reads the zh-Hant column on the anonymous candidate and on the job, the vocabulary read once (AC-3, AC-6)", async () => {
    const text = "Run the payments ledger in Rust.";
    const sreId = await seedSreRow();
    await seedPerson({ ...resume(text), desiredOccupations: [{ id: sreId, name: "SRE" }] });
    const job = await seedJob(posting(text, { occupations: [{ id: sreId, name: "SRE" }] }));
    await warm();
    const { personId: staffId } = await createCandidateProfile(t.db, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Recruiter" } },
    });
    await setPersonLocale(t.db, { personId: staffId, locale: "zh-Hant" });
    await t.db.insert(orgMemberships).values({ organizationId, personId: staffId, role: "member" });
    const { client, close } = await connectedClient({
      credential: { scopes: ["*"], personId: staffId, realm: "employer" },
      locale: "en",
    });
    try {
      vi.mocked(getOccupationNames).mockClear();
      const result = await call(client, "match", { jobId: job.id, limit: 5 });
      expect(result.isError).toBeFalsy();
      const proposals = proposalsOf(result);
      expect(proposals).toHaveLength(1);
      expect(proposals[0]?.candidate.desiredOccupations).toEqual(ZH_HANT(sreId));
      expect(proposals[0]?.job.occupations).toEqual(ZH_HANT(sreId));
      expect(getOccupationNames).toHaveBeenCalledTimes(1);
    } finally {
      await close();
    }
  });
});

describe("an employer key reading about a person never reads in that person's language", () => {
  it("match (job direction) by an employer service key over a ja connection: both sides of the proposal carry the ja column, never the person's zh-Hant (AC-5)", async () => {
    const text = "Keep the event pipeline healthy in Go.";
    const sreId = first(
      await t.db
        .insert(occupations)
        .values({
          nameEn: "Site reliability engineer",
          nameJa: "サイト信頼性エンジニア",
          nameZhHans: "网站可靠性工程师",
          nameZhHant: "網站可靠性工程師",
          normalizedAt: new Date(),
        })
        .returning({ id: occupations.id }),
    ).id;
    const person = await seedPerson({
      ...resume(text),
      desiredOccupations: [{ id: sreId, name: "SRE" }],
    });
    await setPersonLocale(t.db, { personId: person.id, locale: "zh-Hant" });
    const job = await seedJob(posting(text, { occupations: [{ id: sreId, name: "SRE" }] }));
    await warm();
    // The suite's default caller: an unbound employer service key.
    const { client, close } = await connectedClient({ locale: "ja" });
    try {
      const result = await call(client, "match", { jobId: job.id, limit: 5 });
      expect(result.isError).toBeFalsy();
      const proposals = proposalsOf(result);
      expect(proposals).toHaveLength(1);
      const JA = [{ id: sreId, name: "サイト信頼性エンジニア" }];
      expect(proposals[0]?.candidate.desiredOccupations).toEqual(JA);
      expect(proposals[0]?.job.occupations).toEqual(JA);
      expect(JSON.stringify(result.structuredContent)).not.toContain("網站可靠性工程師");
    } finally {
      await close();
    }
  });
});

describe("match (job direction) × staff-side confidentiality (ADR-0149)", () => {
  async function seedStaff(name: string, role: "admin" | "member") {
    const { personId } = await createCandidateProfile(t.db, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
    });
    await t.db.insert(orgMemberships).values({ organizationId, personId, role });
    return personId;
  }

  it("an assignee-only job's candidates are its assignees' to read: every other staff caller is answered as a job that does not exist is answered — before the ranking is computed and after — and no impression is logged for them", async () => {
    const text = "Operate the settlement ledger in Rust.";
    await seedPerson(resume(text));
    const job = await seedJob(posting(text));
    const assigneeId = await seedStaff("Ichiro Assignee", "member");
    const colleagueId = await seedStaff("Jiro Colleague", "member");
    const adminId = await seedStaff("Saburo Admin", "admin");
    await saveJobPeople(
      t.db,
      { organizationId },
      { jobId: job.id, actorPersonId: null, people: { owners: [assigneeId], interviewers: [] } },
    );
    await setJobAssigneeOnly(
      t.db,
      { organizationId },
      { jobId: job.id, actorPersonId: assigneeId, assigneeOnly: true },
    );
    const absentJobId = crypto.randomUUID();
    const as = (personId: string | null) =>
      connectedClient({ credential: { scopes: ["*"], personId, realm: "employer" } });
    const answer = (result: ToolCallResult) => ({
      isError: result.isError ?? false,
      content: result.content,
      structuredContent: result.structuredContent,
    });

    for (const phase of ["before the ranking is computed", "after"] as const) {
      if (phase === "after") await warm();
      const assignee = await as(assigneeId);
      try {
        const seen = await call(assignee.client, "match", { jobId: job.id });
        const absent = await call(assignee.client, "match", { jobId: absentJobId });
        // The assignee's answer for the job differs from a missing job's in both phases.
        expect(answer(seen), phase).not.toEqual(answer(absent));
        if (phase === "after") expect(proposalsOf(seen), phase).toHaveLength(1);
      } finally {
        await assignee.close();
      }
      const logged = (await t.db.select().from(impressions)).length;
      for (const personId of [colleagueId, adminId, null]) {
        const unseeing = await as(personId);
        try {
          expect(answer(await call(unseeing.client, "match", { jobId: job.id })), phase).toEqual(
            answer(await call(unseeing.client, "match", { jobId: absentJobId })),
          );
        } finally {
          await unseeing.close();
        }
      }
      expect((await t.db.select().from(impressions)).length, phase).toBe(logged);
    }
  });
});
