import {
  closeDb,
  getDb,
  grantConsent,
  impressions,
  jobs,
  MATCHED_CANDIDATES_SURFACES,
  matchCards,
  organizations,
  orgMemberships,
  persons,
  profileVersions,
  recordInterest,
  saveJobBrief,
  saveJobPeople,
  saveOrgBriefDefaults,
  adoptOrgBriefDefaults,
  upsertJobBriefCriteria,
  upsertJobFitReport,
  withdrawConsent,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { runJobFitScanForJob } from "@matchwire/jobs";
import {
  type CandidateProfile,
  JOB_FIT_REJUDGE_TASK,
  type JobFitDisclosureLevel,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listStaffMatchedDecisions } from "./employer-decisions.server";
import { loadCandidateReview, loadJobFitViewState } from "./job-fit.server";
import type { StaffSession } from "./staff-session.server";

// A report based on full disclosure must show “Preparing” while access is anonymous.
let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

async function seedPair(disclosureLevel: JobFitDisclosureLevel | null) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding SRE",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding SRE",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
  const person = first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Verdict",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Verdict" },
        } as CandidateProfile,
      })
      .returning(),
  );
  if (disclosureLevel === null) return { jobId: job.id, personId: person.id };
  await upsertJobBriefCriteria(
    t.db,
    { organizationId },
    {
      jobId: job.id,
      briefVersion: 1,
      payload: {
        criteria: [{ id: "meet-1", kind: "meet", text: "Can explain design decisions" }],
      },
      inputDigest: "criteria-digest",
      modelId: "test-model",
    },
  );
  await upsertJobFitReport(
    t.db,
    { organizationId },
    {
      jobId: job.id,
      personId: person.id,
      payload: {
        briefVersion: 1,
        profileVersion: null,
        disclosureLevel,
        judgments: [
          {
            criterionId: "meet-1",
            verdict: "supports",
            evidence: { text: "One sentence of evidence." },
          },
        ],
        reading: "positive",
      },
      inputDigest: "fit-digest",
      modelId: "test-model",
    },
  );
  return { jobId: job.id, personId: person.id };
}

const grant = (personId: string, level: "anonymous" | "full") =>
  grantConsent(getDb(), {
    personId,
    actorPersonId: personId,
    granteeOrganizationId: organizationId,
    level,
  });

describe("loadJobFitViewState disclosure at judgment time", () => {
  it("waits for a report only when the job has adopted criteria", async () => {
    const context = { organizationId };
    const pair = await seedPair(null);
    const { jobId } = pair;
    await saveJobBrief(t.db, context, {
      jobId,
      brief: { talkingPoints: "Explain the training budget" },
    });
    expect(await loadJobFitViewState(context, pair)).toEqual({ kind: "no_brief" });
    await saveOrgBriefDefaults(t.db, context, {
      doc: {
        rows: [
          { id: crypto.randomUUID(), category: "meet", text: "Experience with on-call rotations" },
        ],
      },
    });
    await adoptOrgBriefDefaults(t.db, context, { jobId, toVersion: 1 });
    expect(await loadJobFitViewState(context, pair)).toEqual({ kind: "pending" });
    expect(await loadCandidateReview(context, pair)).toMatchObject({ fit: { kind: "pending" } });
  });

  it("keeps full-disclosure reports pending while anonymous, shows them when open and hides them again after withdrawal", async () => {
    const pair = await seedPair("full");
    const context = { organizationId };

    // No grant on file: the fold answers anonymous — the full-stage sentences stay withheld.
    expect(await loadJobFitViewState(context, pair)).toEqual({ kind: "pending" });

    // An anonymous grant is still below the judged stage.
    await grant(pair.personId, "anonymous");
    expect(await loadJobFitViewState(context, pair)).toEqual({ kind: "pending" });

    await grant(pair.personId, "full");
    const ready = await loadJobFitViewState(context, pair);
    expect(ready.kind).toBe("ready");
    if (ready.kind !== "ready") throw new Error("expected ready");
    expect(ready.fit.judgments.map((row) => row.evidence)).toEqual(["One sentence of evidence."]);

    // The withdrawal wins the fold: every surface closes at once (ADR-0200).
    await withdrawConsent(getDb(), {
      personId: pair.personId,
      actorPersonId: pair.personId,
      granteeOrganizationId: organizationId,
    });
    expect(await loadJobFitViewState(context, pair)).toEqual({ kind: "pending" });
    expect(await loadCandidateReview(context, pair)).toEqual({ fit: { kind: "pending" } });
  });

  it("a report judged at anonymous renders at both stages — its materials are what any reader may see", async () => {
    const pair = await seedPair("anonymous");
    const context = { organizationId };

    expect((await loadJobFitViewState(context, pair)).kind).toBe("ready");
    await grant(pair.personId, "full");
    expect((await loadJobFitViewState(context, pair)).kind).toBe("ready");
  });

  it("another organization's fold never opens the report — the pair is invisible there", async () => {
    const pair = await seedPair("anonymous");
    const other = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    await grant(pair.personId, "full");
    // organization B holds no report row for the pair at all: the no-brief face.
    expect(await loadJobFitViewState({ organizationId: other }, pair)).toEqual({
      kind: "no_brief",
    });
  });
});

