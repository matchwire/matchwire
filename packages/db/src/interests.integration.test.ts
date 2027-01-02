import type { AnyDb } from "./transaction";
import { randomUUID } from "node:crypto";
import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type InterestKind,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  type NotificationChannel,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  POST_MESSAGE_INPUT_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import type { PairMilestone } from "@matchwire/edition";
import { asc, eq, sql } from "drizzle-orm";
import {
  onTestFinished,
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { ZodError } from "zod";

import { answerAgreement, recordAgreement } from "./agreements";
import { ProfileVersionConflictError } from "./candidate-profile";
import { addCandidateRefusal, revokeCandidateRefusal } from "./candidate-refusals";
import { resolveCandidateIdentities } from "./candidate-visibility";
import { grantConsent, lockConsentPair, withdrawConsent } from "./consent";
import { endSelection } from "./candidacies";
import { setDisclosurePolicy } from "./disclosure-policy";
import { deletePerson } from "./delete-person";
import { findOpenThreadForPair, postMessage } from "./messaging";
import type { JobPostingViewer } from "./job-visibility";
import { removeOrgMember } from "./org";
import {
  answerProposal,
  passMatchCard,
  hasInterestPairFormation,
  IntentOpenToWorkConflictError,
  InterestRefusedError,
  listFormedInterestPairJobsByPersonId,
  listInterestLensForPerson,
  listJobInterests,
  listPairOriginsForJob,
  listPairOriginsForPerson,
  listPersonInterests,
  listProposalLedgerForPersons,
  loadProposalOptions,
  loadProposalTermsOption,
  proposeJobs,
  proposeJobsAfterCommit,
  proposeJobsInTx,
  publishInterestNotifications,
  recordInterest,
  saveIntent,
} from "./interests";
import {
  agreements,
  availabilitySignals,
  candidacies,
  candidatePrivateConditions,
  consentRecords,
  contactShareRecords,
  jobConditions,
  disclosureEvents,
  candidateRefusals,
  impressions,
  interests,
  jobs,
  jobStaffAssignments,
  matchOutcomes,
  messages,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
  profileVersions,
  requisitions,
  threadParticipants,
  threads,
  threadTopics,
} from "./schema";
import { lockInterestPair } from "./pair-lock";
import { canRenewInterest, listWithdrawnSelections } from "./renewed-interest";
import { sweepEndedSharing } from "./sharing-end";
import {
  createTestDb,
  dissolveMutualForTest,
  recordSelectionCommits,
  first,
  queueBehindPairLock,
  reachMutualForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
} from "./testing/harness";
import { behindUncommitted } from "./testing/lock-race";
import {
  recordPairMilestones,
  registerPairMilestoneHooks,
  restoreCommunityEdition,
} from "./testing/pair-milestones";

/**
 * The EE module's capacity-edge task, spelled here because the core queue
 * registry does not carry it: the community edition enqueues nothing under
 * this name, and these suites pin that zero straight off the queue.
 */
const CAPACITY_EDGE_TASK = "notifications:capacity_edge";

/** Real-database tests for the intent/interest choke points, as required by ADR-0056. */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

/** Assert a choke-point call refuses with the typed reason. */
async function expectRefusal(promise: Promise<unknown>, reason: string): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(InterestRefusedError);
  expect((error as InterestRefusedError).reason).toBe(reason);
}

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedPerson(overrides: { name?: string; resume?: CandidateProfile } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: overrides.resume ?? resume,
      })
      .returning(),
  );
}

async function seedJob(overrides: { organizationId?: string; publishedAt?: Date | null } = {}) {
  const owner = overrides.organizationId ?? organizationId;
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: overrides.publishedAt === undefined ? new Date() : overrides.publishedAt,
      })
      .returning(),
  );
}

const at = (minutes: number) => new Date(Date.UTC(2026, 6, 1, 0, minutes));

const seedPairExposure = (input: { personToken: string; jobId: string | null }) =>
  seedEngineExposure(t.db, context(), input);

describe("recordInterest append + refusals", () => {
  it("appends an interests row with provenance provided", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    const employer = await seedPerson({ name: "Hiring Member" });

    const { interest } = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "saved",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    expect(interest.provenance).toBe("provided");
    expect(interest.kind).toBe("saved");
  });

  it("a candidate answers ANY employer's published posting; the row is stamped with the POSTING's organization", async () => {
    const person = await seedPerson();
    const otherJob = await seedJob({ organizationId: otherOrganizationId });

    const { interest } = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      personToken: person.subjectToken,
      jobId: otherJob.id,
      direction: "person_to_job",
      kind: "interested",
    });

    // The candidate belongs to no organization, so the reader's context does
    // not decide where the row lands — the posting's owner does.
    expect(interest.organizationId).toBe(otherOrganizationId);
    expect(interest.organizationId).not.toBe(organizationId);

    // ...and the person's own list carries it, whatever seat asks.
    const entries = await listPersonInterests(t.db, person.id);
    expect(entries.map((entry) => entry.jobId)).toContain(otherJob.id);
  });

  it("an EMPLOYER still cannot act on another organization's posting — indistinguishable job_not_found", async () => {
    const person = await seedPerson();
    const otherJob = await seedJob({ organizationId: otherOrganizationId });

    await expectRefusal(
      recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        personToken: person.subjectToken,
        jobId: otherJob.id,
        direction: "job_to_person",
        kind: "offered",
      }),
      "job_not_found",
    );
    expect(await t.db.select().from(interests)).toHaveLength(0);
  });

  it("an unpublished posting stays refused whatever employer owns it", async () => {
    const person = await seedPerson();
    const otherDraft = await seedJob({ organizationId: otherOrganizationId, publishedAt: null });

    await expectRefusal(
      recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        personToken: person.subjectToken,
        jobId: otherDraft.id,
        direction: "person_to_job",
        kind: "interested",
      }),
      "job_not_published",
    );
  });

  it("refuses typed, writing nothing: unknown person / unpublished job / rationale / direction", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    const draft = await seedJob({ publishedAt: null });
    const base = {
      actorToken: person.subjectToken,
      personToken: person.subjectToken,
      jobId: job.id,
    };

    await expectRefusal(
      recordInterest(t.db, context(), {
        ...base,
        direction: "person_to_job",
        kind: "interested",
        personToken: crypto.randomUUID(),
      }),
      "person_not_found",
    );
    await expectRefusal(
      recordInterest(t.db, context(), {
        ...base,
        direction: "person_to_job",
        kind: "interested",
        jobId: draft.id,
      }),
      "job_not_published",
    );
    await expectRefusal(
      recordInterest(t.db, context(), {
        ...base,
        direction: "person_to_job",
        kind: "interested",
        rationale: "not a negative",
      }),
      "rationale_not_allowed",
    );
    await expectRefusal(
      recordInterest(t.db, context(), {
        ...base,
        direction: "job_to_person",
        kind: "withdrawn",
      }),
      "kind_direction_mismatch",
    );

    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("allows notes only on candidate interest, rejects other verbs with note_not_allowed without writes and rejects 2001 characters", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const base = { personToken: person.subjectToken, jobId: job.id };
    const note = "My SRE experience could help renew your infrastructure.";

    for (const verb of [
      { actorToken: person.subjectToken, direction: "person_to_job", kind: "withdrawn" },
      { actorToken: person.subjectToken, direction: "person_to_job", kind: "saved" },
      { actorToken: person.subjectToken, direction: "person_to_job", kind: "dismissed" },
      { actorToken: employer.subjectToken, direction: "job_to_person", kind: "declined" },
      { actorToken: employer.subjectToken, direction: "job_to_person", kind: "offered" },
    ] as const) {
      await expectRefusal(
        recordInterest(t.db, context(), { ...base, ...verb, note }),
        "note_not_allowed",
      );
    }
    expect(await t.db.select().from(interests)).toHaveLength(0);

    await expect(
      recordInterest(t.db, context(), {
        ...base,
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        note: "a".repeat(2001),
      }),
    ).rejects.toThrow(ZodError);
    expect(await t.db.select().from(interests)).toHaveLength(0);

    const { interest } = await recordInterest(t.db, context(), {
      ...base,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      note: `  ${"€".repeat(2000)}  `,
    });
    expect(interest.note).toBe("€".repeat(2000));
    expect(interest.rationale).toBeNull();
    // An interest without a note keeps the column null — the note is optional.
    const other = await seedJob();
    const plain = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: other.id,
    });
    expect(plain.interest.note).toBeNull();
  });

  it("job_to_person refuses nonexistent person tokens identically (no existence oracle, no orphan row)", async () => {
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const express = (personToken: string) =>
      recordInterest(t.db, context(), {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken,
        jobId: job.id,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );

    const missingA = await express(crypto.randomUUID());
    const missingB = await express(crypto.randomUUID());
    for (const error of [missingA, missingB]) {
      expect(error).toBeInstanceOf(InterestRefusedError);
      expect((error as InterestRefusedError).reason).toBe("person_not_found");
    }
    // Indistinguishable refusals: all missing tokens fail identically.
    expect((missingA as Error).message).toBe((missingB as Error).message);

    // Nothing written: no orphan rows that would render as a deleted account, and no notifications.
    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });
});

describe("applies the employer exclusion check when the candidate expresses interest", () => {
  /** Every table the interested verb can touch — a refused verb leaves all of them as they were. */
  async function tableCounts() {
    const count = async (table: typeof interests) =>
      (await t.db.select({ n: sql<number>`count(*)::int` }).from(table))[0]?.n ?? 0;
    return {
      interests: await count(interests),
      matchOutcomes: await count(matchOutcomes as unknown as typeof interests),
      threads: await count(threads as unknown as typeof interests),
      notificationDeliveries: await count(notificationDeliveries as unknown as typeof interests),
    };
  }

  it("an ACTIVE org-bound designation refuses person_to_job × interested typed and writes nothing; saved passes; revoking reopens the door and the mutual pair stands (AC2)", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });
    // The employer's offer already stands: the refused verb must not
    // complete the pair either.
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(0),
    });
    const designation = await addCandidateRefusal(t.db, {
      personId: person.id,
      refusedOrgId: organizationId,
    });
    const before = await tableCounts();

    const ownVerb = (kind: "interested" | "saved", minutes: number) =>
      recordInterest(t.db, null, {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind,
        personToken: person.subjectToken,
        jobId: job.id,
        occurredAt: at(minutes),
      });
    await expectRefusal(ownVerb("interested", 1), "refused_organization");
    expect(await tableCounts()).toEqual(before);

    // A private annotation reaches nobody — it never meets the door.
    const saved = await ownVerb("saved", 2);
    expect(saved.state.mutual).toBe(false);
    expect((await tableCounts()).interests).toBe(before.interests + 1);

    // Revoked ⇒ no designation: the same verb lands and completes the pair.
    await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: designation.id });
    const landed = await ownVerb("interested", 3);
    expect(landed.state.mutual).toBe(true);
    expect(landed.outcome?.kind).toBe("mutual_interest");
  });

  it("the recruitment gate (AC6): on_hold / filled / closed refuse the person's own interested typed with no row; saved / dismissed / withdrawn pass; a reached deadline, a withdrawn permission and no permission never refuse; reopening lets interested through", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    const [seat] = await t.db
      .insert(requisitions)
      .values({ organizationId, jobId: job.id, state: "on_hold" })
      .returning();
    if (seat === undefined) throw new Error("seat insert returned no row");
    const setSeat = (state: "open" | "on_hold" | "filled" | "closed") =>
      t.db.update(requisitions).set({ state }).where(eq(requisitions.id, seat.id));
    const ownVerb = (kind: "interested" | "saved" | "dismissed" | "withdrawn", minutes: number) =>
      recordInterest(t.db, null, {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind,
        personToken: person.subjectToken,
        jobId: job.id,
        occurredAt: at(minutes),
      });

    let minute = 0;
    const next = () => {
      minute += 1;
      return minute;
    };
    for (const state of ["on_hold", "filled", "closed"] as const) {
      await setSeat(state);
      const before = await tableCounts();
      await expectRefusal(ownVerb("interested", next()), "job_not_accepting");
      expect(await tableCounts(), state).toEqual(before);
      // The private annotations and the withdrawal never meet the gate: a
      // withdrawal must reach a closed recruitment too.
      for (const kind of ["saved", "dismissed", "withdrawn"] as const) {
        await ownVerb(kind, next());
      }
      expect((await tableCounts()).interests, state).toBe(before.interests + 3);
    }

    // Only the ACTUAL recruitment stop gates: the listing deadline, the
    // withdrawn external permission and its absence are the anonymous page's
    // business, never a market refusal.
    await setSeat("open");
    await t.db.execute(sql`INSERT INTO job_external_publications
      (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through, stop_reason)
      VALUES (${job.id}, ${organizationId}, 'indexable', 1, 1, now() - interval '30 days', now() - interval '1 second', NULL)`);
    const expired = await ownVerb("interested", next());
    expect(expired.interest.kind).toBe("interested");
    await t.db.execute(
      sql`UPDATE job_external_publications SET mode = 'market-only', version = 2, stop_reason = 'withdrawn' WHERE job_id = ${job.id}`,
    );
    await ownVerb("withdrawn", next());
    const withdrawnPermission = await ownVerb("interested", next());
    expect(withdrawnPermission.interest.kind).toBe("interested");
    await t.db.execute(sql`DELETE FROM job_external_publications WHERE job_id = ${job.id}`);
    await ownVerb("withdrawn", next());
    const noPermission = await ownVerb("interested", next());
    expect(noPermission.interest.kind).toBe("interested");

    // No seat row at all is the implicit open seat.
    await t.db.delete(requisitions).where(eq(requisitions.id, seat.id));
    await ownVerb("withdrawn", next());
    const implicitSeat = await ownVerb("interested", next());
    expect(implicitSeat.interest.kind).toBe("interested");
  });

  it("only the explicit org-bound designation gates: a name-only row, the derived current employer, another organization's designation and a revoked row all let the verb through", async () => {
    const job = await seedJob();
    // Name-only row spelling THIS org's name: unbound words, nothing to remove.
    const nameOnly = await seedPerson({ name: "Kazuha Name" });
    await t.db.insert(candidateRefusals).values({
      personId: nameOnly.id,
      refusedOrgId: null,
      companyName: "organization A",
    });
    // Derived-only: the current employer IS this org by certain match — the
    // eligibility guard blocks matching but leaves the person's own actions available.
    const derivedOnly = await seedPerson({
      name: "Futaba Current",
      resume: {
        schemaVersion: "2.0.0",
        basics: { name: "Futaba Current" },
        work: [
          { name: "organization A", position: "Engineer", startDate: "2020-04", current: true },
        ],
      } as never,
    });
    const elsewhere = await seedPerson({ name: "Mitsuha External" });
    await addCandidateRefusal(t.db, { personId: elsewhere.id, refusedOrgId: otherOrganizationId });
    const revoked = await seedPerson({ name: "Yotsuba Removed" });
    const row = await addCandidateRefusal(t.db, {
      personId: revoked.id,
      refusedOrgId: organizationId,
    });
    await revokeCandidateRefusal(t.db, { personId: revoked.id, refusalId: row.id });

    for (const person of [nameOnly, derivedOnly, elsewhere, revoked]) {
      const result = await recordInterest(t.db, null, {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: job.id,
        occurredAt: at(0),
      });
      expect(result.interest.kind).toBe("interested");
    }
  });
});

describe("mutual detection + notifications", () => {
  /** Pending `notifications:capacity_edge` rows straight off the queue — the community edition's zero. */
  async function pendingCapacityEdgeRows(): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${CAPACITY_EDGE_TASK}`,
    );
    return result.rows;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await restoreCommunityEdition();
  });

  it("the mutual transition announces ONE mutual_opening on the job after the commit; the candidate's own verb and a write onto the already-mutual pair announce nothing", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    const hook = await recordPairMilestones();
    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(0),
    });
    // The candidate's own verb consumed nothing: no announcement yet.
    expect(hook.calls).toEqual([]);

    const completed = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(10),
    });
    expect(completed.outcome?.kind).toBe("mutual_interest");
    expect(hook.calls).toEqual([{ organizationId, jobId: job.id, event: "mutual_opening" }]);

    // A repeat onto the mutual pair moves nothing and announces nothing.
    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(20),
    });
    expect(hook.calls).toHaveLength(1);
  });

  it("the announcement is made AFTER the commit: a hook reads the outcome row through its own connection, and the community edition enqueues no capacity-edge check", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    // The queue survives truncateAll: start from an empty one.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(0),
    });
    // `t.db` is a pool of its own: a row the writer's transaction has not
    // committed is invisible to it, so a count of 1 is the commit itself.
    const seen: number[] = [];
    await registerPairMilestoneHooks([
      {
        id: "test-ee-reads-the-commit",
        run: async (fact: PairMilestone) => {
          const rows = await t.db
            .select({ id: matchOutcomes.id })
            .from(matchOutcomes)
            .where(eq(matchOutcomes.jobId, fact.jobId ?? ""));
          seen.push(rows.length);
        },
      },
    ]);
    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(10),
    });
    expect(seen).toEqual([1]);

    // Community: nothing is registered, and no enqueue rides the writer.
    await restoreCommunityEdition();
    const other = await seedPerson({ name: "Jiro Applicant" });
    await recordInterest(t.db, context(), {
      actorToken: other.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: other.subjectToken,
      jobId: job.id,
      occurredAt: at(30),
    });
    const completed = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: other.subjectToken,
      jobId: job.id,
      occurredAt: at(40),
    });
    expect(completed.outcome?.kind).toBe("mutual_interest");
    expect(await pendingCapacityEdgeRows()).toHaveLength(0);
  });

  it("a hook that throws fails soft: the writer resolves, the rows stand, and the failure is reported once with the slot and hook ids", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(0),
    });
    const boom = new Error("hook failed");
    await registerPairMilestoneHooks([
      {
        id: "test-ee-throws",
        run: async () => {
          throw boom;
        },
      },
    ]);
    const reported = vi.spyOn(console, "error").mockImplementation(() => {});
    const completed = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(10),
    });
    expect(completed.outcome?.kind).toBe("mutual_interest");
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(1);
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported).toHaveBeenCalledWith(
      "recordInterest: after-commit hook failed — committed rows stand",
      { slotId: "pair-milestone-after-commit", hookId: "test-ee-throws" },
      boom,
    );
  });

  it("the mutual transition appends exactly one outcome and notifies candidate AND employer actor; repeats are guarded", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();

    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(0),
    });
    const second = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(10),
    });

    expect(second.state.mutual).toBe(true);
    expect(second.outcome?.kind).toBe("mutual_interest");
    const outcomes = await t.db.select().from(matchOutcomes);
    expect(outcomes).toHaveLength(1);
    const detail = outcomes[0]?.detail as Record<string, unknown>;
    expect(detail.personToJobInterestId).toBeTruthy();
    expect(detail.jobToPersonInterestId).toBe(second.interest.id);

    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries.map((d) => d.kind).sort()).toEqual(["mutual_interest", "mutual_interest"]);
    expect(deliveries.map((d) => d.recipientToken).sort()).toEqual(
      [person.subjectToken, employer.subjectToken].sort(),
    );
    // One kind, two sides: the person's row is addressed to the candidate,
    // the staff member's row to staff.
    expect(Object.fromEntries(deliveries.map((d) => [d.recipientToken, d.addressedTo]))).toEqual({
      [person.subjectToken]: "candidate",
      [employer.subjectToken]: "staff",
    });
    // The pair's job rides the capture row as its job axis (ADR-0187): the
    // person subject leaves no trace of the job, so the fire point hands it over.
    expect(deliveries.map((d) => d.jobId)).toEqual([job.id, job.id]);

    // A repeated offer: row appended, no second outcome/delivery.
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(20),
    });
    expect(await t.db.select().from(interests)).toHaveLength(3);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(1);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);
  });

  it("rejects either side's undo after mutuality, allows save and dismiss, restores a pair that an old decline separated, and permits nonmutual withdrawal", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    const own = (kind: "withdrawn" | "not_interested" | "saved" | "dismissed", minute: number) =>
      recordInterest(t.db, context(), {
        ...pair,
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind,
        occurredAt: at(minute),
      });
    const countRows = async () => ({
      interests: (await t.db.select().from(interests)).length,
      outcomes: (await t.db.select().from(matchOutcomes)).length,
      deliveries: (await t.db.select().from(notificationDeliveries)).length,
      queue: Number(
        (await t.db.execute(sql`SELECT count(*)::int AS count FROM graphile_worker._private_jobs`))
          .rows[0]?.count ?? 0,
      ),
    });

    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(0),
    });
    const completed = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(10),
    });
    expect(completed.state.mutual).toBe(true);
    const before = await countRows();
    expect(before.outcomes).toBe(1);

    // The gate is a rule over the fold, not a spelling: both negatives refuse.
    await expectRefusal(own("withdrawn", 20), "already_mutual");
    await expectRefusal(own("not_interested", 20), "already_mutual");
    expect(await countRows()).toEqual(before);
    // The company's negatives refuse the same way: it ends the selection on the job instead.
    for (const kind of ["declined", "not_interested"] as const) {
      await expectRefusal(
        recordInterest(t.db, context(), {
          ...pair,
          actorToken: employer.subjectToken,
          direction: "job_to_person",
          kind,
          occurredAt: at(20),
        }),
        "already_mutual",
      );
    }
    expect(await countRows()).toEqual(before);

    // The weak marks pass untouched, and the fold they return is still mutual.
    const saved = await own("saved", 20);
    expect(saved.state.mutual).toBe(true);
    const dismissed = await own("dismissed", 21);
    expect(dismissed.state.mutual).toBe(true);
    expect((await countRows()).interests).toBe(before.interests + 2);

    // A pair that a company's decline separated before that refusal existed is
    // restored by a fresh proposal (re-proposal restores, ADR-0084) — history is
    // never overwritten.
    await dissolveMutualForTest(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      employerToken: employer.subjectToken,
      occurredAt: at(30),
    });
    const restored = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(40),
    });
    expect(restored.state.mutual).toBe(true);

    // A pair that is NOT mutual (the candidate alone) still takes `withdrawn`.
    const lone = await seedJob();
    await recordInterest(t.db, context(), {
      personToken: person.subjectToken,
      jobId: lone.id,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(0),
    });
    const withdrawn = await recordInterest(t.db, context(), {
      personToken: person.subjectToken,
      jobId: lone.id,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "withdrawn",
      occurredAt: at(10),
    });
    expect(withdrawn.interest.kind).toBe("withdrawn");
  });

  it("a lone proposal publishes ONE proposal_received (subject the organization); candidate one-sided and negatives/weak publish nothing", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    // The one-sided employer verb needs a formed pair (exposure arm).
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });

    const oneSided = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(0),
    });
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({
      kind: "proposal_received",
      recipientToken: person.subjectToken,
      addressedTo: "candidate",
      subjectKind: "organization",
      subjectRef: organizationId,
      dedupeKey: `proposal:${organizationId}:${person.subjectToken}:${oneSided.interest.id}`,
    });

    // On a SECOND, untouched job: candidate one-sided interest and every
    // negative/weak verb publish nothing (delivery table unchanged).
    const otherJob = await seedJob();
    const otherPair = { personToken: person.subjectToken, jobId: otherJob.id };
    const silentVerbs = [
      { direction: "person_to_job", kind: "interested" },
      { direction: "person_to_job", kind: "saved" },
      { direction: "person_to_job", kind: "dismissed" },
      { direction: "person_to_job", kind: "not_interested" },
      { direction: "person_to_job", kind: "withdrawn", rationale: "Timing mismatch" },
      { direction: "job_to_person", kind: "declined", rationale: "Experience mismatch" },
      { direction: "job_to_person", kind: "dismissed" },
    ] as const;
    for (const [index, verb] of silentVerbs.entries()) {
      await recordInterest(t.db, context(), {
        ...otherPair,
        actorToken:
          verb.direction === "person_to_job" ? person.subjectToken : employer.subjectToken,
        occurredAt: at(10 + index * 10),
        ...verb,
      });
    }
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
  });

  it("serializes concurrent interest from both sides into one outcome and two mutual deliveries", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    // Exposure-formed so the employer write passes the premise whichever
    // side wins the pair's advisory lock.
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });

    const results = await Promise.allSettled([
      recordInterest(t.db, context(), {
        ...pair,
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
      }),
      recordInterest(t.db, context(), {
        ...pair,
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
      }),
    ]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);

    expect(await t.db.select().from(interests)).toHaveLength(2);
    const outcomes = await t.db.select().from(matchOutcomes);
    expect(outcomes.map((o) => o.kind)).toEqual(["mutual_interest"]);
    const deliveries = await t.db.select().from(notificationDeliveries);
    const mutual = deliveries.filter((d) => d.kind === "mutual_interest");
    expect(mutual).toHaveLength(2);
    expect(mutual.map((d) => d.recipientToken).sort()).toEqual(
      [person.subjectToken, employer.subjectToken].sort(),
    );
    // Depending on which write won the lock, at most one one-sided
    // proposal_received may precede the mutual pair — never more.
    expect(deliveries.filter((d) => d.kind === "proposal_received").length).toBeLessThanOrEqual(1);

    // The mutual transition also opens the conversation EXACTLY once
    // (ADR-0142): the open rides the same advisory lock as the outcome, so
    // the losing writer sees the winner's thread and skips.
    expect(await t.db.select().from(threads)).toHaveLength(1);
    expect(await t.db.select().from(threadParticipants)).toHaveLength(2);
    expect(await t.db.select().from(messages)).toHaveLength(0);
  });

  it("concurrent mutual completions on TWO jobs of one company open exactly ONE chat carrying both topics (the company-level pair lock)", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const jobA = await seedJob();
    const jobB = await seedJob();
    // The candidate's standing interest on both jobs forms both pairs, so
    // whichever employer write wins the lock passes the premise.
    for (const job of [jobA, jobB]) {
      await recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: job.id,
      });
    }
    const results = await Promise.allSettled(
      [jobA, jobB].map((job) =>
        recordInterest(t.db, context(), {
          actorToken: employer.subjectToken,
          direction: "job_to_person",
          kind: "offered",
          personToken: person.subjectToken,
          jobId: job.id,
        }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
    // One chat per pair: the loser of the lock sees the winner's chat and
    // turns its topic instead of opening a second.
    expect(await t.db.select().from(threads)).toHaveLength(1);
    expect((await t.db.select().from(threadTopics)).map((topic) => topic.ref).sort()).toEqual(
      [jobA.id, jobB.id].sort(),
    );
  });

  it("enqueues interest after the consent lock so concurrent grantConsent and mutual interest both commit", async () => {
    // The cycle this pins: `grantConsent` holds the pair's consent
    // lock and then upserts the job's `agent:job_fit_rejudge` key row, while
    // the mutual-completing `interested` used to hold that key row FIRST and
    // then wait for the consent lock inside the auto-open arm — 40P01 after
    // `deadlock_timeout`. Three connections make the ordering deterministic:
    // a holder takes the consent lock, the grant queues behind it, the
    // interest queues behind the grant, and the holder commits. The advisory
    // lock's wait queue is FIFO, so the grant wins the lock and the interest
    // must not be holding the key row while it waits.
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    // The grant's re-judge population reaches this job through the exposure
    // stamp (a `FIT_EXPOSURE_SURFACES` surface + `context.jobId`) — the same seed the
    // employer's proposal needs to pass the pair premise.
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const advisoryWaiterCount = async (): Promise<number> => {
      const result = await t.db.execute(
        sql`SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database()
              AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
      );
      return Number(result.rows[0]?.n ?? 0);
    };
    const waitForAdvisoryWaiters = async (expected: number): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while ((await advisoryWaiterCount()) < expected) {
        if (Date.now() > deadline) {
          throw new Error(`advisory waiters never reached ${expected}`);
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const pgCode = (reason: unknown): string => {
      const error = reason as { code?: string; cause?: { code?: string } } | undefined;
      return error?.code ?? error?.cause?.code ?? "unknown";
    };

    let releaseHolder: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });
    let lockTaken: () => void = () => {};
    const taken = new Promise<void>((resolve) => {
      lockTaken = resolve;
    });
    // (1) the holder: the consent pair's lock, kept until the other two queue.
    const holder = t.db.transaction(async (tx) => {
      await lockConsentPair(tx, person.subjectToken, organizationId);
      lockTaken();
      await held;
    });
    await taken;
    // The writers, started in queue order; a wait that times out still
    // releases the holder and settles every started writer, so a failing
    // run reports its own assertion rather than a held lock.
    const started: Promise<unknown>[] = [];
    let results: PromiseSettledResult<unknown>[] = [];
    try {
      // (2) the grant queues first on the consent lock.
      started.push(
        grantConsent(t.db, {
          personId: person.id,
          actorPersonId: person.id,
          granteeOrganizationId: organizationId,
          level: "full",
        }),
      );
      await waitForAdvisoryWaiters(1);
      // (3) the candidate's mutual-completing interested queues second.
      started.push(
        recordInterest(t.db, context(), {
          actorToken: person.subjectToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: person.subjectToken,
          jobId: job.id,
        }),
      );
      await waitForAdvisoryWaiters(2);
    } finally {
      // (4) release: the grant takes the lock, then the interest.
      releaseHolder();
      results = await Promise.allSettled(started);
      await holder;
    }
    expect(
      results.map((r) => (r.status === "fulfilled" ? "fulfilled" : `rejected:${pgCode(r.reason)}`)),
    ).toEqual(["fulfilled", "fulfilled"]);

    // The grant went first, so the auto-open arm found the stream non-empty
    // and wrote nothing: ONE consent row, the person's own.
    const consents = await t.db.select().from(consentRecords);
    expect(consents.map((c) => [c.kind, c.level, c.grantTrigger])).toEqual([
      ["granted", "full", null],
    ]);
    expect(await t.db.select().from(interests)).toHaveLength(2);
    expect((await t.db.select().from(matchOutcomes)).map((o) => o.kind)).toEqual([
      "mutual_interest",
    ]);
    // Both writers enqueued the job's re-judge under one jobKey: one row.
    const rejudge = await t.db.execute(
      sql`SELECT count(*)::int AS n
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
            AND j.key = ${jobFitRejudgeJobKey(job.id)}`,
    );
    expect(Number(rejudge.rows[0]?.n)).toBe(1);
  });

  it("locks reassessments for auto-disclosure and the current job together by ascending job ID even outside the consent set", async () => {
    // The key row is the lock resource: a writer that takes the seam's set S
    // first and its own job J afterwards takes {J, C} backwards whenever
    // J < C and J is not in S. Here J is the smaller id and the only
    // exposure is on C, so S = {C}: the seam must take J before C, and the
    // tail's own enqueue of J is a DO UPDATE on the row it already holds.
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const [jobJ, jobC] = [await seedJob(), await seedJob()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ) as [Awaited<ReturnType<typeof seedJob>>, Awaited<ReturnType<typeof seedJob>>];
    // The candidate's interested from the job page forms the pair (the
    // proposal's premise) without any exposure on J.
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobJ.id,
    });
    // Staff saw the person on ANOTHER job's matched-candidates band: the
    // seam's set is {C}. The exposure enqueues C's own row — cleared so the
    // rows left are the mutual write's alone.
    await seedPairExposure({ personToken: person.subjectToken, jobId: jobC.id });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: jobJ.id,
    });

    // The seam fired (default identity policy `on_match`, empty stream):
    // ONE consent row, the mutual's.
    const consents = await t.db.select().from(consentRecords);
    expect(consents.map((c) => [c.kind, c.level, c.grantTrigger])).toEqual([
      ["granted", "full", "mutual_interest"],
    ]);
    // The queue's serial id is the take order: J's key first, then C's.
    const enqueued = await t.db.execute(
      sql`SELECT j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK}
          ORDER BY j.id`,
    );
    expect(enqueued.rows.map((row) => row.key)).toEqual([
      jobFitRejudgeJobKey(jobJ.id),
      jobFitRejudgeJobKey(jobC.id),
    ]);
  });

  it("refuses an occurredAt that predates an existing pair event (append-in-order stream)", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };

    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(10),
    });
    await expectRefusal(
      recordInterest(t.db, context(), {
        ...pair,
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        occurredAt: at(5),
      }),
      "occurred_at_out_of_order",
    );
    expect(await t.db.select().from(interests)).toHaveLength(1);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("publish failure keeps the committed rows; publishInterestNotifications re-issues idempotently", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });
    const broken: NotificationChannel = {
      name: "in_app",
      async deliver() {
        throw new Error("channel down");
      },
    };

    const result = await recordInterest(
      t.db,
      context(),
      {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: job.id,
      },
      [broken],
    );
    expect(result.notificationsPublished).toBe(false);
    expect(await t.db.select().from(interests)).toHaveLength(1);
    // The publish rides one withTransaction transaction, so the
    // channel failure rolled the delivery row back with it — the interest
    // row stands, nothing half-delivered remains.
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

    // The re-issue (healthy channel) publishes fresh; a second re-issue
    // deduplicates on the same key — at-least-once, never duplicated.
    const results = await publishInterestNotifications(t.db, context(), result.interest.id);
    expect(results.map((r) => r.status)).toEqual(["published"]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);

    const again = await publishInterestNotifications(t.db, context(), result.interest.id);
    expect(again.map((r) => r.status)).toEqual(["deduplicated"]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
  });
});

