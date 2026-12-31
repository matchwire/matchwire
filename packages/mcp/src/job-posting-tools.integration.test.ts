import {
  type JobPostingCommit,
  editionMetadataSlot,
  jobPostingAfterCommitSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneAfterCommitHook } from "@matchwire/edition/testing";
import {
  createCandidateProfile,
  createJobPosting,
  getJobPeople,
  getOccupationNames,
  jobs,
  jobStaffAssignments,
  jobVersions,
  notificationDeliveries,
  occupations,
  organizations,
  orgMemberships,
  publishJobPosting,
  setPersonLocale,
  requisitions,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedOccupationRows,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  canonicalizeJobLocations,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingPublishReadiness,
  STRING_SHORT_MAX_LENGTH,
  type ViewerContext,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import type { Client } from "@modelcontextprotocol/client";
import { asc, eq, isNull, sql } from "drizzle-orm";
import { onTestFinished, afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  connectTools,
  publishablePosting,
  type ToolCallResult,
} from "./testing/confidential-job-world";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";
import { expectInvalidCursorRefusal, expectPagedWalk } from "./testing/page-walk";
import { restoreCommunityEdition } from "./testing/paused-organizations";
import {
  createJobPostingTool,
  getJobPostingTool,
  listJobPostingsTool,
  publishJobPostingTool,
  unpublishJobPostingTool,
  updateJobPostingTool,
} from "./job-posting-tools";
import { type ToolContext, ToolRefusedError } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";

vi.mock("@matchwire/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@matchwire/db")>();
  return { ...actual, getOccupationNames: vi.fn(actual.getOccupationNames) };
});

/** Minimal valid posting — a legitimate half-finished draft (statutorily incomplete). */
const draft = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  ...overrides,
});

/** Fully-specified posting — every statutory publish item met. */
const publishable = (overrides: Partial<JobPosting> = {}): JobPosting => ({
  ...publishablePosting("Founding Engineer"),
  ...overrides,
});

const ALL_TOOLS = [
  getJobPostingTool,
  listJobPostingsTool,
  createJobPostingTool,
  updateJobPostingTool,
  publishJobPostingTool,
  unpublishJobPostingTool,
];

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});

afterAll(async () => {
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  // The save chokes refuse an occupation number that names no row.
  await seedOccupationRows(t.db, [
    {
      id: "00000000-0000-4000-8000-000000000001",
      name: "SRE",
      escoUri: "http://data.europa.eu/esco/occupation/test-posting-sre",
    },
  ]);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "posting organization" }).returning(),
  ).id;
  viewer = { organizationId, viewerToken: crypto.randomUUID() };
});

function gateContext(): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["*"], personId: null, realm: "employer" },
  };
}

async function connectedClient(ctx: ToolContext = gateContext()) {
  return await connectTools(ALL_TOOLS, ctx);
}

async function call(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolCallResult> {
  return (await client.callTool({ name, arguments: args })) as ToolCallResult;
}

/**
 * `rag:reindex_job` payloads for THIS test's job(s) in the test database's
 * queue (the queue is not truncated between tests; each test's job ids are
 * fresh, so filtering isolates the test, including seed creates that enqueue
 * through the choke point.
 */
async function reindexPayloads(jobIds: string[]): Promise<Array<Record<string, unknown>>> {
  // graphile-worker 0.17: the observability view carries the task
  // identifier; payloads live in the private table it fronts.
  const result = await t.db.execute(
    sql`SELECT p.payload FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'rag:reindex_job'`,
  );
  return (result.rows as Array<{ payload: Record<string, unknown> }>)
    .map((row) => row.payload)
    .filter((payload) => jobIds.includes(payload.jobId as string));
}

async function jobRows() {
  return await t.db.select().from(jobs);
}

async function versionsOf(jobId: string): Promise<number[]> {
  const rows = await t.db
    .select({ version: jobVersions.version })
    .from(jobVersions)
    .where(eq(jobVersions.jobId, jobId))
    .orderBy(asc(jobVersions.version));
  return rows.map((row) => row.version);
}

/** Seed a posting through the choke point (not the tool). */
async function seedPosting(posting: JobPosting, context = { organizationId }): Promise<string> {
  const { jobId } = await createJobPosting(t.db, context, { posting });
  return jobId;
}

describe("get_job_posting", () => {
  it("returns schema-valid structuredContent: stored posting, version, draft publishedAt null, and the statutory readiness", async () => {
    const jobId = await seedPosting(draft());
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "get_job_posting", { jobId });
      expect(result.isError).toBeUndefined();
      const output = z.object(getJobPostingTool.outputSchema).parse(result.structuredContent);
      expect(output.jobId).toBe(jobId);
      expect(output.posting).toEqual(draft());
      expect(output.version).toBe(1);
      expect(output.publishedAt).toBeNull();
      expect(output.publishReadiness).toEqual(jobPostingPublishReadiness(draft()));
      expect(output.publishReadiness.ready).toBe(false);
    } finally {
      await close();
    }
  });

  it("refuses a nonexistent id and another organization's real job with the SAME stable text", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJobId = await seedPosting(draft({ title: "External posting" }), {
      organizationId: otherOrganizationId,
    });

    const { client, close } = await connectedClient();
    try {
      const nonexistent = await call(client, "get_job_posting", { jobId: crypto.randomUUID() });
      const crossOrg = await call(client, "get_job_posting", { jobId: foreignJobId });
      expect(nonexistent.isError).toBe(true);
      expect(crossOrg.isError).toBe(true);
      expect(first(nonexistent.content).text).toBe("no such job posting in this organization");
      // No existence oracle: cross-organization is indistinguishable from missing.
      expect(first(crossOrg.content).text).toBe(first(nonexistent.content).text);
      // Every error result carries a machine-readable envelope with the same
      // code for nonexistent and cross-organization refs, so the
      // no-existence-oracle posture is preserved code-level too.
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(nonexistent)).error).toEqual({
        code: "not_found",
      });
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(crossOrg)).error).toEqual({
        code: "not_found",
      });
    } finally {
      await close();
    }
  });
});

