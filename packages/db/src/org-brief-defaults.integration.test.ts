import type {
  CandidateProfile,
  JobBriefCriteriaPayload,
  JobFitReportPayload,
  OrgBriefDefaultsDoc,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { upsertJobBriefCriteria } from "./job-brief-criteria";
import { saveJobBrief } from "./job-briefs";
import { upsertJobFitReport } from "./job-fit-reports";
import {
  countJobBriefsBehindOrgDefaults,
  getOrgBriefDefaults,
  getOrgBriefDefaultsAtVersion,
  OrgBriefDefaultsProhibitedError,
  OrgBriefDefaultsRefusedError,
  saveOrgBriefDefaults,
} from "./org-brief-defaults";
import {
  orgMemberships,
  jobBriefCriteria,
  jobBriefs,
  jobBriefVersions,
  jobFitReports,
  jobs,
  organizationBriefDefaults,
  organizationBriefDefaultVersions,
  organizations,
  persons,
} from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });
const otherContext = () => ({ organizationId: otherOrganizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "other organization" }).returning(),
  ).id;
});

let uuidCounter = 0;
function nextUuid(): string {
  uuidCounter += 1;
  return `00000000-0000-4000-8000-${String(uuidCounter).padStart(12, "0")}`;
}

function docOf(...texts: string[]): OrgBriefDefaultsDoc {
  return {
    rows: texts.map((text) => ({ id: nextUuid(), category: "meet" as const, text })),
  };
}

async function seedJob(owner = organizationId, title = "Founding SRE") {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
}