describe("mutual opens the conversation (ADR-0142)", () => {
  it("the mutual transition (no candidacy, no thread) opens ONE empty job-subject thread with the pair's two participants in the same transaction; notifications stay mutual_interest × 2", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();

    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(0),
    });
    const completed = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(10),
    });

    // The result surfaces the opened conversation (additive field).
    expect(completed.outcome?.kind).toBe("mutual_interest");
    expect(completed.openedThread).toBeDefined();

    // Exactly one EMPTY thread about the job, in the caller's organization.
    const threadRows = await t.db.select().from(threads);
    expect(threadRows).toHaveLength(1);
    expect(threadRows[0]).toMatchObject({
      id: completed.openedThread?.id,
      organizationId,
      subjectKind: "job",
      subjectRef: job.id,
    });
    expect(await t.db.select().from(messages)).toHaveLength(0);

    // Participants: candidate = the pair's person; employer = the actor of
    // the winning job_to_person offer.
    const participants = await t.db.select().from(threadParticipants);
    expect(participants).toHaveLength(2);
    expect(
      participants
        .map((row) => ({ personId: row.personId, role: row.role }))
        .sort((a, b) => a.role.localeCompare(b.role)),
    ).toEqual([
      { personId: person.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ]);

    // No notification kind rides the opening: the completion publishes the
    // existing mutual_interest to both sides and nothing else.
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries.map((d) => d.kind).sort()).toEqual(["mutual_interest", "mutual_interest"]);
    expect(deliveries.map((d) => d.recipientToken).sort()).toEqual(
      [person.subjectToken, employer.subjectToken].sort(),
    );
  });

  it("an employer proposal completing mutuality opens the room with the candidate note or no message and sends only two mutual notifications", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const note = "I am interested in your infrastructure renewal. Could we talk?";

    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      note,
      occurredAt: at(0),
    });
    // Nothing reaches anyone on the one-sided interest, note or not.
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
    const completed = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(10),
    });
    expect(completed.openedThread).toBeDefined();
    const bubbles = await t.db.select().from(messages);
    expect(bubbles).toHaveLength(1);
    expect(bubbles[0]).toMatchObject({
      threadId: completed.openedThread?.id,
      senderPersonId: person.id,
      origin: "human",
      body: note,
    });
    // The mutual notification stays the pair's one delivery per side — no message notification rides the bubble.
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries.map((d) => d.kind).sort()).toEqual(["mutual_interest", "mutual_interest"]);

    // The other order (proposal first, interest with a note second) posts the same bubble.
    const secondJob = await seedJob();
    const otherPerson = await seedPerson({ name: "Second Person" });
    await seedPairExposure({ personToken: otherPerson.subjectToken, jobId: secondJob.id });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: otherPerson.subjectToken,
      jobId: secondJob.id,
      occurredAt: at(20),
    });
    const answered = await recordInterest(t.db, context(), {
      actorToken: otherPerson.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: otherPerson.subjectToken,
      jobId: secondJob.id,
      note: "Thank you for the proposal. I would like to hear more.",
      occurredAt: at(30),
    });
    expect(answered.openedThread).toBeDefined();
    const answeredBubbles = (await t.db.select().from(messages)).filter(
      (row) => row.threadId === answered.openedThread?.id,
    );
    expect(answeredBubbles.map((row) => [row.senderPersonId, row.body])).toEqual([
      [otherPerson.id, "Thank you for the proposal. I would like to hear more."],
    ]);

    // No note: the room opens empty.
    const thirdJob = await seedJob();
    const silent = await seedPerson({ name: "Silent Person" });
    await recordInterest(t.db, context(), {
      actorToken: silent.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: silent.subjectToken,
      jobId: thirdJob.id,
      occurredAt: at(40),
    });
    const silentMutual = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: silent.subjectToken,
      jobId: thirdJob.id,
      occurredAt: at(50),
    });
    expect(silentMutual.openedThread).toBeDefined();
    expect(
      (await t.db.select().from(messages)).filter(
        (row) => row.threadId === silentMutual.openedThread?.id,
      ),
    ).toHaveLength(0);
  });

  it("adds the candidate note when mutuality changes an existing room topic", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const first = await seedJob();
    const second = await seedJob();
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: first.id,
      occurredAt: at(0),
    });
    const opened = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: first.id,
      occurredAt: at(10),
    });
    expect(opened.openedThread).toBeDefined();
    // The second job of the same company: a note rides the interest, the
    // proposal re-topics the one chat, and the note lands as the person's bubble.
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: second.id,
      note: "I am interested in the second role too.",
      occurredAt: at(20),
    });
    const retopiced = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: second.id,
      occurredAt: at(30),
    });
    expect(retopiced.openedThread).toBeUndefined();
    expect(await t.db.select().from(threads)).toHaveLength(1);
    const bubbles = await t.db.select().from(messages);
    expect(bubbles.map((row) => [row.threadId, row.senderPersonId, row.body])).toEqual([
      [opened.openedThread?.id, person.id, "I am interested in the second role too."],
    ]);
  });

  it("a re-completed mutual (withdrawn → interested) reuses the pair's existing thread — no second open", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });

    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(0),
    });
    const completed = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(10),
    });
    expect(completed.openedThread).toBeDefined();

    await dissolveMutualForTest(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      employerToken: employer.subjectToken,
      occurredAt: at(20),
    });
    const recompleted = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(30),
    });

    // …appends its outcome but opens NO second thread: the pair's chat is
    // resolved by pair, and the same job re-completing is the no-op topic
    // switch — one topic row, the copy unchanged.
    expect(recompleted.state.mutual).toBe(true);
    expect(recompleted.openedThread).toBeUndefined();
    expect(await t.db.select().from(threads)).toHaveLength(1);
    expect(await t.db.select().from(threadParticipants)).toHaveLength(2);
    expect((await t.db.select().from(threadTopics)).map((row) => row.ref)).toEqual([job.id]);
  });

  it("a mutual on a SECOND job of the same company re-topics the pair's one chat: no new thread, two topic rows in opening order, the copy on the new job", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const jobA = await seedJob();
    const jobB = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: jobA.id });
    await seedPairExposure({ personToken: person.subjectToken, jobId: jobB.id });

    const mutualOn = async (jobId: string, minutes: number) => {
      await recordInterest(t.db, context(), {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId,
        occurredAt: at(minutes),
      });
      return recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId,
        occurredAt: at(minutes + 5),
      });
    };
    const first = await mutualOn(jobA.id, 0);
    expect(first.openedThread).toBeDefined();
    const second = await mutualOn(jobB.id, 10);
    expect(second.state.mutual).toBe(true);
    expect(second.openedThread).toBeUndefined();

    const rooms = await t.db.select().from(threads);
    expect(rooms).toHaveLength(1);
    expect(rooms[0]).toMatchObject({
      id: first.openedThread?.id,
      subjectKind: "job",
      subjectRef: jobB.id,
    });
    const history = await t.db
      .select()
      .from(threadTopics)
      .orderBy(asc(threadTopics.openedAt), asc(threadTopics.id));
    expect(history.map((row) => row.ref)).toEqual([jobA.id, jobB.id]);
    expect(history[1]?.openedAt.getTime()).toBeGreaterThanOrEqual(
      history[0]?.openedAt.getTime() ?? 0,
    );
    // The chat's door for BOTH jobs is the same thread: the second mutual is
    // announced as mutual_interest like the first, never as a message.
    expect(await t.db.select().from(messages)).toHaveLength(0);
    expect(
      (await t.db.select().from(notificationDeliveries)).filter(
        (d) => d.kind === "mutual_interest",
      ),
    ).toHaveLength(4);
  });

  it("a CLOSED room does not claim the next epoch: a post-grace re-mutual opens a FRESH room beside the closed record", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hana Recruiter" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });
    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(0),
    });
    const first = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(10),
    });
    const firstThreadId = first.openedThread?.id;
    expect(firstThreadId).toBeDefined();

    await dissolveMutualForTest(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      employerToken: employer.subjectToken,
      occurredAt: at(20),
    });
    await t.db
      .update(threads)
      .set({ closedAt: at(30) })
      .where(eq(threads.id, firstThreadId as string));

    // The post-grace reunion: a fresh proposal folds the pair mutual again.
    const reunion = await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(40),
    });

    // A NEW room opens — without this, the identity and material arms re-arm
    // (the epoch rule) while the only room refuses every write, leaving an
    // active engagement with nowhere to speak.
    expect(reunion.state.mutual).toBe(true);
    expect(reunion.openedThread).toBeDefined();
    expect(reunion.openedThread?.id).not.toBe(firstThreadId);
    const rooms = await t.db.select().from(threads);
    expect(rooms).toHaveLength(2);
    // The closed record survives beside it, still closed.
    expect(rooms.find((room) => room.id === firstThreadId)?.closedAt).toEqual(at(30));
    expect(reunion.openedThread?.closedAt).toBeNull();
  });

  it("a mutual completed on a pair whose selection record already stands opens the pair's chat — the chat is the relation's home, whatever wrote the record", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });

    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(0),
    });
    // The record stands before the candidate's verb (a test-only order: the
    // canon opens it after mutual).
    await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
    const completed = await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(1),
    });

    // The candidate's `interested` completed the pair…
    expect(completed.state.mutual).toBe(true);
    expect(completed.outcome?.kind).toBe("mutual_interest");
    // …and the pair's one open chat has the job as its topic: there is only one open chat per
    // candidate–company, and the job is a topic inside it.
    const rooms = await t.db.select().from(threads);
    expect(rooms).toHaveLength(1);
    expect(rooms[0]).toMatchObject({ subjectKind: "job", subjectRef: job.id });
    expect(await t.db.select().from(threadParticipants)).toHaveLength(2);
  });

  it("non-mutual writes never open: one-sided, weak, and negative verbs leave zero threads", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };

    const verbs = [
      { actorToken: person.subjectToken, direction: "person_to_job", kind: "interested" },
      { actorToken: employer.subjectToken, direction: "job_to_person", kind: "saved" },
      { actorToken: person.subjectToken, direction: "person_to_job", kind: "dismissed" },
      {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "declined",
        rationale: "Experience mismatch",
      },
    ] as const;
    for (const [index, verb] of verbs.entries()) {
      await recordInterest(t.db, context(), { ...pair, occurredAt: at(index * 10), ...verb });
    }
    expect(await t.db.select().from(threads)).toHaveLength(0);
    expect(await t.db.select().from(threadParticipants)).toHaveLength(0);
  });

  it("an unresolvable or self-identical employer counterpart SKIPS the opening; the interest row and mutual outcome still stand", async () => {
    // Unresolvable: the winning job_to_person offer carries an actor
    // token no persons row backs (an erased actor's surviving verb).
    const person = await seedPerson();
    const job = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });
    await recordInterest(t.db, context(), {
      actorToken: crypto.randomUUID(),
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(0),
    });
    const completed = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: at(10),
    });
    expect(completed.state.mutual).toBe(true);
    expect(completed.outcome?.kind).toBe("mutual_interest");
    expect(completed.openedThread).toBeUndefined();
    expect(await t.db.select().from(threads)).toHaveLength(0);

    // Self-identical: the employer-side actor IS the pair's person — a
    // one-person conversation cannot open; the constitutional writes stand.
    const selfPerson = await seedPerson({ name: "Self Actor" });
    const selfJob = await seedJob();
    await seedPairExposure({ personToken: selfPerson.subjectToken, jobId: selfJob.id });
    await recordInterest(t.db, context(), {
      actorToken: selfPerson.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: selfPerson.subjectToken,
      jobId: selfJob.id,
      occurredAt: at(0),
    });
    const selfCompleted = await recordInterest(t.db, context(), {
      actorToken: selfPerson.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: selfPerson.subjectToken,
      jobId: selfJob.id,
      occurredAt: at(10),
    });
    expect(selfCompleted.state.mutual).toBe(true);
    expect(selfCompleted.outcome?.kind).toBe("mutual_interest");
    expect(selfCompleted.openedThread).toBeUndefined();
    expect(await t.db.select().from(threads)).toHaveLength(0);
  });
});