describe("sideJobAcceptance rides the posting document", () => {
  it("update_job_posting saves the declaration through the choke and get/list read it back verbatim", async () => {
    const jobId = await seedPosting(draft());
    const declared = draft({
      sideJobAcceptance: {
        available: true,
        detail: "Up to 10 hours per week with a noncompete agreement",
      },
    });
    const { client, close } = await connectedClient();
    try {
      const updated = await call(client, "update_job_posting", {
        jobId,
        posting: declared,
        expectedVersion: 1,
      });
      expect(updated.isError).toBeUndefined();

      const read = await call(client, "get_job_posting", { jobId });
      const output = z.object(getJobPostingTool.outputSchema).parse(read.structuredContent);
      expect(output.posting.sideJobAcceptance).toEqual(declared.sideJobAcceptance);

      const listed = await call(client, "list_job_postings", {});
      const listOutput = z.object(listJobPostingsTool.outputSchema).parse(listed.structuredContent);
      expect(listOutput.postings[0]?.posting.sideJobAcceptance).toEqual(declared.sideJobAcceptance);
    } finally {
      await close();
    }
  });

  it("a disclosed no ({available: false}) round-trips distinctly from an absent declaration", async () => {
    const jobId = await seedPosting(draft());
    const { client, close } = await connectedClient();
    try {
      const disclosedNo = draft({ sideJobAcceptance: { available: false } });
      const updated = await call(client, "update_job_posting", {
        jobId,
        posting: disclosedNo,
        expectedVersion: 1,
      });
      expect(updated.isError).toBeUndefined();
      const read = await call(client, "get_job_posting", { jobId });
      const output = z.object(getJobPostingTool.outputSchema).parse(read.structuredContent);
      expect(output.posting.sideJobAcceptance).toEqual({ available: false });

      const cleared = await call(client, "update_job_posting", {
        jobId,
        posting: draft(),
        expectedVersion: 2,
      });
      expect(cleared.isError).toBeUndefined();
      const reread = await call(client, "get_job_posting", { jobId });
      const rereadOutput = z.object(getJobPostingTool.outputSchema).parse(reread.structuredContent);
      expect(rereadOutput.posting.sideJobAcceptance).toBeUndefined();
    } finally {
      await close();
    }
  });
});

