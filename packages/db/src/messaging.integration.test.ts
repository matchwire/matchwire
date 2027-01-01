import {
  type NotificationChannel,
  OPEN_THREAD_INPUT_VERSION,
  type OpenThreadInput,
  CONVERSATION_REPLY_DRAFT_DELAY_SECONDS,
  CONVERSATION_REPLY_DRAFT_TASK,
  conversationReplyDraftJobKey,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  POST_MESSAGE_INPUT_VERSION,
  type PostMessageInput,
  REPLY_ASSIST_NOTICE_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { deletePerson } from "./delete-person";
import { saveJobPeople } from "./job-staff";
import {
  findOpenThreadForPair,
  MessagingRefusedError,
  openThread,
  postMessage,
  postMessageCore,
  publishMessageNotifications,
  switchThreadTopic,
  switchThreadTopicCore,
} from "./messaging";
import {
  agreements,
  jobs,
  messages,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  replyAssistConsents,
  threadParticipants,
  threads,
  threadTopics,
} from "./schema";
import { grantReplyAssistConsent, withdrawReplyAssistConsent } from "./reply-assist-consent";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";
import { withTransaction } from "./transaction";

/**
 * Real-database tests for the threads, thread_participants, and messages
 * tables plus their read/write seam, as required by ADR-0056. Message content
 * is mutable and erasable rather than capture.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

/** Drizzle wraps the pg error; the constraint/trigger text lives on `cause`. */
async function expectDbError(
  promise: Promise<unknown>,
  pattern: RegExp,
  label?: string,
): Promise<void> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e as Error & { cause?: Error },
  );
  expect(error, `${label ?? "write"} should have failed`).toBeDefined();
  expect(`${error?.message} ${error?.cause?.message ?? ""}`, label).toMatch(pattern);
}

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;
/** A real job owned by the employer so candidate replies route to job owners. */
let jobId: string;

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
  candidate = await createPerson("Candidate");
  employer = await createPerson("Employer");
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: employer.id, role: "admin" });
  jobId = first(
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
  await saveJobPeople(
    t.db,
    { organizationId },
    {
      jobId,
      actorPersonId: null,
      people: { owners: [employer.id], interviewers: [] },
    },
  );
});