describe("interest shown again after the person withdrew from a selection (ADR-0142)", () => {
  /** A mutual pair at minute 1, with its open chat, from which the person withdrew at minute 10. */
  async function seedWithdrawn() {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hana Recruiter" });
    const job = await seedJob();
    const mutual = await reachMutualForTest(t.db, {
      personId: person.id,
      jobId: job.id,
      employerToken: employer.subjectToken,
      occurredAt: at(0),
    });
    const threadId = mutual.openedThread?.id;
    if (threadId === undefined) throw new Error("mutual did not open a chat");
    await endSelection(
      t.db,
      { side: "candidate", personId: person.id },
      { seat: { kind: "job", jobId: job.id, personId: person.id }, occurredAt: at(10) },
    );
    return { person, employer, job, threadId };
  }

  const showInterest = (
    person: { subjectToken: string },
    jobId: string,
    minutes: number,
    more: {
      note?: string;
      organizationMatchingPaused?: (organizationId: string) => Promise<boolean>;
    } = {},
  ) =>
    recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId,
      occurredAt: at(minutes),
      ...more,
    });

  const mutualNotices = async () =>
    (await t.db.select().from(notificationDeliveries)).filter(
      (row) => row.kind === "mutual_interest" && row.channel === "in_app",
    );
  const written = async () => ({
    interests: (await t.db.select().from(interests)).length,
    outcomes: (await t.db.select().from(matchOutcomes)).length,
    threads: (await t.db.select().from(threads)).length,
    messages: (await t.db.select().from(messages)).length,
    notices: (await mutualNotices()).length,
  });

  it("adds one interest and one outcome, keeps the open chat, turns it to the job and posts the note", async () => {
    const { person, employer, job, threadId } = await seedWithdrawn();
    // Another job took the chat's topic in the meantime.
    const otherJob = await seedJob();
    await reachMutualForTest(t.db, {
      personId: person.id,
      jobId: otherJob.id,
      employerToken: employer.subjectToken,
      occurredAt: at(20),
    });
    const before = await written();

    const renewal = await showInterest(person, job.id, 30, { note: "My plans changed." });

    expect(renewal.renewed).toBe(true);
    expect(renewal.openedThread).toBeUndefined();
    expect(renewal.outcome).toMatchObject({
      kind: "mutual_interest",
      jobId: job.id,
      occurredAt: at(30),
      detail: { personToJobInterestId: renewal.interest.id },
    });
    expect(await written()).toEqual({
      interests: before.interests + 1,
      outcomes: before.outcomes + 1,
      threads: 1,
      messages: before.messages + 1,
      notices: before.notices + 1,
    });
    const chat = first(await t.db.select().from(threads));
    expect(chat).toMatchObject({ id: threadId, subjectRef: job.id, closedAt: null });
    expect((await t.db.select().from(messages)).map((row) => row.body)).toContain(
      "My plans changed.",
    );
  });

  it("opens a new chat and the name after the old chat closed, and leaves the closed one closed", async () => {
    const { person, job, threadId } = await seedWithdrawn();
    const roomOf = async (id: string) =>
      (await t.db.select().from(threads)).find((room) => room.id === id);
    expect(await sweepEndedSharing(t.db)).toMatchObject({
      withdrawnConsents: 1,
      closedThreads: 1,
    });
    const viewerLevel = async () =>
      (await resolveCandidateIdentities(t.db, context(), [person.subjectToken])).get(
        person.subjectToken,
      )?.level;
    expect(await viewerLevel()).not.toBe("full");
    const closedAt = (await roomOf(threadId))?.closedAt;
    expect(closedAt).toBeInstanceOf(Date);

    const renewal = await recordInterest(t.db, null, {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
    });

    expect(renewal.openedThread?.id).toBeDefined();
    expect(renewal.openedThread?.id).not.toBe(threadId);
    expect(await t.db.select().from(threads)).toHaveLength(2);
    expect((await roomOf(threadId))?.closedAt).toEqual(closedAt);
    expect(await viewerLevel()).toBe("full");
  });

  it("keeps a name that the person closed by hand closed", async () => {
    const { person, job } = await seedWithdrawn();
    await withdrawConsent(t.db, {
      personId: person.id,
      actorPersonId: person.id,
      granteeOrganizationId: organizationId,
    });
    const before = (await t.db.select().from(consentRecords)).length;
    expect((await showInterest(person, job.id, 30)).renewed).toBe(true);
    expect(await t.db.select().from(consentRecords)).toHaveLength(before);
  });

  it("tells the staff member who proposed once, tells the person nothing, and announces no first opening", async () => {
    const { person, employer, job } = await seedWithdrawn();
    const before = new Set((await mutualNotices()).map((row) => row.id));
    onTestFinished(restoreCommunityEdition);
    const announced = await recordPairMilestones();

    const renewal = await showInterest(person, job.id, 30);
    const added = async () => (await mutualNotices()).filter((row) => !before.has(row.id));
    expect(await added()).toMatchObject([
      {
        recipientToken: employer.subjectToken,
        addressedTo: "staff",
        dedupeKey: `mutual_interest:${renewal.outcome?.id}`,
      },
    ]);
    await publishInterestNotifications(t.db, context(), renewal.interest.id);
    expect(await added()).toHaveLength(1);
    expect(announced.calls).toEqual([]);
  });

  it("renews once per withdrawal: a second press and an interest after the company's pass write only the interest", async () => {
    const { person, job } = await seedWithdrawn();
    await showInterest(person, job.id, 30);
    const before = await written();
    const again = await showInterest(person, job.id, 31);
    expect(again).toMatchObject({ outcome: null, renewed: false, notificationsPublished: true });
    expect(await written()).toEqual({ ...before, interests: before.interests + 1 });

    await endSelection(
      t.db,
      { side: "staff", organizationId },
      { seat: { kind: "job", jobId: job.id, personId: person.id }, occurredAt: at(40) },
    );
    const passed = await written();
    const afterPass = await showInterest(person, job.id, 50);
    expect(afterPass).toMatchObject({ outcome: null, renewed: false });
    expect(await written()).toEqual({ ...passed, interests: passed.interests + 1 });
  });

  it("renews nothing for an interest dated before the withdrawal, a selection that runs, or a pair that is not mutual", async () => {
    const { person, job } = await seedWithdrawn();
    expect(await showInterest(person, job.id, 5)).toMatchObject({ outcome: null, renewed: false });
    const record = first(await t.db.select().from(candidacies));
    await t.db.insert(candidacies).values({
      organizationId,
      requisitionId: record.requisitionId,
      personId: person.id,
      state: "interviewing",
      appliedAt: at(2),
      stateChangedAt: at(3),
    });
    expect(await showInterest(person, job.id, 30)).toMatchObject({ outcome: null, renewed: false });

    const other = await seedPerson({ name: "Applied Only" });
    const { candidacy } = await openCandidacyForTest(t.db, {
      personId: other.id,
      jobId: job.id,
      occurredAt: at(1),
    });
    await t.db
      .update(candidacies)
      .set({ state: "withdrawn", stateChangedAt: at(2) })
      .where(eq(candidacies.id, candidacy.id));
    expect(await showInterest(other, job.id, 30)).toMatchObject({ outcome: null, renewed: false });
  });

  it("serializes two presses at once into one renewal", async () => {
    const { person, job } = await seedWithdrawn();
    const before = await written();
    const pressed = await Promise.all([
      showInterest(person, job.id, 30),
      showInterest(person, job.id, 30),
    ]);
    expect(pressed.map((result) => result.renewed).sort()).toEqual([false, true]);
    expect((await written()).outcomes).toBe(before.outcomes + 1);
  });

  it("lets a renewal through while the edition stops new interest, and still refuses a first one", async () => {
    const { person, job } = await seedWithdrawn();
    const organizationMatchingPaused = async () => true;
    const stranger = await seedPerson({ name: "New Person" });
    await expectRefusal(
      showInterest(stranger, job.id, 29, { organizationMatchingPaused }),
      "job_not_accepting",
    );
    expect((await showInterest(person, job.id, 30, { organizationMatchingPaused })).renewed).toBe(
      true,
    );
    // The renewal is spent, so the same act meets the stop again.
    await expectRefusal(
      showInterest(person, job.id, 31, { organizationMatchingPaused }),
      "job_not_accepting",
    );
  });

  it("refuses a renewal toward an excluded company and on a job on hold, and writes nothing", async () => {
    const { person, job } = await seedWithdrawn();
    const before = await written();
    await t.db.update(requisitions).set({ state: "on_hold" }).where(eq(requisitions.jobId, job.id));
    await expectRefusal(showInterest(person, job.id, 30), "job_not_accepting");
    await t.db.update(requisitions).set({ state: "open" }).where(eq(requisitions.jobId, job.id));
    await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: organizationId });
    await expectRefusal(showInterest(person, job.id, 31), "refused_organization");
    expect(await written()).toEqual(before);
  });

  it("leaves the act open when an interest row stands after the withdrawal without an outcome", async () => {
    const { person, job } = await seedWithdrawn();
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: at(20),
      actorToken: person.subjectToken,
      direction: "person_to_job",
      personToken: person.subjectToken,
      jobId: job.id,
      kind: "interested",
    });
    const standing = { personIds: [person.id], jobIds: [job.id] };
    const [selection] = await listWithdrawnSelections(t.db, standing);
    expect(selection).toMatchObject({ withdrawnAt: at(10), renewedAt: null });
    expect(canRenewInterest(selection, true)).toBe(true);
    expect((await showInterest(person, job.id, 30)).renewed).toBe(true);
    const [renewed] = await listWithdrawnSelections(t.db, standing);
    expect(renewed?.renewedAt).toEqual(at(30));
    expect(canRenewInterest(renewed, true)).toBe(false);
  });

  it("returns the pair to the job's new mutual interest until someone writes in the open chat", async () => {
    const { person, job, threadId } = await seedWithdrawn();
    const band = () =>
      listJobInterests(t.db, context(), { side: "staff", personId: null }, job.id, {
        mutualUnmetOnly: true,
      });
    const say = (id: string) =>
      postMessage(
        t.db,
        {
          schemaVersion: POST_MESSAGE_INPUT_VERSION,
          threadId: id,
          senderPersonId: person.id,
          body: "Hello.",
        },
        "candidate",
      );
    await say(threadId);
    expect(await band()).toEqual([]);
    await t.db
      .update(threads)
      .set({ closedAt: at(20) })
      .where(eq(threads.id, threadId));

    const renewal = await showInterest(person, job.id, 30);
    expect(await band()).toMatchObject([
      {
        personToken: person.subjectToken,
        mutualAt: at(30),
        threadId: renewal.openedThread?.id,
      },
    ]);
    await say(renewal.openedThread?.id as string);
    expect(await band()).toEqual([]);
  });
});

describe("only job_to_person offers require a prior connection at candidate level (ADR-0143)", () => {
  it("rejects pairs without exposure or inbound contact as pair_not_formed without writes", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();

    await expectRefusal(
      recordInterest(t.db, context(), {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: job.id,
      }),
      "pair_not_formed",
    );
    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("accepts stamped exposure on either job or inbound contact with usual mutual notifications and rejects unstamped exposure alone", async () => {
    const employer = await seedPerson({ name: "Hiring Member" });
    const jobA = await seedJob();
    const jobB = await seedJob();

    // (i) engine exposure stamping THIS job → the verb lands.
    const exposed = await seedPerson({ name: "Exposed Person" });
    await seedPairExposure({ personToken: exposed.subjectToken, jobId: jobA.id });
    const viaExposure = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: exposed.subjectToken,
      jobId: jobA.id,
    });
    expect(viaExposure.state.jobToPerson.strong?.kind).toBe("offered");

    // (ii) inbound: the candidate's standing interested forms the pair; the
    // employer's answer completes mutual + notifications unchanged.
    const inbound = await seedPerson({ name: "Inbound Person" });
    await recordInterest(t.db, context(), {
      actorToken: inbound.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: inbound.subjectToken,
      jobId: jobB.id,
      occurredAt: at(0),
    });
    const viaInbound = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: inbound.subjectToken,
      jobId: jobB.id,
      occurredAt: at(10),
    });
    expect(viaInbound.state.mutual).toBe(true);
    expect(viaInbound.outcome?.kind).toBe("mutual_interest");
    const mutualDeliveries = (await t.db.select().from(notificationDeliveries)).filter(
      (d) => d.kind === "mutual_interest",
    );
    expect(mutualDeliveries).toHaveLength(2);

    // (iii) exposure on ANOTHER job of the organization → the person is one
    // the organization may see, so a proposal of THIS job lands (the premise
    // is on the candidate axis, ADR-0143 revised).
    const elsewhere = await seedPerson({ name: "Elsewhere Person" });
    await seedPairExposure({ personToken: elsewhere.subjectToken, jobId: jobB.id });
    const viaOtherJob = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: elsewhere.subjectToken,
      jobId: jobA.id,
    });
    expect(viaOtherJob.state.jobToPerson.strong?.kind).toBe("offered");

    // (iv) a stamp-less exposure (browse/pool shape) never forms a pair.
    const browsed = await seedPerson({ name: "Browsed Person" });
    await seedPairExposure({ personToken: browsed.subjectToken, jobId: null });
    await expectRefusal(
      recordInterest(t.db, context(), {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: browsed.subjectToken,
        jobId: jobA.id,
      }),
      "pair_not_formed",
    );
  });

  it("returns identical connection errors for previously excluded organizations", async () => {
    const employer = await seedPerson({ name: "Hiring Member" });
    const plain = await seedPerson({ name: "Plain Person" });
    const refusing = await seedPerson({ name: "Refusing Person" });
    const job = await seedJob();
    await addCandidateRefusal(t.db, {
      personId: refusing.id,
      refusedOrgId: organizationId,
    });

    const errorOf = async (personToken: string) =>
      recordInterest(t.db, context(), {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken,
        jobId: job.id,
      }).then(
        () => undefined,
        (e: unknown) => e as InterestRefusedError,
      );
    const plainError = await errorOf(plain.subjectToken);
    const refusingError = await errorOf(refusing.subjectToken);
    for (const error of [plainError, refusingError]) {
      expect(error).toBeInstanceOf(InterestRefusedError);
      expect(error?.reason).toBe("pair_not_formed");
    }
    expect(plainError?.message).toBe(refusingError?.message);
    expect(await t.db.select().from(interests)).toHaveLength(0);
  });

  it("negative, weak and candidate-side actions remain available without a connection", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };

    const premiseFreeVerbs = [
      { direction: "job_to_person", kind: "saved" },
      { direction: "job_to_person", kind: "dismissed" },
      { direction: "job_to_person", kind: "declined", rationale: "Experience mismatch" },
      { direction: "job_to_person", kind: "not_interested" },
      { direction: "person_to_job", kind: "interested" },
    ] as const;
    for (const [index, verb] of premiseFreeVerbs.entries()) {
      await recordInterest(t.db, context(), {
        ...pair,
        actorToken:
          verb.direction === "person_to_job" ? person.subjectToken : employer.subjectToken,
        occurredAt: at(index * 10),
        ...verb,
      });
    }
    expect(await t.db.select().from(interests)).toHaveLength(premiseFreeVerbs.length);
  });

  it("the shared predicate and picker show only published jobs for connected pairs and withdrawal removes inbound eligibility", async () => {
    const person = await seedPerson();
    const jobA = await seedJob(); // published + exposure → in
    const jobB = await seedJob(); // published + inbound → in
    const jobC = await seedJob(); // published, unformed → out
    const draft = await seedJob({ publishedAt: null }); // exposure but unpublished → out
    await seedPairExposure({ personToken: person.subjectToken, jobId: jobA.id });
    await seedPairExposure({ personToken: person.subjectToken, jobId: draft.id });
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobB.id,
      occurredAt: at(0),
    });

    const formationOf = (jobId: string) =>
      hasInterestPairFormation(t.db, context(), { jobId, personToken: person.subjectToken });
    expect(await formationOf(jobA.id)).toBe(true);
    expect(await formationOf(jobB.id)).toBe(true);
    expect(await formationOf(jobC.id)).toBe(false);

    const options = await listFormedInterestPairJobsByPersonId(
      t.db,
      context(),
      { side: "staff", personId: null },
      {
        personId: person.id,
      },
    );
    expect(options.map((option) => option.jobId).sort()).toEqual([jobA.id, jobB.id].sort());

    // arm-inbound reads the CURRENT fold: a withdrawal un-forms the pair
    // (the exposure arm, a permanent log, is untouched by verbs).
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "withdrawn",
      personToken: person.subjectToken,
      jobId: jobB.id,
      occurredAt: at(10),
    });
    expect(await formationOf(jobB.id)).toBe(false);
    expect(
      (
        await listFormedInterestPairJobsByPersonId(
          t.db,
          context(),
          { side: "staff", personId: null },
          { personId: person.id },
        )
      ).map((option) => option.jobId),
    ).toEqual([jobA.id]);

    // Fail closed: an unknown person yields [].
    expect(
      await listFormedInterestPairJobsByPersonId(
        t.db,
        context(),
        { side: "staff", personId: null },
        {
          personId: crypto.randomUUID(),
        },
      ),
    ).toEqual([]);
  });
});

/**
 * The premise on the staff face (ADR-0143, ADR-0149): a proposal is a staff
 * member's move, so whether a person stands inside its premise is read over
 * the jobs that member can see. A pair formed only on an assignee-only job
 * is, to everyone but the job's people, no pair — the reads and the refusal
 * are the ones a person the organization never met gets.
 */
describe("only connections visible to the proposing staff member establish eligibility (ADR-0143, ADR-0149)", () => {
  const readyResume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Ready Person" },
    work: [{ name: "Acme", position: "Developer" }],
    desiredLocations: ["JP-13"],
    mobility: "open_to_move",
    openToWork: true,
  } as unknown as CandidateProfile;
  const staff = (person: { id: string } | null): JobPostingViewer => ({
    side: "staff",
    personId: person?.id ?? null,
  });
  const ready = (name: string) => seedPerson({ name, resume: readyResume });

  /**
   * An organization with a job everyone sees and a job only its assignee
   * sees, three staff members, and one person per way of standing with the
   * organization: on the assignee-only job alone (shown by the engine, or by
   * their own interested), on the open job, on both, and on none.
   */
  async function seedWorld() {
    const [assignee, member, admin] = [
      await seedPerson({ name: "Assignee" }),
      await seedPerson({ name: "Member" }),
      await seedPerson({ name: "Admin" }),
    ];
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: assignee.id, role: "member" },
      { organizationId, personId: member.id, role: "member" },
      { organizationId, personId: admin.id, role: "admin" },
    ]);
    const open = await seedJob();
    const held = await seedJob();
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, held.id));
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId: held.id, personId: assignee.id, role: "owner" });

    const [shown, answered, onOpen, onBoth, stranger] = [
      await ready("Shown On Held"),
      await ready("Answered Held"),
      await ready("On Open"),
      await ready("On Both"),
      await ready("Stranger"),
    ];
    await seedPairExposure({ personToken: shown.subjectToken, jobId: held.id });
    await recordInterest(t.db, context(), {
      actorToken: answered.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: answered.subjectToken,
      jobId: held.id,
      occurredAt: at(0),
    });
    await seedPairExposure({ personToken: onOpen.subjectToken, jobId: open.id });
    await seedPairExposure({ personToken: onBoth.subjectToken, jobId: open.id });
    await seedPairExposure({ personToken: onBoth.subjectToken, jobId: held.id });
    return { assignee, member, admin, open, held, shown, answered, onOpen, onBoth, stranger };
  }

  /** What the three premise reads answer `viewer` about one person. */
  async function readsOf(viewer: JobPostingViewer, person: { id: string; subjectToken: string }) {
    const input = { personToken: person.subjectToken };
    return {
      options: await loadProposalOptions(t.db, context(), viewer, input),
      terms: await loadProposalTermsOption(t.db, context(), viewer, input),
      picker: await listFormedInterestPairJobsByPersonId(t.db, context(), viewer, {
        personId: person.id,
      }),
    };
  }

  /** Everything a proposal writes, counted. */
  async function written() {
    return {
      offered: (await t.db.select().from(interests)).filter((row) => row.kind === "offered").length,
      agreements: (await t.db.select().from(agreements)).length,
      outcomes: (await t.db.select().from(matchOutcomes)).length,
      threads: (await t.db.select().from(threads)).length,
      deliveries: (await t.db.select().from(notificationDeliveries)).length,
    };
  }

  /** The refusal a proposal throws, as the caller can tell it apart. */
  async function refusalOf(promise: Promise<unknown>) {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(InterestRefusedError);
    const { reason, message, jobIds, terms, relayed } = error as InterestRefusedError;
    return { reason, message, jobIds, terms, relayed };
  }

  const propose = (
    actor: { id: string; subjectToken: string } | null,
    by: { subjectToken: string },
    person: { subjectToken: string },
    what: { jobIds: string[]; terms?: boolean },
  ) =>
    proposeJobs(t.db, context(), {
      actorToken: by.subjectToken,
      personToken: person.subjectToken,
      viewer: staff(actor),
      ...what,
    });

  it("hides proposal and terms rows when the only connection belongs to an invisible job", async () => {
    const w = await seedWorld();
    // A proposal standing on a job only its assignee sees counts for nobody
    // else — on a second such job, where no pair has formed, so the proposal
    // is the only fact that job holds about the person.
    const alsoHeld = await seedJob();
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, alsoHeld.id));
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId: alsoHeld.id, personId: w.assignee.id, role: "owner" });
    for (const person of [w.shown, w.answered]) {
      await propose(w.assignee, w.assignee, person, { jobIds: [alsoHeld.id] });
    }
    for (const viewer of [staff(w.member), staff(w.admin), staff(null)]) {
      const none = await readsOf(viewer, w.stranger);
      expect(none).toEqual({ options: [], terms: null, picker: [] });
      expect(await readsOf(viewer, w.shown)).toEqual(none);
      expect(await readsOf(viewer, w.answered)).toEqual(none);
    }
  });

  it("rejects proposals based solely on hidden connections like unconnected pairs without writes", async () => {
    const w = await seedWorld();
    const before = await written();
    for (const what of [{ jobIds: [w.open.id] }, { jobIds: [], terms: true }]) {
      for (const actor of [w.member, w.admin, null]) {
        const none = await refusalOf(propose(actor, w.member, w.stranger, what));
        expect(none.reason).toBe("pair_not_formed");
        expect(await refusalOf(propose(actor, w.member, w.shown, what))).toEqual(none);
        expect(await refusalOf(propose(actor, w.member, w.answered, what))).toEqual(none);
      }
    }
    // The one writer of a proposal's row reads the premise as the same viewer.
    const offer = (person: { subjectToken: string }) =>
      recordInterest(t.db, context(), {
        actorToken: w.member.subjectToken,
        direction: "job_to_person",
        kind: "offered",
        personToken: person.subjectToken,
        jobId: w.open.id,
        viewer: staff(w.member),
      });
    expect(await refusalOf(offer(w.shown))).toEqual(await refusalOf(offer(w.stranger)));
    expect(await written()).toEqual(before);
  });

  it("assignees can read and propose, administrators inherit access on departure and other staff remain unaffected", async () => {
    const w = await seedWorld();
    const asAssignee = await readsOf(staff(w.assignee), w.shown);
    expect(asAssignee.options.map((option) => option.jobId).sort()).toEqual(
      [w.open.id, w.held.id].sort(),
    );
    expect(asAssignee.terms).toEqual({ current: null });
    expect(asAssignee.picker).toEqual([{ jobId: w.held.id, title: w.held.title }]);
    const proposed = await propose(w.assignee, w.assignee, w.answered, {
      jobIds: [w.open.id],
      terms: true,
    });
    expect(proposed.jobs).toMatchObject([{ jobId: w.open.id, state: "waiting" }]);
    expect(proposed.terms).toMatchObject({ state: "waiting" });

    const asMember = await readsOf(staff(w.member), w.shown);
    await removeOrgMember(t.db, { organizationId }, { personId: w.assignee.id });
    expect(await readsOf(staff(w.admin), w.shown)).toEqual(asAssignee);
    expect((await propose(w.admin, w.admin, w.shown, { jobIds: [w.held.id] })).jobs).toMatchObject([
      { jobId: w.held.id, state: "waiting" },
    ]);
    expect(await readsOf(staff(w.member), w.shown)).toEqual(asMember);
    expect(await readsOf(staff(w.assignee), w.shown)).toEqual(asMember);
    expect(
      (await refusalOf(propose(w.member, w.member, w.shown, { jobIds: [w.open.id] }))).reason,
    ).toBe("pair_not_formed");
  });

  it("public connections allow all staff to read and propose even alongside a restricted connection", async () => {
    const w = await seedWorld();
    for (const person of [w.onOpen, w.onBoth]) {
      const asMember = await readsOf(staff(w.member), person);
      expect(asMember.options.map((option) => option.jobId)).toEqual([w.open.id]);
      expect(asMember.options[0]?.origin?.kind).toBe("matched");
      expect(asMember.terms).toEqual({ current: null });
      expect(asMember.picker).toEqual([{ jobId: w.open.id, title: w.open.title }]);
      expect(await readsOf(staff(w.admin), person)).toEqual(asMember);
      expect(await readsOf(staff(null), person)).toEqual(asMember);
      // The assignee reads the same rows, and the job only they see beside them.
      const asAssignee = await readsOf(staff(w.assignee), person);
      expect(asAssignee.options.filter((option) => option.jobId !== w.held.id)).toEqual(
        asMember.options,
      );
      expect(asAssignee.terms).toEqual(asMember.terms);
    }
    expect(
      (await propose(w.member, w.member, w.onOpen, { jobIds: [w.open.id] })).jobs,
    ).toMatchObject([{ jobId: w.open.id, state: "waiting" }]);
    expect(
      (await propose(w.member, w.member, w.onBoth, { jobIds: [w.open.id], terms: true })).jobs,
    ).toMatchObject([{ jobId: w.open.id, state: "waiting" }]);
  });

  it("public proposals remain visible and allow other visible jobs and declined jobs to be proposed again", async () => {
    const w = await seedWorld();
    const other = await seedJob();
    let minute = 1;
    const proposeAt = (
      actor: { id: string; subjectToken: string },
      person: { subjectToken: string },
      jobId: string,
    ) =>
      proposeJobs(t.db, context(), {
        actorToken: actor.subjectToken,
        personToken: person.subjectToken,
        viewer: staff(actor),
        jobIds: [jobId],
        occurredAt: at(minute++),
      });
    for (const person of [w.shown, w.answered]) {
      await proposeAt(w.assignee, person, w.open.id);
      for (const viewer of [staff(w.member), staff(w.admin), staff(null)]) {
        const reads = await readsOf(viewer, person);
        expect(reads.options.map((option) => option.jobId).sort()).toEqual(
          [w.open.id, other.id].sort(),
        );
        expect(reads.options.find((option) => option.jobId === w.open.id)?.current).toMatchObject({
          state: "waiting",
        });
        expect(reads.options.find((option) => option.jobId === other.id)).toMatchObject({
          proposable: true,
          current: null,
        });
        expect(reads.terms).toEqual({ current: null });
        // The room's job picker lists formed pairs only; a proposal adds none.
        expect(reads.picker).toEqual([]);
      }
      // The assignee reads the same rows, and the job only they see beside them.
      const asMember = await readsOf(staff(w.member), person);
      const asAssignee = await readsOf(staff(w.assignee), person);
      expect(asAssignee.options.filter((option) => option.jobId !== w.held.id)).toEqual(
        asMember.options,
      );

      // A pass leaves the row on the job page and the job proposable again,
      // with nothing else standing between the person and the organization.
      expect(
        await passMatchCard(t.db, { personId: person.id, jobId: w.open.id, now: at(minute++) }),
      ).toMatchObject({ proposalPassed: true });
      const ledger = await listProposalLedgerForPersons(t.db, context(), staff(w.member), {
        personTokens: [person.subjectToken],
      });
      expect(
        ledger
          .get(person.subjectToken)
          ?.find((entry) => entry.kind === "job" && entry.jobId === w.open.id)?.current.state,
      ).toBe("passed");
      expect(
        (await readsOf(staff(w.member), person)).options.find(
          (option) => option.jobId === w.open.id,
        )?.current,
      ).toMatchObject({ state: "passed" });
      expect((await proposeAt(w.member, person, w.open.id)).jobs).toMatchObject([
        { jobId: w.open.id, state: "waiting" },
      ]);
      expect((await proposeAt(w.member, person, other.id)).jobs).toMatchObject([
        { jobId: other.id, state: "waiting" },
      ]);
    }
  });
});