describe("contact rides the posting document", () => {
  it("create_job_posting → get_job_posting round-trips the contact verbatim, and an update without it clears it (whole-document replacement)", async () => {
    const contact = {
      phone: "03-1234-5678",
      email: "hr@example.com",
      note: "Direct recruiting contact",
    };
    const { client, close } = await connectedClient();
    try {
      const created = await call(client, "create_job_posting", { posting: draft({ contact }) });
      expect(created.isError).toBeUndefined();
      const jobId = z.string().parse(created.structuredContent?.jobId);

      const read = await call(client, "get_job_posting", { jobId });
      const output = z.object(getJobPostingTool.outputSchema).parse(read.structuredContent);
      expect(output.posting.contact).toEqual(contact);

      const listed = await call(client, "list_job_postings", {});
      const listOutput = z.object(listJobPostingsTool.outputSchema).parse(listed.structuredContent);
      expect(listOutput.postings[0]?.posting.contact).toEqual(contact);

      const cleared = await call(client, "update_job_posting", {
        jobId,
        posting: draft(),
        expectedVersion: 1,
      });
      expect(cleared.isError).toBeUndefined();
      const reread = await call(client, "get_job_posting", { jobId });
      const rereadOutput = z.object(getJobPostingTool.outputSchema).parse(reread.structuredContent);
      expect(rereadOutput.posting.contact).toBeUndefined();
    } finally {
      await close();
    }
  });

  it("a contact naming no channel is refused at the choke with zero writes", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "create_job_posting", {
        posting: draft({ contact: { note: "Recruiter" } as never }),
      });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toContain("contact");
      expect(await jobRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("the employer address rides the posting document", () => {
  const address = "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo";

  it("create_job_posting → get_job_posting round-trips hiringOrganization.address verbatim", async () => {
    const { client, close } = await connectedClient();
    try {
      const created = await call(client, "create_job_posting", {
        posting: draft({ hiringOrganization: { name: "matchwire", address } }),
      });
      expect(created.isError).toBeUndefined();
      const jobId = z.string().parse(created.structuredContent?.jobId);
      const read = await call(client, "get_job_posting", { jobId });
      const output = z.object(getJobPostingTool.outputSchema).parse(read.structuredContent);
      expect(output.posting.hiringOrganization).toEqual({ name: "matchwire", address });
    } finally {
      await close();
    }
  });

  it("a 257-character address is refused at the choke with zero writes, and the refusal names hiringOrganization.address", async () => {
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "create_job_posting", {
        posting: draft({
          hiringOrganization: {
            name: "matchwire",
            address: "a".repeat(STRING_SHORT_MAX_LENGTH + 1),
          },
        }),
      });
      expect(refused.isError).toBe(true);
      const text = first(refused.content).text;
      expect(text).toContain("hiringOrganization");
      expect(text).toContain("address");
      expect(await jobRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("materialRequirements ride the posting document", () => {
  it("update_job_posting saves a declaration through the choke and get/list read it back verbatim", async () => {
    const jobId = await seedPosting(draft());
    const declared = draft({
      materialRequirements: [
        { kind: "work_history", stage: "match", necessity: "required" },
        {
          kind: "portfolio",
          detail: "Work samples from the last two years",
          stage: "scheduling",
          necessity: "optional",
        },
        {
          kind: "other",
          detail: "Reference letter",
          stage: "interview_passed",
          necessity: "optional",
        },
      ],
    });
    const { client, close } = await connectedClient();
    try {
      const updated = await call(client, "update_job_posting", {
        jobId,
        posting: declared,
        expectedVersion: 1,
      });
      expect(updated.isError).toBeUndefined();

      const read = await call(client, "get_job_posting", { jobId });
      const output = z.object(getJobPostingTool.outputSchema).parse(read.structuredContent);
      expect(output.posting).toEqual(declared);
      expect(output.posting.materialRequirements).toEqual(declared.materialRequirements);

      const listed = await call(client, "list_job_postings", {});
      const listOutput = z.object(listJobPostingsTool.outputSchema).parse(listed.structuredContent);
      expect(listOutput.postings[0]?.posting.materialRequirements).toEqual(
        declared.materialRequirements,
      );
    } finally {
      await close();
    }
  });

  it("a contradictory declaration (duplicate document, missing other-detail) refuses with issues under materialRequirements; nothing written", async () => {
    const jobId = await seedPosting(draft());
    const { client, close } = await connectedClient();
    try {
      const duplicated = await call(client, "update_job_posting", {
        jobId,
        posting: draft({
          materialRequirements: [
            { kind: "resume", stage: "match", necessity: "required" },
            { kind: "resume", stage: "match", necessity: "optional" },
          ],
        }),
        expectedVersion: 1,
      });
      expect(duplicated.isError).toBe(true);
      expect(first(duplicated.content).text).toContain("materialRequirements");

      const nameless = await call(client, "update_job_posting", {
        jobId,
        posting: draft({
          materialRequirements: [{ kind: "other", stage: "match", necessity: "required" }],
        }),
        expectedVersion: 1,
      });
      expect(nameless.isError).toBe(true);
      expect(first(nameless.content).text).toContain("materialRequirements");

      expect(await versionsOf(jobId)).toEqual([1]);
    } finally {
      await close();
    }
  });
});

describe("list_job_postings", () => {
  it("returns only the caller organization's postings, most recently updated first, with version and readiness", async () => {
    const a = await seedPosting(draft({ title: "Job A" }));
    const b = await seedPosting(publishable({ title: "Job B" }));
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    await seedPosting(draft({ title: "External posting" }), {
      organizationId: otherOrganizationId,
    });
    // Touch A so it becomes the most recently updated.
    await t.db
      .update(jobs)
      .set({ updatedAt: sql`now() + interval '1 second'` })
      .where(eq(jobs.id, a));

    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "list_job_postings", {});
      expect(result.isError).toBeUndefined();
      const output = z.object(listJobPostingsTool.outputSchema).parse(result.structuredContent);
      expect(output.postings.map((posting) => posting.jobId)).toEqual([a, b]);
      expect(output.postings[0]?.version).toBe(1);
      expect(output.postings[0]?.publishedAt).toBeNull();
      expect(output.postings[0]?.publishReadiness.ready).toBe(false);
      expect(output.postings[1]?.publishReadiness).toEqual(
        jobPostingPublishReadiness(publishable({ title: "Job B" })),
      );
      expect(output.postings[1]?.publishReadiness.ready).toBe(true);
    } finally {
      await close();
    }
  });

  it("walks pages by keyset cursor and refuses a bad cursor", async () => {
    await seedPosting(draft({ title: "Job A" }));
    await seedPosting(draft({ title: "Job B" }));
    await seedPosting(draft({ title: "Job C" }));
    const { client, close } = await connectedClient();
    try {
      const callList = (args: Record<string, unknown>) => call(client, "list_job_postings", args);
      await expectPagedWalk({
        call: callList,
        itemsField: "postings",
        keyOf: (posting) => (posting as { jobId: string }).jobId,
        expectTotal: 3,
      });
      await expectInvalidCursorRefusal(callList, "list_job_postings");
    } finally {
      await close();
    }
  });
});

describe("occupation references ride in the reader's saved language", () => {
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

  /** A staff member bound to the credential, with a saved locale, over an en connection. */
  async function boundStaff(locale: "zh-Hant"): Promise<ToolContext> {
    const { personId } = await createCandidateProfile(t.db, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Recruiter" } },
    });
    await setPersonLocale(t.db, { personId, locale });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: viewer.organizationId, personId, role: "member" });
    return {
      db: t.db,
      viewer,
      credential: { scopes: ["*"], personId, realm: "employer" },
      locale: "en",
    };
  }

  it("get_job_posting / list_job_postings: a zh-Hant staff member over an en connection reads the zh-Hant column, a page reads the vocabulary once, and the stored posting holds the number alone (AC-3, AC-6, AC-7)", async () => {
    const sreId = await seedSreRow();
    const a = await seedPosting(draft({ title: "A", occupations: [{ id: sreId, name: "SRE" }] }));
    const b = await seedPosting(
      draft({ title: "B", occupations: [{ id: sreId, name: "Site reliability engineer" }] }),
    );
    const { client, close } = await connectedClient(await boundStaff("zh-Hant"));
    try {
      const read = await call(client, "get_job_posting", { jobId: a });
      expect(read.structuredContent?.otherPartyText).toEqual({
        fields: ["posting.occupations[].name"],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      const one = z.object(getJobPostingTool.outputSchema).parse(read.structuredContent);
      expect(one.posting.occupations).toEqual([{ id: sreId, name: "網站可靠性工程師" }]);
      vi.mocked(getOccupationNames).mockClear();
      const listed = await call(client, "list_job_postings", {});
      expect(listed.structuredContent?.otherPartyText).toEqual({
        fields: ["postings[].posting.occupations[].name"],
        rule: OTHER_PARTY_TEXT_RULE,
      });
      const page = z.object(listJobPostingsTool.outputSchema).parse(listed.structuredContent);
      expect(page.postings.map((record) => record.posting.occupations)).toEqual([
        [{ id: sreId, name: "網站可靠性工程師" }],
        [{ id: sreId, name: "網站可靠性工程師" }],
      ]);
      expect(getOccupationNames).toHaveBeenCalledTimes(1);
      // The choke stores the number alone; the answers above are the read's fill.
      expect(
        first(await t.db.select({ posting: jobs.posting }).from(jobs).where(eq(jobs.id, b))).posting
          .occupations,
      ).toEqual([{ id: sreId }]);
    } finally {
      await close();
    }
  });

  it("a service key with no person reads in the connection's language (AC-5)", async () => {
    const sreId = await seedSreRow();
    const jobId = await seedPosting(draft({ occupations: [{ id: sreId, name: "SRE" }] }));
    const { client, close } = await connectedClient({ ...gateContext(), locale: "ja" });
    try {
      const one = z
        .object(getJobPostingTool.outputSchema)
        .parse((await call(client, "get_job_posting", { jobId })).structuredContent);
      expect(one.posting.occupations).toEqual([{ id: sreId, name: "サイト信頼性エンジニア" }]);
    } finally {
      await close();
    }
  });
});

describe("posting.occupations takes { name } alone", () => {
  const SRE_OCCUPATION = { id: "00000000-0000-4000-8000-000000000001", name: "SRE" };
  const userRows = async () =>
    await t.db
      .select({
        id: occupations.id,
        nameJa: occupations.nameJa,
        normalizedAt: occupations.normalizedAt,
      })
      .from(occupations)
      .where(isNull(occupations.escoUri));
  const storedOccupations = async (jobId: string) =>
    first(await t.db.select({ posting: jobs.posting }).from(jobs).where(eq(jobs.id, jobId))).posting
      .occupations;

  it("create_job_posting: a { name } element becomes a row and is stored by number; two spellings fold to one element; { id, name } is stored by number too; update_job_posting folds onto the same row; the ceiling of 3 stands", async () => {
    const { client, close } = await connectedClient();
    try {
      const created = await call(client, "create_job_posting", {
        posting: {
          ...draft(),
          occupations: [SRE_OCCUPATION, { name: "Party planner" }, { name: "Party　planner" }],
        },
      });
      expect(created.isError).toBeUndefined();
      const jobId = (created.structuredContent as { jobId: string }).jobId;
      const stored = (await storedOccupations(jobId)) ?? [];
      expect(stored).toHaveLength(2);
      expect(stored[0]).toEqual({ id: SRE_OCCUPATION.id });
      expect(stored[1]).toEqual({ id: expect.any(String) });
      const createdId = stored[1]?.id;
      expect(await userRows()).toEqual([
        { id: createdId, nameJa: "Party planner", normalizedAt: null },
      ]);

      // The update door folds the same word onto the same row, no second row.
      const updated = await call(client, "update_job_posting", {
        jobId,
        posting: { ...draft(), occupations: [{ name: "Party　planner" }] },
        expectedVersion: 1,
      });
      expect(updated.isError).toBeUndefined();
      expect(await storedOccupations(jobId)).toEqual([{ id: createdId }]);
      expect(await userRows()).toHaveLength(1);

      // The ceiling is the input's too: four elements refuse at the wire, nothing written.
      const overCeiling = await call(client, "create_job_posting", {
        posting: {
          ...draft(),
          occupations: [{ name: "a" }, { name: "b" }, { name: "c" }, { name: "d" }],
        },
      });
      expect(overCeiling.isError).toBe(true);
      expect(await userRows()).toHaveLength(1);

      // A keyless word refuses before the save: no job, no row.
      const refused = await call(client, "create_job_posting", {
        posting: { ...draft(), occupations: [{ name: "・" }] },
      });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "refused",
        reason: "occupation_text_invalid",
      });
      expect(await jobRows()).toHaveLength(1);
      expect(await userRows()).toHaveLength(1);
    } finally {
      await close();
    }
  });
});

it("reports the credential's staff member without exposing commit fields on the wire", async () => {
  const hook = oneAfterCommitHook<JobPostingCommit>();
  onTestFinished(restoreCommunityEdition);
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(jobPostingAfterCommitSlot, [hook]);
  });
  const ctx = gateContext();
  const { personId } = await createCandidateProfile(t.db, {
    resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Staff" } },
  });
  await t.db.insert(orgMemberships).values({ organizationId, personId, role: "member" });
  const { client, close } = await connectedClient({
    ...ctx,
    credential: { ...ctx.credential, personId },
  });
  onTestFinished(close);
  // The organization's first publication came from the web's writer.
  const webJobId = await seedPosting(publishable());
  await publishJobPosting(
    t.db,
    { organizationId },
    { side: "staff", personId },
    { jobId: webJobId, expectedVersion: 1, source: "ui" },
  );
  const before = hook.calls.length;
  const created = await call(client, "create_job_posting", { posting: publishable() });
  const jobId = first((await jobRows()).filter((row) => row.id !== webJobId)).id;
  expect(created.structuredContent).toEqual({
    jobId,
    version: 1,
    publishReadiness: jobPostingPublishReadiness(publishable()),
  });
  for (let i = 0; i < 2; i++) {
    const result = await call(client, "publish_job_posting", { jobId, expectedVersion: 1 });
    expect(result.structuredContent).toEqual({ jobId, publishedAt: expect.any(String) });
  }
  expect(hook.calls.slice(before)).toMatchObject(
    ["created", "published"].map((event) => ({
      event,
      jobId,
      organizationId,
      personId,
      source: "mcp",
      operation: null,
      ...(event === "published" && {
        jobPublication: "first",
        organizationPublication: "later",
      }),
    })),
  );
  expect(
    await t.db.select({ jobId: organizations.firstPublicationJobId }).from(organizations),
  ).toContainEqual({
    jobId: webJobId,
  });
});