describe("fit reports for pairs seen only through home or decisions", () => {
  it("shows a decisions-only pair as pending and queues reassessment without reading the room rail", async () => {
    const profile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Candidate", summary: "Seven years in SRE, led infrastructure design." },
      work: [
        { name: "Former Employer Ltd.", position: "SRE", summary: "Led infrastructure design." },
      ],
      // A match card stands only while the person's intentions keep them in matching.
      mobility: "actively_looking",
    } as CandidateProfile;
    const candidate = first(
      await t.db.insert(persons).values({ name: "Hana Candidate", resume: profile }).returning(),
    );
    await t.db
      .insert(profileVersions)
      .values({ personId: candidate.id, version: 1, resume: profile });
    const staff = first(
      await t.db
        .insert(persons)
        .values({
          name: "Taro Recruiter",
          resume: {
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "Taro Recruiter" },
          } as CandidateProfile,
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: staff.id, role: "member" });
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding SRE",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    await saveJobPeople(
      t.db,
      { organizationId },
      { jobId: job.id, actorPersonId: null, people: { owners: [staff.id], interviewers: [] } },
    );
    await saveJobBrief(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        brief: {
          meetCriteria: "Meet candidates who can explain design decisions",
          declineCriteria: null,
        },
      },
    );
    await t.db
      .insert(matchCards)
      .values({ personId: candidate.id, jobId: job.id, organizationId, round: 1, position: 0 });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const pair = { jobId: job.id, personId: candidate.id };

    // The Decisions tab's own read — the only face that draws this pair.
    const page = await listStaffMatchedDecisions(
      { personId: staff.id, organizationId } as StaffSession,
      { offset: 0, limit: 10 },
    );
    expect(page.entries).toHaveLength(1);
    expect((await t.db.select().from(impressions)).map((row) => row.surface)).toEqual([
      MATCHED_CANDIDATES_SURFACES.decisions,
    ]);
    // Until the first judgment, the candidate page shows “Preparing”.
    expect(await loadJobFitViewState({ organizationId }, pair)).toEqual({ kind: "pending" });
    // …and the read itself put the job's re-judge on the queue, so it does not
    // stay that way. Running that payload to a stored report — with injected
    // model seams — is `@matchwire/jobs`' half of the chain
    // (`job-fit-scan.integration.test.ts`, the same read); what a stored
    // report renders as is the describe above.
    const pending = await t.db.execute(
      sql`SELECT j.payload
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    expect(pending.rows.map((row) => row.payload)).toEqual([{ organizationId, jobId: job.id }]);
  });
});

describe("fit reports after interest from a job page", () => {
  it("keeps interest without a card or exposure pending until reassessment and shows the report on the next read", async () => {
    const profile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Search", summary: "Seven years in SRE, led infrastructure design." },
      work: [
        { name: "Former Employer Ltd.", position: "SRE", summary: "Led infrastructure design." },
      ],
    } as CandidateProfile;
    const candidate = first(
      await t.db.insert(persons).values({ name: "Hana Search", resume: profile }).returning(),
    );
    await t.db
      .insert(profileVersions)
      .values({ personId: candidate.id, version: 1, resume: profile });
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Founding SRE",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding SRE",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    await saveJobBrief(
      t.db,
      { organizationId },
      {
        jobId: job.id,
        brief: {
          meetCriteria: "Meet candidates who can explain design decisions",
          declineCriteria: null,
        },
      },
    );
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const pair = { jobId: job.id, personId: candidate.id };

    await recordInterest(t.db, null, {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId: job.id,
    });
    expect(await t.db.select().from(impressions)).toHaveLength(0);
    expect(await loadJobFitViewState({ organizationId }, pair)).toEqual({ kind: "pending" });
    const pending = await t.db.execute(
      sql`SELECT j.payload
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}`,
    );
    expect(pending.rows.map((row) => row.payload)).toEqual([{ organizationId, jobId: job.id }]);

    const result = await runJobFitScanForJob(
      t.db,
      { organizationId, jobId: job.id },
      {
        derive: {
          extract: async () => ({
            criteria: [
              { kind: "meet" as const, text: "Can explain design decisions in their own words" },
            ],
          }),
        },
        judge: {
          extract: async () => ({
            judgments: [
              {
                criterionId: "meet-1",
                verdict: "supports" as const,
                sourceKind: "profile",
                sourceRef: "profile:work[0]",
                text: "Profile cites infrastructure design leadership.",
              },
            ],
          }),
        },
      },
    );
    expect(result).toMatchObject({ pairs: 1, judged: 1 });
    expect(await loadJobFitViewState({ organizationId }, pair)).toMatchObject({ kind: "ready" });
  });
});