describe("saveOrgBriefDefaults / getOrgBriefDefaults", () => {
  it("mints v1 on first save with the snapshot in the same transaction, and round-trips", async () => {
    const doc = docOf("Meet self-starters");
    await expect(saveOrgBriefDefaults(t.db, context(), { doc })).resolves.toEqual({ version: 1 });
    await expect(getOrgBriefDefaults(t.db, context())).resolves.toEqual({ doc, version: 1 });
    const snapshots = await t.db
      .select()
      .from(organizationBriefDefaultVersions)
      .where(eq(organizationBriefDefaultVersions.organizationId, organizationId));
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]?.version).toBe(1);
    expect(snapshots[0]?.doc).toEqual(doc);
  });

  it("an identical re-save mints NO version and writes NO snapshot", async () => {
    const doc = docOf("Meet self-starters");
    await saveOrgBriefDefaults(t.db, context(), { doc });
    await expect(saveOrgBriefDefaults(t.db, context(), { doc })).resolves.toEqual({ version: 1 });
    const snapshots = await t.db
      .select()
      .from(organizationBriefDefaultVersions)
      .where(eq(organizationBriefDefaultVersions.organizationId, organizationId));
    expect(snapshots).toHaveLength(1);
  });

  it("a real change bumps the version and APPENDS the snapshot (older versions stay resolvable)", async () => {
    const v1 = docOf("Meet self-starters");
    await saveOrgBriefDefaults(t.db, context(), { doc: v1 });
    const v2 = { rows: [...v1.rows, ...docOf("Decline passive candidates").rows] };
    await expect(saveOrgBriefDefaults(t.db, context(), { doc: v2 })).resolves.toEqual({
      version: 2,
    });
    await expect(getOrgBriefDefaults(t.db, context())).resolves.toEqual({ doc: v2, version: 2 });
    await expect(getOrgBriefDefaultsAtVersion(t.db, context(), 1)).resolves.toEqual(v1);
    await expect(getOrgBriefDefaultsAtVersion(t.db, context(), 2)).resolves.toEqual(v2);
  });

  it("version 0 resolves as the empty document; an unknown positive version throws plainly", async () => {
    await expect(getOrgBriefDefaultsAtVersion(t.db, context(), 0)).resolves.toEqual({ rows: [] });
    await expect(getOrgBriefDefaultsAtVersion(t.db, context(), 3)).rejects.toThrow(/no snapshot/);
  });

  it("reads are organization-scoped: another organization sees null, not this document", async () => {
    await saveOrgBriefDefaults(t.db, context(), { doc: docOf("Meet self-starters") });
    await expect(getOrgBriefDefaults(t.db, otherContext())).resolves.toBeNull();
    await expect(
      countJobBriefsBehindOrgDefaults(t.db, otherContext(), { personId: null }),
    ).resolves.toBe(0);
  });

  it("a prohibited document refuses typed BEFORE the transaction — zero rows in both tables", async () => {
    const rowId = nextUuid();
    const dirty: OrgBriefDefaultsDoc = {
      rows: [{ id: rowId, category: "decline", text: "国籍は問わないが年齢制限あり" }],
    };
    const refusal = await saveOrgBriefDefaults(t.db, context(), { doc: dirty }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(OrgBriefDefaultsProhibitedError);
    expect((refusal as OrgBriefDefaultsProhibitedError).violations).toEqual([
      { rowId, category: "decline", entryId: "nationality-ja", expression: "国籍" },
      { rowId, category: "decline", entryId: "age-restriction-ja", expression: "年齢制限" },
    ]);
    expect(await t.db.select().from(organizationBriefDefaults)).toEqual([]);
    expect(await t.db.select().from(organizationBriefDefaultVersions)).toEqual([]);
  });

  it("expectedVersion: a stale value refuses defaults_moved with zero writes in both tables; the read value saves; omitted stays latest-wins", async () => {
    const v1 = docOf("Meet self-starters");
    await saveOrgBriefDefaults(t.db, context(), { doc: v1 });
    const v2 = { rows: [...v1.rows, ...docOf("Decline passive candidates").rows] };
    // Read v1, but another save moved the row to v2 before this write.
    await saveOrgBriefDefaults(t.db, context(), { doc: v2 });
    const stale = docOf("Row that discards another edit");
    const refusal = await saveOrgBriefDefaults(t.db, context(), {
      doc: stale,
      expectedVersion: 1,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(OrgBriefDefaultsRefusedError);
    expect((refusal as OrgBriefDefaultsRefusedError).reason).toBe("defaults_moved");
    await expect(getOrgBriefDefaults(t.db, context())).resolves.toEqual({ doc: v2, version: 2 });
    const snapshots = await t.db
      .select({ version: organizationBriefDefaultVersions.version })
      .from(organizationBriefDefaultVersions)
      .where(eq(organizationBriefDefaultVersions.organizationId, organizationId));
    expect(snapshots.map((row) => row.version).sort()).toEqual([1, 2]);
    // The version the caller actually read passes, and mints v3.
    const v3 = { rows: [...v2.rows, ...stale.rows] };
    await expect(
      saveOrgBriefDefaults(t.db, context(), { doc: v3, expectedVersion: 2 }),
    ).resolves.toEqual({ version: 3 });
    // Omitted: latest wins.
    await expect(saveOrgBriefDefaults(t.db, context(), { doc: v1 })).resolves.toEqual({
      version: 4,
    });
  });

  it("expectedVersion on a never-saved organization: 0 is the current version, anything else refuses before the first row exists", async () => {
    const doc = docOf("Meet self-starters");
    await expect(
      saveOrgBriefDefaults(t.db, context(), { doc, expectedVersion: 1 }),
    ).rejects.toMatchObject({ name: "OrgBriefDefaultsRefusedError", reason: "defaults_moved" });
    expect(await t.db.select().from(organizationBriefDefaults)).toEqual([]);
    expect(await t.db.select().from(organizationBriefDefaultVersions)).toEqual([]);
    await expect(
      saveOrgBriefDefaults(t.db, context(), { doc, expectedVersion: 0 }),
    ).resolves.toEqual({ version: 1 });
  });

  it("a malformed document (dup ids / unknown category) is a parse refusal with zero writes", async () => {
    const id = nextUuid();
    await expect(
      saveOrgBriefDefaults(t.db, context(), {
        doc: {
          rows: [
            { id, category: "meet", text: "a" },
            { id, category: "decline", text: "b" },
          ],
        },
      }),
    ).rejects.toThrow();
    expect(await t.db.select().from(organizationBriefDefaults)).toEqual([]);
  });
});

describe("saveOrgBriefDefaults under concurrent writers", () => {
  const tablesState = async () => ({
    rows: await t.db.select().from(organizationBriefDefaults),
    versions: await t.db.select().from(organizationBriefDefaultVersions),
  });

  it("an edit is applied to the stored document, mints a version on real change only, and honours expectedVersion before it runs", async () => {
    const first = docOf("Meet self-starters");
    await saveOrgBriefDefaults(t.db, context(), { doc: first });
    const added = docOf("Decline passive candidates").rows;
    await expect(
      saveOrgBriefDefaults(t.db, context(), {
        edit: (current) => ({ rows: [...current.rows, ...added] }),
      }),
    ).resolves.toEqual({ version: 2 });
    await expect(getOrgBriefDefaults(t.db, context())).resolves.toEqual({
      doc: { rows: [...first.rows, ...added] },
      version: 2,
    });
    // Unchanged: the current version, nothing minted.
    await expect(
      saveOrgBriefDefaults(t.db, context(), { edit: (current) => current }),
    ).resolves.toEqual({ version: 2 });
    // A stale stated version refuses before the edit is asked for anything.
    let asked = false;
    await expect(
      saveOrgBriefDefaults(t.db, context(), {
        expectedVersion: 1,
        edit: (current) => {
          asked = true;
          return current;
        },
      }),
    ).rejects.toMatchObject({ name: "OrgBriefDefaultsRefusedError", reason: "defaults_moved" });
    expect(asked).toBe(false);
    expect((await tablesState()).versions.map((row) => row.version).sort()).toEqual([1, 2]);
  });

  it("AC7: an edit producing a prohibited document refuses with the violations and leaves both tables untouched", async () => {
    await saveOrgBriefDefaults(t.db, context(), { doc: docOf("Meet self-starters") });
    const before = await tablesState();
    const bad = { id: nextUuid(), category: "decline" as const, text: "国籍で見送る" };
    const refusal = await saveOrgBriefDefaults(t.db, context(), {
      edit: (current) => ({ rows: [...current.rows, bad] }),
    }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(OrgBriefDefaultsProhibitedError);
    expect((refusal as OrgBriefDefaultsProhibitedError).violations).toEqual([
      expect.objectContaining({ rowId: bad.id, category: "decline" }),
    ]);
    expect(await tablesState()).toEqual(before);

    // The same on an organization that never saved: no first row appears.
    await expect(
      saveOrgBriefDefaults(t.db, otherContext(), { edit: () => ({ rows: [bad] }) }),
    ).rejects.toBeInstanceOf(OrgBriefDefaultsProhibitedError);
    expect(await tablesState()).toEqual(before);
  });

  it("AC6: two first saves stating version 0 — one is stored, the other is defaults_moved, never an untyped error", async () => {
    for (let round = 0; round < 20; round += 1) {
      await t.db.delete(organizationBriefDefaultVersions);
      await t.db.delete(organizationBriefDefaults);
      const docs = [docOf("First document"), docOf("Second document")];
      const outcomes = await Promise.allSettled(
        docs.map((doc) => saveOrgBriefDefaults(t.db, context(), { doc, expectedVersion: 0 })),
      );
      const saved = outcomes.flatMap((outcome, index) =>
        outcome.status === "fulfilled" ? [{ index, value: outcome.value }] : [],
      );
      const refused = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason as unknown] : [],
      );
      expect(saved, `round ${round}`).toHaveLength(1);
      expect(saved[0]?.value, `round ${round}`).toEqual({ version: 1 });
      expect(refused, `round ${round}`).toEqual([
        expect.objectContaining({ name: "OrgBriefDefaultsRefusedError", reason: "defaults_moved" }),
      ]);
      await expect(getOrgBriefDefaults(t.db, context()), `round ${round}`).resolves.toEqual({
        doc: docs[saved[0]?.index ?? -1],
        version: 1,
      });
      expect((await tablesState()).versions, `round ${round}`).toHaveLength(1);
    }
  }, 120_000);

  it("two first saves stating no version — both are stored in turn, the later one on top", async () => {
    for (let round = 0; round < 20; round += 1) {
      await t.db.delete(organizationBriefDefaultVersions);
      await t.db.delete(organizationBriefDefaults);
      const docs = [docOf("First document"), docOf("Second document")];
      const versions = await Promise.all(
        docs.map((doc) => saveOrgBriefDefaults(t.db, context(), { doc })),
      );
      expect(versions.map((result) => result.version).sort(), `round ${round}`).toEqual([1, 2]);
      const later = docs[versions.findIndex((result) => result.version === 2)];
      await expect(getOrgBriefDefaults(t.db, context()), `round ${round}`).resolves.toEqual({
        doc: later,
        version: 2,
      });
    }
  }, 120_000);
});