describe("create_job_posting seats the connection's staff member as owner", () => {
  async function staffContext(role: "member" | "evaluator" | null): Promise<ToolContext> {
    const ctx = gateContext();
    const { personId } = await createCandidateProfile(t.db, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Staff" } },
    });
    if (role !== null) {
      await t.db.insert(orgMemberships).values({ organizationId, personId, role });
    }
    return { ...ctx, credential: { ...ctx.credential, personId } };
  }

  it("a member's connection creates a job whose only owner is that member", async () => {
    const ctx = await staffContext("member");
    const { client, close } = await connectedClient(ctx);
    onTestFinished(close);
    const result = await call(client, "create_job_posting", { posting: draft() });
    const { jobId } = z.object(createJobPostingTool.outputSchema).parse(result.structuredContent);
    expect(await getJobPeople(t.db, { organizationId }, jobId)).toEqual({
      owners: [{ personId: ctx.credential.personId, name: "Staff" }],
      interviewers: [],
    });
  });

  it("a connection bound to no person creates the job without an owner", async () => {
    const { client, close } = await connectedClient();
    onTestFinished(close);
    const result = await call(client, "create_job_posting", { posting: draft() });
    expect(result.isError).toBeUndefined();
    expect(await jobRows()).toHaveLength(1);
    expect(await t.db.select().from(jobStaffAssignments)).toEqual([]);
  });

  // The seat check stops both persons before the handler, so the handler is called directly.
  it.each([
    [null, "subject_not_member"],
    ["evaluator", "seat_restricted"],
  ] as const)(
    "the handler refuses a %s seat as forbidden/%s and creates nothing",
    async (role, reason) => {
      const ctx = await staffContext(role);
      const refusal = await createJobPostingTool
        .handler({ posting: draft() }, ctx)
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(ToolRefusedError);
      expect((refusal as ToolRefusedError).payload).toEqual({
        code: "forbidden",
        reason,
        details: { requiredScope: "posting:write" },
      });
      expect(await jobRows()).toEqual([]);
    },
  );
});

