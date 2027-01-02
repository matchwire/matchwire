import {
  createCandidateProfile,
  impressions,
  interestNoteDrafts,
  jobs,
  occupations,
  setPersonLocale,
  matchCards,
  organizations,
  saveCompanyProfile,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  COMPANY_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
  type ViewerContext,
} from "@matchwire/schema";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { getPublishedJobPostingTool } from "./published-job-posting-tools";
import { connectTools, type ToolCallResult } from "./testing/confidential-job-world";
import type { ToolContext, ToolCredential } from "./tool";
import { toolErrorEnvelopeSchema, toolErrorEnvelopeOf } from "./tool-error";
import { OTHER_PARTY_TEXT_RULE } from "./other-party-text";

const baseResume = (name: string): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name },
});

let t: TestDb;
let viewer: ViewerContext;
let organizationId: string;
let otherOrganizationId: string;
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
    await t.db.insert(organizations).values({ name: "Aoba Instruments Ltd." }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "Different Company" }).returning(),
  ).id;
  // The reader's own organization on the viewer is a stranger to the posting:
  // a candidate browses the whole market, and the intro must come from the
  // posting's organization, never from this one.
  const readerOrganizationId = first(
    await t.db.insert(organizations).values({ name: "Reader Organization" }).returning(),
  ).id;
  viewer = { organizationId: readerOrganizationId, viewerToken: crypto.randomUUID() };
  ({ personId } = await createCandidateProfile(t.db, { resume: baseResume("Hana Smith") }));
});

const posting = (title: string): JobPosting =>
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "Run the platform, keep it honest.",
    hiringOrganization: { name: "Aoba Instruments Ltd." },
    employmentType: "FULL_TIME",
  });

async function seedJob(
  publishedAt: Date | null = new Date("2026-09-01T00:00:00.000Z"),
  owner: string = organizationId,
): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({ organizationId: owner, title: "SRE", posting: posting("SRE"), publishedAt })
      .returning(),
  ).id;
}

function candidateContext(credential: Partial<ToolCredential> = {}): ToolContext {
  return {
    db: t.db,
    viewer,
    credential: { scopes: ["search:read"], personId, realm: "candidate", ...credential },
  };
}

async function read(
  args: Record<string, unknown>,
  ctx: ToolContext = candidateContext(),
): Promise<ToolCallResult> {
  const { client, close } = await connectTools([getPublishedJobPostingTool], ctx);
  try {
    return (await client.callTool({
      name: "get_published_job_posting",
      arguments: args,
    })) as ToolCallResult;
  } finally {
    await close();
  }
}

const outputOf = (result: ToolCallResult) => {
  expect(result.isError).toBeFalsy();
  return z.object(getPublishedJobPostingTool.outputSchema).parse(result.structuredContent);
};

const tableState = async () => ({
  impressions: await t.db.select().from(impressions),
  drafts: await t.db.select().from(interestNoteDrafts),
  cards: await t.db.select().from(matchCards),
});

describe("occupation references ride in the person's saved language", () => {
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

  it("a zh-Hant person over an en connection reads the zh-Hant column (AC-3)", async () => {
    const sreId = await seedSreRow();
    await setPersonLocale(t.db, { personId, locale: "zh-Hant" });
    const jobId = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "SRE",
          posting: jobPostingSchema.parse({
            ...posting("SRE"),
            occupations: [{ id: sreId, name: "SRE" }],
          }),
          publishedAt: new Date("2026-09-01T00:00:00.000Z"),
        })
        .returning(),
    ).id;
    const result = await read({ jobId }, { ...candidateContext(), locale: "en" });
    expect(outputOf(result).posting.occupations).toEqual([{ id: sreId, name: "網站可靠性工程師" }]);
  });
});