/**
 * The terms row and the job page's ledger read the pair's agreement records
 * as their reader holds them (ADR-0149): a record exists for whoever can
 * read its chat and for the seat's staff — the agreement seat's one rule —
 * and for anyone else it is no record.
 */
describe("derive terms rows in both views only from accessible agreement seats (ADR-0149, ADR-0229)", () => {
  const readyResume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Ready Person" },
    work: [{ name: "Acme", position: "Developer" }],
    desiredLocations: ["JP-13"],
    mobility: "open_to_move",
    openToWork: true,
  } as unknown as CandidateProfile;
  type Staff = { id: string; subjectToken: string };
  const staff = (person: { id: string } | null): JobPostingViewer => ({
    side: "staff",
    personId: person?.id ?? null,
  });

  /**
   * A job everyone sees and a job only its assignee sees; an assignee, a
   * member and an admin. Every person seeded by `met` is on the open job
   * too, so the proposal's premise holds for every reader.
   */
  async function seedWorld() {
    const [assignee, member, admin] = [
      await seedPerson({ name: "Assignee" }),
      await seedPerson({ name: "Member" }),
      await seedPerson({ name: "Admin" }),
    ];
    await t.db.insert(orgMemberships).values([
      { organizationId, personId: assignee.id, role: "member" },
      { organizationId, personId: member.id, role: "member" },
      { organizationId, personId: admin.id, role: "admin" },
    ]);
    const open = await seedJob();
    const held = await seedJob();
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, held.id));
    await t.db
      .insert(jobStaffAssignments)
      .values({ organizationId, jobId: held.id, personId: assignee.id, role: "owner" });
    return { assignee, member, admin, open, held };
  }
  type World = Awaited<ReturnType<typeof seedWorld>>;

  async function met(w: World, name: string) {
    const person = await seedPerson({ name, resume: readyResume });
    await seedPairExposure({ personToken: person.subjectToken, jobId: w.open.id });
    return person;
  }

  /** The pair's chat, opened by the mutual on `job`. */
  async function chatOn(job: { id: string }, person: { id: string }, by: Staff) {
    await reachMutualForTest(t.db, {
      personId: person.id,
      jobId: job.id,
      employerToken: by.subjectToken,
    });
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
    if (room === undefined) throw new Error("the mutual did not open the pair's chat");
    return room.id;
  }

  /** Terms recorded in the chat by `by`, then answered (or left waiting). */
  async function recordIn(
    threadId: string,
    person: { subjectToken: string },
    by: Staff,
    answer: "proceed" | "decline" | null,
  ) {
    const recorded = await recordAgreement(t.db, context(), { actorPersonId: by.id, threadId });
    if (answer !== null) {
      await answerAgreement(t.db, {
        personToken: person.subjectToken,
        agreementId: recorded.agreementId,
        answer,
      });
    }
    return recorded.agreementId;
  }

  const proposeTerms = (by: Staff, person: { subjectToken: string }) =>
    proposeJobs(t.db, context(), {
      actorToken: by.subjectToken,
      personToken: person.subjectToken,
      viewer: staff(by),
      jobIds: [],
      terms: true,
    });

  const termsOf = (viewer: JobPostingViewer, person: { subjectToken: string }) =>
    loadProposalTermsOption(t.db, context(), viewer, { personToken: person.subjectToken });

  /** The ledger's terms rows of the persons, by token — a person without one is absent. */
  async function ledgerTermsOf(viewer: JobPostingViewer, people: { subjectToken: string }[]) {
    const ledger = await listProposalLedgerForPersons(t.db, context(), viewer, {
      personTokens: people.map((person) => person.subjectToken),
    });
    return Object.fromEntries(
      people.flatMap((person) => {
        const terms = (ledger.get(person.subjectToken) ?? []).filter(
          (entry) => entry.kind === "terms",
        );
        return terms.length === 0 ? [] : [[person.subjectToken, terms.map((e) => e.current.state)]];
      }),
    );
  }

  /** The readers the held job's chat is not theirs to read, while its assignee remains. */
  const notAdmitted = (w: World) => [staff(w.member), staff(w.admin), staff(null)];

  it("hides pending, accepted and declined records from unauthorized staff and returns state and conversation to assignees", async () => {
    const w = await seedWorld();
    const cases = [
      { person: await met(w, "Waiting"), answer: null, state: "waiting" },
      { person: await met(w, "Proceeded"), answer: "proceed", state: "mutual" },
      { person: await met(w, "Declined"), answer: "decline", state: "passed" },
    ] as const;
    const people = cases.map((c) => c.person);
    const threadIds = new Map<string, string>();
    for (const { person } of cases)
      threadIds.set(person.id, await chatOn(w.held, person, w.assignee));
    for (const viewer of notAdmitted(w)) {
      for (const person of people) expect(await termsOf(viewer, person)).toEqual({ current: null });
      expect(await ledgerTermsOf(viewer, people)).toEqual({});
    }

    for (const { person, answer } of cases) {
      await recordIn(threadIds.get(person.id) as string, person, w.assignee, answer);
    }

    for (const viewer of notAdmitted(w)) {
      for (const person of people) expect(await termsOf(viewer, person)).toEqual({ current: null });
      expect(await ledgerTermsOf(viewer, people)).toEqual({});
    }
    for (const { person, state } of cases) {
      const row = await termsOf(staff(w.assignee), person);
      expect(row?.current?.state).toBe(state);
      if (state === "mutual") {
        expect(row?.current).toMatchObject({ threadId: threadIds.get(person.id) });
      }
    }
    expect(await ledgerTermsOf(staff(w.assignee), people)).toEqual(
      Object.fromEntries(cases.map((c) => [c.person.subjectToken, [c.state]])),
    );

    // Once no assignee remains the job is the admins': the admin reads what the assignee read.
    const asAssignee = await Promise.all(
      people.map((person) => termsOf(staff(w.assignee), person)),
    );
    const ledgerAsAssignee = await ledgerTermsOf(staff(w.assignee), people);
    await removeOrgMember(t.db, { organizationId }, { personId: w.assignee.id });
    expect(await Promise.all(people.map((person) => termsOf(staff(w.admin), person)))).toEqual(
      asAssignee,
    );
    expect(await ledgerTermsOf(staff(w.admin), people)).toEqual(ledgerAsAssignee);
    for (const viewer of [staff(w.member), staff(null)]) {
      for (const person of people) expect(await termsOf(viewer, person)).toEqual({ current: null });
      expect(await ledgerTermsOf(viewer, people)).toEqual({});
    }
  });

  it("falls back to the earlier public agreement when the latest one is inaccessible", async () => {
    const w = await seedWorld();
    const person = await met(w, "Passed Then Agreed");
    const first = await proposeTerms(w.member, person);
    await answerProposal(t.db, {
      personToken: person.subjectToken,
      organizationId,
      agreementId: first.terms?.agreementId as string,
      answer: "pass",
    });
    const older = await termsOf(staff(w.member), person);
    expect(older?.current?.state).toBe("passed");
    for (const viewer of [staff(w.assignee), staff(w.admin), staff(null)]) {
      expect(await termsOf(viewer, person)).toEqual(older);
    }

    const threadId = await chatOn(w.held, person, w.assignee);
    const agreementId = await recordIn(threadId, person, w.assignee, "proceed");

    for (const viewer of notAdmitted(w)) {
      expect(await termsOf(viewer, person)).toEqual(older);
      expect(await ledgerTermsOf(viewer, [person])).toEqual({ [person.subjectToken]: ["passed"] });
    }
    expect((await termsOf(staff(w.assignee), person))?.current).toMatchObject({
      state: "mutual",
      threadId,
    });
    expect(await ledgerTermsOf(staff(w.assignee), [person])).toEqual({
      [person.subjectToken]: ["mutual"],
    });
    await endSelection(
      t.db,
      { side: "candidate", personId: person.id },
      { seat: { kind: "agreement", agreementId } },
    );
    expect(await termsOf(staff(w.assignee), person)).toEqual({ current: null });
    expect(await ledgerTermsOf(staff(w.assignee), [person])).toEqual({});
    expect(await termsOf(staff(w.member), person)).toEqual(older);
    expect(await ledgerTermsOf(staff(w.member), [person])).toEqual({
      [person.subjectToken]: ["passed"],
    });
  });

  it("the proposing seat assignee sees their own state without a link to an inaccessible conversation", async () => {
    const w = await seedWorld();
    const person = await met(w, "Proposed By Member");
    const threadId = await chatOn(w.held, person, w.assignee);
    const proposed = await proposeTerms(w.member, person);
    await answerProposal(t.db, {
      personToken: person.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    expect(
      first(await t.db.select({ threadId: agreements.threadId }).from(agreements)).threadId,
    ).toBe(threadId);

    expect((await termsOf(staff(w.member), person))?.current).toMatchObject({
      state: "mutual",
      threadId: null,
    });
    expect(await ledgerTermsOf(staff(w.member), [person])).toEqual({
      [person.subjectToken]: ["mutual"],
    });
    for (const viewer of [staff(w.admin), staff(null)]) {
      expect(await termsOf(viewer, person)).toEqual({ current: null });
      expect(await ledgerTermsOf(viewer, [person])).toEqual({});
    }
    expect((await termsOf(staff(w.assignee), person))?.current).toMatchObject({
      state: "mutual",
      threadId,
    });
  });

  it("all staff see the same state and conversation for public jobs and job-independent proposals", async () => {
    const w = await seedWorld();
    const onOpen = await met(w, "Agreed On Open");
    const openThreadId = await chatOn(w.open, onOpen, w.admin);
    await recordIn(openThreadId, onOpen, w.admin, "proceed");
    const born = await met(w, "Proposal Born");
    const proposed = await proposeTerms(w.member, born);
    const waiting = await termsOf(staff(w.member), born);
    expect(waiting?.current?.state).toBe("waiting");
    for (const viewer of [staff(w.assignee), staff(w.admin), staff(null)]) {
      expect(await termsOf(viewer, born)).toEqual(waiting);
    }
    await answerProposal(t.db, {
      personToken: born.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    const bornThread = await findOpenThreadForPair(t.db, { organizationId, personId: born.id });

    const asMember = {
      onOpen: await termsOf(staff(w.member), onOpen),
      born: await termsOf(staff(w.member), born),
      ledger: await ledgerTermsOf(staff(w.member), [onOpen, born]),
    };
    expect(asMember.onOpen?.current).toMatchObject({ state: "mutual", threadId: openThreadId });
    expect(asMember.born?.current).toMatchObject({ state: "mutual", threadId: bornThread?.id });
    expect(asMember.ledger).toEqual({
      [onOpen.subjectToken]: ["mutual"],
      [born.subjectToken]: ["mutual"],
    });
    for (const viewer of [staff(w.assignee), staff(w.admin), staff(null)]) {
      expect({
        onOpen: await termsOf(viewer, onOpen),
        born: await termsOf(viewer, born),
        ledger: await ledgerTermsOf(viewer, [onOpen, born]),
      }).toEqual(asMember);
    }
  });
});

describe("proposal flow through proposeJobs, answerProposal, picker and origins", () => {
  /** A resume the engine's eligibility predicate admits (material, a desired location and an intention). */
  const readyResume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Ready Person" },
    work: [{ name: "Acme", position: "Developer" }],
    desiredLocations: ["JP-13"],
    mobility: "open_to_move",
    openToWork: true,
  } as unknown as CandidateProfile;
  const STAFF = { side: "staff", personId: null } as const;

  async function seedProposable() {
    const person = await seedPerson({ name: "Ready Person", resume: readyResume });
    const employer = await seedPerson({ name: "Hiring Member" });
    const jobA = await seedJob();
    const jobB = await seedJob();
    const jobC = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: jobA.id });
    return { person, employer, jobA, jobB, jobC };
  }

  it("AC1: three proposals atomically create three waiting offers with only a proposal notification", async () => {
    const { person, employer, jobA, jobB, jobC } = await seedProposable();
    const result = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id, jobB.id, jobC.id],
      occurredAt: at(0),
    });
    expect(result.jobs.map((job) => job.state)).toEqual(["waiting", "waiting", "waiting"]);
    const rows = await t.db.select().from(interests);
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((row) => `${row.direction}:${row.kind}`))).toEqual(
      new Set(["job_to_person:offered"]),
    );
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries.every((d) => d.recipientToken === person.subjectToken)).toBe(true);
    expect(deliveries.every((d) => d.kind !== "mutual_interest")).toBe(true);
    expect(result.notificationsPublished).toBe(true);
  });

  it("R2: rejects empty, duplicate, draft, foreign, unconnected or excluded proposals without writes", async () => {
    const { person, employer, jobA } = await seedProposable();
    const propose = (personToken: string, jobIds: string[]) =>
      proposeJobs(t.db, context(), { actorToken: employer.subjectToken, personToken, jobIds });
    await expect(propose(person.subjectToken, [])).rejects.toThrow(RangeError);
    await expect(propose(person.subjectToken, [jobA.id, jobA.id])).rejects.toThrow(RangeError);
    const draft = await seedJob({ publishedAt: null });
    await expectRefusal(propose(person.subjectToken, [jobA.id, draft.id]), "job_not_found");
    const foreign = await seedJob({ organizationId: otherOrganizationId });
    await expectRefusal(propose(person.subjectToken, [foreign.id]), "job_not_found");
    const stranger = await seedPerson({ name: "Stranger", resume: readyResume });
    await expectRefusal(propose(stranger.subjectToken, [jobA.id]), "pair_not_formed");
    // The person's refusal of the organization answers like any excluded
    // job: the answer never names the refusal (ADR-0137).
    await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: organizationId });
    await expectRefusal(propose(person.subjectToken, [jobA.id]), "cannot_propose");
    expect(await t.db.select().from(interests)).toHaveLength(0);
  });

  it("cannot_propose lists only excluded job IDs without reasons and prevents partial writes", async () => {
    const { person, employer, jobA, jobB } = await seedProposable();
    // An active selection record on jobB makes every OTHER job ineligible for
    // the engine (ADR-0136's one-active-pair gate) — the same predicate
    // decides what the employer may propose.
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobB.id,
      occurredAt: at(0),
    });
    await openCandidacyForTest(t.db, { personId: person.id, jobId: jobB.id });
    const before = (await t.db.select().from(interests)).length;
    const error = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id, jobB.id],
    }).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(error?.reason).toBe("cannot_propose");
    expect(error?.jobIds).toEqual([jobA.id]);
    expect(error?.message).not.toMatch(/candidacy|selection|record/);
    expect(await t.db.select().from(interests)).toHaveLength(before);
    // The picker mirrors the gate: jobA unproposable, jobB proposable.
    const options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    expect(options.find((o) => o.jobId === jobA.id)?.proposable).toBe(false);
    expect(options.find((o) => o.jobId === jobB.id)?.proposable).toBe(true);
  });

  it("private rejection rules yield cannot_propose with only the job ID until disabled", async () => {
    const { person, employer, jobA } = await seedProposable();
    // A published on-site posting of the organization, and the person's LIVE
    // compiled rule rejecting jobs without full remote work — the eligibility guard
    // (job→persons) reads the rule in SQL, so the proposal choke refuses the
    // job exactly as the engine would never serve it (product canon §3 4.).
    const onSite = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "On-site role",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "On-site role",
            description: "Five days in the office.",
            hiringOrganization: { name: "matchwire" },
            remote: "none",
          },
          publishedAt: new Date(),
        })
        .returning(),
    );
    const rule = first(
      await t.db
        .insert(candidatePrivateConditions)
        .values({
          personId: person.id,
          text: "Decline jobs without full remote work",
          position: 0,
          classification: "auto",
          enabled: true,
          rule: { kind: "reject", when: [{ field: "remote", anyOf: ["none", "hybrid"] }] },
        })
        .returning(),
    );
    const before = (await t.db.select().from(interests)).length;
    const propose = () =>
      proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobA.id, onSite.id],
        occurredAt: at(0),
      });
    const error = await propose().then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(error?.reason).toBe("cannot_propose");
    expect(error?.jobIds).toEqual([onSite.id]);
    // No reason, and no vocabulary of the rule's — the employer learns only that the proposal failed.
    expect(error?.message).not.toMatch(/condition|rule|remote|条件|リモート/);
    expect(await t.db.select().from(interests)).toHaveLength(before);
    const options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    expect(options.find((o) => o.jobId === onSite.id)?.proposable).toBe(false);
    expect(options.find((o) => o.jobId === jobA.id)?.proposable).toBe(true);

    // The switch is the person's: a paused row contributes nothing, and the same input goes through.
    await t.db
      .update(candidatePrivateConditions)
      .set({ enabled: false })
      .where(eq(candidatePrivateConditions.id, rule.id));
    const result = await propose();
    expect(result.jobs.map((job) => job.state)).toEqual(["waiting", "waiting"]);
    expect(await t.db.select().from(interests)).toHaveLength(before + 2);
  });

  it("job rejection rules yield cannot_propose with only the job ID until disabled", async () => {
    const { person, employer, jobA } = await seedProposable();
    // The person's registered wish lies within full remote, and `ruled` holds the staff's own LIVE
    // compiled rule excluding applicants seeking full remote work — the job-to-person guard reads
    // it in SQL, so the proposal choke refuses the job exactly as the engine would never serve
    // it. The message is the same as for the candidate's private condition: no
    // reason, no vocabulary of the rule's — the surface that would explain it is a separate issue.
    await t.db
      .update(persons)
      .set({
        resume: {
          ...readyResume,
          desiredOfficeFrequency: { min: "remote_only", max: "office_monthly" },
        } as never,
      })
      .where(eq(persons.id, person.id));
    const ruled = await seedJob();
    const rule = first(
      await t.db
        .insert(jobConditions)
        .values({
          organizationId,
          jobId: ruled.id,
          text: "Exclude applicants seeking full remote work",
          position: 0,
          classification: "auto",
          enabled: true,
          rule: { when: [{ field: "remote", anyOf: ["full"] }] },
        })
        .returning(),
    );
    const before = (await t.db.select().from(interests)).length;
    const propose = () =>
      proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobA.id, ruled.id],
        occurredAt: at(0),
      });
    const error = await propose().then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(error?.reason).toBe("cannot_propose");
    expect(error?.jobIds).toEqual([ruled.id]);
    expect(error?.message).not.toMatch(/condition|rule|remote|条件|リモート/);
    expect(await t.db.select().from(interests)).toHaveLength(before);
    const options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    expect(options.find((o) => o.jobId === ruled.id)?.proposable).toBe(false);
    expect(options.find((o) => o.jobId === jobA.id)?.proposable).toBe(true);

    // The switch is the staff's: a paused row contributes nothing, and the same input goes through.
    await t.db.update(jobConditions).set({ enabled: false }).where(eq(jobConditions.id, rule.id));
    const result = await propose();
    expect(result.jobs.map((job) => job.state)).toEqual(["waiting", "waiting"]);
    expect(await t.db.select().from(interests)).toHaveLength(before + 2);
  });

  it("rechecks the canonical job before accepting a standing offer and leaves no side effects on refusal", async () => {
    const { person, employer, jobA } = await seedProposable();
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id],
      occurredAt: at(0),
    });
    const before = await t.db.select().from(notificationDeliveries);
    const disclosures = await t.db.select().from(disclosureEvents);
    const answer = (paused: boolean) =>
      recordInterest(t.db, null, {
        actorToken: person.subjectToken,
        personToken: person.subjectToken,
        jobId: jobA.id.toUpperCase(),
        direction: "person_to_job",
        kind: "interested",
        occurredAt: at(1),
        organizationMatchingPaused: async (owner, tx, id) => {
          expect([owner, id]).toEqual([organizationId, jobA.id]);
          expect(typeof tx.rollback).toBe("function");
          return paused;
        },
      });
    await expectRefusal(answer(true), "job_not_accepting");
    expect(await t.db.select().from(interests)).toHaveLength(1);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
    expect(await t.db.select().from(threads)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toEqual(before);
    expect(await t.db.select().from(disclosureEvents)).toEqual(disclosures);
    expect((await answer(false)).state.mutual).toBe(true);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(1);
  });

  it("already_proposed blocks waiting and mutual pairs while a new offer reopens a passed pair", async () => {
    const { person, employer, jobA, jobB } = await seedProposable();
    const propose = (jobIds: string[], minutes: number) =>
      proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds,
        occurredAt: at(minutes),
      });
    await propose([jobA.id, jobB.id], 0);
    const waiting = await propose([jobA.id], 1).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(waiting?.reason).toBe("already_proposed");
    expect(waiting?.jobIds).toEqual([jobA.id]);

    // interested on the card → mutual: still already_proposed.
    const answered = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobA.id,
      occurredAt: at(2),
    });
    expect(answered.state.mutual).toBe(true);
    const answeredThreadId = answered.openedThread?.id;
    expect(answeredThreadId).toEqual(expect.any(String));
    await expectRefusal(propose([jobA.id], 3), "already_proposed");

    // pass on the card → the employer may propose again, and the pair is open again.
    const passed = await passMatchCard(t.db, { personId: person.id, jobId: jobB.id, now: at(4) });
    expect(passed).toMatchObject({ proposalPassed: true });
    expect(await t.db.select().from(threads)).toHaveLength(1);
    expect(
      (await t.db.select().from(interests)).filter(
        (row) => row.jobId === jobB.id && row.direction === "person_to_job",
      ),
    ).toMatchObject([{ kind: "passed" }]);
    let options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    expect(options.find((o) => o.jobId === jobB.id)?.current).toMatchObject({ state: "passed" });
    expect(options.find((o) => o.jobId === jobA.id)?.current).toMatchObject({
      state: "mutual",
      threadId: answeredThreadId,
    });
    // The re-proposal is a NEW question: the person's agent wakes, the job's
    // fit re-judges, and the delivery re-issues idempotently — a repeat on
    // the standing offer would move nothing (proposalReopens).
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const again = await propose([jobB.id], 5);
    expect(again.jobs[0]?.state).toBe("waiting");
    const woken = await t.db.execute(
      sql`SELECT tasks.identifier AS task
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier IN (${PERSON_CYCLE_TASK}, ${JOB_FIT_REJUDGE_TASK})`,
    );
    expect(new Set(woken.rows.map((row) => row.task))).toEqual(
      new Set([PERSON_CYCLE_TASK, JOB_FIT_REJUDGE_TASK]),
    );
    const reissued = await publishInterestNotifications(
      t.db,
      context(),
      again.jobs[0]?.interestId as string,
    );
    expect(reissued).toHaveLength(1);
    options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    expect(options.find((o) => o.jobId === jobB.id)?.current).toMatchObject({ state: "waiting" });
    // A pass never notifies and never reaches the counterpart as a negative.
    const kinds = (await t.db.select().from(notificationDeliveries)).map((d) => d.kind);
    expect(kinds.filter((kind) => kind === "mutual_interest")).toHaveLength(2);
  });

  it("candidate interest from the job page restores mutuality after a pass without overwriting history", async () => {
    const { person, employer, jobA } = await seedProposable();
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id],
      occurredAt: at(0),
    });
    expect(
      await passMatchCard(t.db, { personId: person.id, jobId: jobA.id, now: at(1) }),
    ).toMatchObject({ proposalPassed: true });
    const revived = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobA.id,
      occurredAt: at(2),
    });
    expect(revived.state.mutual).toBe(true);
    expect(await t.db.select().from(interests)).toHaveLength(3);
  });

  it("passing adds a passed row only for open proposals, otherwise returns null without writes and never accepts a rationale", async () => {
    const { person, employer, jobA } = await seedProposable();
    const pass = (jobId: string) => passMatchCard(t.db, { personId: person.id, jobId });
    // No open card and no open proposal: nothing to pass, nothing written.
    expect(await pass(jobA.id)).toBeNull();
    expect(await t.db.select().from(interests)).toHaveLength(0);
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id],
      occurredAt: at(0),
    });
    expect(await pass(jobA.id)).toMatchObject({ proposalPassed: true });
    // Answered once: the proposal is no standing question any more.
    expect(await pass(jobA.id)).toBeNull();
    expect(await t.db.select().from(interests)).toHaveLength(2);
    await expectRefusal(
      recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "passed",
        personToken: person.subjectToken,
        jobId: jobA.id,
        rationale: "Reason",
      }),
      "rationale_not_allowed",
    );
  });

  it("relays the organization rejection for the first unselected job without offers and permits mutuality for preselected jobs", async () => {
    const { person, employer, jobA, jobB } = await seedProposable();
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobB.id,
      occurredAt: at(0),
    });
    const refused = (jobIds: string[]) =>
      proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds,
        organizationRefusal: async () => ({
          reason: "test_ee_org_refusal",
          message: "test-ee refuses the organization",
        }),
        occurredAt: at(1),
      });
    const error = await refused([jobB.id, jobA.id]).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(error).toBeInstanceOf(InterestRefusedError);
    expect(error?.reason).toBe("test_ee_org_refusal");
    expect(error?.message).toBe("test-ee refuses the organization");
    expect(error?.relayed).toBe(true);
    expect(error?.jobIds).toEqual([jobA.id]);
    expect(error?.terms).toBeUndefined();
    expect((await t.db.select().from(interests)).filter((r) => r.kind === "offered")).toHaveLength(
      0,
    );
    // The inbound pair alone passes and completes mutual on the spot (AC7 d).
    const inbound = await refused([jobB.id]);
    expect(inbound.jobs[0]?.state).toBe("mutual");
    expect(inbound.openedThread).toBeDefined();
  });

  it("organization rejection takes precedence without checking job rules or writing rows", async () => {
    const { person, employer, jobA } = await seedProposable();
    const asked: string[] = [];
    const error = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id],
      occurredAt: at(1),
      organizationRefusal: async () => ({
        reason: "test_ee_org_refusal",
        message: "test-ee refuses the organization",
      }),
      jobRefusal: async (jobId) => {
        asked.push(jobId);
        return { reason: "test_ee_job_refusal", message: "test-ee closes this one job" };
      },
    }).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(error?.reason).toBe("test_ee_org_refusal");
    expect(error?.relayed).toBe(true);
    expect(error?.jobIds).toEqual([jobA.id]);
    expect(asked).toEqual([]);
    expect((await t.db.select().from(interests)).filter((r) => r.kind === "offered")).toHaveLength(
      0,
    );
    // `null` is the accepting answer, the same as absence: the job's arm is asked.
    const accepted = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id],
      occurredAt: at(1),
      organizationRefusal: async () => null,
      jobRefusal: async (jobId) => {
        asked.push(jobId);
        return null;
      },
    });
    expect(accepted.jobs[0]?.state).toBe("waiting");
    expect(asked).toEqual([jobA.id]);
  });

  describe("an organization refusal marked for chosen jobs", () => {
    const MARKED = {
      reason: "test_ee_org_refusal",
      message: "test-ee refuses the organization",
      appliesToChosenJobs: true,
    } as const;
    const chooses = (person: { subjectToken: string }, job: { id: string }, minutes: number) =>
      recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: job.id,
        occurredAt: at(minutes),
      });
    const refusalFrom = (work: Promise<unknown>) =>
      work.then(
        () => undefined,
        (e: unknown) => e as InterestRefusedError,
      );
    const offeredRows = async () =>
      (await t.db.select().from(interests)).filter((row) => row.kind === "offered");

    it("refuses a job the person chose first with the caller's word, sentence and job, and writes nothing", async () => {
      const { person, employer, jobA } = await seedProposable();
      await chooses(person, jobA, 0);
      const error = await refusalFrom(
        proposeJobs(t.db, context(), {
          actorToken: employer.subjectToken,
          personToken: person.subjectToken,
          jobIds: [jobA.id],
          occurredAt: at(1),
          organizationRefusal: async () => MARKED,
        }),
      );
      expect(error).toBeInstanceOf(InterestRefusedError);
      expect(error).toMatchObject({
        reason: MARKED.reason,
        message: MARKED.message,
        jobIds: [jobA.id],
        relayed: true,
      });
      expect(await offeredRows()).toHaveLength(0);
      expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
      expect(await t.db.select().from(threads)).toHaveLength(0);
    });

    it("rejects the whole batch on a chosen job stop even alongside an unmarked refusal", async () => {
      const { person, employer, jobA, jobB } = await seedProposable();
      await chooses(person, jobB, 0);
      const jobStop = { reason: "job_stop", message: "Paused" };
      const jobRefusals = new Map([[jobB.id, jobStop]]);
      const hold = { reason: "hold", message: "Waiting" };
      for (const refusal of [null, hold, MARKED]) {
        const error = await refusalFrom(
          proposeJobs(t.db, context(), {
            actorToken: employer.subjectToken,
            personToken: person.subjectToken,
            jobIds: [jobB.id, jobA.id],
            terms: true,
            occurredAt: at(1),
            organizationRefusal: async (_, hasChosenJobs) => {
              expect(hasChosenJobs).toBe(true);
              return { refusal, jobRefusals };
            },
          }),
        );
        expect(error).toMatchObject({
          reason: refusal === MARKED ? MARKED.reason : jobStop.reason,
          jobIds: [jobB.id],
          relayed: true,
        });
      }
      expect(await offeredRows()).toHaveLength(0);
      expect(await t.db.select().from(agreements)).toHaveLength(0);
      expect(await t.db.select().from(threads)).toHaveLength(0);
    });

    it("lets a chosen job through for a pair already mutual on another job, and still refuses a job the person did not choose", async () => {
      const { person, employer, jobA, jobB, jobC } = await seedProposable();
      const propose = (jobId: string, minutes: number, refuses: boolean) =>
        proposeJobs(t.db, context(), {
          actorToken: employer.subjectToken,
          personToken: person.subjectToken,
          jobIds: [jobId],
          occurredAt: at(minutes),
          ...(refuses && {
            organizationRefusal: async () => ({
              refusal: MARKED,
              jobRefusals: new Map([[jobId, MARKED]]),
            }),
          }),
        });
      await chooses(person, jobA, 0);
      expect((await propose(jobA.id, 1, false)).jobs[0]?.state).toBe("mutual");
      await chooses(person, jobB, 2);
      expect((await propose(jobB.id, 3, true)).jobs[0]?.state).toBe("mutual");
      expect(await refusalFrom(propose(jobC.id, 4, true))).toMatchObject({
        reason: MARKED.reason,
        jobIds: [jobC.id],
      });
    });

    it("lets a chosen job through for a pair already mutual on agreed terms", async () => {
      const { person, employer, jobA } = await seedProposable();
      const by = { actorToken: employer.subjectToken, personToken: person.subjectToken };
      const terms = await proposeJobs(t.db, context(), {
        ...by,
        jobIds: [],
        terms: true,
        occurredAt: at(0),
      });
      const agreementId = terms.terms?.agreementId;
      if (agreementId === undefined) throw new Error("the terms were not proposed");
      await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId,
        answer: "interested",
        occurredAt: at(1),
      });
      await chooses(person, jobA, 2);
      const answered = await proposeJobs(t.db, context(), {
        ...by,
        jobIds: [jobA.id],
        occurredAt: at(3),
        organizationRefusal: async () => ({
          refusal: MARKED,
          jobRefusals: new Map([[jobA.id, MARKED]]),
        }),
      });
      expect(answered.jobs[0]?.state).toBe("mutual");
    });

    it("asks once per proposal, with the writer's transaction, whatever the proposal holds", async () => {
      const { person, employer, jobA, jobB } = await seedProposable();
      await chooses(person, jobA, 0);
      const proposals = [
        { jobIds: [], terms: true },
        { jobIds: [jobA.id] },
        { jobIds: [jobA.id, jobB.id], terms: true },
      ];
      for (const proposal of proposals) {
        const handles: unknown[] = [];
        let writer: unknown;
        const error = await refusalFrom(
          t.db.transaction(async (tx) => {
            writer = tx;
            await proposeJobsInTx(tx, context(), {
              actorToken: employer.subjectToken,
              personToken: person.subjectToken,
              occurredAt: at(1),
              ...proposal,
              organizationRefusal: async (handle, hasChosenJobs) => {
                expect(hasChosenJobs).toBe(proposal.jobIds.includes(jobA.id));
                handles.push(handle);
                return MARKED;
              },
            });
          }),
        );
        expect(error?.reason).toBe(MARKED.reason);
        expect(handles).toHaveLength(1);
        expect(handles[0]).toBe(writer);
      }
    });

    it("asks after the wait for the pair's lock: a refusal committed during the wait refuses the proposal", async () => {
      const { person, employer, jobA } = await seedProposable();
      await chooses(person, jobA, 0);
      // The caller's stop is a row here: the organization's name.
      const { outcome } = await behindUncommitted(
        t,
        async (tx) => {
          await lockInterestPair(tx, organizationId, person.subjectToken);
          await tx
            .update(organizations)
            .set({ name: "Stopped" })
            .where(eq(organizations.id, organizationId));
        },
        (second) =>
          proposeJobs(second as typeof t.db, context(), {
            actorToken: employer.subjectToken,
            personToken: person.subjectToken,
            jobIds: [jobA.id],
            organizationRefusal: async (tx) => {
              const [row] = await tx
                .select({ name: organizations.name })
                .from(organizations)
                .where(eq(organizations.id, organizationId));
              return row?.name === "Stopped" ? MARKED : null;
            },
          }),
      );
      expect(outcome.error).toMatchObject({ reason: MARKED.reason, jobIds: [jobA.id] });
      expect(await offeredRows()).toHaveLength(0);
    });
  });

  it("relays the job rejection reason, message and ID without writing an offer", async () => {
    const { person, employer, jobA, jobB } = await seedProposable();
    const asked: string[] = [];
    const refusal = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobB.id, jobA.id],
      occurredAt: at(1),
      jobRefusal: async (jobId) => {
        asked.push(jobId);
        return jobId === jobA.id
          ? { reason: "test_ee_job_refusal", message: "test-ee closes this one job" }
          : null;
      },
    }).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(refusal).toBeInstanceOf(InterestRefusedError);
    expect(refusal?.reason).toBe("test_ee_job_refusal");
    expect(refusal?.message).toBe("test-ee closes this one job");
    expect(refusal?.relayed).toBe(true);
    expect(refusal?.jobIds).toEqual([jobA.id]);
    expect(refusal?.terms).toBeUndefined();
    // Asked per job, in the proposal's order, up to the refusal.
    expect(asked).toEqual([jobB.id, jobA.id]);
    expect((await t.db.select().from(interests)).filter((r) => r.kind === "offered")).toHaveLength(
      0,
    );
    // The writer's own refusals carry no `relayed`.
    const own = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [randomUUID()],
      occurredAt: at(1),
    }).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(own?.reason).toBe("job_not_found");
    expect(own?.relayed).toBeUndefined();
  });

  it("preselected jobs become mutual without consulting job rejection rules", async () => {
    const { person, employer, jobB } = await seedProposable();
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobB.id,
      occurredAt: at(0),
    });
    const asked: string[] = [];
    const inbound = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobB.id],
      occurredAt: at(1),
      jobRefusal: async (jobId) => {
        asked.push(jobId);
        return { reason: "test_ee_job_refusal", message: "test-ee closes this one job" };
      },
    });
    expect(asked).toEqual([]);
    expect(inbound.jobs[0]?.state).toBe("mutual");
    expect(inbound.openedThread).toBeDefined();
  });

  it("AC6: rejects new job_to_person interest as kind_direction_mismatch without writes and reads legacy rows as offered", async () => {
    const { person, employer, jobA } = await seedProposable();
    await expectRefusal(
      recordInterest(t.db, context(), {
        actorToken: employer.subjectToken,
        direction: "job_to_person",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: jobA.id,
      }),
      "kind_direction_mismatch",
    );
    expect(await t.db.select().from(interests)).toHaveLength(0);
    // A row written before the vocabulary landed (raw insert — the writer refuses the spelling now).
    await t.db.insert(interests).values({
      organizationId,
      provenance: "provided",
      occurredAt: at(0),
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      personToken: person.subjectToken,
      jobId: jobA.id,
      kind: "interested",
    });
    const [entry] = await listPersonInterests(t.db, person.id);
    expect(entry).toMatchObject({ jobId: jobA.id, employerInterested: true, mutual: false });
    const options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    expect(options.find((o) => o.jobId === jobA.id)?.current).toMatchObject({ state: "waiting" });
    const revived = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobA.id,
      occurredAt: at(1),
    });
    expect(revived.state.mutual).toBe(true);
  });

  it("picker lists public jobs and interest origins from matching or search and excludes unconnected people", async () => {
    const { person, employer, jobA, jobB, jobC } = await seedProposable();
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobB.id,
      occurredAt: at(0),
    });
    const origins = await listPairOriginsForPerson(t.db, context(), {
      personToken: person.subjectToken,
    });
    expect(origins.get(jobA.id)?.kind).toBe("matched");
    expect(origins.get(jobB.id)).toMatchObject({ kind: "expressed_interest", at: at(0) });
    expect(origins.has(jobC.id)).toBe(false);

    const options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    expect(options.map((o) => o.jobId).sort()).toEqual([jobA.id, jobB.id, jobC.id].sort());
    expect(options.find((o) => o.jobId === jobC.id)).toMatchObject({
      proposable: true,
      current: null,
    });
    expect(options.find((o) => o.jobId === jobC.id)?.origin).toBeUndefined();
    expect(options.find((o) => o.jobId === jobA.id)?.origin?.kind).toBe("matched");
    expect(options.every((o) => o.facts.title.length > 0)).toBe(true);

    const stranger = await seedPerson({ name: "Stranger", resume: readyResume });
    expect(
      await loadProposalOptions(t.db, context(), STAFF, { personToken: stranger.subjectToken }),
    ).toEqual([]);
    expect(
      await loadProposalOptions(t.db, context(), STAFF, { personToken: employer.subjectToken }),
    ).toEqual([]);
  });

  it("listPairOriginsForJob prefers earliest exposure over interest, agrees with person and job views and excludes bare offers and empty tokens", async () => {
    // shown: the engine showed the person under jobA (seedProposable's exposure),
    // and the employer's weak verb puts the pair on the panel.
    const { person: shown, employer, jobA, jobB } = await seedProposable();
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "saved",
      personToken: shown.subjectToken,
      jobId: jobA.id,
      occurredAt: at(1),
    });
    // inbound: interested from search, never shown.
    const inbound = await seedPerson({ name: "Inbound", resume: readyResume });
    await recordInterest(t.db, context(), {
      actorToken: inbound.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: inbound.subjectToken,
      jobId: jobA.id,
      occurredAt: at(2),
    });
    // both: interested first, shown later — exposure still wins the label.
    const both = await seedPerson({ name: "Both", resume: readyResume });
    await recordInterest(t.db, context(), {
      actorToken: both.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: both.subjectToken,
      jobId: jobA.id,
      occurredAt: at(3),
    });
    await seedPairExposure({ personToken: both.subjectToken, jobId: jobA.id });
    await seedPairExposure({ personToken: both.subjectToken, jobId: jobA.id });
    // cold: matched on jobB, proposed jobA — on jobA the pair holds nothing but the offer.
    const cold = await seedPerson({ name: "Cold", resume: readyResume });
    await seedPairExposure({ personToken: cold.subjectToken, jobId: jobB.id });
    await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: cold.subjectToken,
      jobIds: [jobA.id],
      occurredAt: at(4),
    });

    const people = [shown, inbound, both, cold];
    const tokens = people.map((p) => p.subjectToken);
    const origins = await listPairOriginsForJob(t.db, context(), {
      jobId: jobA.id,
      personTokens: tokens,
    });
    expect(origins.get(shown.subjectToken)?.kind).toBe("matched");
    expect(origins.get(inbound.subjectToken)).toEqual({ kind: "expressed_interest", at: at(2) });
    expect(origins.get(both.subjectToken)?.kind).toBe("matched");
    const exposures = await t.db
      .select({ at: impressions.occurredAt })
      .from(impressions)
      .where(eq(impressions.itemRef, both.subjectToken))
      .orderBy(asc(impressions.occurredAt));
    expect(exposures).toHaveLength(2);
    expect(origins.get(both.subjectToken)?.at).toEqual(exposures[0]?.at);
    expect(origins.has(cold.subjectToken)).toBe(false);
    expect(origins.size).toBe(3);

    // (b) The panel carries the same origin per entry.
    const entries = await listJobInterests(t.db, context(), STAFF, jobA.id);
    expect(entries.map((entry) => entry.personToken).sort()).toEqual([...tokens].sort());
    for (const entry of entries) {
      expect(entry.origin).toEqual(origins.get(entry.personToken));
    }
    expect(
      entries.find((entry) => entry.personToken === cold.subjectToken)?.origin,
    ).toBeUndefined();
    expect(entries.find((entry) => entry.personToken === cold.subjectToken)?.employer).toEqual({
      strong: "offered",
    });

    // (c) The two axes agree on every pair — the person axis's jobA value is the job axis's value.
    for (const person of people) {
      const byPerson = await listPairOriginsForPerson(t.db, context(), {
        personToken: person.subjectToken,
      });
      expect(byPerson.get(jobA.id)).toEqual(origins.get(person.subjectToken));
    }

    // (d) Empty tokens → empty map; a token the job never met → no entry.
    expect(
      await listPairOriginsForJob(t.db, context(), { jobId: jobA.id, personTokens: [] }),
    ).toEqual(new Map());
    expect(
      await listPairOriginsForJob(t.db, context(), {
        jobId: jobB.id,
        personTokens: [inbound.subjectToken],
      }),
    ).toEqual(new Map());
  });

  it("listProposalLedgerForPersons orders four states by arrival, matches picker state and omits hidden jobs and people without entries", async () => {
    const { person, employer, jobA, jobB, jobC } = await seedProposable();
    const jobD = await seedJob();
    const propose = (jobIds: string[], minutes: number, terms = false) =>
      proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds,
        terms,
        occurredAt: at(minutes),
      });
    await propose([jobA.id], 0);
    await propose([], 1, true);
    await propose([jobB.id, jobC.id], 2);
    expect(
      await passMatchCard(t.db, { personId: person.id, jobId: jobC.id, now: at(3) }),
    ).toMatchObject({ proposalPassed: true });
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: jobB.id,
      occurredAt: at(4),
    });
    await propose([jobD.id], 5);
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobD.id));
    const stranger = await seedPerson({ name: "Stranger", resume: readyResume });

    const ledger = await listProposalLedgerForPersons(t.db, context(), STAFF, {
      personTokens: [person.subjectToken, stranger.subjectToken, person.subjectToken],
    });
    expect(ledger.get(person.subjectToken)).toEqual([
      { kind: "job", jobId: jobA.id, title: jobA.title, current: { state: "waiting", at: at(0) } },
      { kind: "terms", current: { state: "waiting", at: at(1) } },
      { kind: "job", jobId: jobC.id, title: jobC.title, current: { state: "passed", at: at(3) } },
      { kind: "job", jobId: jobB.id, title: jobB.title, current: { state: "mutual", at: at(4) } },
    ]);
    expect(ledger.has(stranger.subjectToken)).toBe(false);
    expect(ledger.size).toBe(1);

    // One fact: the picker's rows say the same state at the same instant.
    const options = await loadProposalOptions(t.db, context(), STAFF, {
      personToken: person.subjectToken,
    });
    for (const row of ledger.get(person.subjectToken) ?? []) {
      if (row.kind !== "job") continue;
      expect(options.find((o) => o.jobId === row.jobId)?.current).toMatchObject(row.current);
    }
    expect(options.some((o) => o.jobId === jobD.id)).toBe(false);
    expect(
      (await loadProposalTermsOption(t.db, context(), STAFF, { personToken: person.subjectToken }))
        ?.current,
    ).toEqual({ state: "waiting", at: at(1) });

    expect(
      await listProposalLedgerForPersons(t.db, context(), STAFF, { personTokens: [] }),
    ).toEqual(new Map());
  });

  describe("job-independent terms proposals", () => {
    const proposeTerms = (
      person: { subjectToken: string },
      employer: { subjectToken: string },
      jobIds: string[],
      minutes: number,
      extra: Partial<Parameters<typeof proposeJobs>[2]> = {},
    ) =>
      proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds,
        terms: true,
        gpc: false,
        occurredAt: at(minutes),
        ...extra,
      });
    const agreementRows = () => t.db.select().from(agreements);
    const deliveriesOf = async (kind: string) =>
      (await t.db.select().from(notificationDeliveries)).filter((d) => d.kind === kind);
    const termsOption = (personToken: string) =>
      loadProposalTermsOption(t.db, context(), STAFF, { personToken });
    /** The proposal's premise plus the recorder as full staff — `agreement_answered`'s addressee. */
    async function seedStaffProposable() {
      const world = await seedProposable();
      await t.db
        .insert(orgMemberships)
        .values({ organizationId, personId: world.employer.id, role: "member" });
      return world;
    }

    it("announces one terms write after every mutual opening, even when publication fails", async () => {
      const { person, employer, jobA, jobB, jobC } = await seedProposable();
      const pair = {
        personToken: person.subjectToken,
        actorToken: employer.subjectToken,
        gpc: false,
      };
      const order: string[] = [];
      const calls = await recordSelectionCommits(onTestFinished, {
        milestone: {
          id: "opening",
          run: async ({ jobId }) => {
            await Promise.resolve();
            order.push(String(jobId));
          },
        },
        after: {
          id: "terms",
          run: async () => {
            order.push("terms");
          },
        },
      });
      await proposeJobs(t.db, context(), { ...pair, jobIds: [jobC.id], occurredAt: at(0) });
      expect(calls).toEqual([]);
      for (const job of [jobA, jobB]) {
        await recordInterest(t.db, context(), {
          actorToken: person.subjectToken,
          direction: "person_to_job",
          kind: "interested",
          personToken: person.subjectToken,
          jobId: job.id,
          occurredAt: at(1),
        });
      }
      const result = await proposeJobs(
        t.db,
        context(),
        { ...pair, jobIds: [jobA.id, jobB.id], terms: true, occurredAt: at(2) },
        [
          {
            name: "in_app",
            async deliver() {
              throw new Error("offline");
            },
          },
        ],
      );
      expect(result.notificationsPublished).toBe(false);
      expect(order).toEqual([...result.jobs.map((job) => job.jobId), "terms"]);
      expect(calls).toStrictEqual([
        {
          event: "terms_proposed",
          occurrenceId: expect.any(String),
          personId: person.id,
          organizationId,
          agreementId: result.terms?.agreementId,
          rearmed: false,
          occurredAt: at(2).toISOString(),
        },
      ]);
    });

    it("ignores a rolled back savepoint and the losing writer of a concurrent proposal", async () => {
      const { person, employer } = await seedProposable();
      const calls = await recordSelectionCommits(onTestFinished);
      const send = (db: AnyDb) =>
        proposeJobs(db, context(), {
          actorToken: employer.subjectToken,
          personToken: person.subjectToken,
          gpc: false,
          terms: true,
          jobIds: [],
        });
      await expect(
        t.db.transaction(async (tx) => {
          await send(tx);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(calls).toEqual([]);
      const writers = await Promise.allSettled([send(t.db), send(t.db)]);
      expect(writers.filter((w) => w.status === "fulfilled")).toHaveLength(1);
      expect(writers.find((w) => w.status === "rejected")?.reason).toMatchObject({
        reason: "already_proposed",
      });
      expect(calls).toMatchObject([
        { agreementId: (await agreementRows())[0]?.id, rearmed: false },
      ]);
    });

    it("AC1: terms alone create one proposer-stamped agreement without thread or interests, one deduplicated proposal_received and a waiting picker row", async () => {
      const { person, employer } = await seedProposable();
      const result = await proposeTerms(person, employer, [], 0);
      expect(result.jobs).toEqual([]);
      expect(result.terms).toMatchObject({ state: "waiting" });
      expect(result.openedThread).toBeUndefined();
      expect(result.notificationsPublished).toBe(true);
      const rows = await agreementRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: result.terms?.agreementId,
        organizationId,
        personId: person.id,
        threadId: null,
        origin: "proposal",
        recordedByPersonId: employer.id,
        recordedAt: at(0),
        answer: null,
        answeredAt: null,
      });
      expect(await t.db.select().from(interests)).toHaveLength(0);
      const deliveries = await t.db.select().from(notificationDeliveries);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]).toMatchObject({
        kind: "proposal_received",
        recipientToken: person.subjectToken,
        dedupeKey: `proposal:${organizationId}:${person.subjectToken}:${result.terms?.agreementId}`,
      });
      expect(await termsOption(person.subjectToken)).toEqual({
        current: { state: "waiting", at: at(0) },
      });
      // Outside the premise the picker has no terms row either.
      const stranger = await seedPerson({ name: "Stranger", resume: readyResume });
      expect(await termsOption(stranger.subjectToken)).toBeNull();
      expect(await termsOption(randomUUID())).toBeNull();
    });

    it("AC1: two jobs and terms create two offers and one agreement sharing one notification keyed to the first waiting job", async () => {
      const { person, employer, jobA, jobB } = await seedProposable();
      const result = await proposeTerms(person, employer, [jobA.id, jobB.id], 0);
      expect(result.jobs.map((job) => job.state)).toEqual(["waiting", "waiting"]);
      expect(result.terms?.state).toBe("waiting");
      expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual([
        "offered",
        "offered",
      ]);
      expect(await agreementRows()).toHaveLength(1);
      const deliveries = await t.db.select().from(notificationDeliveries);
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0]?.dedupeKey).toBe(
        `proposal:${organizationId}:${person.subjectToken}:${result.jobs[0]?.interestId}`,
      );
      // The terms row before the jobs does not change the picker's job rows.
      const options = await loadProposalOptions(t.db, context(), STAFF, {
        personToken: person.subjectToken,
      });
      expect(options.find((o) => o.jobId === jobA.id)?.current).toMatchObject({
        state: "waiting",
      });
    });

    it("reads the clock once for both jobs, terms and proposal_received when no timestamp is supplied", async () => {
      const { person, employer, jobA, jobB } = await seedProposable();
      const result = await proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobA.id, jobB.id],
        terms: true,
      });
      expect(result.jobs.map((job) => job.state)).toEqual(["waiting", "waiting"]);
      const offered = await t.db.select().from(interests);
      const [terms] = await agreementRows();
      const [delivery] = await deliveriesOf("proposal_received");
      const instants = [
        ...offered.map((row) => row.occurredAt.getTime()),
        terms?.recordedAt.getTime(),
        delivery?.occurredAt.getTime(),
      ];
      expect(instants).toHaveLength(4);
      expect(instants).toEqual(instants.map(() => offered[0]?.occurredAt.getTime()));
    });

    it("a proposal queued behind candidate interest succeeds and completes mutuality", async () => {
      // The candidate row precedes the proposal. Using a timestamp from before
      // the lock wait would predate that row and trigger occurred_at_out_of_order.
      const { person, employer, jobA } = await seedProposable();
      const [interested, proposed] = await queueBehindPairLock(
        t.db,
        { organizationId, personToken: person.subjectToken },
        [
          () =>
            recordInterest(t.db, context(), {
              actorToken: person.subjectToken,
              direction: "person_to_job",
              kind: "interested",
              personToken: person.subjectToken,
              jobId: jobA.id,
            }),
          () =>
            proposeJobs(t.db, context(), {
              actorToken: employer.subjectToken,
              personToken: person.subjectToken,
              jobIds: [jobA.id],
            }),
        ] as const,
      );
      expect(interested.status).toBe("fulfilled");
      if (proposed.status === "rejected") throw proposed.reason;
      expect(proposed.value.jobs).toMatchObject([{ jobId: jobA.id, state: "mutual" }]);
      const rows = await t.db.select().from(interests).orderBy(asc(interests.occurredAt));
      expect(rows.map((row) => row.kind).sort()).toEqual(["interested", "offered"]);
    });

    it("AC3: already_proposed flags pending or active terms and jobs together while allowing reproposal after decline", async () => {
      const { person, employer, jobA } = await seedProposable();
      const calls = await recordSelectionCommits(onTestFinished);
      const first = await proposeTerms(person, employer, [], 0);
      const again = await proposeTerms(person, employer, [], 1).then(
        () => undefined,
        (e: unknown) => e as InterestRefusedError,
      );
      expect(again?.reason).toBe("already_proposed");
      expect(again?.terms).toBe(true);
      expect(again?.jobIds).toEqual([]);
      // A job not yet proposed beside a standing terms row: the refusal names
      // the terms only, and nothing lands (all or none).
      const mixed = await proposeTerms(person, employer, [jobA.id], 1).then(
        () => undefined,
        (e: unknown) => e as InterestRefusedError,
      );
      expect(mixed).toMatchObject({ reason: "already_proposed", terms: true, jobIds: [] });
      expect(await t.db.select().from(interests)).toHaveLength(0);
      // Jobs and terms both standing: one refusal, both named.
      await proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobA.id],
        occurredAt: at(2),
      });
      const both = await proposeTerms(person, employer, [jobA.id], 3).then(
        () => undefined,
        (e: unknown) => e as InterestRefusedError,
      );
      expect(both).toMatchObject({ reason: "already_proposed", terms: true, jobIds: [jobA.id] });
      // A pass frees the terms row: the next proposal is a NEW record.
      await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId: first.terms?.agreementId as string,
        answer: "pass",
        occurredAt: at(4),
      });
      const second = await proposeTerms(person, employer, [], 5);
      expect(second.terms?.agreementId).not.toBe(first.terms?.agreementId);
      expect(calls).toMatchObject(
        [first, second].map((p) => ({ agreementId: p.terms?.agreementId, rearmed: false })),
      );
      expect(await agreementRows()).toHaveLength(2);
      // A chat whose topic already IS the agreement: the terms row is taken.
      await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId: second.terms?.agreementId as string,
        answer: "interested",
        occurredAt: at(6),
      });
      const agreed = await proposeTerms(person, employer, [], 7).then(
        () => undefined,
        (e: unknown) => e as InterestRefusedError,
      );
      expect(agreed).toMatchObject({ reason: "already_proposed", terms: true });
      expect(await agreementRows()).toHaveLength(2);
      // The answer's instant is the row's own (the database's), read back
      // from it — the instant the caller passed is not the answer's.
      const answeredRow = (await agreementRows()).find(
        (row) => row.id === second.terms?.agreementId,
      );
      expect(answeredRow?.answeredAt).toBeInstanceOf(Date);
      expect(await termsOption(person.subjectToken)).toMatchObject({
        current: { state: "mutual", at: answeredRow?.answeredAt },
      });
    });

    it("AC3: rejects unconnected or excluded pairs, organizational denials, self-proposals and empty input without writes", async () => {
      const { person, employer, jobA, jobB } = await seedProposable();
      const stranger = await seedPerson({ name: "Stranger", resume: readyResume });
      await expectRefusal(proposeTerms(stranger, employer, [], 0), "pair_not_formed");
      await expect(
        proposeJobs(t.db, context(), {
          actorToken: employer.subjectToken,
          personToken: person.subjectToken,
          jobIds: [],
        }),
      ).rejects.toThrow(RangeError);
      await expect(
        proposeJobs(t.db, context(), {
          actorToken: employer.subjectToken,
          personToken: person.subjectToken,
          jobIds: [jobA.id, jobA.id],
          terms: true,
        }),
      ).rejects.toThrow(RangeError);
      // The actor must be a person other than the candidate (the recorder
      // is the employer side of the chat the answer opens).
      await expectRefusal(proposeTerms(person, person, [], 0), "person_not_found");
      await expectRefusal(
        proposeTerms(person, { subjectToken: randomUUID() }, [], 0),
        "person_not_found",
      );
      // The organization's relayed refusal reaches the terms row with no
      // exemption; the job the person already chose is still exempt on its own.
      await recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: jobB.id,
        occurredAt: at(0),
      });
      const refused = await proposeTerms(person, employer, [jobB.id], 1, {
        organizationRefusal: async () => ({
          reason: "test_ee_org_refusal",
          message: "test-ee refuses the organization",
        }),
      }).then(
        () => undefined,
        (e: unknown) => e as InterestRefusedError,
      );
      expect(refused).toMatchObject({
        reason: "test_ee_org_refusal",
        message: "test-ee refuses the organization",
        terms: true,
        jobIds: [],
        relayed: true,
      });
      expect(await agreementRows()).toHaveLength(0);
      expect(
        (await t.db.select().from(interests)).filter((row) => row.kind === "offered"),
      ).toHaveLength(0);
      expect(await deliveriesOf("proposal_received")).toHaveLength(0);
    });

    it("a person who refused the organization answers cannot_propose, names the terms only when they are proposed alone, writes nothing, and the same proposal lands once the refusal is removed", async () => {
      const { person, employer, jobA, jobB } = await seedProposable();
      const designation = await addCandidateRefusal(t.db, {
        personId: person.id,
        refusedOrgId: organizationId,
      });
      const refusalOf = (promise: Promise<unknown>) =>
        promise.then(
          () => undefined,
          (e: unknown) => e as InterestRefusedError,
        );

      const jobsOnly = await refusalOf(
        proposeJobs(t.db, context(), {
          actorToken: employer.subjectToken,
          personToken: person.subjectToken,
          jobIds: [jobA.id, jobB.id],
          occurredAt: at(0),
        }),
      );
      expect(jobsOnly).toBeInstanceOf(InterestRefusedError);
      expect(jobsOnly?.reason).toBe("cannot_propose");
      expect(jobsOnly?.jobIds).toEqual([jobA.id, jobB.id]);
      expect(jobsOnly?.terms).toBeUndefined();

      const termsOnly = await refusalOf(proposeTerms(person, employer, [], 1));
      expect(termsOnly).toBeInstanceOf(InterestRefusedError);
      expect(termsOnly).toMatchObject({ reason: "cannot_propose", jobIds: [], terms: true });

      const both = await refusalOf(proposeTerms(person, employer, [jobA.id], 2));
      expect(both).toBeInstanceOf(InterestRefusedError);
      expect(both).toMatchObject({ reason: "cannot_propose", jobIds: [jobA.id] });
      expect(both?.terms).toBeUndefined();

      // Another rule (an active selection record on job B) excludes job A for
      // someone else: the same proposal gets the same answer.
      const other = await seedPerson({ name: "Other", resume: readyResume });
      await recordInterest(t.db, context(), {
        actorToken: other.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: other.subjectToken,
        jobId: jobB.id,
        occurredAt: at(0),
      });
      await openCandidacyForTest(t.db, { personId: other.id, jobId: jobB.id });
      const byOtherRule = await refusalOf(proposeTerms(other, employer, [jobA.id], 2));
      expect(byOtherRule).toBeInstanceOf(InterestRefusedError);
      expect({ ...both, message: both?.message }).toEqual({
        ...byOtherRule,
        message: byOtherRule?.message,
      });

      // The organization's own limit answers after the exclusion of the terms.
      const whileLimited = await refusalOf(
        proposeTerms(person, employer, [], 2, {
          organizationRefusal: async () => ({
            reason: "test_ee_org_refusal",
            message: "test-ee refuses the organization",
          }),
        }),
      );
      expect(whileLimited).toMatchObject({ reason: "cannot_propose", terms: true });

      // One sentence for every cause, and it names none.
      for (const refusal of [jobsOnly, termsOnly, both]) {
        expect(refusal?.message).toBe(jobsOnly?.message);
        expect(refusal?.message).not.toMatch(/refus|designat|list/i);
      }
      expect(await agreementRows()).toHaveLength(0);
      expect(
        (await t.db.select().from(interests)).filter((row) => row.kind === "offered"),
      ).toHaveLength(0);
      expect(await deliveriesOf("proposal_received")).toHaveLength(0);

      await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: designation.id });
      const landed = await proposeTerms(person, employer, [jobA.id], 3);
      expect(landed.jobs.map((job) => job.state)).toEqual(["waiting"]);
      expect(landed.terms).not.toBeNull();
      expect(await agreementRows()).toHaveLength(1);
      expect(await deliveriesOf("proposal_received")).toHaveLength(1);
    });

    it("a standing record of terms gives the same answer and the same picker row after the person refuses the organization, and a passed one answers cannot_propose", async () => {
      const { person, employer } = await seedProposable();
      const refuseOrganization = () =>
        addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: organizationId });
      const answerOf = (minutes: number) =>
        proposeTerms(person, employer, [], minutes).then(
          () => undefined,
          (e: unknown) => e as InterestRefusedError,
        );
      const optionNow = () => termsOption(person.subjectToken);
      const standing = { reason: "already_proposed", jobIds: [], terms: true };

      // Nothing stands.
      const empty = await optionNow();
      expect(empty).toStrictEqual({ current: null });
      const first = await refuseOrganization();
      expect(await optionNow()).toStrictEqual(empty);
      await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: first.id });

      // A proposal of terms waits.
      const proposed = await proposeTerms(person, employer, [], 0);
      const waiting = await optionNow();
      expect(waiting).toMatchObject({ current: { state: "waiting" } });
      expect(await answerOf(1)).toMatchObject(standing);
      const second = await refuseOrganization();
      expect(await optionNow()).toStrictEqual(waiting);
      expect(await answerOf(2)).toMatchObject(standing);

      // The person passed: nothing stands, so the exclusion answers.
      await answerTerms(person, proposed.terms?.agreementId as string, "pass", 3);
      expect(await answerOf(4)).toMatchObject({
        reason: "cannot_propose",
        jobIds: [],
        terms: true,
      });
      expect(await agreementRows()).toHaveLength(1);
      await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: second.id });

      // The person accepted: the open chat has the agreed terms as its topic.
      const again = await proposeTerms(person, employer, [], 5);
      await answerTerms(person, again.terms?.agreementId as string, "interested", 6);
      await refuseOrganization();
      expect(await answerOf(7)).toMatchObject(standing);
      expect(await agreementRows()).toHaveLength(2);
    });

    const grantRowsOf = (personToken: string) =>
      t.db.select().from(consentRecords).where(eq(consentRecords.personToken, personToken));
    const answerTerms = (
      person: { subjectToken: string },
      agreementId: string,
      answer: "interested" | "pass",
      minutes = 1,
    ) =>
      answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId,
        answer,
        occurredAt: at(minutes),
      });

    it("asks again in a mixed proposal after an end, preserving each answer and any intervening job", async () => {
      const { person, employer, jobA } = await seedStaffProposable();
      const personToken = person.subjectToken;
      const topics = async () =>
        (await t.db.select().from(threadTopics).orderBy(asc(threadTopics.openedAt))).map(
          (t) => t.ref,
        );
      const first = (await proposeTerms(person, employer, [], 0)).terms?.agreementId as string;
      const { threadId } = await answerTerms(person, first, "interested");
      await endSelection(
        t.db,
        { side: "candidate", personId: person.id },
        { seat: { kind: "agreement", agreementId: first } },
      );
      expect(await termsOption(personToken)).toEqual({ current: null });
      const refusal = await addCandidateRefusal(t.db, {
        personId: person.id,
        refusedOrgId: organizationId,
      });
      await expect(proposeTerms(person, employer, [jobA.id], 2)).rejects.toMatchObject({
        reason: "cannot_propose",
      });
      expect(await agreementRows()).toHaveLength(1);
      expect(await t.db.select().from(interests)).toHaveLength(0);
      await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: refusal.id });
      const passed = await proposeTerms(person, employer, [], 3);
      expect(await topics()).toEqual([first]);
      await answerTerms(person, passed.terms?.agreementId as string, "pass", 4);
      expect(await topics()).toEqual([first]);
      const mixed = await proposeTerms(person, employer, [jobA.id], 5);
      const next = mixed.terms?.agreementId as string;
      expect(await termsOption(personToken)).toMatchObject({ current: { state: "waiting" } });
      expect(await topics()).toEqual([first]);
      await recordInterest(t.db, context(), {
        actorToken: personToken,
        direction: "person_to_job",
        kind: "interested",
        personToken,
        jobId: jobA.id,
        occurredAt: at(6),
      });
      expect(await topics()).toEqual([first, jobA.id]);
      expect((await answerTerms(person, next, "interested", 7)).threadId).toBe(threadId);
      await expect(answerTerms(person, next, "pass", 8)).rejects.toMatchObject({
        reason: "no_open_proposal",
      });
      expect(await topics()).toEqual([first, jobA.id, next]);
      expect(await agreementRows()).toHaveLength(3);
      expect(await deliveriesOf("proposal_received")).toHaveLength(3);
    });

    it("keeps the proposal pending without disclosing anything until the candidate removes the exclusion", async () => {
      const { person, employer } = await seedStaffProposable();
      const proposed = await proposeTerms(person, employer, [], 0);
      const agreementId = proposed.terms?.agreementId as string;
      const exclusion = await addCandidateRefusal(t.db, {
        personId: person.id,
        refusedOrgId: organizationId,
      });
      const hook = await recordPairMilestones();
      onTestFinished(restoreCommunityEdition);
      const input = {
        personToken: person.subjectToken,
        organizationId: organizationId.toUpperCase(),
        agreementId,
        answer: "interested" as const,
      };
      const deliveries = await t.db.select().from(notificationDeliveries);
      await expectRefusal(
        answerProposal(t.db, { ...input, organizationMatchingPaused: true }),
        "job_not_accepting",
      );
      await expectRefusal(
        answerProposal(t.db, { ...input, agreementId: randomUUID() }),
        "refused_organization",
      );
      await expectRefusal(answerProposal(t.db, input), "refused_organization");
      expect(await agreementRows()).toMatchObject([
        { id: agreementId, answer: null, answeredAt: null, threadId: null },
      ]);
      expect(await t.db.select().from(threads)).toEqual([]);
      expect(await t.db.select().from(threadTopics)).toEqual([]);
      expect(await grantRowsOf(person.subjectToken)).toEqual([]);
      expect(await t.db.select().from(contactShareRecords)).toEqual([]);
      expect(await t.db.select().from(matchOutcomes)).toEqual([]);
      expect(await t.db.select().from(notificationDeliveries)).toEqual(deliveries);
      expect(hook.calls).toEqual([]);

      await revokeCandidateRefusal(t.db, { personId: person.id, refusalId: exclusion.id });
      expect(await answerProposal(t.db, input)).toMatchObject({ agreementId, mutual: true });
      expect(hook.calls).toEqual([{ organizationId, jobId: null, event: "mutual_opening" }]);
    });

    it("lets the candidate pass even when they excluded the company and it paused matching", async () => {
      const { person, employer } = await seedStaffProposable();
      const proposed = await proposeTerms(person, employer, [], 0);
      const agreementId = proposed.terms?.agreementId as string;
      await addCandidateRefusal(t.db, { personId: person.id, refusedOrgId: organizationId });
      const result = await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId,
        organizationMatchingPaused: true,
        answer: "pass",
      });
      expect(result).toMatchObject({ mutual: false, threadId: null, notifications: [] });
      expect(await agreementRows()).toMatchObject([{ id: agreementId, answer: "decline" }]);
    });

    it("default interest in terms alone records full mutual consent and on_match contact sharing simultaneously", async () => {
      const { person, employer } = await seedStaffProposable();
      // The contact arm evaluates a subject the person HAS: an
      // email on the record, and the on_match policy for it.
      await t.db
        .update(persons)
        .set({ email: "terms-person@example.test" })
        .where(eq(persons.id, person.id));
      await setDisclosurePolicy(t.db, {
        personId: person.id,
        actorPersonId: person.id,
        subject: "email",
        policy: "on_match",
      });
      const proposed = await proposeTerms(person, employer, [], 0);
      const agreementId = proposed.terms?.agreementId as string;
      expect(await grantRowsOf(person.subjectToken)).toHaveLength(0);
      const answered = await answerTerms(person, agreementId, "interested");
      expect(answered.mutual).toBe(true);
      const grants = await grantRowsOf(person.subjectToken);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        personToken: person.subjectToken,
        granteeOrganizationId: organizationId,
        kind: "granted",
        level: "full",
        grantTrigger: "mutual_interest",
      });
      // The company's candidate read is the same fold every staff face uses:
      // the name is open to THIS organization and to no other.
      expect(
        (await resolveCandidateIdentities(t.db, context(), [person.subjectToken])).get(
          person.subjectToken,
        ),
      ).toMatchObject({ level: "full" });
      expect(
        (
          await resolveCandidateIdentities(t.db, { organizationId: otherOrganizationId }, [
            person.subjectToken,
          ])
        ).get(person.subjectToken),
      ).toMatchObject({ level: "anonymous" });
      const contacts = await t.db.select().from(contactShareRecords);
      expect(contacts).toHaveLength(1);
      expect(contacts[0]).toMatchObject({
        granteeOrganizationId: organizationId,
        subject: "email",
        grantTrigger: "mutual_interest",
      });
    });

    it("declining never grants consent and interest respects private, scheduling and interview-pass policies", async () => {
      const passing = await seedStaffProposable();
      const passed = await proposeTerms(passing.person, passing.employer, [], 0);
      await answerTerms(passing.person, passed.terms?.agreementId as string, "pass");
      expect(await grantRowsOf(passing.person.subjectToken)).toHaveLength(0);
      for (const policy of ["private", "on_scheduling", "on_interview_passed"] as const) {
        const { person, employer } = await seedStaffProposable();
        await setDisclosurePolicy(t.db, {
          personId: person.id,
          actorPersonId: person.id,
          subject: "identity",
          policy,
        });
        const proposed = await proposeTerms(person, employer, [], 0);
        const answered = await answerTerms(
          person,
          proposed.terms?.agreementId as string,
          "interested",
        );
        expect(answered.mutual).toBe(true);
        expect(await grantRowsOf(person.subjectToken)).toHaveLength(0);
      }
      expect(await t.db.select().from(contactShareRecords)).toHaveLength(0);
    });

    it("interest neither reopens manually closed consent nor duplicates existing full consent", async () => {
      // Closed by hand: the flow ends in the person's own withdrawal — the
      // seam passes it over (ADR-0109), and the terms mutual writes nothing.
      const closed = await seedStaffProposable();
      await grantConsent(t.db, {
        personId: closed.person.id,
        actorPersonId: closed.person.id,
        granteeOrganizationId: organizationId,
        level: "full",
      });
      await withdrawConsent(t.db, {
        personId: closed.person.id,
        actorPersonId: closed.person.id,
        granteeOrganizationId: organizationId,
      });
      const closedProposal = await proposeTerms(closed.person, closed.employer, [], 0);
      await answerTerms(closed.person, closedProposal.terms?.agreementId as string, "interested");
      expect((await grantRowsOf(closed.person.subjectToken)).map((row) => row.kind)).toEqual([
        "granted",
        "withdrawn",
      ]);

      // Already full: one proposal of a job AND the terms; the interested on
      // the job's card completes that mutual (one grant), then the terms'
      // interested reaches the same pair again — no second row.
      const { person, employer, jobA } = await seedStaffProposable();
      const proposed = await proposeTerms(person, employer, [jobA.id], 0);
      await recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: jobA.id,
        occurredAt: at(1),
      });
      expect(await grantRowsOf(person.subjectToken)).toHaveLength(1);
      const answered = await answerTerms(
        person,
        proposed.terms?.agreementId as string,
        "interested",
        2,
      );
      expect(answered.mutual).toBe(true);
      const grants = await grantRowsOf(person.subjectToken);
      expect(grants).toHaveLength(1);
      expect(grants[0]).toMatchObject({
        kind: "granted",
        level: "full",
        grantTrigger: "mutual_interest",
      });
    });

    it("AC2: proceeding opens one agreement topic with a mutual outcome and employer notification but no messages or interest rows, returning null state and mutual true", async () => {
      const { person, employer } = await seedStaffProposable();
      const proposed = await proposeTerms(person, employer, [], 0);
      const agreementId = proposed.terms?.agreementId as string;
      const answered = await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId,
        answer: "interested",
        occurredAt: at(1),
      });
      expect(answered).toMatchObject({
        agreementId,
        mutual: true,
        notificationsPublished: true,
      });
      expect(answered.threadId).not.toBeNull();
      const threadId = answered.threadId as string;
      const [row] = await agreementRows();
      expect(row).toMatchObject({ answer: "proceed", threadId });
      const [thread] = await t.db.select().from(threads);
      // The answer carries the instant of the chat it opened, read back from
      // the row — not the instant the caller passed.
      expect(row?.answeredAt).toEqual(thread?.createdAt);
      expect(row?.answeredAt).not.toEqual(at(1));
      expect(thread).toMatchObject({
        id: threadId,
        organizationId,
        subjectKind: "agreement",
        subjectRef: agreementId,
      });
      const topics = await t.db.select().from(threadTopics);
      expect(topics).toHaveLength(1);
      expect(topics[0]).toMatchObject({ threadId, kind: "agreement", ref: agreementId });
      expect(topics[0]?.openedAt).toEqual(thread?.createdAt);
      const participants = await t.db.select().from(threadParticipants);
      expect(new Set(participants.map((p) => `${p.role}:${p.personId}`))).toEqual(
        new Set([`candidate:${person.id}`, `employer:${employer.id}`]),
      );
      expect(await t.db.select().from(messages)).toHaveLength(0);
      expect(await t.db.select().from(interests)).toHaveLength(0);
      // The mutual interest this road establishes is captured on the
      // agreement seat — the row the EE credit ledger folds per person.
      const outcomes = await t.db.select().from(matchOutcomes);
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0]).toMatchObject({
        kind: "mutual_interest",
        personToken: person.subjectToken,
        jobId: null,
        agreementId,
        occurredAt: at(1),
      });
      const answeredDeliveries = await deliveriesOf("agreement_answered");
      expect(answeredDeliveries).toHaveLength(1);
      expect(answeredDeliveries[0]?.recipientToken).toBe(employer.subjectToken);
      expect(answeredDeliveries[0]?.addressedTo).toBe("staff");
      expect(await deliveriesOf("mutual_interest")).toHaveLength(0);
      expect(await termsOption(person.subjectToken)).toEqual({
        current: { state: "mutual", at: row?.answeredAt, threadId },
      });
      // Answered once: the row is no open proposal any more.
      await expectRefusal(
        answerProposal(t.db, {
          personToken: person.subjectToken,
          organizationId,
          agreementId,
          answer: "pass",
        }),
        "no_open_proposal",
      );
    });

    it("AC2: switches an existing chat to an agreement topic without creating another thread", async () => {
      const { person, employer, jobA } = await seedStaffProposable();
      await proposeJobs(t.db, context(), {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobA.id],
        occurredAt: at(0),
      });
      const mutual = await recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: jobA.id,
        occurredAt: at(1),
      });
      expect(mutual.openedThread?.id).toEqual(expect.any(String));
      const proposed = await proposeTerms(person, employer, [], 2);
      const answered = await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId: proposed.terms?.agreementId as string,
        answer: "interested",
        occurredAt: at(3),
      });
      expect(answered.threadId).toBe(mutual.openedThread?.id);
      expect(await t.db.select().from(threads)).toHaveLength(1);
      const topics = await t.db.select().from(threadTopics).orderBy(asc(threadTopics.openedAt));
      expect(topics.map((topic) => topic.kind)).toEqual(["job", "agreement"]);
      expect(await deliveriesOf("agreement_answered")).toHaveLength(1);
    });

    it("AC3: declining changes only the answer and picker state, preserves topics, sends nothing and permits a new proposal", async () => {
      const { person, employer } = await seedProposable();
      const proposed = await proposeTerms(person, employer, [], 0);
      const answered = await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId: proposed.terms?.agreementId as string,
        answer: "pass",
        occurredAt: at(1),
      });
      expect(answered).toMatchObject({ mutual: false, threadId: null });
      expect(answered).not.toHaveProperty("state");
      expect(answered).not.toHaveProperty("interest");
      expect(answered.notifications).toEqual([]);
      const [row] = await agreementRows();
      expect(row).toMatchObject({ answer: "decline", threadId: null });
      // Stamped by the database at the write, read back from the row.
      expect(row?.answeredAt).toBeInstanceOf(Date);
      expect(row?.answeredAt).not.toEqual(at(1));
      expect(await t.db.select().from(threads)).toHaveLength(0);
      expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
      expect(await termsOption(person.subjectToken)).toEqual({
        current: { state: "passed", at: row?.answeredAt },
      });
      const again = await proposeTerms(person, employer, [], 2);
      expect(again.terms?.agreementId).not.toBe(proposed.terms?.agreementId);
      expect(await agreementRows()).toHaveLength(2);
      expect(await termsOption(person.subjectToken)).toEqual({
        current: { state: "waiting", at: at(2) },
      });
    });

    it("AC3: orphaned pending terms disappear and reject answers until a new proposal refreshes recorder and timestamp on the same ID", async () => {
      const calls = await recordSelectionCommits(onTestFinished);
      const { person, employer } = await seedProposable();
      const proposed = await proposeTerms(person, employer, [], 0);
      const agreementId = proposed.terms?.agreementId as string;
      await t.db
        .update(agreements)
        .set({ recordedByPersonId: null })
        .where(eq(agreements.id, agreementId));
      await expectRefusal(
        answerProposal(t.db, {
          personToken: person.subjectToken,
          organizationId,
          agreementId,
          answer: "interested",
        }),
        "no_open_proposal",
      );
      expect(await termsOption(person.subjectToken)).toEqual({ current: null });
      const other = await seedPerson({ name: "Other Member" });
      const rearmed = await proposeTerms(person, other, [], 5);
      expect(calls).toMatchObject([
        { agreementId, occurredAt: at(0).toISOString(), rearmed: false },
        { agreementId, occurredAt: at(5).toISOString(), rearmed: true },
      ]);
      expect(calls[0]?.occurrenceId).not.toBe(calls[1]?.occurrenceId);
      expect(rearmed.terms?.agreementId).toBe(agreementId);
      expect(await agreementRows()).toHaveLength(1);
      expect((await agreementRows())[0]).toMatchObject({
        recordedByPersonId: other.id,
        recordedAt: at(5),
        answer: null,
      });
      expect(await termsOption(person.subjectToken)).toEqual({
        current: { state: "waiting", at: at(5) },
      });
      // The re-proposal is a new question: a new delivery, keyed on the same id
      // and the time of the re-proposal.
      const key = `proposal:${organizationId}:${person.subjectToken}:${agreementId}`;
      expect((await deliveriesOf("proposal_received")).map((d) => d.dedupeKey).sort()).toEqual([
        key,
        `${key}:${at(5).toISOString()}`,
      ]);
      // A recorder who is no full staff member has no seat to be addressed
      // at: the interested answer lands, the chat opens, nobody is notified
      // (no assignee, no last job topic on a jobless pair).
      const answered = await answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId,
        answer: "interested",
        occurredAt: at(6),
      });
      expect(answered.mutual).toBe(true);
      expect(answered.threadId).not.toBeNull();
      expect(await deliveriesOf("agreement_answered")).toHaveLength(0);
    });

    it("publishing a re-proposal of orphaned terms twice delivers it once", async () => {
      const { person, employer } = await seedProposable();
      await proposeTerms(person, employer, [], 0);
      await t.db.update(agreements).set({ recordedByPersonId: null });
      const other = await seedPerson({ name: "Other Member" });
      const input = {
        actorToken: other.subjectToken,
        personToken: person.subjectToken,
        jobIds: [],
        terms: true,
        gpc: false,
        occurredAt: at(5),
      };
      const written = await t.db.transaction((tx) => proposeJobsInTx(tx, context(), input));
      const publish = () => proposeJobsAfterCommit(t.db, context(), input, written);
      expect((await publish()).notifications).toMatchObject([{ status: "published" }]);
      expect((await publish()).notifications).toMatchObject([{ status: "deduplicated" }]);
      expect(await deliveriesOf("proposal_received")).toHaveLength(2);
    });

    it("AC3: foreign, unrelated or invalid agreement references return no_open_proposal without writes and keep the answer null", async () => {
      const { person, employer } = await seedProposable();
      const proposed = await proposeTerms(person, employer, [], 0);
      const agreementId = proposed.terms?.agreementId as string;
      const other = await seedPerson({ name: "Other Person", resume: readyResume });
      const answer = (input: {
        personToken: string;
        organizationId: string;
        agreementId: string;
      }) => answerProposal(t.db, { ...input, answer: "interested" });
      await expectRefusal(
        answer({ personToken: other.subjectToken, organizationId, agreementId }),
        "no_open_proposal",
      );
      await expectRefusal(
        answer({
          personToken: person.subjectToken,
          organizationId: otherOrganizationId,
          agreementId,
        }),
        "no_open_proposal",
      );
      await expectRefusal(
        answer({ personToken: person.subjectToken, organizationId, agreementId: randomUUID() }),
        "no_open_proposal",
      );
      await expectRefusal(
        answer({ personToken: randomUUID(), organizationId, agreementId }),
        "person_not_found",
      );
      expect((await agreementRows())[0]).toMatchObject({ answer: null, threadId: null });
      expect(await t.db.select().from(threads)).toHaveLength(0);
      expect(await deliveriesOf("agreement_answered")).toHaveLength(0);
    });
  });
});