describe("create_job_posting is ungated", () => {
  it("creates a version-1 DRAFT immediately: no notification", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "create_job_posting", { posting: publishable() });
      expect(result.isError).toBeUndefined();
      const output = z.object(createJobPostingTool.outputSchema).parse(result.structuredContent);
      expect(output.version).toBe(1);
      expect(output.publishReadiness).toEqual(jobPostingPublishReadiness(publishable()));

      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

      // What exists is a DRAFT — invisible until the (gated) publish moment.
      const row = first(await jobRows());
      expect(row.id).toBe(output.jobId);
      expect(row.publishedAt).toBeNull();
      expect(row.organizationId).toBe(organizationId);
      expect(await versionsOf(output.jobId)).toEqual([1]);

      // The queue payload contains ids only, never the document.
      expect(await reindexPayloads([output.jobId])).toEqual([
        { organizationId, jobId: output.jobId },
      ]);
    } finally {
      await close();
    }
  });

  it("surfaces Zod issues for an unparseable document — nothing written", async () => {
    const { client, close } = await connectedClient();
    try {
      const result = await call(client, "create_job_posting", {
        posting: { title: "Job without explanation" }, // no schemaVersion/description/hiringOrganization
      });
      expect(result.isError).toBe(true);
      // The Zod issues are safe and useful for this caller bug (ADR-0073).
      expect(first(result.content).text).toMatch(/description/);
      expect(await jobRows()).toHaveLength(0);
    } finally {
      await close();
    }
  });
});