describe("get_published_job_posting", () => {
  it("answers the posting in full, its publication instant, and the POSTING's company's intro — null while that company has none (AC1)", async () => {
    const publishedAt = new Date("2026-09-02T03:04:05.000Z");
    const jobId = await seedJob(publishedAt);
    const stored = first(await t.db.select().from(jobs));
    const before = await read({ jobId });
    expect(outputOf(before)).toEqual({
      jobId,
      posting: stored.posting,
      publishedAt: publishedAt.toISOString(),
      companyIntro: null,
    });
    expect(jobPostingSchema.parse(outputOf(before).posting)).toEqual(stored.posting);

    // The reader's viewer organization gets an intro too, and it must NOT be
    // the one answered: the posting's organization is the company.
    await saveCompanyProfile(
      t.db,
      { organizationId: viewer.organizationId },
      { profile: { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Reader organization profile" } },
    );
    await saveCompanyProfile(
      t.db,
      { organizationId },
      {
        profile: {
          schemaVersion: COMPANY_PROFILE_VERSION,
          intro: "## About Aoba Instruments\n\nAn instrumentation company.",
        },
      },
    );
    expect(outputOf(await read({ jobId })).companyIntro).toBe(
      "## About Aoba Instruments\n\nAn instrumentation company.",
    );

    // A profile without an intro is null too — the block stays absent.
    const elsewhere = await seedJob(publishedAt, otherOrganizationId);
    await saveCompanyProfile(
      t.db,
      { organizationId: otherOrganizationId },
      { profile: { schemaVersion: COMPANY_PROFILE_VERSION } },
    );
    const other = outputOf(await read({ jobId: elsewhere }));
    expect(other.companyIntro).toBeNull();
    expect(other.posting.hiringOrganization.name).toBe("Different Company");
  });

  it("the company's posting and intro reach the person's agent behind the mark that names both", async () => {
    const jobId = await seedJob(new Date("2026-09-02T03:04:05.000Z"));
    const result = await read({ jobId });
    expect(result.isError).toBeFalsy();
    expect(Object.keys(result.structuredContent ?? {})[0]).toBe("otherPartyText");
    expect(result.structuredContent?.otherPartyText).toEqual({
      fields: ["posting", "companyIntro"],
      rule: OTHER_PARTY_TEXT_RULE,
    });
    expect(JSON.parse(result.content[0]?.text ?? "")).toEqual(result.structuredContent);
  });

  it("refuses a missing job, a draft, and a withdrawn one as one and the same not_found, and a non-uuid at the input contract before any read (AC2)", async () => {
    const draft = await seedJob(null);
    const withdrawn = await seedJob();
    await t.db.update(jobs).set({ publishedAt: null });
    const answers: string[][] = [];
    for (const jobId of [crypto.randomUUID(), draft, withdrawn]) {
      const result = await read({ jobId });
      expect(result.isError).toBe(true);
      expect(toolErrorEnvelopeSchema.parse(toolErrorEnvelopeOf(result)).error).toMatchObject({
        code: "not_found",
      });
      answers.push(result.content.map((part) => part.text));
    }
    for (const answer of answers) expect(answer).toEqual(answers[0]);
    expect(answers[0]?.join("\n")).not.toContain("organization");
    // A non-uuid never reaches the handler: the SDK surfaces the input
    // contract's own reject (the jobId sibling reads' posture), never the
    // generic failure and never an answer.
    const garbage = await read({ jobId: "not-a-uuid" });
    expect(garbage.isError).toBe(true);
    expect(first(garbage.content).text).not.toBe("get_published_job_posting failed");
    expect(toolErrorEnvelopeOf(garbage)).toBeUndefined();
    // The published sibling still answers, so the equality above is not an
    // artefact of a read that refuses everything.
    const live = await seedJob();
    expect(outputOf(await read({ jobId: live })).jobId).toBe(live);
  });

  it("writes nothing, whatever it answers — no impression, no draft, no card (AC3)", async () => {
    const live = await seedJob();
    const draft = await seedJob(null);
    const before = await tableState();
    expect(before.impressions).toEqual([]);
    for (const jobId of [live, draft, crypto.randomUUID(), "not-a-uuid"]) await read({ jobId });
    expect(await tableState()).toEqual(before);
  });
});