describe("the organization arm of the recruitment gate", () => {
  const readyResume = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Ready Person" },
    work: [{ name: "Acme", position: "Developer" }],
    desiredLocations: ["JP-13"],
    mobility: "open_to_move",
    openToWork: true,
  } as unknown as CandidateProfile;
  const nothingWritten = async () => {
    expect(await t.db.select().from(interests)).toHaveLength(0);
    expect(await t.db.select().from(matchOutcomes)).toHaveLength(0);
    expect(await t.db.select().from(threads)).toHaveLength(0);
  };

  it("person_to_job × interested with the answer true refuses job_not_accepting after the seat, writes nothing, and asks for the JOB's organization; false and absent land; saved / withdrawn and the employer arm never ask", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    const asked: string[] = [];
    const paused = async (organizationId: string) => {
      asked.push(organizationId);
      return true;
    };
    const verb = (kind: "interested" | "saved" | "withdrawn", answer?: typeof paused) =>
      recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind,
        personToken: person.subjectToken,
        jobId: job.id,
        ...(answer !== undefined && { organizationMatchingPaused: answer }),
      });

    await expectRefusal(verb("interested", paused), "job_not_accepting");
    expect(asked).toEqual([organizationId]);
    await nothingWritten();

    // The weak mark and the withdrawal never meet the arm.
    asked.length = 0;
    await verb("saved", paused);
    await verb("withdrawn", paused);
    expect(asked).toEqual([]);
    expect((await t.db.select().from(interests)).map((row) => row.kind)).toEqual([
      "saved",
      "withdrawn",
    ]);

    // The employer's declined never asks either (the arm is the person's hand).
    const employer = await seedPerson({ name: "Hiring Member" });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "declined",
      personToken: person.subjectToken,
      jobId: job.id,
      organizationMatchingPaused: paused,
    });
    expect(asked).toEqual([]);

    // False, then absent: the hand lands (a fresh person keeps the fold clean).
    const other = await seedPerson({ name: "Other Person" });
    const land = (answer?: (organizationId: string) => Promise<boolean>) =>
      recordInterest(t.db, context(), {
        actorToken: other.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: other.subjectToken,
        jobId: job.id,
        ...(answer !== undefined && { organizationMatchingPaused: answer }),
      });
    expect((await land(async () => false)).state.personToJob.strong?.kind).toBe("interested");
    const third = await seedPerson({ name: "Third Person" });
    const landed = await recordInterest(t.db, context(), {
      actorToken: third.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: third.subjectToken,
      jobId: job.id,
    });
    expect(landed.state.personToJob.strong?.kind).toBe("interested");
  });

  it("the seat's stop comes first and the two stops are one reason and one sentence", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    await t.db.insert(requisitions).values({ organizationId, jobId: job.id, state: "on_hold" });
    let askedAfterSeat = false;
    const refused = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      organizationMatchingPaused: async () => {
        askedAfterSeat = true;
        return true;
      },
    }).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(refused?.reason).toBe("job_not_accepting");
    expect(askedAfterSeat).toBe(false);
    await t.db.delete(requisitions);
    const byOrganization = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      organizationMatchingPaused: async () => true,
    }).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    expect(byOrganization?.reason).toBe(refused?.reason);
    expect(byOrganization?.message).toBe(refused?.message);
    await nothingWritten();
  });

  it("answerProposal: interested with organizationMatchingPaused true refuses job_not_accepting and the record stays open; pass never reads it; with the answer false the same record becomes mutual", async () => {
    const person = await seedPerson({ name: "Ready Person", resume: readyResume });
    const employer = await seedPerson({ name: "Hiring Member" });
    const jobA = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: jobA.id });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "member" });
    const proposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: at(0),
    });
    const agreementId = proposed.terms?.agreementId as string;
    await expectRefusal(
      answerProposal(t.db, {
        personToken: person.subjectToken,
        organizationId,
        agreementId,
        answer: "interested",
        organizationMatchingPaused: true,
        occurredAt: at(1),
      }),
      "job_not_accepting",
    );
    const [open] = await t.db.select().from(agreements);
    expect(open).toMatchObject({ id: agreementId, answer: null, answeredAt: null });
    expect(await t.db.select().from(threads)).toHaveLength(0);

    // Nothing is stored: the same record answers once the organization is
    // taking relationships again.
    const answered = await answerProposal(t.db, {
      personToken: person.subjectToken,
      organizationId,
      agreementId,
      answer: "interested",
      organizationMatchingPaused: false,
      occurredAt: at(2),
    });
    expect(answered.mutual).toBe(true);

    // A pass is never asked: a second proposal, passed while "paused".
    const again = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [jobA.id],
      occurredAt: at(3),
    });
    expect(again.jobs.map((job) => job.state)).toEqual(["waiting"]);
    const second = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: at(4),
    }).then(
      () => undefined,
      (e: unknown) => e as InterestRefusedError,
    );
    // The agreed terms already hold the seat (already_proposed), so the pass
    // is exercised on a fresh person's record instead.
    expect(second?.reason).toBe("already_proposed");
    const other = await seedPerson({ name: "Other Ready", resume: readyResume });
    await seedPairExposure({ personToken: other.subjectToken, jobId: jobA.id });
    const otherProposed = await proposeJobs(t.db, context(), {
      actorToken: employer.subjectToken,
      personToken: other.subjectToken,
      jobIds: [],
      terms: true,
      occurredAt: at(5),
    });
    const passed = await answerProposal(t.db, {
      personToken: other.subjectToken,
      organizationId,
      agreementId: otherProposed.terms?.agreementId as string,
      answer: "pass",
      organizationMatchingPaused: true,
      occurredAt: at(6),
    });
    expect(passed.mutual).toBe(false);
  });
});

