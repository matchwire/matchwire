import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  cancelEvaluationRequest,
  remindOpenEvaluationRequests,
  requestEvaluation,
  saveEvaluationRequestItem,
} from "./evaluation-requests";
import { inAppChannel } from "./notifications";
import {
  evaluationRequests,
  jobs,
  notificationDeliveries,
  organizations,
  orgMemberships,
  persons,
} from "./schema";
import { createTestDb, first, surfaceForTest, type TestDb, truncateAll } from "./testing/harness";
import type { AnyDb } from "./transaction";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let t: TestDb;
let organizationId: string;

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
});

async function seedPerson(name: string) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } as any,
      })
      .returning(),
  );
}

async function seedMember(name: string) {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role: "member" });
  return person;
}

async function seedJob() {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title: "Founding Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Founding Engineer",
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
      })
      .returning(),
  );
}

/** One pending manual assignment, its request backdated to `requestedAt`. */
async function seedOverdueRequest(input: {
  requestedAt: Date;
  candidates?: number;
}): Promise<{ requestId: string; evaluatorToken: string; candidateIds: string[]; jobId: string }> {
  const requester = await seedMember(`Request ${randomUUID().slice(0, 8)}`);
  const evaluator = await seedMember(`Review ${randomUUID().slice(0, 8)}`);
  const candidates = await Promise.all(
    Array.from({ length: input.candidates ?? 1 }, (_, i) => seedPerson(`Candidate ${i}`)),
  );
  const job = await seedJob();
  for (const candidate of candidates) {
    await surfaceForTest(t.db, { organizationId, personId: candidate.id, jobId: job.id });
  }
  const { request } = await requestEvaluation(
    t.db,
    context(),
    { personId: null },
    {
      jobId: job.id,
      requesterPersonId: requester.id,
      evaluatorPersonId: evaluator.id,
      personIds: candidates.map((c) => c.id),
    },
    [inAppChannel],
  );
  await t.db
    .update(evaluationRequests)
    .set({ createdAt: input.requestedAt })
    .where(eq(evaluationRequests.id, request.id));
  return {
    requestId: request.id,
    evaluatorToken: evaluator.subjectToken,
    candidateIds: candidates.map((c) => c.id),
    jobId: job.id,
  };
}

async function reminderDeliveries() {
  return (await t.db.select().from(notificationDeliveries)).filter(
    (row) => row.kind === "evaluation_reminder",
  );
}

async function requestRow(requestId: string) {
  return first(
    await t.db.select().from(evaluationRequests).where(eq(evaluationRequests.id, requestId)),
  );
}