describe("countJobBriefsBehindOrgDefaults", () => {
  it("counts briefs pinned behind the current version — and only the caller's organization's", async () => {
    await expect(
      countJobBriefsBehindOrgDefaults(t.db, context(), { personId: null }),
    ).resolves.toBe(0);
    const jobA = await seedJob();
    const jobB = await seedJob(organizationId, "Second seat");
    await saveJobBrief(t.db, context(), {
      jobId: jobA.id,
      brief: { meetCriteria: "An honest person" },
    });
    await saveJobBrief(t.db, context(), {
      jobId: jobB.id,
      brief: { meetCriteria: "An honest person" },
    });
    const otherJob = await seedJob(otherOrganizationId);
    await saveJobBrief(t.db, otherContext(), {
      jobId: otherJob.id,
      brief: { meetCriteria: "An honest person" },
    });
    // Briefs born before any defaults pin at 0; minting v1 leaves them behind.
    await saveOrgBriefDefaults(t.db, context(), { doc: docOf("Meet self-starters") });
    await expect(
      countJobBriefsBehindOrgDefaults(t.db, context(), { personId: null }),
    ).resolves.toBe(2);
    await expect(
      countJobBriefsBehindOrgDefaults(t.db, otherContext(), { personId: null }),
    ).resolves.toBe(0);
    // Catching one job up (a simulated adopt) drops the count.
    await t.db.update(jobBriefs).set({ orgDefaultsVersion: 1 }).where(eq(jobBriefs.jobId, jobA.id));
    await expect(
      countJobBriefsBehindOrgDefaults(t.db, context(), { personId: null }),
    ).resolves.toBe(1);
  });
});