describe("saveIntent", () => {
  it("bumps the version and appends one availability_signals row per changed axis with effective_from", async () => {
    const person = await seedPerson();

    const saved = await saveIntent(t.db, {
      personId: person.id,
      intent: {
        mobility: "not_looking",
        sideJobDesire: "open",
        // clock-free: effective_from round-trips a preferred start date without reading the clock
        availability: { earliestStartDate: "2026-10-01", weeklyHours: 20 },
      },
      expectedVersion: 0,
    });
    expect(saved.version).toBe(1);
    const signals = await t.db.select().from(availabilitySignals);
    expect(signals.map((s) => s.kind).sort()).toEqual(["not_looking", "open_to_side_job"]);
    for (const signal of signals) {
      expect(signal.personToken).toBe(person.subjectToken);
      expect(signal.provenance).toBe("provided");
      // clock-free: echo the seed above without consulting the clock
      expect(signal.effectiveFrom?.toISOString()).toBe(new Date("2026-10-01").toISOString());
    }

    const [row] = await t.db.select().from(persons).where(eq(persons.id, person.id));
    expect(row?.resume).toMatchObject({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      mobility: "not_looking",
      sideJobDesire: "open",
    });
    // Derived openToWork: not_looking does not disclose (absent ≡ false).
    expect("openToWork" in (row!.resume as CandidateProfile)).toBe(false);
  });

  it("a matching deprecated openToWork input bumps the version but emits NO capture", async () => {
    const person = await seedPerson();
    await saveIntent(t.db, {
      personId: person.id,
      // Unset mobility derives false — the explicit false matches (backward
      // compatibility: accepted, never captured).
      intent: { openToWork: false },
      expectedVersion: 0,
    });
    expect(await t.db.select().from(availabilitySignals)).toHaveLength(0);
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });

  it("an availability-only change re-emits the standing mobility kind with the new effective_from", async () => {
    const person = await seedPerson();
    await saveIntent(t.db, {
      personId: person.id,
      intent: { mobility: "open_to_move" },
      expectedVersion: 0,
    });
    await saveIntent(t.db, {
      personId: person.id,
      // clock-free: effective_from round-trips a partial preferred start date without reading the clock
      intent: { availability: { earliestStartDate: "2027-01" } },
      expectedVersion: 1,
    });
    const signals = await t.db.select().from(availabilitySignals);
    expect(signals.map((s) => s.kind)).toEqual(["open_to_move", "open_to_move"]);
    // clock-free: echo the seed above without consulting the clock
    expect(signals[1]?.effectiveFrom?.toISOString()).toBe(new Date("2027-01").toISOString());
  });

  it("conflicts on a stale expectedVersion and commits nothing (save and echo are one transaction)", async () => {
    const person = await seedPerson();
    await saveIntent(t.db, {
      personId: person.id,
      intent: { mobility: "actively_looking" },
      expectedVersion: 0,
    });
    await expect(
      saveIntent(t.db, {
        personId: person.id,
        intent: { mobility: "not_looking" },
        expectedVersion: 0,
      }),
    ).rejects.toBeInstanceOf(ProfileVersionConflictError);
    expect(await t.db.select().from(availabilitySignals)).toHaveLength(1);
    expect(await t.db.select().from(profileVersions)).toHaveLength(1);
  });
});