describe("publish-state delegation over posting writes", () => {
  it("publish takes a complete DRAFT live under posting:write — the same act as the publish button: published_at set, no version bump, reindex enqueued, job_published to the connection's subject", async () => {
    const jobId = await seedPosting(publishable());
    // The narrow scope, not the wildcard: posting:write alone is the whole permission.
    const { client, close } = await connectedClient({
      db: t.db,
      viewer,
      credential: { scopes: ["posting:write"], personId: null, realm: "employer" },
    });
    try {
      const published = await call(client, "publish_job_posting", { jobId, expectedVersion: 1 });
      expect(published.isError).toBeUndefined();
      const output = z
        .object(publishJobPostingTool.outputSchema)
        .parse(published.structuredContent);
      expect(output.jobId).toBe(jobId);
      const row = first(await jobRows());
      expect(row.publishedAt).not.toBeNull();
      expect(output.publishedAt).toBe(row.publishedAt?.toISOString());
      // Visibility is not posting content: no version row.
      expect(await versionsOf(jobId)).toEqual([1]);
      // The seed create's enqueue plus the publish's own, both ids-only.
      expect(await reindexPayloads([jobId])).toEqual([
        { organizationId, jobId },
        { organizationId, jobId },
      ]);
      // The one `job_published` event goes to the credential's subject token
      // — the staff member this agent acts for.
      expect(await t.db.select().from(notificationDeliveries)).toMatchObject([
        { kind: "job_published", recipientToken: viewer.viewerToken },
      ]);
    } finally {
      await close();
    }
  });

  it("publish without posting:write refuses insufficient_scope before the handler — nothing written, nobody notified", async () => {
    const jobId = await seedPosting(publishable());
    const { client, close } = await connectedClient({
      db: t.db,
      viewer,
      credential: { scopes: ["posting:read"], personId: null, realm: "employer" },
    });
    try {
      const refused = await call(client, "publish_job_posting", { jobId, expectedVersion: 1 });
      expect(refused.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
        code: "forbidden",
        reason: "insufficient_scope",
        details: { requiredScope: "posting:write" },
      });
      expect(first(await jobRows()).publishedAt).toBeNull();
      expect(await reindexPayloads([jobId])).toEqual([{ organizationId, jobId }]);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("publish refuses identically for nonexistent and cross-organization ids — the read path's one stable text, nothing written", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJobId = await seedPosting(publishable({ title: "External posting" }), {
      organizationId: otherOrganizationId,
    });
    const { client, close } = await connectedClient();
    try {
      const nonexistent = await call(client, "publish_job_posting", {
        jobId: crypto.randomUUID(),
        expectedVersion: 1,
      });
      const crossOrg = await call(client, "publish_job_posting", {
        jobId: foreignJobId,
        expectedVersion: 1,
      });
      expect(nonexistent.isError).toBe(true);
      expect(crossOrg.isError).toBe(true);
      expect(first(nonexistent.content).text).toBe("no such job posting in this organization");
      // No existence oracle: cross-organization is indistinguishable from missing.
      expect(first(crossOrg.content).text).toBe(first(nonexistent.content).text);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(crossOrg)).error).toEqual({
        code: "not_found",
      });
      // The other organization's draft stays a draft.
      expect(first(await jobRows()).publishedAt).toBeNull();
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    } finally {
      await close();
    }
  });

  it("on a published job: update + no-op re-publish + unpublish all pass", async () => {
    const { client, close } = await connectedClient();
    try {
      const created = await call(client, "create_job_posting", { posting: publishable() });
      const jobId = z.string().parse(created.structuredContent?.jobId);
      const published = await call(client, "publish_job_posting", { jobId, expectedVersion: 1 });
      expect(published.isError).toBeUndefined();
      const publishedAt = new Date(z.string().parse(published.structuredContent?.publishedAt));

      const updated = await call(client, "update_job_posting", {
        jobId,
        posting: publishable({ title: "v2" }),
        expectedVersion: 1,
      });
      expect(updated.isError).toBeUndefined();
      const updateOutput = z
        .object(updateJobPostingTool.outputSchema)
        .parse(updated.structuredContent);
      expect(updateOutput.version).toBe(2);
      expect(updateOutput.publishReadiness.ready).toBe(true);

      // Publishing again is a choke-point no-op returning the SAME timestamp.
      const republished = await call(client, "publish_job_posting", { jobId, expectedVersion: 2 });
      expect(republished.isError).toBeUndefined();
      expect(republished.structuredContent?.publishedAt).toBe(publishedAt.toISOString());

      const unpublished = await call(client, "unpublish_job_posting", {
        jobId,
        expectedVersion: 2,
      });
      expect(unpublished.isError).toBeUndefined();
      expect(unpublished.structuredContent?.publishedAt).toBeNull();
      expect(first(await jobRows()).publishedAt).toBeNull();
    } finally {
      await close();
    }
  });
});