async function createPerson(name: string): Promise<Person> {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

/** A valid openThread input over the seeded pair; override per test. */
function threadInput(overrides: Partial<OpenThreadInput> = {}): OpenThreadInput {
  return {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: candidate.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
    ...overrides,
  };
}

/**
 * A trigger that fails every `notification_deliveries` INSERT, inducing a
 * real DB-write failure in `postMessage` step 3 before any delivery
 * row commits (the Stage1 `in_app` failure mode: `deliver` is a no-op, so a
 * publish failure IS a delivery-row write failure). Always paired with
 * {@link restoreDeliveryWrites} in a `finally`.
 */
async function breakDeliveryWrites(): Promise<void> {
  await t.db.execute(
    sql.raw(`
      CREATE OR REPLACE FUNCTION test_break_delivery_writes() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'induced delivery-write failure'; END $$;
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

/** A valid postMessage input; override per test. */
function messageInput(
  threadId: string,
  senderPersonId: string,
  overrides: Partial<PostMessageInput> = {},
): PostMessageInput {
  return {
    schemaVersion: POST_MESSAGE_INPUT_VERSION,
    threadId,
    senderPersonId,
    body: "I saw your profile and wanted to get in touch.",
    ...overrides,
  };
}

describe("table structure (schema metadata)", () => {
  it("FK delete rules: organization NO ACTION; thread_id / person_id / sender_person_id CASCADE", async () => {
    const rules = await t.db.execute(sql`
      SELECT tc.table_name, kcu.column_name, rc.delete_rule, ccu.table_name AS target
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.referential_constraints rc
        ON tc.constraint_name = rc.constraint_name AND tc.constraint_schema = rc.constraint_schema
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.constraint_schema = ccu.constraint_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_name IN ('threads', 'thread_participants', 'messages')
    `);
    const byKey = new Map(
      rules.rows.map((r) => {
        const row = r as {
          table_name: string;
          column_name: string;
          delete_rule: string;
          target: string;
        };
        return [
          `${row.table_name}.${row.column_name}`,
          { rule: row.delete_rule, target: row.target },
        ];
      }),
    );
    expect(byKey.get("threads.organization_id")).toEqual({
      rule: "NO ACTION",
      target: "organizations",
    });
    expect(byKey.get("thread_participants.organization_id")).toEqual({
      rule: "NO ACTION",
      target: "organizations",
    });
    expect(byKey.get("thread_participants.thread_id")).toEqual({
      rule: "CASCADE",
      target: "threads",
    });
    expect(byKey.get("thread_participants.person_id")).toEqual({
      rule: "CASCADE",
      target: "persons",
    });
    expect(byKey.get("messages.organization_id")).toEqual({
      rule: "NO ACTION",
      target: "organizations",
    });
    expect(byKey.get("messages.thread_id")).toEqual({ rule: "CASCADE", target: "threads" });
    expect(byKey.get("messages.sender_person_id")).toEqual({ rule: "CASCADE", target: "persons" });
  });

  it("defines messaging indexes with the expected columns in order", async () => {
    const expected: Record<string, string[]> = {
      messages_organization_id_thread_id_created_at_idx: [
        "organization_id",
        "thread_id",
        "created_at",
      ],
      messages_sender_person_id_idx: ["sender_person_id"],
      thread_participants_organization_id_idx: ["organization_id"],
      thread_participants_person_id_organization_id_idx: ["person_id", "organization_id"],
    };
    for (const [indexName, columns] of Object.entries(expected)) {
      const result = await t.db.execute(sql`
        SELECT a.attname AS column_name
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
        JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
        WHERE c.relname = ${indexName}
        ORDER BY k.ord
      `);
      const actual = result.rows.map((r) => (r as { column_name: string }).column_name);
      expect(actual, indexName).toEqual(columns);
    }
  });

  it("UNIQUE(thread_id, person_id) forbids joining a thread twice; the subject CHECK forbids a partial subject", async () => {
    const thread = await openThread(t.db, threadInput());
    await expectDbError(
      t.db.insert(threadParticipants).values({
        organizationId: organizationId,
        threadId: thread.id,
        personId: candidate.id,
        role: "candidate",
      }),
      /thread_participants_thread_id_person_id_unique/,
      "duplicate participant",
    );
    for (const partial of [
      { subjectKind: "job" as const, subjectRef: null },
      { subjectKind: null, subjectRef: crypto.randomUUID() },
    ]) {
      await expectDbError(
        t.db.insert(threads).values({ organizationId: organizationId, ...partial }),
        /threads_subject_both_or_neither_check/,
        "partial subject",
      );
    }
  });
});

describe("topics: one chat per pair, the job is its topic (ADR-0142)", () => {
  it("openThread writes the subject as the chat's first topic at the thread's birth; a subjectless thread has no topic", async () => {
    const thread = await openThread(t.db, threadInput());
    const topics = await t.db
      .select()
      .from(threadTopics)
      .where(eq(threadTopics.threadId, thread.id));
    expect(topics).toHaveLength(1);
    expect(topics[0]).toMatchObject({
      organizationId,
      kind: "job",
      ref: jobId,
      openedAt: thread.createdAt,
    });
    const bare = await openThread(t.db, threadInput({ subject: undefined }));
    expect(
      await t.db.select().from(threadTopics).where(eq(threadTopics.threadId, bare.id)),
    ).toEqual([]);
  });

  it("switchThreadTopicCore: the same topic switches nothing; a new topic appends one history row and moves the copy in the same transaction; a closed record refuses thread_closed", async () => {
    const thread = await openThread(t.db, threadInput());
    const otherJob = crypto.randomUUID();

    expect(
      await switchThreadTopic(t.db, { threadId: thread.id, topic: { kind: "job", ref: jobId } }),
    ).toEqual({ switched: false });
    expect(await t.db.select().from(threadTopics)).toHaveLength(1);

    expect(
      await switchThreadTopic(t.db, { threadId: thread.id, topic: { kind: "job", ref: otherJob } }),
    ).toEqual({ switched: true });
    const history = await t.db
      .select()
      .from(threadTopics)
      .where(eq(threadTopics.threadId, thread.id))
      .orderBy(asc(threadTopics.openedAt), asc(threadTopics.id));
    expect(history.map((row) => row.ref)).toEqual([jobId, otherJob]);
    expect(history[1]?.openedAt.getTime()).toBeGreaterThanOrEqual(
      history[0]?.openedAt.getTime() ?? 0,
    );
    const [copy] = await t.db.select().from(threads).where(eq(threads.id, thread.id));
    expect(copy).toMatchObject({ subjectKind: "job", subjectRef: otherJob });

    // Back to the first job: the history keeps every turn (A → B → A).
    expect(
      await switchThreadTopic(t.db, { threadId: thread.id, topic: { kind: "job", ref: jobId } }),
    ).toEqual({ switched: true });
    expect(
      (
        await t.db
          .select()
          .from(threadTopics)
          .where(eq(threadTopics.threadId, thread.id))
          .orderBy(asc(threadTopics.openedAt), asc(threadTopics.id))
      ).map((row) => row.ref),
    ).toEqual([jobId, otherJob, jobId]);

    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, thread.id));
    await expect(
      withTransaction(t.db, (tx) =>
        switchThreadTopicCore(tx, { threadId: thread.id, topic: { kind: "job", ref: otherJob } }),
      ),
    ).rejects.toMatchObject({ name: "MessagingRefusedError", reason: "thread_closed" });
    await expect(
      switchThreadTopic(t.db, {
        threadId: crypto.randomUUID(),
        topic: { kind: "job", ref: otherJob },
      }),
    ).rejects.toMatchObject({ name: "MessagingRefusedError", reason: "thread_not_found" });
    // The refusals wrote nothing.
    expect(await t.db.select().from(threadTopics)).toHaveLength(3);
  });

  it("findOpenThreadForPair resolves the pair's open chat only — a closed record and another organization's chat are invisible", async () => {
    const pair = { organizationId, personId: candidate.id };
    expect(await findOpenThreadForPair(t.db, pair)).toBeUndefined();

    const closed = await openThread(t.db, threadInput());
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, closed.id));
    expect(await findOpenThreadForPair(t.db, pair)).toBeUndefined();

    const open = await openThread(t.db, threadInput());
    expect(await findOpenThreadForPair(t.db, pair)).toEqual({ id: open.id });
    expect(
      await findOpenThreadForPair(t.db, { ...pair, organizationId: crypto.randomUUID() }),
    ).toBeUndefined();
    expect(await findOpenThreadForPair(t.db, { ...pair, personId: employer.id })).toBeUndefined();
  });
});

describe("mutability class (deliberately NOT capture)", () => {
  it("UPDATE and DELETE succeed on all three tables while a control UPDATE on notification_deliveries raises", async () => {
    const thread = await openThread(t.db, threadInput());
    await postMessage(t.db, messageInput(thread.id, candidate.id), "candidate");

    // UPDATE all three (erasability is the point — no forbid_mutation()).
    await t.db.update(threads).set({ updatedAt: new Date() }).where(eq(threads.id, thread.id));
    await t.db
      .update(threadParticipants)
      .set({ role: "candidate" })
      .where(eq(threadParticipants.personId, candidate.id));
    await t.db.update(messages).set({ body: "edited" }).where(eq(messages.threadId, thread.id));
    expect(first(await t.db.select().from(messages)).body).toBe("edited");

    // The control: the capture layer still refuses mutation.
    await expectDbError(
      t.db.execute(sql.raw(`UPDATE notification_deliveries SET provenance = 'inferred'`)),
      /append-only/,
      "notification_deliveries UPDATE",
    );

    // DELETE all three (children first — organization FKs stay NO ACTION).
    await t.db.delete(messages).where(eq(messages.threadId, thread.id));
    await t.db.delete(threadParticipants).where(eq(threadParticipants.threadId, thread.id));
    await t.db.delete(threads).where(eq(threads.id, thread.id));
    expect(await t.db.select().from(threads)).toHaveLength(0);
  });
});

describe("messaging erasure", () => {
  it("deletePerson removes one side's participant row and messages; the thread, the counterparty, and both deliveries survive", async () => {
    const thread = await openThread(t.db, threadInput());
    await postMessage(
      t.db,
      messageInput(thread.id, candidate.id, { body: "application" }),
      "candidate",
    );
    await postMessage(t.db, messageInput(thread.id, employer.id, { body: "reply" }), "employer");
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);

    await deletePerson(t.db, candidate.id);

    // The erased side's participant row and authored messages died (CASCADE)…
    const remainingParticipants = await t.db.select().from(threadParticipants);
    expect(remainingParticipants).toHaveLength(1);
    expect(first(remainingParticipants).personId).toBe(employer.id);
    const remainingMessages = await t.db.select().from(messages);
    expect(remainingMessages).toHaveLength(1);
    expect(first(remainingMessages).senderPersonId).toBe(employer.id);
    expect(first(remainingMessages).body).toBe("reply");
    // …while the thread and BOTH parties' capture rows survive unlinkably.
    expect(await t.db.select().from(threads)).toHaveLength(1);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);
  });
});

describe("openThread (the thread-opening seam)", () => {
  it("creates one thread + two participant rows atomically and returns the thread", async () => {
    const subjectRef = crypto.randomUUID();
    const thread = await openThread(
      t.db,
      threadInput({ subject: { kind: "job", ref: subjectRef } }),
    );
    expect(thread.organizationId).toBe(organizationId);
    expect(thread.subjectKind).toBe("job");
    expect(thread.subjectRef).toBe(subjectRef);

    expect(await t.db.select().from(threads)).toHaveLength(1);
    const participants = await t.db
      .select()
      .from(threadParticipants)
      .orderBy(asc(threadParticipants.role));
    expect(participants).toHaveLength(2);
    expect(participants.map((participant) => [participant.personId, participant.role])).toEqual([
      [candidate.id, "candidate"],
      [employer.id, "employer"],
    ]);

    // Atomic: a nonexistent participant person writes nothing at all, and the
    // refusal names EXISTENCE — the pre-check turns the
    // `thread_participants.person_id` FK violation into a typed refusal, it
    // does not test organization membership.
    const threadsBefore = await t.db.select().from(threads);
    const participantsBefore = await t.db.select().from(threadParticipants);
    const refusal = await openThread(
      t.db,
      threadInput({
        participants: [
          { personId: candidate.id, role: "candidate" },
          { personId: crypto.randomUUID(), role: "employer" },
        ],
      }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(MessagingRefusedError);
    expect((refusal as MessagingRefusedError).reason).toBe("participant_not_found");
    expect(await t.db.select().from(threads)).toHaveLength(threadsBefore.length);
    expect(await t.db.select().from(threadParticipants)).toHaveLength(participantsBefore.length);
  });

  it("role-invalid participant sets throw and write nothing", async () => {
    const invalidInputs: OpenThreadInput[] = [
      // Two candidates.
      threadInput({
        participants: [
          { personId: candidate.id, role: "candidate" },
          { personId: employer.id, role: "candidate" },
        ],
      }),
      // One participant.
      threadInput({
        participants: [
          { personId: candidate.id, role: "candidate" },
        ] as unknown as OpenThreadInput["participants"],
      }),
      // The same person on both sides.
      threadInput({
        participants: [
          { personId: candidate.id, role: "candidate" },
          { personId: candidate.id, role: "employer" },
        ],
      }),
    ];
    for (const input of invalidInputs) {
      await expect(openThread(t.db, input)).rejects.toThrow();
    }
    expect(await t.db.select().from(threads)).toHaveLength(0);
    expect(await t.db.select().from(threadParticipants)).toHaveLength(0);
  });
});

describe("postMessage (the single message write path)", () => {
  it("appends a row and writes exactly one in_app delivery per recipient: every message = message_received(thread) — the employer's first voice to the candidate, the reply to the job owner, sender gets nothing (ADR-0142: no outreach-kind issuer)", async () => {
    const thread = await openThread(t.db, threadInput());

    const opener = await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(opener.message.threadId).toBe(thread.id);
    expect(opener.message.body).toBe("I saw your profile and wanted to get in touch.");
    expect(opener.notificationsPublished).toBe(true);
    expect(opener.notifications).toHaveLength(1);
    expect(first(opener.notifications).status).toBe("published");
    const openerDeliveries = await t.db.select().from(notificationDeliveries);
    expect(openerDeliveries).toHaveLength(1);
    expect(first(openerDeliveries).kind).toBe("message_received");
    expect(first(openerDeliveries).channel).toBe("in_app");
    expect(first(openerDeliveries).subjectKind).toBe("thread");
    expect(first(openerDeliveries).subjectRef).toBe(thread.id);
    expect(first(openerDeliveries).recipientToken).toBe(candidate.subjectToken);
    // The company wrote the line: the notice is addressed to the candidate.
    expect(first(openerDeliveries).addressedTo).toBe("candidate");
    expect(first(openerDeliveries).dedupeKey).toBe(`message:${opener.message.id}`);

    // The reply → message_received about the THREAD, delivered to the
    // employer as the job's owner, matching the reply decision's addressee.
    const reply = await postMessage(
      t.db,
      messageInput(thread.id, candidate.id, { body: "Thank you." }),
      "candidate",
    );
    expect(reply.notificationsPublished).toBe(true);
    const replyDeliveries = await t.db
      .select()
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.dedupeKey, `message:${reply.message.id}`));
    expect(replyDeliveries).toHaveLength(1);
    expect(first(replyDeliveries).kind).toBe("message_received");
    expect(first(replyDeliveries).subjectKind).toBe("thread");
    expect(first(replyDeliveries).subjectRef).toBe(thread.id);
    expect(first(replyDeliveries).recipientToken).toBe(employer.subjectToken);
    // The candidate wrote the line: the notice is addressed to staff.
    expect(first(replyDeliveries).addressedTo).toBe("staff");

    // The sender never receives their own message's delivery, and no delivery of any other kind
    // exists.
    const all = await t.db.select().from(notificationDeliveries);
    expect(all).toHaveLength(2);
    expect(all.every((delivery) => delivery.kind === "message_received")).toBe(true);
    expect(
      all.filter(
        (delivery) =>
          (delivery.dedupeKey === `message:${opener.message.id}` &&
            delivery.recipientToken === employer.subjectToken) ||
          (delivery.dedupeKey === `message:${reply.message.id}` &&
            delivery.recipientToken === candidate.subjectToken),
      ),
    ).toHaveLength(0);
  });

  it("a subjectless thread notifies message_received from the very first message", async () => {
    const thread = await openThread(t.db, threadInput({ subject: undefined }));
    await postMessage(
      t.db,
      messageInput(thread.id, employer.id, { body: "Nice to meet you." }),
      "employer",
    );
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).kind).toBe("message_received");
    expect(first(deliveries).subjectKind).toBe("thread");
    expect(first(deliveries).subjectRef).toBe(thread.id);
    expect(first(deliveries).recipientToken).toBe(candidate.subjectToken);
  });

  it("notifies nobody for a candidate message on an unroutable subjectless thread", async () => {
    const thread = await openThread(t.db, threadInput({ subject: undefined }));
    const posted = await postMessage(t.db, messageInput(thread.id, candidate.id), "candidate");
    expect(posted.notificationsPublished).toBe(true);
    expect(posted.notifications).toEqual([]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("still throws invalid input before commit with zero writes", async () => {
    const thread = await openThread(t.db, threadInput());
    await expect(
      postMessage(t.db, messageInput(thread.id, candidate.id, { body: "" }), "candidate"),
    ).rejects.toThrow();
    expect(await t.db.select().from(messages)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  // Origin persists which hand wrote the message; the Zod gate refuses an unknown value.
  it("persists origin: omitted → human, agent → agent, unknown → rejected with zero writes", async () => {
    const thread = await openThread(t.db, threadInput());
    const humanPost = await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(humanPost.message.origin).toBe("human");
    const agentPost = await postMessage(
      t.db,
      messageInput(thread.id, candidate.id, { origin: "agent", body: "My agent is replying." }),
      "candidate",
    );
    expect(agentPost.message.origin).toBe("agent");
    const rows = await t.db.select().from(messages).orderBy(asc(messages.createdAt));
    expect(rows.map((row) => row.origin)).toEqual(["human", "agent"]);

    await expect(
      postMessage(
        t.db,
        messageInput(thread.id, employer.id, { origin: "robot" as "agent" }),
        "employer",
      ),
    ).rejects.toThrow();
    expect(await t.db.select().from(messages)).toHaveLength(2);
  });

  it("refuses an outsider with no message or delivery writes: not_participant on the candidate side, not_thread_staff on the employer side", async () => {
    const thread = await openThread(t.db, threadInput());
    const outsider = await createPerson("Outsider");
    for (const [side, reason] of [
      ["employer", "not_thread_staff"],
      ["candidate", "not_participant"],
    ] as const) {
      const error = await postMessage(t.db, messageInput(thread.id, outsider.id), side).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(MessagingRefusedError);
      expect((error as MessagingRefusedError).name).toBe("MessagingRefusedError");
      expect((error as MessagingRefusedError).reason).toBe(reason);
    }
    expect(await t.db.select().from(messages)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("refuses an employer-side declaration by the candidate participant with not_employer_participant and zero writes", async () => {
    const thread = await openThread(t.db, threadInput());
    for (const overrides of [{}, { origin: "agent" as const }]) {
      const error = await postMessage(
        t.db,
        messageInput(thread.id, candidate.id, overrides),
        "employer",
      ).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(MessagingRefusedError);
      expect((error as MessagingRefusedError).reason).toBe("not_employer_participant");
    }
    expect(await t.db.select().from(messages)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("refuses a candidate-side declaration by the employer participant with not_candidate and zero writes", async () => {
    const thread = await openThread(t.db, threadInput());
    const error = await postMessage(t.db, messageInput(thread.id, employer.id), "candidate").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MessagingRefusedError);
    expect((error as MessagingRefusedError).reason).toBe("not_candidate");
    expect(await t.db.select().from(messages)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("the candidate side reads the participant ROW and the employer side reads the job's staff: flipping the stored role moves only the candidate-side verdict", async () => {
    const thread = await openThread(t.db, threadInput());
    // Accepted on its own seat…
    const posted = await postMessage(t.db, messageInput(thread.id, candidate.id), "candidate");
    expect(posted.message.senderPersonId).toBe(candidate.id);
    // …and the refusals below are not a blanket "this thread is frozen": the
    // job's owner writes fine on the employer side.
    const counterpart = await postMessage(
      t.db,
      messageInput(thread.id, employer.id, { body: "Understood." }),
      "employer",
    );
    expect(counterpart.message.senderPersonId).toBe(employer.id);
    expect(await t.db.select().from(messages)).toHaveLength(2);

    // Flipping the candidate's stored role to employer: the candidate side now
    // refuses them (the check reads the ROW, not the caller's identity) …
    await t.db
      .update(threadParticipants)
      .set({ role: "employer" })
      .where(eq(threadParticipants.personId, candidate.id));
    const asCandidate = await postMessage(
      t.db,
      messageInput(thread.id, candidate.id, { body: "After the seats changed." }),
      "candidate",
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((asCandidate as MessagingRefusedError).reason).toBe("not_candidate");
    const asEmployer = await postMessage(
      t.db,
      messageInput(thread.id, candidate.id, { body: "After the seats changed." }),
      "employer",
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((asEmployer as MessagingRefusedError).reason).toBe("not_thread_staff");
    expect(await t.db.select().from(messages)).toHaveLength(2);
  });

  it("refuses message_not_found when publishing notifications for a nonexistent message", async () => {
    const error = await publishMessageNotifications(t.db, crypto.randomUUID()).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(MessagingRefusedError);
    expect((error as MessagingRefusedError).reason).toBe("message_not_found");
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("idempotency: re-publishing the same message's notification yields no second delivery; two distinct messages yield two", async () => {
    const thread = await openThread(t.db, threadInput());
    const posted = await postMessage(t.db, messageInput(thread.id, employer.id), "employer");

    const republished = await publishMessageNotifications(t.db, posted.message.id);
    expect(republished).toHaveLength(1);
    expect(first(republished).status).toBe("deduplicated");
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);

    await postMessage(
      t.db,
      messageInput(thread.id, employer.id, { body: "follow-up" }),
      "employer",
    );
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(2);
  });

  it("keeps one message and supports deduped re-issue when publishing fails before delivery insert", async () => {
    const thread = await openThread(t.db, threadInput());

    // Induce the real failure mode: the delivery-row INSERT itself fails.
    await breakDeliveryWrites();
    let posted: Awaited<ReturnType<typeof postMessage>>;
    try {
      posted = await postMessage(t.db, messageInput(thread.id, candidate.id), "candidate");
    } finally {
      await restoreDeliveryWrites();
    }
    expect(posted.notificationsPublished).toBe(false);
    expect(posted.notifications).toEqual([]);
    // The message is the committed fact; nothing was delivered.
    expect(await t.db.select().from(messages)).toHaveLength(1);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);

    // Recovery (the documented retry contract): re-issue BY MESSAGE ID with a
    // healthy channel — exactly one counterpart notification…
    const reissued = await publishMessageNotifications(t.db, posted.message.id);
    expect(reissued.map((entry) => entry.status)).toEqual(["published"]);
    const deliveries = await t.db.select().from(notificationDeliveries);
    expect(deliveries).toHaveLength(1);
    expect(first(deliveries).recipientToken).toBe(employer.subjectToken);
    expect(first(deliveries).dedupeKey).toBe(`message:${posted.message.id}`);

    // …and a second re-issue dedupes: no second delivery row.
    const again = await publishMessageNotifications(t.db, posted.message.id);
    expect(again.map((entry) => entry.status)).toEqual(["deduplicated"]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
  });

  it("keeps message and delivery rows when the channel fails and deduplicates re-issue", async () => {
    const thread = await openThread(t.db, threadInput());
    const throwing: NotificationChannel = {
      name: "in_app",
      deliver: async () => {
        throw new Error("channel down");
      },
    };
    const posted = await postMessage(t.db, messageInput(thread.id, candidate.id), "candidate", [
      throwing,
    ]);
    expect(posted.notificationsPublished).toBe(false);
    expect(posted.notifications).toEqual([]);
    // Row-first, at-least-once: both rows are the committed facts (the
    // delivery row commits before the channel dispatch, ADR-0068 step 5).
    expect(await t.db.select().from(messages)).toHaveLength(1);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);

    // Re-issue is safe: the committed delivery row dedupes it.
    const reissued = await publishMessageNotifications(t.db, posted.message.id);
    expect(reissued.map((entry) => entry.status)).toEqual(["deduplicated"]);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(1);
  });
});

// The destructive hint covers every effect of the call, including work triggered after commit.
describe("the message-write closure stamps nothing on the parent threads row (premise pin)", () => {
  it("postMessage and a composed postMessageCore both leave the threads row deep-equal to its pre-write snapshot", async () => {
    const thread = await openThread(t.db, threadInput());
    const [snapshot] = await t.db.select().from(threads).where(eq(threads.id, thread.id));
    if (snapshot === undefined) throw new Error("fixture: the opened threads row is missing");

    // (a) `postMessage` — the closure carrier of the two reply tools (core in
    // the tx plus the post-commit notification fan-out).
    const posted = await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(posted.message.threadId).toBe(thread.id); // the write really landed
    const [afterPostMessage] = await t.db.select().from(threads).where(eq(threads.id, thread.id));
    // Soft, so a violating tree reports BOTH arms' diffs in one run (the
    // test still fails).
    expect.soft(afterPostMessage).toEqual(snapshot);

    // (b) `postMessageCore` riding the caller's transaction — the composite writer shape.
    const core = await withTransaction(t.db, (tx) =>
      postMessageCore(
        tx,
        messageInput(thread.id, candidate.id, { body: "I read it." }),
        "candidate",
      ),
    );
    expect(core.threadId).toBe(thread.id); // the composed write really landed
    const [afterCore] = await t.db.select().from(threads).where(eq(threads.id, thread.id));
    expect.soft(afterCore).toEqual(snapshot);

    expect(await t.db.select().from(messages)).toHaveLength(2);
  });
});

describe("person-cycle enqueueing on counterpart messages", () => {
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

  it("AC7: an employer-sent message enqueues exactly one keyed ids-only cycle row for the candidate participant", async () => {
    const thread = await openThread(t.db, threadInput());
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(await pendingCycleRows(candidate.id)).toEqual([
      {
        task: PERSON_CYCLE_TASK,
        payload: { personId: candidate.id },
        key: personCycleJobKey(candidate.id),
      },
    ]);
    expect(await pendingCycleRows(employer.id)).toHaveLength(0);
  });

  it("AC8: a candidate-sent message enqueues nothing", async () => {
    const thread = await openThread(t.db, threadInput());
    await postMessage(t.db, messageInput(thread.id, candidate.id), "candidate");
    expect(await pendingCycleRows(candidate.id)).toHaveLength(0);
    expect(await pendingCycleRows(employer.id)).toHaveLength(0);
  });

  it("AC9: a refused send (not_thread_staff) writes no message row and no cycle row", async () => {
    const thread = await openThread(t.db, threadInput());
    const outsider = await createPerson("Outsider");
    const refusal = await postMessage(t.db, messageInput(thread.id, outsider.id), "employer").then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(refusal).toBeInstanceOf(MessagingRefusedError);
    expect((refusal as MessagingRefusedError).reason).toBe("not_thread_staff");
    expect(
      await t.db.select({ id: messages.id }).from(messages).where(eq(messages.threadId, thread.id)),
    ).toHaveLength(0);
    expect(await pendingCycleRows(candidate.id)).toHaveLength(0);
  });
});

describe("the company's voice: the routing job's staff and visible admins", () => {
  async function seedStaff(name: string, role: "member" | "admin" | "evaluator"): Promise<Person> {
    const person = await createPerson(name);
    await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
    return person;
  }
  async function staffJob(people: { owners: string[]; interviewers: string[] }): Promise<void> {
    await saveJobPeople(t.db, { organizationId }, { jobId, actorPersonId: null, people });
  }
  async function refusalOf(senderPersonId: string, threadId: string): Promise<string | undefined> {
    const error = await postMessage(t.db, messageInput(threadId, senderPersonId), "employer").then(
      () => undefined,
      (e: unknown) => e,
    );
    if (error === undefined) return undefined;
    expect(error).toBeInstanceOf(MessagingRefusedError);
    return (error as MessagingRefusedError).reason;
  }
  const rowsOf = async (threadId: string) =>
    await t.db.select().from(messages).where(eq(messages.threadId, threadId));

  it("AC1/AC2/AC3: an owner, an interviewer and an unassigned admin who are not the seated participant all write, filed under the thread's organization", async () => {
    const thread = await openThread(t.db, threadInput());
    const owner = await seedStaff("Second Assignee", "member");
    const interviewer = await seedStaff("Interviewing Person", "member");
    const admin = await seedStaff("Admin Person", "admin");
    await staffJob({ owners: [employer.id, owner.id], interviewers: [interviewer.id] });
    for (const sender of [owner, interviewer, admin]) {
      const posted = await postMessage(t.db, messageInput(thread.id, sender.id), "employer");
      expect(posted.message.senderPersonId).toBe(sender.id);
      expect(posted.message.organizationId).toBe(organizationId);
    }
    expect((await rowsOf(thread.id)).map((row) => row.senderPersonId)).toEqual([
      owner.id,
      interviewer.id,
      admin.id,
    ]);
    // None of them was seated: the participant rows are the opening's record.
    expect(
      (
        await t.db
          .select()
          .from(threadParticipants)
          .where(eq(threadParticipants.threadId, thread.id))
      )
        .map((row) => row.personId)
        .sort(),
    ).toEqual([candidate.id, employer.id].sort());
  });

  it("AC5: a member who is neither assigned nor an admin, and an evaluator, are refused not_thread_staff with zero rows — the seated participant's colleague included", async () => {
    const thread = await openThread(t.db, threadInput());
    const member = await seedStaff("Unrelated Colleague", "member");
    const evaluator = await seedStaff("Eve Reviewer", "evaluator");
    expect(await refusalOf(member.id, thread.id)).toBe("not_thread_staff");
    expect(await refusalOf(evaluator.id, thread.id)).toBe("not_thread_staff");
    expect(await rowsOf(thread.id)).toHaveLength(0);
    expect(await t.db.select().from(notificationDeliveries)).toHaveLength(0);
  });

  it("AC4: on an assignee-only job the unassigned admin is refused while an assignee remains, and writes once every assignee is gone (the escheat arm, no new judgement)", async () => {
    const thread = await openThread(t.db, threadInput());
    const admin = await seedStaff("Admin Person", "admin");
    await t.db.update(jobs).set({ assigneeOnly: true }).where(eq(jobs.id, jobId));
    expect(await refusalOf(admin.id, thread.id)).toBe("not_thread_staff");
    expect(await rowsOf(thread.id)).toHaveLength(0);
    // Every assignee leaves the ORGANIZATION (removal is DELETE, ADR-0091; a
    // job cannot be saved ownerless): the admin sees the job (ADR-0149 escheat)
    // and so may speak — no new judgement.
    await t.db.delete(orgMemberships).where(eq(orgMemberships.personId, employer.id));
    expect(await refusalOf(admin.id, thread.id)).toBeUndefined();
    expect((await rowsOf(thread.id)).map((row) => row.senderPersonId)).toEqual([admin.id]);
  });

  it("AC6: the candidate participant declaring the employer side is still not_employer_participant, even as the job's owner", async () => {
    const thread = await openThread(t.db, threadInput());
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: candidate.id, role: "member" });
    await staffJob({ owners: [employer.id, candidate.id], interviewers: [] });
    expect(await refusalOf(candidate.id, thread.id)).toBe("not_employer_participant");
    expect(await rowsOf(thread.id)).toHaveLength(0);
  });

  it("AC7: on the agreed-terms topic the LAST job topic's staff and visible admins write; a chat that never had a job admits the recorder and admins; an outside member is not_thread_staff on both", async () => {
    const admin = await seedStaff("Admin Person", "admin");
    const member = await seedStaff("Unrelated Colleague", "member");
    const recorder = await seedStaff("Agreement Recorder", "member");
    const owner = await seedStaff("Second Assignee", "member");
    await staffJob({ owners: [employer.id, owner.id], interviewers: [] });

    // A chat whose topic moved from the job to the agreed terms (ADR-0229).
    const agreed = await openThread(t.db, threadInput());
    const [onJob] = await t.db
      .insert(agreements)
      .values({
        organizationId,
        personId: candidate.id,
        threadId: agreed.id,
        origin: "chat",
        recordedByPersonId: recorder.id,
        recordedAt: new Date(),
        answer: "proceed",
        answeredAt: new Date(),
      })
      .returning();
    if (onJob === undefined) throw new Error("agreement insert returned no row");
    await switchThreadTopic(t.db, {
      threadId: agreed.id,
      topic: { kind: "agreement", ref: onJob.id },
    });
    expect(await refusalOf(owner.id, agreed.id)).toBeUndefined();
    expect(await refusalOf(admin.id, agreed.id)).toBeUndefined();
    // The recorder is not the job's staff: the routing job decides, not the record.
    expect(await refusalOf(recorder.id, agreed.id)).toBe("not_thread_staff");
    expect(await refusalOf(member.id, agreed.id)).toBe("not_thread_staff");

    // A chat born on the agreed terms that never had a job topic.
    const other = await createPerson("Different Candidate");
    const [termsOnly] = await t.db
      .insert(agreements)
      .values({
        organizationId,
        personId: other.id,
        origin: "proposal",
        recordedByPersonId: recorder.id,
        recordedAt: new Date(),
        answer: "proceed",
        answeredAt: new Date(),
      })
      .returning();
    if (termsOnly === undefined) throw new Error("agreement insert returned no row");
    const jobless = await openThread(
      t.db,
      threadInput({
        subject: { kind: "agreement", ref: termsOnly.id },
        participants: [
          { personId: other.id, role: "candidate" },
          { personId: recorder.id, role: "employer" },
        ],
      }),
    );
    expect(await refusalOf(recorder.id, jobless.id)).toBeUndefined();
    expect(await refusalOf(admin.id, jobless.id)).toBeUndefined();
    expect(await refusalOf(owner.id, jobless.id)).toBe("not_thread_staff");
    expect(await refusalOf(member.id, jobless.id)).toBe("not_thread_staff");
    expect((await rowsOf(jobless.id)).map((row) => row.senderPersonId)).toEqual([
      recorder.id,
      admin.id,
    ]);
  });

  it("AC11: a non-participant owner's message notifies the candidate alone — the seated participant gets no message_received", async () => {
    const thread = await openThread(t.db, threadInput());
    const owner = await seedStaff("Second Assignee", "member");
    await staffJob({ owners: [employer.id, owner.id], interviewers: [] });
    const posted = await postMessage(t.db, messageInput(thread.id, owner.id), "employer");
    expect(posted.notificationsPublished).toBe(true);
    const deliveries = await t.db
      .select({ recipientToken: notificationDeliveries.recipientToken })
      .from(notificationDeliveries)
      .where(eq(notificationDeliveries.dedupeKey, `message:${posted.message.id}`));
    expect(deliveries.map((row) => row.recipientToken)).toEqual([candidate.subjectToken]);
  });
});

describe("reply-draft enqueueing on counterpart messages", () => {
  /** Pending `agent:conversation_reply_draft` rows of one chat, with their run time. */
  async function pendingDraftRows(
    threadId: string,
  ): Promise<Array<{ payload: unknown; key: string; run_at: Date; priority: number }>> {
    const result = await t.db.execute(
      sql`SELECT j.payload, j.key, j.run_at, j.priority
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${CONVERSATION_REPLY_DRAFT_TASK} AND j.payload->>'threadId' = ${threadId}`,
    );
    return result.rows as Array<{ payload: unknown; key: string; run_at: Date; priority: number }>;
  }
  const delayMs = CONVERSATION_REPLY_DRAFT_DELAY_SECONDS * 1_000;
  const consent = async () =>
    await grantReplyAssistConsent(t.db, {
      personId: candidate.id,
      noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
    });
  /** Pending `agent:person_cycle` rows of one person. */
  async function pendingCycleCount(personId: string): Promise<number> {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS n
          FROM graphile_worker._private_jobs j
          JOIN graphile_worker._private_tasks tasks ON tasks.id = j.task_id
          WHERE tasks.identifier = ${PERSON_CYCLE_TASK} AND j.payload->>'personId' = ${personId}`,
    );
    return (result.rows[0] as { n: number }).n;
  }

  it("a message to a candidate who never consented to reply assistance enqueues no draft row, and is stored and wakes their cycle as ever", async () => {
    const thread = await openThread(t.db, threadInput());
    const posted = await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(await pendingDraftRows(thread.id)).toHaveLength(0);
    expect(posted.notificationsPublished).toBe(true);
    expect(await t.db.select().from(messages)).toHaveLength(1);
    expect(await pendingCycleCount(candidate.id)).toBe(1);
  });

  it("a message after the candidate stopped reply assistance enqueues no draft row, and one after they consent again does", async () => {
    const thread = await openThread(t.db, threadInput());
    await consent();
    await withdrawReplyAssistConsent(t.db, { personId: candidate.id });
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(await pendingDraftRows(thread.id)).toHaveLength(0);
    await consent();
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(await pendingDraftRows(thread.id)).toHaveLength(1);
  });

  it("another person's consent enqueues no draft row for a candidate who never consented", async () => {
    const thread = await openThread(t.db, threadInput());
    await grantReplyAssistConsent(t.db, {
      personId: employer.id,
      noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
    });
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(await pendingDraftRows(thread.id)).toHaveLength(0);
  });

  it("a consent to an earlier notice enqueues no draft row", async () => {
    const thread = await openThread(t.db, threadInput());
    await t.db.insert(replyAssistConsents).values({ personId: candidate.id, noticeVersion: "0" });
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    expect(await pendingDraftRows(thread.id)).toHaveLength(0);
  });

  it("an employer-sent message enqueues ONE per-chat keyed ids-only row for the consenting candidate, a wait later, in the reaction band", async () => {
    const thread = await openThread(t.db, threadInput());
    await consent();
    const before = Date.now();
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    const after = Date.now();
    const rows = await pendingDraftRows(thread.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      payload: { threadId: thread.id, personId: candidate.id },
      key: conversationReplyDraftJobKey(thread.id, candidate.id),
      priority: -10,
    });
    const runAt = new Date(rows[0]?.run_at ?? 0).getTime();
    expect(runAt).toBeGreaterThanOrEqual(before + delayMs);
    expect(runAt).toBeLessThanOrEqual(after + delayMs);
  });

  it("a second employer message folds into the same row and pushes its run time back", async () => {
    const thread = await openThread(t.db, threadInput());
    await consent();
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    const [first] = await pendingDraftRows(thread.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await postMessage(t.db, messageInput(thread.id, employer.id), "employer");
    const rows = await pendingDraftRows(thread.id);
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0]?.run_at ?? 0).getTime()).toBeGreaterThan(
      new Date(first?.run_at ?? 0).getTime(),
    );
  });

  it("a candidate-sent message enqueues nothing, and a refused send enqueues nothing", async () => {
    const thread = await openThread(t.db, threadInput());
    await consent();
    await postMessage(t.db, messageInput(thread.id, candidate.id), "candidate");
    expect(await pendingDraftRows(thread.id)).toHaveLength(0);
    const outsider = await createPerson("Outsider");
    await expect(
      postMessage(t.db, messageInput(thread.id, outsider.id), "employer"),
    ).rejects.toBeInstanceOf(MessagingRefusedError);
    expect(await pendingDraftRows(thread.id)).toHaveLength(0);
  });
});