describe("openToWork derivation (ADR-0084)", () => {
  it.each(["open_to_info", "ready_to_move"])(
    "rejects retired %s outside the three canonical input levels without writes",
    async (retired) => {
      const person = await seedPerson();
      const error = await saveIntent(t.db, {
        personId: person.id,
        intent: { mobility: retired } as never,
        expectedVersion: 0,
      }).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(ZodError);
      expect(await t.db.select().from(profileVersions)).toHaveLength(0);
      expect(await t.db.select().from(availabilitySignals)).toHaveLength(0);
      const [row] = await t.db.select().from(persons).where(eq(persons.id, person.id));
      expect((row!.resume as CandidateProfile).mobility).toBeUndefined();
    },
  );

  it("refuses a contradicting explicit openToWork with the typed conflict and writes NOTHING", async () => {
    const person = await seedPerson();
    const error = await saveIntent(t.db, {
      personId: person.id,
      // not_looking derives false — the explicit true contradicts it.
      intent: { mobility: "not_looking", openToWork: true },
      expectedVersion: 0,
    }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(IntentOpenToWorkConflictError);
    expect((error as IntentOpenToWorkConflictError).derivedOpenToWork).toBe(false);
    expect((error as Error).message).toMatch(/derived from mobility/);
    expect(await t.db.select().from(profileVersions)).toHaveLength(0);
    expect(await t.db.select().from(availabilitySignals)).toHaveLength(0);
    const [row] = await t.db.select().from(persons).where(eq(persons.id, person.id));
    expect((row!.resume as CandidateProfile).openToWork).toBeUndefined();
  });

  it("refuses openToWork true against the CURRENT stored mobility when the input omits it", async () => {
    const person = await seedPerson();
    await saveIntent(t.db, {
      personId: person.id,
      intent: { mobility: "not_looking" },
      expectedVersion: 0,
    });
    await expect(
      saveIntent(t.db, {
        personId: person.id,
        intent: { openToWork: true },
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(IntentOpenToWorkConflictError);
  });

  it("accepts a matching explicit openToWork (backward compatibility)", async () => {
    const person = await seedPerson();
    const saved = await saveIntent(t.db, {
      personId: person.id,
      intent: { mobility: "actively_looking", openToWork: true },
      expectedVersion: 0,
    });
    expect(saved.version).toBe(1);
    const [row] = await t.db.select().from(persons).where(eq(persons.id, person.id));
    expect((row!.resume as CandidateProfile).openToWork).toBe(true);
  });
});

describe("read models", () => {
  it("listPersonInterests shows employer interest and mutuality but never counterpart negatives or rationales", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const pair = { personToken: person.subjectToken, jobId: job.id };

    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      occurredAt: at(0),
    });
    await recordInterest(t.db, context(), {
      ...pair,
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      occurredAt: at(10),
    });

    let [entry] = await listPersonInterests(t.db, person.id);
    expect(entry).toMatchObject({
      jobId: job.id,
      jobTitle: "Founding Engineer",
      mine: { strong: "interested" },
      employerInterested: true,
      mutual: true,
    });

    await dissolveMutualForTest(t.db, {
      personId: person.id,
      jobId: pair.jobId,
      employerToken: employer.subjectToken,
      rationale: "Secret reason",
      occurredAt: at(20),
    });
    const entries = await listPersonInterests(t.db, person.id);
    [entry] = entries;
    expect(entry).toMatchObject({ employerInterested: false, mutual: false });
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("declined");
    expect(serialized).not.toContain("Secret reason");
  });

  it("listPersonInterests takes its rows and their order from the person's own records and the standing proposals", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const older = await seedJob();
    const newer = await seedJob();
    const proposed = await seedJob();
    await seedPairExposure({ personToken: person.subjectToken, jobId: proposed.id });

    const record = async (
      side: "person" | "employer",
      jobId: string,
      kind: InterestKind,
      minute: number,
    ) => {
      await recordInterest(t.db, context(), {
        personToken: person.subjectToken,
        jobId,
        actorToken: side === "person" ? person.subjectToken : employer.subjectToken,
        direction: side === "person" ? "person_to_job" : "job_to_person",
        kind,
        occurredAt: at(minute),
      });
    };
    const list = async () =>
      (await listPersonInterests(t.db, person.id)).map((entry) => [
        entry.jobId,
        entry.employerInterested,
      ]);

    for (const kind of ["saved", "dismissed", "not_interested", "declined"] as const) {
      await record("employer", (await seedJob()).id, kind, 0);
    }
    expect(await list()).toEqual([]);

    await record("person", older.id, "saved", 1);
    await record("person", newer.id, "saved", 2);
    await record("employer", older.id, "saved", 3);
    expect(await list()).toEqual([
      [newer.id, false],
      [older.id, false],
    ]);

    await record("employer", older.id, "offered", 4);
    await record("employer", proposed.id, "offered", 5);
    await record("employer", older.id, "dismissed", 6);
    expect(await list()).toEqual([
      [proposed.id, true],
      [older.id, true],
      [newer.id, false],
    ]);

    await record("employer", older.id, "declined", 7);
    await record("employer", proposed.id, "declined", 8);
    expect(await list()).toEqual([
      [newer.id, false],
      [older.id, false],
    ]);
  });

  it("listJobInterests gates intent fields on openToWork and keeps pair verbs visible", async () => {
    const openPerson = await seedPerson({
      name: "Open Person",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Open Person" },
        mobility: "actively_looking",
        openToWork: true,
        availability: { weeklyHours: 30 },
      },
    });
    const closedPerson = await seedPerson({
      name: "Closed Person",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Closed Person" },
        mobility: "actively_looking",
        openToWork: false,
      },
    });
    const job = await seedJob();
    for (const person of [openPerson, closedPerson]) {
      await recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: job.id,
      });
    }

    const entries = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    expect(entries).toHaveLength(2);
    const open = entries.find((e) => e.personToken === openPerson.subjectToken);
    const closed = entries.find((e) => e.personToken === closedPerson.subjectToken);
    expect(open).toMatchObject({
      // No grant → the anonymous arm (ADR-0200); the intent gate is its own
      // axis and stays open at anonymous (ADR-0143: an employer can judge an
      // anonymous card).
      person: { kind: "anonymous" },
      candidateInterested: true,
      intent: { mobility: "actively_looking", availability: { weeklyHours: 30 } },
    });
    expect(closed?.candidateInterested).toBe(true);
    expect(closed?.intent).toBeUndefined();
  });

  it("listJobInterests opens the side-job arm for a non-member and keeps it blind for the org's own member (ADR-0165)", async () => {
    const sideJobResume = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "" },
      mobility: "not_looking",
      sideJobDesire: "open",
    } as const;
    const outsider = await seedPerson({
      name: "Side work only, nonmember",
      resume: { ...sideJobResume, basics: { name: "Side work only, nonmember" } },
    });
    const member = await seedPerson({
      name: "Side work only, member",
      resume: { ...sideJobResume, basics: { name: "Side work only, member" } },
    });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: member.id, role: "member" });
    const job = await seedJob();
    for (const person of [outsider, member]) {
      await recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: job.id,
      });
    }

    const entries = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    expect(entries).toHaveLength(2);
    const disclosed = entries.find((e) => e.personToken === outsider.subjectToken);
    const blinded = entries.find((e) => e.personToken === member.subjectToken);
    // The non-member's side-job desire discloses without openToWork — the
    // audience proof opens the arm, and the pair verb stays visible either way.
    expect(disclosed?.intent).toEqual({ mobility: "not_looking", sideJobDesire: "open" });
    // The org's own member keeps the arm shut (own-employer blind, fail-closed).
    expect(blinded?.candidateInterested).toBe(true);
    expect(blinded?.intent).toBeUndefined();
  });

  it("listJobInterests renders a marketplace pair by the consent fold — an anonymous grant stays the anonymous arm, with no disclosure event (ADR-0200)", async () => {
    const stranger = await seedPerson({
      name: "Marketplace Person",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Marketplace Person" },
        mobility: "open_to_move",
        openToWork: true,
      },
    });
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    // Seed the capture rows directly to pin the marketplace pair's shape.
    await t.db.insert(interests).values({
      organizationId: organizationId,
      provenance: "provided",
      occurredAt: at(0),
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      personToken: stranger.subjectToken,
      jobId: job.id,
      kind: "saved",
    });

    // The fold's answer (ADR-0200): an `anonymous` grant does not open the
    // identified arm — only a `full` grant does — and the read writes no
    // disclosure event (a render is a projection, not a crossing). Intent
    // stays its own axis, open at anonymous.
    await t.db.insert(consentRecords).values({
      provenance: "provided",
      occurredAt: at(1),
      personToken: stranger.subjectToken,
      granteeOrganizationId: organizationId,
      kind: "granted",
      level: "anonymous",
    });
    const [entry] = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    expect(entry?.person?.kind).toBe("anonymous");
    if (entry?.person?.kind === "anonymous") {
      // The anonymous arm has no basics seat and its document is
      // intent-stripped (ADR-0117): intent rides only the gated output.
      expect("basics" in entry.person.profile).toBe(false);
      expect("mobility" in entry.person.profile).toBe(false);
    }
    expect(entry?.intent).toMatchObject({ mobility: "open_to_move" });
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });

  it("hides intent from a deny-listed org and restores it on revoke, without moving the row set", async () => {
    const openResume = (name: string) =>
      ({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name },
        mobility: "actively_looking",
        openToWork: true,
      }) as const;
    const denier = await seedPerson({ name: "Denier", resume: openResume("Denier") });
    const bystander = await seedPerson({ name: "Bystander", resume: openResume("Bystander") });
    const closed = await seedPerson({
      name: "Closed",
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Closed" },
        mobility: "not_looking",
        openToWork: false,
      },
    });
    const job = await seedJob();
    for (const person of [denier, bystander, closed]) {
      await recordInterest(t.db, context(), {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "interested",
        personToken: person.subjectToken,
        jobId: job.id,
      });
    }
    const baseline = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    expect(
      baseline
        .filter((entry) => entry.personToken !== closed.subjectToken)
        .every((entry) => entry.intent !== undefined),
    ).toBe(true);

    const refusal = await addCandidateRefusal(t.db, {
      personId: denier.id,
      refusedOrgId: organizationId,
    });
    const denied = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    // AC3a: the deny list reaches the row PROJECTION only — the entry set,
    // count and order are byte-identical to the baseline's.
    expect(denied.map((entry) => entry.personToken)).toEqual(
      baseline.map((entry) => entry.personToken),
    );
    const deniedEntry = denied.find((entry) => entry.personToken === denier.subjectToken);
    const baselineEntry = baseline.find((entry) => entry.personToken === denier.subjectToken);
    // AC1a: the entry survives, only its `intent` key goes.
    const { intent: _hidden, ...baselineSansIntent } = baselineEntry ?? {};
    expect(deniedEntry).toEqual(baselineSansIntent);
    // AC3b: the denied render carries the SAME key set as an openToWork-off
    // person's render — no key whispers that an org was named.
    const closedEntry = denied.find((entry) => entry.personToken === closed.subjectToken);
    expect(deniedEntry && Object.keys(deniedEntry).sort()).toEqual(
      closedEntry && Object.keys(closedEntry).sort(),
    );
    expect(deniedEntry).toBeDefined();
    // The unnamed org's view is untouched, byte for byte.
    expect(denied.find((entry) => entry.personToken === bystander.subjectToken)).toEqual(
      baseline.find((entry) => entry.personToken === bystander.subjectToken),
    );

    // AC2: revoking the exclusion restores the exact baseline.
    await revokeCandidateRefusal(t.db, {
      personId: denier.id,
      refusalId: refusal.id,
    });
    expect(
      await listJobInterests(t.db, context(), { side: "staff", personId: null }, job.id),
    ).toEqual(baseline);
  });

  it("keeps the deny list and the same-employer blind two separate mechanisms", async () => {
    const openSideResume = (name: string) =>
      ({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name },
        mobility: "actively_looking",
        openToWork: true,
        sideJobDesire: "open",
      }) as const;
    // Omit membership so that it cannot explain the exclusion.
    const denier = await seedPerson({ name: "Denier", resume: openSideResume("Denier") });
    // Membership WITHOUT exclusion: hidden by the structural blind alone.
    const member = await seedPerson({ name: "Member", resume: openSideResume("Member") });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: member.id, role: "member" });
    const job = await seedJob();
    const otherJob = await seedJob({ organizationId: otherOrganizationId });
    for (const person of [denier, member]) {
      for (const [orgId, target] of [
        [organizationId, job],
        [otherOrganizationId, otherJob],
      ] as const) {
        await recordInterest(
          t.db,
          { organizationId: orgId },
          {
            actorToken: person.subjectToken,
            direction: "person_to_job",
            kind: "interested",
            personToken: person.subjectToken,
            jobId: target.id,
          },
        );
      }
    }
    await addCandidateRefusal(t.db, {
      personId: denier.id,
      refusedOrgId: organizationId,
    });

    const hereEntries = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    const thereEntries = await listJobInterests(
      t.db,
      { organizationId: otherOrganizationId },
      { side: "staff", personId: null },
      otherJob.id,
    );
    const entryOf = (entries: typeof hereEntries, token: string) =>
      entries.find((entry) => entry.personToken === token);
    // The one membership is the member's, so none explains the denier's hidden intent.
    expect(await t.db.select().from(orgMemberships)).toHaveLength(1);
    expect(entryOf(hereEntries, denier.subjectToken)?.intent).toBeUndefined();
    expect(entryOf(thereEntries, denier.subjectToken)?.intent).toEqual({
      mobility: "actively_looking",
      sideJobDesire: "open",
    });
    // AC4b half 2 + AC4a + AC5 — structural blind: no designation row exists
    // for the member, so the hiding fact can only be the `org_memberships`
    // row — and it now blinds BOTH axes from the employing org (AC5, the
    // sameEmployerNote promise), while the other org sees both (AC4a).
    expect(
      (await t.db.select().from(candidateRefusals)).filter((row) => row.personId === member.id),
    ).toHaveLength(0);
    expect(entryOf(hereEntries, member.subjectToken)?.intent).toBeUndefined();
    expect(entryOf(thereEntries, member.subjectToken)?.intent).toEqual({
      mobility: "actively_looking",
      sideJobDesire: "open",
    });
  });
});