describe("statutory publish gate refusals", () => {
  it("an incomplete DRAFT refuses not_publishable at the choke, naming the unmet statutory items — the gate the publish button faces too (ADR-0082)", async () => {
    const jobId = await seedPosting(draft());
    const { client, close } = await connectedClient();
    try {
      const refused = await call(client, "publish_job_posting", { jobId, expectedVersion: 1 });
      expect(refused.isError).toBe(true);
      expect(first(refused.content).text).toMatch(/statutory publish items/);
      const error = toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error;
      expect(error).toMatchObject({ code: "refused", reason: "not_publishable" });
      expect(error.details?.unmetItems).not.toHaveLength(0);
      expect(error.details?.unmetItems).toEqual(
        jobPostingPublishReadiness(draft())
          .items.filter((item) => !item.met)
          .map((item) => item.id),
      );
      expect(first(await jobRows()).publishedAt).toBeNull();
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
      // The failed call enqueued no reindex job — only the
      // seed create's own in-transaction enqueue exists.
      expect(await reindexPayloads([jobId])).toEqual([{ organizationId, jobId }]);
    } finally {
      await close();
    }
  });
});

describe("closed-seat guard", () => {
  it.each(["closed"] as const)(
    "update_job_posting on a %s job refuses with refused/job_closed; nothing written",
    async (state) => {
      const jobId = await seedPosting(draft());
      await t.db.insert(requisitions).values({ organizationId: organizationId, jobId, state });
      const { client, close } = await connectedClient();
      try {
        const refused = await call(client, "update_job_posting", {
          jobId,
          posting: draft({ title: "Edit closed job" }),
          expectedVersion: 1,
        });
        expect(refused.isError).toBe(true);
        expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(refused)).error).toEqual({
          code: "refused",
          reason: "job_closed",
        });
        expect(await versionsOf(jobId)).toEqual([1]);
        expect(first(await jobRows()).posting).toEqual(draft());
      } finally {
        await close();
      }
    },
  );
});

