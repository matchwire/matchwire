import {
  canDisclose,
  MATCHED_CANDIDATES_SURFACES,
  type MatchedCandidatesSurface,
  FIT_EXPOSURE_WINDOW_DAYS,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  resolveConsentState,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import fc from "fast-check";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ConsentRefusedError,
  getConsentOverviewForPerson,
  grantConsent,
  readIdentityRecordForPair,
  readIdentityRecordsForPairs,
  recordIdentityAutoOpen,
  recordSharingEndConsentClosure,
  toConsentEvent,
  withdrawConsent,
} from "./consent";
import { recordImpressions } from "./impressions";
import { listJobInterests, recordInterest } from "./interests";
import { registerMatchDeclineCore } from "./match-declines";
import { compareJobIdsForRejudge } from "./queue";
import {
  consentRecords,
  disclosureEvents,
  interests,
  jobs,
  organizations,
  orgMemberships,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { withTransaction } from "./transaction";

/**
 * Real-database coverage of the consent choke points per ADR-0056.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Consent Person" } };

async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ConsentRefusedError);
  expect((error as ConsentRefusedError).reason).toBe(reason);
}

let t: TestDb;
let ownerOrganizationId: string;
let granteeOrganizationId: string;
let thirdOrganizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  ownerOrganizationId = first(
    await t.db.insert(organizations).values({ name: "owner organization" }).returning(),
  ).id;
  granteeOrganizationId = first(
    await t.db.insert(organizations).values({ name: "grantee organization" }).returning(),
  ).id;
  thirdOrganizationId = first(
    await t.db.insert(organizations).values({ name: "another grantee" }).returning(),
  ).id;
});

async function seedPerson(overrides: { name?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Consent Person",
        resume,
      })
      .returning(),
  );
}

async function consentRows() {
  return await t.db.select().from(consentRecords);
}

describe("grantConsent appends the exact row shape", () => {
  it("provenance provided, server occurred_at, kind granted, level — and the fold finds the active grant", async () => {
    const person = await seedPerson();
    const before = Date.now();
    const result = await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "anonymous",
    });
    const after = Date.now();

    const rows = await consentRows();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: result.id,
      provenance: "provided",
      personToken: person.subjectToken,
      granteeOrganizationId,
      kind: "granted",
      level: "anonymous",
    });
    // occurred_at is server-fixed (the client never supplies time).
    expect(rows[0]?.occurredAt.getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(rows[0]?.occurredAt.getTime()).toBeLessThanOrEqual(after + 1000);
    expect(result).toMatchObject({ kind: "granted", level: "anonymous" });

    const state = resolveConsentState(rows.map(toConsentEvent));
    expect(state.get(granteeOrganizationId)).toMatchObject({
      level: "anonymous",
      consentRef: result.id,
    });
  });
});

describe("withdrawConsent flips the fold back to deny", () => {
  it("after grant → withdraw, the fold holds no active grant and canDisclose denies anonymous again", async () => {
    const person = await seedPerson();
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "full",
    });
    const withdrawal = await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
    });
    expect(withdrawal).toMatchObject({ kind: "withdrawn", level: null });

    const rows = await consentRows();
    expect(rows.map((row) => row.kind).sort()).toEqual(["granted", "withdrawn"]);
    const state = resolveConsentState(rows.map(toConsentEvent));
    expect(state.get(granteeOrganizationId)).toBeUndefined();
    expect(
      canDisclose(
        {
          ownerOrganizationId: ownerOrganizationId,
          viewerOrganizationId: granteeOrganizationId,
          level: "anonymous",
        },
        state,
      ).allowed,
    ).toBe(false);
  });

  it("withdraw → re-grant at a different level → new level active; append count equals call count (redundant withdraws append too)", async () => {
    const person = await seedPerson();
    const input = { personId: person.id, actorPersonId: person.id, granteeOrganizationId };
    await grantConsent(t.db, { ...input, level: "anonymous" });
    await withdrawConsent(t.db, input);
    await withdrawConsent(t.db, input); // Redundant — still appends.
    await grantConsent(t.db, { ...input, level: "full" });

    const rows = await consentRows();
    expect(rows).toHaveLength(4);

    const overview = await getConsentOverviewForPerson(t.db, person.id);
    expect(overview?.grantees).toEqual([
      expect.objectContaining({ organizationId: granteeOrganizationId, activeLevel: "full" }),
    ]);
  });
});

describe("typed refusals write nothing (no existence oracle)", () => {
  it("person refusals: nonexistent id / garbage string → identical person_not_found, zero rows", async () => {
    const attempts = [
      crypto.randomUUID(), // Nonexistent.
      "not-a-uuid", // Garbage — same refusal, never a cast error.
    ];
    for (const personId of attempts) {
      await expectRefusal(
        grantConsent(t.db, {
          personId,
          actorPersonId: personId,
          granteeOrganizationId,
          level: "anonymous",
        }),
        "person_not_found",
      );
      await expectRefusal(
        withdrawConsent(t.db, {
          personId,
          actorPersonId: personId,
          granteeOrganizationId,
        }),
        "person_not_found",
      );
    }
    expect(await consentRows()).toHaveLength(0);
  });

  it("missing or invalid grantees return grantee_not_found without writes or a special home organization", async () => {
    const person = await seedPerson();
    for (const grantee of [crypto.randomUUID(), "garbage"]) {
      await expectRefusal(
        grantConsent(t.db, {
          personId: person.id,
          actorPersonId: person.id,
          granteeOrganizationId: grantee,
          level: "full",
        }),
        "grantee_not_found",
      );
      await expectRefusal(
        withdrawConsent(t.db, {
          personId: person.id,
          actorPersonId: person.id,
          granteeOrganizationId: grantee,
        }),
        "grantee_not_found",
      );
    }
    // Every existing organization is a legitimate grantee: the subject is a
    // candidate, who belongs to none (ADR-0070).
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: ownerOrganizationId,
      level: "anonymous",
    });
    expect(await consentRows()).toHaveLength(1);
  });

  it("actor = subject guard: a mismatched actor → not_self on both verbs, zero rows (ADR-0093)", async () => {
    const person = await seedPerson();
    const other = await seedPerson({ name: "Someone Else" });
    await expectRefusal(
      grantConsent(t.db, {
        personId: person.id,
        actorPersonId: other.id,
        granteeOrganizationId,
        level: "full",
      }),
      "not_self",
    );
    await expectRefusal(
      withdrawConsent(t.db, {
        personId: person.id,
        actorPersonId: other.id,
        granteeOrganizationId,
      }),
      "not_self",
    );
    expect(await consentRows()).toHaveLength(0);
  });

  it("not_self is a pure pre-DB comparison: garbage / nonexistent ids on a mismatch never become person_not_found", async () => {
    const actor = await seedPerson();
    // Every mismatch refuses identically, whatever the subject id's status —
    // the comparison runs before any resolution, so no existence oracle opens.
    for (const personId of [crypto.randomUUID(), "not-a-uuid"]) {
      await expectRefusal(
        grantConsent(t.db, {
          personId,
          actorPersonId: actor.id,
          granteeOrganizationId,
          level: "anonymous",
        }),
        "not_self",
      );
      await expectRefusal(
        withdrawConsent(t.db, {
          personId,
          actorPersonId: actor.id,
          granteeOrganizationId,
        }),
        "not_self",
      );
    }
    // Both ids garbage (and unequal): still not_self, not a cast error.
    await expectRefusal(
      withdrawConsent(t.db, {
        personId: "garbage-a",
        actorPersonId: "garbage-b",
        granteeOrganizationId,
      }),
      "not_self",
    );
    expect(await consentRows()).toHaveLength(0);
  });
});

describe("getConsentOverviewForPerson", () => {
  it("folds activeLevel per grantee (none when withdrawn) and lists newest-first history with organization names", async () => {
    const person = await seedPerson();
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "anonymous",
    });
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: thirdOrganizationId,
      level: "full",
    });
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
    });

    const overview = await getConsentOverviewForPerson(t.db, person.id);
    expect(overview).not.toBeNull();
    // Name-sorted; the withdrawn grantee renders the explicit "none".
    expect(overview?.grantees).toEqual([
      expect.objectContaining({
        organizationId: thirdOrganizationId,
        organizationName: "another grantee",
        activeLevel: "full",
      }),
      expect.objectContaining({
        organizationId: granteeOrganizationId,
        organizationName: "grantee organization",
        activeLevel: "none",
      }),
    ]);
    expect(overview?.grantees[1]?.consentRef).toBeUndefined();
    expect(overview?.grantees[0]?.consentRef).toBeDefined();
    expect(
      overview?.history.map((entry) => [entry.organizationName, entry.kind, entry.level]),
    ).toEqual([
      ["grantee organization", "withdrawn", null],
      ["another grantee", "granted", "full"],
      ["grantee organization", "granted", "anonymous"],
    ]);
  });

  it("nonexistent / garbage personId → the same null (no oracle); own read leaves no disclosure trace", async () => {
    expect(await getConsentOverviewForPerson(t.db, crypto.randomUUID())).toBeNull();
    expect(await getConsentOverviewForPerson(t.db, "garbage")).toBeNull();

    const person = await seedPerson();
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "full",
    });
    await getConsentOverviewForPerson(t.db, person.id);
    // Same-organization read: no disclosure_events row (ADR-0067 — only cross-organization
    // boundary crossings are recorded).
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });
});

describe("end-to-end posture through a disclosure consumer", () => {
  it("listJobInterests renders the consent fold's answer — anonymous by default, identified only under a full grant, anonymous again after withdrawal (ADR-0200)", async () => {
    // The read renders the fold and writes nothing: the grant row is the
    // demonstrable record, and a list render is a projection, not a
    // boundary-crossing event — no disclosure event on any leg.
    const person = await seedPerson({ name: "Cross Org Person" });
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: granteeOrganizationId,
          title: "Founding Engineer",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Founding Engineer",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    await t.db.insert(interests).values({
      organizationId: granteeOrganizationId,
      provenance: "provided",
      occurredAt: new Date(Date.UTC(2026, 6, 1)),
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      personToken: person.subjectToken,
      jobId: job.id,
      kind: "saved",
    });
    const viewer = { organizationId: granteeOrganizationId };

    const before = await listJobInterests(t.db, viewer, { side: "staff", personId: null }, job.id);
    expect(before).toHaveLength(1);
    expect(before[0]?.person?.kind).toBe("anonymous");

    // An anonymous grant is not full: the identified arm stays closed.
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "anonymous",
    });
    const during = await listJobInterests(t.db, viewer, { side: "staff", personId: null }, job.id);
    expect(during).toHaveLength(1);
    expect(during[0]?.person?.kind).toBe("anonymous");

    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "full",
    });
    const opened = await listJobInterests(t.db, viewer, { side: "staff", personId: null }, job.id);
    expect(opened[0]?.person).toEqual({
      kind: "identified",
      personId: person.id,
      name: "Cross Org Person",
    });

    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
    });
    const after = await listJobInterests(t.db, viewer, { side: "staff", personId: null }, job.id);
    expect(after).toHaveLength(1);
    expect(after[0]?.person?.kind).toBe("anonymous");
    // The read never crossed a boundary: no disclosure event on any leg.
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });
});

describe("disclosure level changes enqueue fit reassessment", () => {
  beforeEach(async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function pendingRejudgeRows(): Promise<{ organizationId: string; jobId: string }[]> {
    const result = await t.db.execute(
      sql`SELECT j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.key`,
    );
    return (
      result.rows as { payload: { organizationId: string; jobId: string }; key: string }[]
    ).map((row) => {
      expect(row.key).toBe(jobFitRejudgeJobKey(row.payload.jobId));
      return row.payload;
    });
  }

  async function seedJobAt(owner: string, title: string): Promise<string> {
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
    ).id;
  }

  /** The person shown on a matched-candidates surface for `jobId` at the grantee, `ageMs` ago. */
  async function seedExposure(
    personToken: string,
    jobId: string,
    ageMs: number,
    surface: MatchedCandidatesSurface = MATCHED_CANDIDATES_SURFACES.room,
  ): Promise<void> {
    const viewer = await seedPerson({ name: "Viewer" });
    await recordImpressions(t.db, { organizationId: granteeOrganizationId }, [
      {
        viewerToken: viewer.subjectToken,
        itemKind: "person",
        itemRef: personToken,
        surface,
        rank: 0,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(Date.now() - ageMs),
        context: { jobId },
      },
    ]);
  }

  it("grantConsent enqueues one rejudge per job of the pair's active candidacies and recent exposures at the grantee — and nothing for another organization's jobs", async () => {
    const person = await seedPerson();
    const candidacyJob = await seedJobAt(granteeOrganizationId, "Job with position");
    const exposedJob = await seedJobAt(granteeOrganizationId, "Job with exposure");
    const staleExposedJob = await seedJobAt(granteeOrganizationId, "Exposure outside window");
    const foreignJob = await seedJobAt(thirdOrganizationId, "Another organization job");
    await openCandidacyForTest(t.db, { personId: person.id, jobId: candidacyJob });
    await openCandidacyForTest(t.db, { personId: person.id, jobId: foreignJob });
    await seedExposure(person.subjectToken, exposedJob, 60_000);
    const staleExposureAgeMs = (FIT_EXPOSURE_WINDOW_DAYS + 1) * 24 * 60 * 60 * 1000;
    await seedExposure(person.subjectToken, staleExposedJob, staleExposureAgeMs);
    // The seeds above enqueue their own rejudges — clear so only the grant's remain.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "full",
    });

    expect(await pendingRejudgeRows()).toEqual(
      [
        { organizationId: granteeOrganizationId, jobId: candidacyJob },
        { organizationId: granteeOrganizationId, jobId: exposedJob },
      ].sort((a, b) => a.jobId.localeCompare(b.jobId)),
    );
  });

  it("a pair seen ONLY on the home / Decisions tab or through the representative AI is re-judged too, and several jobs' keys are taken in ascending job-id order", async () => {
    const person = await seedPerson();
    const seeded = await Promise.all(
      ["Job One", "Job Two", "Job Three", "Job Four"].map((title) =>
        seedJobAt(granteeOrganizationId, title),
      ),
    );
    // Seeded in DESCENDING id order with the LARGEST id also the OLDEST
    // exposure, alternating the two surfaces: a writer that enqueues in
    // read order takes the keys backwards whether the read comes back in heap
    // order or in the index's `occurred_at` order.
    const descending = [...seeded].sort().reverse();
    for (const [index, jobId] of descending.entries()) {
      const exposureAgeMs = 60_000 + (descending.length - index) * 1_000;
      const alternatingSurface =
        index % 2 === 0 ? MATCHED_CANDIDATES_SURFACES.decisions : MATCHED_CANDIDATES_SURFACES.mcp;
      await seedExposure(person.subjectToken, jobId, exposureAgeMs, alternatingSurface);
    }
    // A person row under a surface outside the set joins nothing.
    const outsideJob = await seedJobAt(granteeOrganizationId, "Outside the set");
    const viewer = await seedPerson({ name: "Viewer" });
    await recordImpressions(t.db, { organizationId: granteeOrganizationId }, [
      {
        viewerToken: viewer.subjectToken,
        itemKind: "person",
        itemRef: person.subjectToken,
        surface: "decisions:match-round",
        rank: 0,
        setHash: "hash",
        rankerVersion: "test",
        provenance: "observed",
        occurredAt: new Date(Date.now() - 60_000),
        context: { jobId: outsideJob },
      },
    ]);
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "full",
    });

    const enqueued = await t.db.execute(
      sql`SELECT j.payload ->> 'jobId' AS job_id
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    expect(enqueued.rows.map((row) => row.job_id)).toEqual([...seeded].sort());
  });

  it("a pair the person's own interest stands on — no candidacy, no exposure — is re-judged too, and the jobs' keys are taken in ascending job-id order; a withdrawn interest, a proposal and a live pass are not", async () => {
    const person = await seedPerson();
    const staff = await seedPerson({ name: "Taro Recruiter" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: granteeOrganizationId, personId: staff.id, role: "member" });
    const seeded = await Promise.all(
      ["Interest One", "Interest Two", "Interest Three"].map((title) =>
        seedJobAt(granteeOrganizationId, title),
      ),
    );
    const withdrawnJob = await seedJobAt(granteeOrganizationId, "Withdrawn job");
    const offeredJob = await seedJobAt(granteeOrganizationId, "Already proposed job");
    const passedJob = await seedJobAt(granteeOrganizationId, "Declined job");
    const unpublishedJob = await seedJobAt(granteeOrganizationId, "Later unpublished job");
    const foreignJob = await seedJobAt(thirdOrganizationId, "Another organization job");
    const say = (jobId: string, kind: "interested" | "withdrawn", at: Date) =>
      recordInterest(t.db, null, {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind,
        personToken: person.subjectToken,
        jobId,
        occurredAt: at,
      });
    const t0 = new Date(Date.now() - 60_000);
    for (const jobId of [...seeded].sort().reverse()) await say(jobId, "interested", t0);
    await say(withdrawnJob, "interested", t0);
    await say(withdrawnJob, "withdrawn", new Date(t0.getTime() + 1_000));
    await say(offeredJob, "interested", t0);
    await recordInterest(
      t.db,
      { organizationId: granteeOrganizationId },
      {
        actorToken: staff.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: offeredJob,
        occurredAt: new Date(t0.getTime() + 1_000),
      },
    );
    await say(passedJob, "interested", t0);
    await withTransaction(t.db, (tx) =>
      registerMatchDeclineCore(
        tx,
        { organizationId: granteeOrganizationId },
        {
          personId: person.id,
          seat: { kind: "job", jobId: passedJob },
          kind: "match_passed",
          decidedBy: staff.id,
        },
      ),
    );
    await say(foreignJob, "interested", t0);
    await say(unpublishedJob, "interested", t0);
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, unpublishedJob));
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "full",
    });

    const enqueued = await t.db.execute(
      sql`SELECT j.payload ->> 'jobId' AS job_id
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    expect(enqueued.rows.map((row) => row.job_id)).toEqual([...seeded].sort());
  });

  it("withdrawConsent enqueues the same universe; grant then withdraw fold onto one row per job (jobKey)", async () => {
    const person = await seedPerson();
    const candidacyJob = await seedJobAt(granteeOrganizationId, "Job with position");
    await openCandidacyForTest(t.db, { personId: person.id, jobId: candidacyJob });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "full",
    });
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
    });
    expect(await pendingRejudgeRows()).toEqual([
      { organizationId: granteeOrganizationId, jobId: candidacyJob },
    ]);

    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
    });
    expect(await pendingRejudgeRows()).toEqual([
      { organizationId: granteeOrganizationId, jobId: candidacyJob },
    ]);
  });

  it("a pair with no job in the scan universe enqueues nothing", async () => {
    const person = await seedPerson();
    await grantConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
      level: "anonymous",
    });
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId,
    });
    expect(await pendingRejudgeRows()).toEqual([]);
  });

  it("the milestone seam's grant (recordIdentityAutoOpen) and the sharing-end closure's withdrawal enqueue too", async () => {
    const person = await seedPerson();
    const candidacyJob = await seedJobAt(granteeOrganizationId, "Job with position");
    await openCandidacyForTest(t.db, { personId: person.id, jobId: candidacyJob });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const opened = await withTransaction(t.db, (tx) =>
      recordIdentityAutoOpen(tx, {
        personId: person.id,
        granteeOrganizationId,
        reachedMilestone: "match",
        trigger: "mutual_interest",
      }),
    );
    expect(opened).toEqual({ granted: true });
    expect(await pendingRejudgeRows()).toEqual([
      { organizationId: granteeOrganizationId, jobId: candidacyJob },
    ]);

    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const closed = await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId,
        occurredAt: new Date(),
      }),
    );
    expect(closed).toEqual({ withdrawn: true });
    expect(await pendingRejudgeRows()).toEqual([
      { organizationId: granteeOrganizationId, jobId: candidacyJob },
    ]);

    // A closure that appends nothing (already withdrawn) enqueues nothing.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const again = await withTransaction(t.db, (tx) =>
      recordSharingEndConsentClosure(tx, {
        personToken: person.subjectToken,
        granteeOrganizationId,
        occurredAt: new Date(),
      }),
    );
    expect(again).toEqual({ withdrawn: false });
    expect(await pendingRejudgeRows()).toEqual([]);
  });

  it("the seam's grant takes the caller's own jobs (rejudgeAlongsideJobIds) together with the pair's universe, once each, in ascending job-id order — and nothing when the arm does not write", async () => {
    const person = await seedPerson();
    // The universe holds the LARGER id and the caller names the smaller one:
    // a writer that takes its universe first and the named jobs afterwards
    // takes them backwards every run, not half of them. The repeat is an
    // input the seam must tolerate, not something this read can tell apart:
    // a keyed add_job's second take is a DO UPDATE on the same row, so the
    // row set stays exactly two either way.
    const [outsideJob, candidacyJob] = [
      await seedJobAt(granteeOrganizationId, "Job One"),
      await seedJobAt(granteeOrganizationId, "Job Two"),
    ].sort(compareJobIdsForRejudge) as [string, string];
    await openCandidacyForTest(t.db, { personId: person.id, jobId: candidacyJob });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const alongside = [candidacyJob, outsideJob, outsideJob];

    const opened = await withTransaction(t.db, (tx) =>
      recordIdentityAutoOpen(tx, {
        personId: person.id,
        granteeOrganizationId,
        reachedMilestone: "match",
        trigger: "mutual_interest",
        rejudgeAlongsideJobIds: alongside,
      }),
    );
    expect(opened).toEqual({ granted: true });
    const enqueued = await t.db.execute(
      sql`SELECT j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    expect(enqueued.rows.map((row) => row.key)).toEqual(
      [candidacyJob, outsideJob]
        .sort(compareJobIdsForRejudge)
        .map((jobId) => jobFitRejudgeJobKey(jobId)),
    );

    // The stream now holds the grant: the arm writes nothing and takes no
    // key, whatever the caller names.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const again = await withTransaction(t.db, (tx) =>
      recordIdentityAutoOpen(tx, {
        personId: person.id,
        granteeOrganizationId,
        reachedMilestone: "match",
        trigger: "mutual_interest",
        rejudgeAlongsideJobIds: alongside,
      }),
    );
    expect(again).toEqual({ granted: false });
    expect(await pendingRejudgeRows()).toEqual([]);
  });
});

describe("readIdentityRecordsForPairs — the match cards' one read agrees with the one-company read", () => {
  it("per company: full / withdrawn / none, a non-UUID id none, an empty set an empty map; any subset agrees with readIdentityRecordForPair", async () => {
    const person = await seedPerson();
    const own = { personId: person.id, actorPersonId: person.id };
    // grantee: the fold opens the name now.
    await grantConsent(t.db, { ...own, granteeOrganizationId, level: "full" });
    // third: opened, then closed by the person's own hand.
    await grantConsent(t.db, { ...own, granteeOrganizationId: thirdOrganizationId, level: "full" });
    await withdrawConsent(t.db, { ...own, granteeOrganizationId: thirdOrganizationId });
    // owner organization: nothing recorded. Plus one garbage id.
    const garbage = "not-an-organization";

    const records = await readIdentityRecordsForPairs(t.db, {
      personId: person.id,
      organizationIds: [granteeOrganizationId, thirdOrganizationId, ownerOrganizationId, garbage],
    });
    expect([...records]).toEqual([
      [granteeOrganizationId, "full"],
      [thirdOrganizationId, "withdrawn"],
      [ownerOrganizationId, "none"],
      [garbage, "none"],
    ]);
    expect(
      await readIdentityRecordsForPairs(t.db, { personId: person.id, organizationIds: [] }),
    ).toEqual(new Map());

    const ids = [granteeOrganizationId, thirdOrganizationId, ownerOrganizationId, garbage];
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...ids), { minLength: 0, maxLength: 8 }),
        async (subset) => {
          const plural = await readIdentityRecordsForPairs(t.db, {
            personId: person.id,
            organizationIds: subset,
          });
          expect([...plural.keys()].sort()).toEqual([...new Set(subset)].sort());
          for (const id of new Set(subset)) {
            expect(plural.get(id)).toBe(
              await readIdentityRecordForPair(t.db, { personId: person.id, organizationId: id }),
            );
          }
        },
      ),
      { numRuns: 24 },
    );
  });

  it("a vanished or garbage person reads none for every company, with no existence oracle", async () => {
    const records = await readIdentityRecordsForPairs(t.db, {
      personId: "00000000-0000-4000-8000-00000000dead",
      organizationIds: [granteeOrganizationId, ownerOrganizationId],
    });
    expect([...records.values()]).toEqual(["none", "none"]);
    expect([
      ...(
        await readIdentityRecordsForPairs(t.db, {
          personId: "garbage",
          organizationIds: [ownerOrganizationId],
        })
      ).values(),
    ]).toEqual(["none"]);
  });
});