describe("remindOpenEvaluationRequests first reminder and ledger consistency (AC1)", () => {
  it("reminds pending reviewers after one day and updates deliveries, last_reminded_at and reminder_count atomically", async () => {
    const now = new Date();
    const seeded = await seedOverdueRequest({ requestedAt: new Date(now.getTime() - 25 * HOUR) });

    const result = await remindOpenEvaluationRequests(t.db, { now: () => now }, [inAppChannel]);
    expect(result).toEqual({ scanned: 1, published: 1 });

    const deliveries = await reminderDeliveries();
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).dedupeKey).toBe(`evaluation_reminder:${seeded.requestId}:1`);
    expect(first(deliveries).recipientToken).toBe(seeded.evaluatorToken);
    expect(first(deliveries).subjectKind).toBe("job");
    expect(first(deliveries).subjectRef).toBe(seeded.jobId);
    expect(first(deliveries).occurredAt.getTime()).toBe(now.getTime());

    const row = await requestRow(seeded.requestId);
    expect(row.lastRemindedAt?.getTime()).toBe(now.getTime());
    expect(row.reminderCount).toBe(1);

    // The stamp moves the row out of the due set: an immediate rescan is a no-op.
    expect(await remindOpenEvaluationRequests(t.db, { now: () => now }, [inAppChannel])).toEqual({
      scanned: 0,
      published: 0,
    });
  });

  it("skips an already delivered ordinal without stamping it again", async () => {
    const now = new Date();
    const seeded = await seedOverdueRequest({ requestedAt: new Date(now.getTime() - 25 * HOUR) });
    await remindOpenEvaluationRequests(t.db, { now: () => now }, [inAppChannel]);

    // Roll the fold columns back as if THIS worker's scan had raced a twin
    // that already delivered ordinal 1: the ledger row exists, the fold
    // does not. The publish answers `deduplicated` and nothing is stamped.
    await t.db
      .update(evaluationRequests)
      .set({ lastRemindedAt: null, reminderCount: 0 })
      .where(eq(evaluationRequests.id, seeded.requestId));

    const rerun = await remindOpenEvaluationRequests(t.db, { now: () => now }, [inAppChannel]);
    expect(rerun).toEqual({ scanned: 1, published: 0 });
    expect(await reminderDeliveries()).toHaveLength(1);
    const row = await requestRow(seeded.requestId);
    expect(row.reminderCount).toBe(0);
    expect(row.lastRemindedAt).toBeNull();
  });

  it("concurrent scans recheck FOR UPDATE and write one row per ordinal", async () => {
    const now = new Date();
    const seeded = await seedOverdueRequest({ requestedAt: new Date(now.getTime() - 25 * HOUR) });

    const results = await Promise.all([
      remindOpenEvaluationRequests(t.db, { now: () => now }, [inAppChannel]),
      remindOpenEvaluationRequests(t.db, { now: () => now }, [inAppChannel]),
    ]);
    expect(results[0].published + results[1].published).toBe(1);
    expect(await reminderDeliveries()).toHaveLength(1);
    expect((await requestRow(seeded.requestId)).reminderCount).toBe(1);
  });

  it("transactional recheck catches submissions between scan and publication", async () => {
    const now = new Date();
    const seeded = await seedOverdueRequest({ requestedAt: new Date(now.getTime() - 25 * HOUR) });
    const row = await requestRow(seeded.requestId);

    // The scan reads its due set through `db.select`, then opens one
    // transaction per row through `db.transaction`. Interposing on that
    // second call REALLY submits the evaluation between the two — the exact
    // interleave AC1 names — before delegating to the genuine transaction.
    let interleaved = false;
    const racingDb = new Proxy(t.db, {
      get(target, prop) {
        if (prop === "transaction") {
          return async (fn: Parameters<AnyDb["transaction"]>[0]) => {
            if (!interleaved) {
              interleaved = true;
              await saveEvaluationRequestItem(t.db, context(), {
                requestId: seeded.requestId,
                actorPersonId: row.evaluatorPersonId,
                personId: seeded.candidateIds[0] ?? "",
                grade: "A",
                aspectAnswers: [],
                note: "",
              });
            }
            return await target.transaction(fn);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as AnyDb;

    const result = await remindOpenEvaluationRequests(racingDb, { now: () => now }, [inAppChannel]);
    expect(interleaved).toBe(true);
    expect(result).toEqual({ scanned: 1, published: 0 });
    expect(await reminderDeliveries()).toHaveLength(0);
    const after = await requestRow(seeded.requestId);
    expect(after.reminderCount).toBe(0);
    expect(after.lastRemindedAt).toBeNull();
  });
});

describe("remindOpenEvaluationRequests cadence and limit (AC1)", () => {
  it("sends at days one, three and five and stops after three reminders", async () => {
    const filed = new Date();
    const seeded = await seedOverdueRequest({ requestedAt: filed });
    const at = (days: number) => new Date(filed.getTime() + days * DAY + HOUR);

    // Day 0: not yet due.
    expect(
      await remindOpenEvaluationRequests(t.db, { now: () => new Date(filed.getTime() + HOUR) }, [
        inAppChannel,
      ]),
    ).toEqual({ scanned: 0, published: 0 });
    // Day 1: the first reminder.
    expect(await remindOpenEvaluationRequests(t.db, { now: () => at(1) }, [inAppChannel])).toEqual({
      scanned: 1,
      published: 1,
    });
    // Day 2 (one day after the first): the repeat interval has not elapsed.
    expect(await remindOpenEvaluationRequests(t.db, { now: () => at(2) }, [inAppChannel])).toEqual({
      scanned: 0,
      published: 0,
    });
    // Day 3 and day 5: the second and third reminders.
    expect(await remindOpenEvaluationRequests(t.db, { now: () => at(3) }, [inAppChannel])).toEqual({
      scanned: 1,
      published: 1,
    });
    expect(await remindOpenEvaluationRequests(t.db, { now: () => at(5) }, [inAppChannel])).toEqual({
      scanned: 1,
      published: 1,
    });
    // Day 7 onward: the bound holds — no fourth reminder, ever.
    expect(await remindOpenEvaluationRequests(t.db, { now: () => at(7) }, [inAppChannel])).toEqual({
      scanned: 0,
      published: 0,
    });

    const keys = (await reminderDeliveries()).map((row) => row.dedupeKey).sort();
    expect(keys).toEqual([
      `evaluation_reminder:${seeded.requestId}:1`,
      `evaluation_reminder:${seeded.requestId}:2`,
      `evaluation_reminder:${seeded.requestId}:3`,
    ]);
    expect((await requestRow(seeded.requestId)).reminderCount).toBe(3);
  });
});

describe("remindOpenEvaluationRequests eligibility (AC1)", () => {
  it("reminds partial submissions and excludes complete or canceled requests regardless of origin", async () => {
    const now = new Date();
    const requestedAt = new Date(now.getTime() - 25 * HOUR);

    // Two candidates, one submitted — still owed, so still due.
    const partial = await seedOverdueRequest({ requestedAt, candidates: 2 });
    const partialRow = await requestRow(partial.requestId);
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: partial.requestId,
      actorPersonId: partialRow.evaluatorPersonId,
      personId: partial.candidateIds[0] ?? "",
      grade: "A",
      aspectAnswers: [],
      note: "",
    });

    // Fully submitted — nothing owed.
    const done = await seedOverdueRequest({ requestedAt });
    const doneRow = await requestRow(done.requestId);
    await saveEvaluationRequestItem(t.db, context(), {
      requestId: done.requestId,
      actorPersonId: doneRow.evaluatorPersonId,
      personId: done.candidateIds[0] ?? "",
      grade: "B",
      aspectAnswers: [],
      note: "",
    });

    // Cancellation ends the assignment.
    const canceled = await seedOverdueRequest({ requestedAt });
    const canceledRow = await requestRow(canceled.requestId);
    await cancelEvaluationRequest(t.db, context(), {
      requestId: canceled.requestId,
      actorPersonId: canceledRow.requesterPersonId ?? "",
    });

    // Workflow assignments count as the same pending collection (OQ4).
    const interview = await seedOverdueRequest({ requestedAt });
    await t.db
      .update(evaluationRequests)
      .set({ origin: "interview" })
      .where(eq(evaluationRequests.id, interview.requestId));

    const result = await remindOpenEvaluationRequests(t.db, { now: () => now }, [inAppChannel]);
    expect(result).toEqual({ scanned: 2, published: 2 });
    const reminded = (await reminderDeliveries()).map((row) => row.dedupeKey).sort();
    expect(reminded).toEqual(
      [
        `evaluation_reminder:${interview.requestId}:1`,
        `evaluation_reminder:${partial.requestId}:1`,
      ].sort(),
    );
  });
});