describe("optimistic concurrency", () => {
  it("a stale expectedVersion refuses update AND publish with the verbatim conflict naming expected and latest; nothing written", async () => {
    const jobId = await seedPosting(publishable());
    // Published via the choke first, so the tool's publish reaches the
    // version check as a re-publish.
    await publishJobPosting(
      t.db,
      viewer,
      { side: "staff", personId: null },
      { jobId, expectedVersion: 1 },
    );
    const { client, close } = await connectedClient();
    try {
      const conflictedUpdate = await call(client, "update_job_posting", {
        jobId,
        posting: publishable({ title: "v2" }),
        expectedVersion: 5, // stale: latest is 1
      });
      expect(conflictedUpdate.isError).toBe(true);
      expect(first(conflictedUpdate.content).text).toMatch(/expected version 5.*latest is 1/);
      // The envelope carries the thrown error's versions structurally so the
      // agent can re-read without parsing the text.
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(conflictedUpdate)).error).toEqual({
        code: "version_conflict",
        details: { expectedVersion: 5, latestVersion: 1 },
      });

      const conflictedPublish = await call(client, "publish_job_posting", {
        jobId,
        expectedVersion: 5,
      });
      expect(conflictedPublish.isError).toBe(true);
      expect(first(conflictedPublish.content).text).toMatch(/expected version 5.*latest is 1/);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(conflictedPublish)).error).toEqual({
        code: "version_conflict",
        details: { expectedVersion: 5, latestVersion: 1 },
      });

      expect(await versionsOf(jobId)).toEqual([1]);
      expect(first(await jobRows()).posting).toEqual(canonicalizeJobLocations(publishable()));
    } finally {
      await close();
    }
  });
});

describe("unknown job on writes", () => {
  it("refuses identically for nonexistent and cross-organization ids", async () => {
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const foreignJobId = await seedPosting(draft({ title: "External posting" }), {
      organizationId: otherOrganizationId,
    });

    const { client, close } = await connectedClient();
    try {
      const nonexistent = await call(client, "update_job_posting", {
        jobId: crypto.randomUUID(),
        posting: draft(),
        expectedVersion: 1,
      });
      const crossOrg = await call(client, "update_job_posting", {
        jobId: foreignJobId,
        posting: draft(),
        expectedVersion: 1,
      });
      expect(nonexistent.isError).toBe(true);
      expect(crossOrg.isError).toBe(true);
      expect(first(nonexistent.content).text).toBe("no such job posting in this organization");
      expect(first(crossOrg.content).text).toBe(first(nonexistent.content).text);
    } finally {
      await close();
    }
  });
});

describe("publishReadiness is statutory-only on the MCP surface", () => {
  it("the read carries the statutory readiness verbatim", async () => {
    const jobId = await seedPosting(publishable());
    const { client, close } = await connectedClient();
    try {
      const read = await call(client, "get_job_posting", { jobId });
      expect(read.isError).toBeUndefined();
      const posting = read.structuredContent?.posting as JobPosting;
      expect(read.structuredContent?.publishReadiness).toEqual(jobPostingPublishReadiness(posting));
    } finally {
      await close();
    }
  });
});

describe("an occupation id that names no row refuses the posting writers", () => {
  const GHOST_ID = "00000000-0000-4000-8000-00000000c0de";
  const userRowIds = async () =>
    (
      await t.db.select({ id: occupations.id }).from(occupations).where(isNull(occupations.escoUri))
    ).map((row) => row.id);

  it("create_job_posting and update_job_posting answer refused/occupation_unknown naming the numbers; a { name } element's row is created but nothing is saved", async () => {
    const { client, close } = await connectedClient();
    try {
      const created = await call(client, "create_job_posting", {
        posting: {
          ...draft(),
          occupations: [{ id: GHOST_ID, name: "Ghost" }, { name: "Party planner" }],
        },
      });
      expect(created.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(created)).error).toEqual({
        code: "refused",
        reason: "occupation_unknown",
        details: { ids: [GHOST_ID] },
      });
      expect(await jobRows()).toHaveLength(0);
      // The typed word became a row before the save refused (the resolution
      // runs outside the save's transaction); the unreferenced-row sweep removes it.
      const [orphan] = await userRowIds();
      expect(orphan).toEqual(expect.any(String));

      const ok = await call(client, "create_job_posting", {
        posting: { ...draft(), occupations: [{ id: orphan }] },
      });
      expect(ok.isError).toBeUndefined();
      const jobId = (ok.structuredContent as { jobId: string }).jobId;
      const updated = await call(client, "update_job_posting", {
        jobId,
        posting: { ...draft(), occupations: [{ id: GHOST_ID }] },
        expectedVersion: 1,
      });
      expect(updated.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(updated)).error).toEqual({
        code: "refused",
        reason: "occupation_unknown",
        details: { ids: [GHOST_ID] },
      });
      const read = await call(client, "get_job_posting", { jobId });
      expect(read.isError).toBeUndefined();
      expect(read.structuredContent).toMatchObject({
        version: 1,
        posting: { occupations: [{ id: orphan }] },
      });
    } finally {
      await close();
    }
  });
});