describe("zero fan-out (the structural pin)", () => {
  it("an org-defaults save leaves every job-side row byte-identical — brief, snapshots, criteria, fit report", async () => {
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "Can explain design choices", declineCriteria: "Passive attitude" },
    });
    const criteriaPayload: JobBriefCriteriaPayload = {
      criteria: [
        { id: "meet-1", kind: "meet", text: "Can explain design decisions" },
        { id: "decline-1", kind: "decline", text: "Decline passive candidates" },
      ],
    };
    await upsertJobBriefCriteria(t.db, context(), {
      jobId: job.id,
      briefVersion: 1,
      payload: criteriaPayload,
      inputDigest: "digest-v1",
      modelId: "m",
    });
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
    const reportPayload: JobFitReportPayload = {
      briefVersion: 1,
      profileVersion: null,
      disclosureLevel: "full",
      judgments: [
        {
          criterionId: "meet-1",
          verdict: "supports",
          evidence: { text: "One sentence of evidence." },
        },
        { criterionId: "decline-1", verdict: "unknown", evidence: null },
      ],
      reading: "positive",
    };
    await upsertJobFitReport(t.db, context(), {
      jobId: job.id,
      personId: person.id,
      payload: reportPayload,
      inputDigest: "digest-1",
      modelId: "m",
    });

    const snapshot = async () => ({
      briefs: await t.db.select().from(jobBriefs).orderBy(jobBriefs.id),
      briefVersions: await t.db.select().from(jobBriefVersions).orderBy(jobBriefVersions.id),
      criteria: await t.db.select().from(jobBriefCriteria).orderBy(jobBriefCriteria.id),
      fitReports: await t.db.select().from(jobFitReports).orderBy(jobFitReports.id),
    });
    const before = await snapshot();
    expect(before.briefs).toHaveLength(1);
    expect(before.briefVersions).toHaveLength(1);
    expect(before.criteria).toHaveLength(1);
    expect(before.fitReports).toHaveLength(1);

    await saveOrgBriefDefaults(t.db, context(), { doc: docOf("Meet self-starters") });
    await saveOrgBriefDefaults(t.db, context(), {
      doc: docOf("Meet self-starters", "Decline passive candidates"),
    });

    expect(await snapshot()).toEqual(before);
  });
});

describe("assignee-only jobs and the behind-defaults forecast (ADR-0149)", () => {
  it("a confidential job's brief never inflates a non-assignee saver's forecast; the assignee counts it", async () => {
    const owner = first(
      await t.db
        .insert(persons)
        .values({
          name: "Private Assignee",
          resume: { schemaVersion: "1.0.0" } as CandidateProfile,
        })
        .returning(),
    );
    const stranger = first(
      await t.db
        .insert(persons)
        .values({
          name: "General Outsider",
          resume: { schemaVersion: "1.0.0" } as CandidateProfile,
        })
        .returning(),
    );
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: owner.id, role: "member" as const },
      { organizationId, personId: stranger.id, role: "member" as const },
    ]);
    const job = await seedJob();
    await saveJobBrief(t.db, context(), {
      jobId: job.id,
      brief: { meetCriteria: "Has meeting criteria" },
    });
    await saveJobPeople(t.db, context(), {
      jobId: job.id,
      actorPersonId: owner.id,
      people: { owners: [owner.id], interviewers: [] },
    });
    await setJobAssigneeOnly(t.db, context(), {
      jobId: job.id,
      assigneeOnly: true,
      actorPersonId: owner.id,
    });
    // A NEW defaults version puts the (confidential) brief behind it.
    await saveOrgBriefDefaults(t.db, context(), {
      doc: { rows: [{ id: crypto.randomUUID(), category: "meet", text: "New principle" }] },
    });

    expect(await countJobBriefsBehindOrgDefaults(t.db, context(), { personId: stranger.id })).toBe(
      0,
    );
    expect(await countJobBriefsBehindOrgDefaults(t.db, context(), { personId: owner.id })).toBe(1);
  });
});