describe("listJobInterests mutualUnmetOnly mutual matches", () => {
  /**
   * The candidate's `interested` and the employer's offer through the single
   * writer — the pair is mutual, and the completion auto-opens the pair's
   * empty conversation (ADR-0142). Returns the opened thread's id (null when
   * the completion opened none).
   */
  async function seedMutualPair(
    person: { subjectToken: string },
    employer: { subjectToken: string },
    jobId: string,
    minutes: { p2j: number; j2p: number },
  ): Promise<string | null> {
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId,
      occurredAt: at(minutes.p2j),
    });
    const completed = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId,
      occurredAt: at(minutes.j2p),
    });
    return completed.openedThread?.id ?? null;
  }

  it("returns only mutual pairs awaiting first contact with a thread link and later mutual timestamp, excluding candidacies and deleted accounts", async () => {
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();

    const unmet = await seedPerson({ name: "Unmet Person" });
    const unmetThreadId = await seedMutualPair(unmet, employer, job.id, { p2j: 0, j2p: 10 });
    expect(unmetThreadId).not.toBeNull();
    // A proposal repeated on the mutual pair completes nothing: the date the
    // job page shows stays the one the pair's chat shows (`mutualSince`).
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: unmet.subjectToken,
      jobId: job.id,
      occurredAt: at(25),
    });

    // Re-established pair: declining breaks mutuality. Later interest restores
    // it — mutualAt must be the re-establishment instant (and the original
    // auto-opened thread is reused: no second thread opens).
    const reestablished = await seedPerson({ name: "Reestablished Person" });
    await seedMutualPair(reestablished, employer, job.id, { p2j: 0, j2p: 10 });
    await dissolveMutualForTest(t.db, {
      personId: reestablished.id,
      jobId: job.id,
      employerToken: employer.subjectToken,
      rationale: "Declined once",
      occurredAt: at(20),
    });
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: reestablished.subjectToken,
      jobId: job.id,
      occurredAt: at(30),
    });

    // VOICED pair: someone spoke in the auto-opened conversation — the pair
    // moves to the ordinary conversation surfaces and leaves the band.
    const voiced = await seedPerson({ name: "Voiced Person" });
    const voicedThreadId = await seedMutualPair(voiced, employer, job.id, { p2j: 0, j2p: 10 });
    expect(voicedThreadId).not.toBeNull();
    if (voicedThreadId === null) throw new Error("expected an auto-opened thread");
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: voicedThreadId,
        senderPersonId: voiced.id,
        body: "Thank you for the mutual interest.",
      },
      "candidate",
    );

    // Candidacy pair in a TERMINAL state: ended relations never re-surface.
    const withdrawn = await seedPerson({ name: "Withdrawn Person" });
    await seedMutualPair(withdrawn, employer, job.id, { p2j: 0, j2p: 10 });
    const requisition = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId: organizationId, jobId: job.id })
        .returning(),
    );
    await t.db.insert(candidacies).values({
      organizationId: organizationId,
      requisitionId: requisition.id,
      personId: withdrawn.id,
      state: "withdrawn",
      appliedAt: at(12),
      stateChangedAt: at(15),
    });

    // One-sided pair: only the candidate says interested.
    const oneSided = await seedPerson({ name: "One Sided" });
    await recordInterest(t.db, context(), {
      actorToken: oneSided.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: oneSided.subjectToken,
      jobId: job.id,
      occurredAt: at(0),
    });

    // Erased person: the pair verbs outlive the person, but the band seats
    // only counterparts one can still meet.
    const erased = await seedPerson({ name: "Erased Person" });
    await seedMutualPair(erased, employer, job.id, { p2j: 0, j2p: 10 });
    await deletePerson(t.db, erased.id);

    const band = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
      { mutualUnmetOnly: true },
    );
    expect(band.map((entry) => entry.personToken).sort()).toEqual(
      [unmet.subjectToken, reestablished.subjectToken].sort(),
    );
    const unmetEntry = band.find((entry) => entry.personToken === unmet.subjectToken);
    expect(unmetEntry).toMatchObject({
      person: { kind: "identified" },
      mutual: true,
      mutualAt: at(10),
      // The band row's conversation door: the auto-opened, still-voiceless thread.
      threadId: unmetThreadId,
    });
    const reestablishedEntry = band.find(
      (entry) => entry.personToken === reestablished.subjectToken,
    );
    expect(reestablishedEntry?.mutualAt).toEqual(at(30));
    expect(reestablishedEntry?.threadId).not.toBeNull();

    // The default path is untouched by the same seeds: every pair still
    // surfaces (voiced, candidacy, one-sided, erased-as-null) and NO entry
    // carries a mutualAt/threadId key — bit-for-bit historical for the MCP
    // mirror.
    const panel = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
    );
    expect(panel).toHaveLength(6);
    expect(panel.some((entry) => entry.person === null)).toBe(true);
    for (const entry of panel) {
      expect("mutualAt" in entry).toBe(false);
      expect("threadId" in entry).toBe(false);
    }
  });

  it("reads unmatched conversations from mutual state without writing disclosure_events or revealing real names (ADR-0200)", async () => {
    const employer = await seedPerson({ name: "Hiring Member" });
    const job = await seedJob();
    const mutualPair = async (name: string) => {
      const person = await seedPerson({ name });
      await t.db.insert(interests).values([
        {
          organizationId: organizationId,
          provenance: "provided" as const,
          occurredAt: at(0),
          actorToken: person.subjectToken,
          direction: "person_to_job" as const,
          personToken: person.subjectToken,
          jobId: job.id,
          kind: "interested" as const,
        },
        {
          organizationId: organizationId,
          provenance: "provided" as const,
          occurredAt: at(10),
          actorToken: employer.subjectToken,
          direction: "job_to_person" as const,
          personToken: person.subjectToken,
          jobId: job.id,
          kind: "interested" as const,
        },
      ]);
      return person;
    };

    const unmet = await mutualPair("Unmet Person");

    // Mutual + candidacy: the band filter drops it (already met/moving).
    const filtered = await mutualPair("Filtered Person");
    const requisition = first(
      await t.db
        .insert(requisitions)
        .values({ organizationId: organizationId, jobId: job.id })
        .returning(),
    );
    await t.db.insert(candidacies).values({
      organizationId: organizationId,
      requisitionId: requisition.id,
      personId: filtered.id,
      state: "applied",
      appliedAt: at(0),
      stateChangedAt: at(0),
    });

    const band = await listJobInterests(
      t.db,
      context(),
      { side: "staff", personId: null },
      job.id,
      { mutualUnmetOnly: true },
    );
    expect(band).toHaveLength(1);
    expect(band[0]).toMatchObject({
      personToken: unmet.subjectToken,
      person: { kind: "anonymous" },
      mutualAt: at(10),
      // A pre-ADR-0142 HISTORICAL mutual (raw rows, no auto-open): the
      // threadless leg keeps its band row, door-less.
      threadId: null,
    });
    expect(await t.db.select().from(disclosureEvents)).toHaveLength(0);
  });
});

describe("listInterestLensForPerson", () => {
  /** The person's own verb, defaulting to the candidate side. */
  const lensVerb = (
    actor: { subjectToken: string },
    person: { subjectToken: string },
    jobId: string,
    kind: "saved" | "dismissed" | "interested" | "offered" | "declined",
    minutes: number,
    direction: "person_to_job" | "job_to_person" = "person_to_job",
    rationale?: string,
  ) =>
    recordInterest(t.db, context(), {
      actorToken: actor.subjectToken,
      direction,
      kind,
      personToken: person.subjectToken,
      jobId,
      occurredAt: at(minutes),
      ...(rationale !== undefined && { rationale }),
    });

  it("shows saved rows and interested-stalled rows; mutual pairs and candidacy pairs (ANY state) stay out; counterpart negatives never leak", async () => {
    const person = await seedPerson();
    const employer = await seedPerson({ name: "Hiring Member" });
    const savedJob = await seedJob();
    const stalledJob = await seedJob();
    const mutualJob = await seedJob();
    const appliedJob = await seedJob();
    const endedJob = await seedJob();

    await lensVerb(person, person, savedJob.id, "saved", 0);
    await lensVerb(person, person, stalledJob.id, "interested", 10);
    // The employer's negative on the stalled pair: the row stays a
    // person-side fact and the negative never surfaces (ADR-0084).
    await lensVerb(
      employer,
      person,
      stalledJob.id,
      "declined",
      11,
      "job_to_person",
      "Secret reason",
    );
    // Mutual pair: both sides are strongly interested, so the board owns it rather than this lens.
    await lensVerb(person, person, mutualJob.id, "saved", 20);
    await lensVerb(person, person, mutualJob.id, "interested", 21);
    await lensVerb(employer, person, mutualJob.id, "offered", 22, "job_to_person");
    // Candidacy pairs: saved, then applied (active) / ended (terminal).
    await lensVerb(person, person, appliedJob.id, "saved", 30);
    await openCandidacyForTest(t.db, { personId: person.id, jobId: appliedJob.id });
    await lensVerb(person, person, endedJob.id, "saved", 40);
    const applied = await openCandidacyForTest(t.db, {
      personId: person.id,
      jobId: endedJob.id,
    });
    await t.db
      .update(candidacies)
      .set({ state: "withdrawn" })
      .where(eq(candidacies.id, applied.candidacy.id));

    const entries = await listInterestLensForPerson(t.db, { personId: person.id });
    expect(entries.map((entry) => entry.jobId)).toEqual([stalledJob.id, savedJob.id]);
    expect(entries[0]).toMatchObject({
      kind: "interested",
      companyName: "organization A",
      jobTitle: "Founding Engineer",
    });
    expect(entries[0]?.facts?.title).toBe("Founding Engineer");
    expect(entries[1]?.kind).toBe("saved");
    const serialized = JSON.stringify(entries);
    expect(serialized).not.toContain("declined");
    expect(serialized).not.toContain("Secret reason");
  });

  it("drops dismissed-latest, folds saved+interested to one row at the interested instant, orders by at descending, and retains a gone job", async () => {
    const person = await seedPerson();
    const dismissedJob = await seedJob();
    const bothJob = await seedJob();
    const savedJob = await seedJob();
    const goneJob = await seedJob();

    await lensVerb(person, person, dismissedJob.id, "saved", 0);
    await lensVerb(person, person, dismissedJob.id, "dismissed", 5);
    await lensVerb(person, person, bothJob.id, "interested", 40);
    await lensVerb(person, person, bothJob.id, "saved", 50);
    await lensVerb(person, person, savedJob.id, "saved", 45);
    await lensVerb(person, person, goneJob.id, "saved", 60);
    await t.db.delete(jobs).where(eq(jobs.id, goneJob.id));

    const entries = await listInterestLensForPerson(t.db, { personId: person.id });
    // bothJob's interested (40) is older than savedJob's saved (45): the later
    // star (50) does not lift the row above it.
    expect(entries.map((entry) => entry.jobId)).toEqual([goneJob.id, savedJob.id, bothJob.id]);
    // The record outlives the job, but its employer does not: the lens spans
    // employers, so the reader's own organization is no stand-in for the
    // counterpart — an unknown company name stays empty.
    expect(entries[0]).toMatchObject({
      jobTitle: null,
      facts: null,
      companyName: "",
    });
    // Both standing verbs produce one row with the strongest fact at THAT verb's own instant.
    expect(entries[2]).toMatchObject({ kind: "interested" });
    expect(entries[2]?.at).toEqual(at(40));
    expect(entries.filter((entry) => entry.jobId === bothJob.id)).toHaveLength(1);
  });

  it("an interested row's at is the interested instant — a saved recorded afterwards moves neither at nor the order", async () => {
    const person = await seedPerson();
    const interestedJob = await seedJob();
    const laterSavedJob = await seedJob();

    await lensVerb(person, person, interestedJob.id, "interested", 10);
    await lensVerb(person, person, laterSavedJob.id, "saved", 20);
    const before = await listInterestLensForPerson(t.db, { personId: person.id });
    expect(before.map((entry) => [entry.jobId, entry.kind, entry.at])).toEqual([
      [laterSavedJob.id, "saved", at(20)],
      [interestedJob.id, "interested", at(10)],
    ]);

    // The star on the interested pair, newer than everything: the row's
    // sentence still names the interested moment, and the list keeps its order.
    await lensVerb(person, person, interestedJob.id, "saved", 30);
    const after = await listInterestLensForPerson(t.db, { personId: person.id });
    expect(after.map((entry) => [entry.jobId, entry.kind, entry.at])).toEqual([
      [laterSavedJob.id, "saved", at(20)],
      [interestedJob.id, "interested", at(10)],
    ]);
  });

  it("remove and undo append two rows through one writer and restore the row at the undo time", async () => {
    const person = await seedPerson();
    const job = await seedJob();

    await lensVerb(person, person, job.id, "saved", 0);
    await lensVerb(person, person, job.id, "dismissed", 10);
    expect(await listInterestLensForPerson(t.db, { personId: person.id })).toEqual([]);

    await lensVerb(person, person, job.id, "saved", 20);
    const entries = await listInterestLensForPerson(t.db, { personId: person.id });
    expect(entries.map((entry) => entry.jobId)).toEqual([job.id]);
    expect(entries[0]?.at).toEqual(at(20));
    // Append-only honesty: dismiss → undo leaves both verbs in the audit stream.
    const kinds = (await t.db.select().from(interests)).map((row) => row.kind).sort();
    expect(kinds).toEqual(["dismissed", "saved", "saved"]);
  });

  it("fails closed: a person with no rows and a missing person yield [] (no existence oracle)", async () => {
    const stranger = await seedPerson({});
    expect(await listInterestLensForPerson(t.db, { personId: stranger.id })).toEqual([]);
    expect(
      await listInterestLensForPerson(t.db, {
        personId: "00000000-0000-4000-8000-000000000000",
      }),
    ).toEqual([]);
  });
});

describe("person-cycle enqueueing on counterpart interest events", () => {
  /** Pending `agent:person_cycle` rows for one person — task/payload/key straight off the queue. */
  async function pendingCycleRows(personId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
    );
    return result.rows;
  }

  /** Drain the queue so a keyed re-enqueue could not hide behind the job_key replace. */
  async function drainQueue(): Promise<void> {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  }

  /** A formed pair (engine exposure stamp) plus the acting employer member. */
  async function seedFormedPair() {
    const person = await seedPerson();
    const job = await seedJob();
    const employer = await seedPerson({ name: "Hiring Member" });
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });
    return { person, job, employer };
  }

  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

  it("AC1: the employer's first 'offered' queues one keyed cycle with only the person's ID", async () => {
    const { person, job, employer } = await seedFormedPair();
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    expect(await pendingCycleRows(person.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: person.id },
        key: personCycleJobKey(person.id),
      },
    ]);
  });

  it("AC2: repeating 'offered' as the employer queues no new cycle for the person", async () => {
    const { person, job, employer } = await seedFormedPair();
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(120),
    });
    await drainQueue();
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(60),
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(0);
  });

  it("AC3: the candidate's own person_to_job interested enqueues nothing", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(0);
  });

  it("AC4: the employer's 'offered' after the candidate's 'interested' completes mutual interest and queues one cycle", async () => {
    const { person, job, employer } = await seedFormedPair();
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(120),
    });
    const { outcome } = await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(60),
    });
    expect(outcome?.kind).toBe("mutual_interest");
    expect(await pendingCycleRows(person.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: person.id },
        key: personCycleJobKey(person.id),
      },
    ]);
  });

  it("AC5: the candidate's 'interested' after the employer's 'offered' completes mutual interest without queuing a cycle", async () => {
    const { person, job, employer } = await seedFormedPair();
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(120),
    });
    await drainQueue();
    const { outcome } = await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(60),
    });
    expect(outcome?.kind).toBe("mutual_interest");
    expect(await pendingCycleRows(person.id)).toHaveLength(0);
  });

  it("AC6: the employer's declined enqueues nothing", async () => {
    const { person, job, employer } = await seedFormedPair();
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "declined",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    expect(await pendingCycleRows(person.id)).toHaveLength(0);
  });
});

describe("enqueue fit reassessment events", () => {
  beforeEach(async () => {
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  });

  async function pendingRejudgeRows(jobId: string): Promise<Array<Record<string, unknown>>> {
    const result = await t.db.execute(
      sql`SELECT tasks.identifier AS task, j.payload, j.key
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${JOB_FIT_REJUDGE_TASK} AND j.payload->>'jobId' = ${jobId}`,
    );
    return result.rows;
  }

  const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000);

  it("first person_to_job interest enqueues one job rejudge and repeated interest does not", async () => {
    const person = await seedPerson();
    const job = await seedJob();

    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(120),
    });
    expect(await pendingRejudgeRows(job.id)).toEqual([
      {
        task: JOB_FIT_REJUDGE_TASK,
        payload: { organizationId, jobId: job.id },
        key: jobFitRejudgeJobKey(job.id),
      },
    ]);

    // Drain so the keyed replace cannot hide a second enqueue: the repeat
    // moves no strong state and must write NOTHING.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await recordInterest(t.db, context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(60),
    });
    expect(await pendingRejudgeRows(job.id)).toHaveLength(0);
  });

  it("job_to_person interest enqueues a rejudge while decline does not", async () => {
    const person = await seedPerson();
    const job = await seedJob();
    const employer = await seedPerson({ name: "Hiring Member" });
    await seedPairExposure({ personToken: person.subjectToken, jobId: job.id });
    // The exposure seed itself rides the impressions trigger — drain so the
    // assertion isolates the interest hook.
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "offered",
      personToken: person.subjectToken,
      jobId: job.id,
      occurredAt: secondsAgo(120),
    });
    expect(await pendingRejudgeRows(job.id)).toEqual([
      {
        task: JOB_FIT_REJUDGE_TASK,
        payload: { organizationId, jobId: job.id },
        key: jobFitRejudgeJobKey(job.id),
      },
    ]);

    const other = await seedPerson({ name: "Declined Person" });
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    await recordInterest(t.db, context(), {
      actorToken: employer.subjectToken,
      direction: "job_to_person",
      kind: "declined",
      personToken: other.subjectToken,
      jobId: job.id,
    });
    expect(await pendingRejudgeRows(job.id)).toHaveLength(0);
  });
});
