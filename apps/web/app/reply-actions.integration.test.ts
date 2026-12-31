import {
  closeDb,
  jobs,
  jobStaffAssignments,
  messages,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  type Person,
  persons,
  postMessage,
  publishMessageNotifications,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { replyToThread } from "./messages.server";
import { replyToConversation } from "./conversations.server";

/**
 * With a real database (ADR-0056), a post-commit notification failure does not
 * turn a committed reply into a 500. The action still succeeds, preventing a
 * retry-driven duplicate, while a later reply can publish normally. The harness
 * points the actions' internal `getDb()` at the isolated test database.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;

beforeAll(async () => {
  t = await createTestDb();
  // Route the modules' lazy `getDb()` at THIS file's database: forget any
  // cached pool, then let the next call rebuild from the env.
  await closeDb();
  process.env.DATABASE_URL = t.url;
});

afterAll(async () => {
  await closeDb();
  await t.drop();
});

beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  candidate = first(await t.db.insert(persons).values({ name: "Candidate", resume }).returning());
  employer = first(await t.db.insert(persons).values({ name: "Employer", resume }).returning());
});

/** A job-subject thread with the employer's opening pitch (the scout shape). */
async function seedConversation(): Promise<string> {
  // Candidate reply notifications route to full-staff job owners, so the
  // employer must own the seeded job.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: employer.id, role: "member" });
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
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
  ).id;
  await t.db
    .insert(jobStaffAssignments)
    .values({ organizationId: organizationId, jobId, personId: employer.id, role: "owner" });
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: candidate.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: employer.id,
      body: "Would you like to talk?",
    },
    "employer",
  );
  return thread.id;
}

/**
 * Fail every `notification_deliveries` insert to model a real post-message
 * publish failure. Always pair this with {@link restoreDeliveryWrites} in a
 * `finally` block.
 */
async function breakDeliveryWrites(): Promise<void> {
  await t.db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION test_break_delivery_writes() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'TEST induced delivery-write failure'; END $$;
      CREATE TRIGGER test_break_delivery_writes BEFORE INSERT ON notification_deliveries
      FOR EACH ROW EXECUTE FUNCTION test_break_delivery_writes();
    `),
  );
}

async function restoreDeliveryWrites(): Promise<void> {
  await t.db.execute(
    sql.raw(`
      DROP TRIGGER IF EXISTS test_break_delivery_writes ON notification_deliveries;
      DROP FUNCTION IF EXISTS test_break_delivery_writes();
    `),
  );
}

/** The sender's own messages in one thread (the seed pitch never counts). */
async function ownMessages(threadId: string, senderPersonId: string) {
  return await t.db
    .select()
    .from(messages)
    .where(and(eq(messages.threadId, threadId), eq(messages.senderPersonId, senderPersonId)));
}

describe("reply actions with a failing notification publish", () => {
  it("candidate scout reply: returns { ok: true }, exactly one committed reply row; re-issue delivers to the employer", async () => {
    const threadId = await seedConversation();

    await breakDeliveryWrites();
    let result: Awaited<ReturnType<typeof replyToConversation>>;
    try {
      result = await replyToConversation({
        personId: candidate.id,
        threadId,
        body: "Yes, please.",
      });
    } finally {
      await restoreDeliveryWrites();
    }

    // The success result — the message committed, the form never sees a 500.
    expect(result).toEqual({ ok: true });
    const replies = await ownMessages(threadId, candidate.id);
    expect(replies).toHaveLength(1);
    expect(first(replies).body).toBe("Yes, please.");

    // Nothing was delivered for the reply; the operator re-issue path holds.
    const replyId = first(replies).id;
    const deliveriesFor = () =>
      t.db
        .select()
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.dedupeKey, `message:${replyId}`));
    expect(await deliveriesFor()).toHaveLength(0);
    const reissued = await publishMessageNotifications(t.db, replyId);
    expect(reissued.map((entry) => entry.status)).toEqual(["published"]);
    const deliveries = await deliveriesFor();
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).recipientToken).toBe(employer.subjectToken);
  });

  it("employer inbox reply: returns { ok: true } and exactly one committed reply row", async () => {
    const threadId = await seedConversation();

    await breakDeliveryWrites();
    let result: Awaited<ReturnType<typeof replyToThread>>;
    try {
      result = await replyToThread(
        { organizationId },
        { personId: employer.id, threadId, body: "Thank you for replying." },
      );
    } finally {
      await restoreDeliveryWrites();
    }

    expect(result).toEqual({ ok: true });
    const replies = await t.db
      .select()
      .from(messages)
      .where(and(eq(messages.threadId, threadId), eq(messages.body, "Thank you for replying.")));
    expect(replies).toHaveLength(1);
    expect(first(replies).senderPersonId).toBe(employer.id);
  });

  it("refuses an employer-side reply by the thread's candidate with not_employer_participant", async () => {
    const threadId = await seedConversation();
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidate.id, role: "member" });

    const result = await replyToThread(
      { organizationId },
      { personId: candidate.id, threadId, body: "Send as an employer from the candidate seat." },
    );

    expect(result).toEqual({ refused: "not_employer_participant" });
  });

  it("healthy publish unchanged: both replies return { ok: true } and deliver to the counterpart", async () => {
    const threadId = await seedConversation();

    expect(
      await replyToConversation({ personId: candidate.id, threadId, body: "I am interested." }),
    ).toEqual({ ok: true });
    expect(
      await replyToThread(
        { organizationId },
        { personId: employer.id, threadId, body: "Let us meet." },
      ),
    ).toEqual({ ok: true });

    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(3);
    expect(deliveries.filter((delivery) => delivery.kind === "message_received")).toHaveLength(3);
  });
});
