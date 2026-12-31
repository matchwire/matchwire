import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
} from "@matchwire/schema";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import { readEmployerThreadRecord, staffInboxViewer } from "./employer-inbox";
import {
  answerProposal,
  listPairProposalsSince,
  proposeJobs,
  proposeJobsInTx,
  recordInterest,
} from "./interests";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { CANDIDATE_OR_ENGINE_VIEWER } from "./job-visibility";
import {
  findOpenThreadForPair,
  postMessage,
  postMessageCore,
  publishMessageNotifications,
  switchThreadTopic,
  switchThreadTopicCore,
} from "./messaging";
import { inAppChannel, listNotificationDeliveriesPage } from "./notifications";
import { requestProposal } from "./proposal-requests";
import {
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
} from "./schema";
import {
  createTestDb,
  first,
  reachMutualForTest,
  seedJob,
  type TestDb,
  truncateAll,
} from "./testing/harness";

// The rows of one chat and the turns of its topic carry instants in the order
// they were written (ADR-0149): each writer takes the pair's lock, reads the
// database's clock once after it, and stamps everything it writes with that —
// or, when it turns the chat again, moves that instant on first.
// Order here is fixed by the test — a writer is started only once the one it
// must follow holds the lock — and instants are compared in the database.

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  work: [{ name: "Acme", position: "Developer" }],
  desiredLocations: ["JP-13"],
  mobility: "open_to_move",
  openToWork: true,
};

let t: TestDb;
let organizationId: string;
const context = () => ({ organizationId });
let ownerOfAll: Person;
let ownerOfOpen: Person;
let ownerOfKept: Person;
let admin: Person;
/** Two jobs every member reads, and one only its people read. */
let openJobId: string;
let otherOpenJobId: string;
let keptJobId: string;
/** A job everybody reads that no candidate here has chosen. */
let waitingJobId: string;
const nameOfToken = new Map<string, string>();
const nameOfJob = new Map<string, string>();

async function seedPerson(name: string): Promise<Person> {
  const person = first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
  nameOfToken.set(person.subjectToken, name);
  return person;
}

async function seedMember(name: string, role: OrgMemberRole = "member"): Promise<Person> {
  const person = await seedPerson(name);
  await t.db.insert(orgMemberships).values({ organizationId, personId: person.id, role });
  return person;
}

/** A pair's chat, opened on the job everybody reads. */
async function openChat(): Promise<{ candidate: Person; threadId: string }> {
  const candidate = await seedPerson("candidate");
  await reachMutualForTest(t.db, {
    personId: candidate.id,
    jobId: openJobId,
    employerToken: ownerOfAll.subjectToken,
  });
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
  if (room === undefined) throw new Error("the pair has no chat");
  return { candidate, threadId: room.id };
}

const readers = () =>
  [
    ["ownerOfAll", ownerOfAll.id],
    ["ownerOfOpen", ownerOfOpen.id],
    ["ownerOfKept", ownerOfKept.id],
    ["admin", admin.id],
  ] as const;

interface Page {
  messages: string[];
  answer: string | null;
  requestLines: number;
}

/** Each staff reader's page of the chat, as far as its lines go; `null` where the chat is no page of theirs. */
async function pagesOf(threadId: string): Promise<Record<string, Page | null>> {
  const pages: Record<string, Page | null> = {};
  for (const [name, personId] of readers()) {
    const record = await readEmployerThreadRecord(
      t.db,
      context(),
      staffInboxViewer(personId),
      threadId,
    );
    const thread = record?.thread as
      | {
          messages?: { id: string }[];
          agreement: { answer: string | null } | null;
          proposalRequests: unknown[];
        }
      | undefined;
    pages[name] =
      thread === undefined
        ? null
        : {
            messages: (thread.messages ?? []).map((message) => message.id),
            answer: thread.agreement?.answer ?? null,
            requestLines: thread.proposalRequests.length,
          };
  }
  return pages;
}

/** Who of the readers gets the notification of that key back from the delivery log. */
async function logReaders(key: string): Promise<string[]> {
  const names: string[] = [];
  for (const [name, personId] of readers()) {
    const page = await listNotificationDeliveriesPage(t.db, {
      limit: 100,
      organizationId,
      reader: { personId },
    });
    if (page.entries.some((entry) => (entry as { dedupeKey?: string }).dedupeKey === key)) {
      names.push(name);
    }
  }
  return names;
}

/** The notification of that key: whom it reached and the job it names. */
async function noticesOf(key: string): Promise<{ to: string; job: string | null }[]> {
  const rows = await t.db
    .select({
      recipientToken: notificationDeliveries.recipientToken,
      jobId: notificationDeliveries.jobId,
    })
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.organizationId, organizationId),
        eq(notificationDeliveries.dedupeKey, key),
      ),
    );
  return rows
    .map((row) => ({
      to: nameOfToken.get(row.recipientToken) ?? "?",
      job: row.jobId === null ? null : (nameOfJob.get(row.jobId) ?? row.jobId),
    }))
    .sort((a, b) => a.to.localeCompare(b.to));
}

/** The chat's topics in the history's own order, and the copy the chat row keeps of the current one. */
async function topicsOf(threadId: string): Promise<{ history: string[]; current: string }> {
  const result = await t.db.execute(sql`
    SELECT tt.kind, tt.ref::text AS ref,
      (SELECT subject_kind || ':' || subject_ref::text FROM threads WHERE id = ${threadId}) AS current
    FROM thread_topics tt WHERE tt.thread_id = ${threadId} ORDER BY tt.opened_at, tt.id`);
  const rows = result.rows as { kind: string; ref: string; current: string }[];
  const name = (kind: string, ref: string) =>
    kind === "job" ? (nameOfJob.get(ref) ?? ref) : "agreement";
  const current = rows[0]?.current ?? "";
  return {
    history: rows.map((row) => name(row.kind, row.ref)),
    current: name(current.startsWith("job:") ? "job" : "agreement", current.slice(4)),
  };
}

/** One comparison, made by the database at the columns' own precision. */
async function holds(comparison: SQL): Promise<boolean> {
  const result = await t.db.execute(sql`SELECT (${comparison}) AS v`);
  return (result.rows[0] as { v: boolean }).v;
}

const turnAt = (threadId: string, topic: { kind: "job" | "agreement"; ref: string }) =>
  sql`(SELECT opened_at FROM thread_topics WHERE thread_id = ${threadId} AND kind = ${topic.kind} AND ref = ${topic.ref})`;

async function untilLockWaiters(count: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const result = await t.db.execute(
      sql`SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND wait_event = 'advisory'`,
    );
    if (Number(result.rows[0]?.n ?? 0) >= count) return;
    if (Date.now() > deadline) throw new Error("the writer never waited on the pair's lock");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function gate(): { open: () => void; opened: Promise<void> } {
  let open: () => void = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/**
 * Run `late` in a transaction that BEGAN before `early` wrote, and that
 * reaches the pair's lock while `early` still holds it: `late` waits, `early`
 * commits, `late` writes. The shape where the transaction's start time and
 * the order of writing disagree.
 */
async function writeBehind<Late>(
  early: (tx: Parameters<Parameters<TestDb["db"]["transaction"]>[0]>[0]) => Promise<void>,
  late: (tx: Parameters<Parameters<TestDb["db"]["transaction"]>[0]>[0]) => Promise<Late>,
): Promise<Late> {
  const begun = gate();
  const mayWrite = gate();
  const earlyWrote = gate();
  const mayCommit = gate();
  const lateRun = t.db.transaction(async (tx) => {
    await tx.execute(sql`SELECT now()`);
    begun.open();
    await mayWrite.opened;
    return await late(tx);
  });
  await Promise.race([begun.opened, lateRun]);
  const earlyRun = t.other.transaction(async (tx) => {
    await early(tx);
    earlyWrote.open();
    await mayCommit.opened;
  });
  try {
    await Promise.race([earlyWrote.opened, earlyRun]);
    mayWrite.open();
    await untilLockWaiters(1);
  } finally {
    mayWrite.open();
    mayCommit.open();
    await Promise.allSettled([earlyRun, lateRun]);
  }
  await earlyRun;
  return await lateRun;
}

beforeAll(async () => {
  t = await createTestDb();
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Instants" }).returning(),
  ).id;
  ownerOfAll = await seedMember("ownerOfAll");
  ownerOfOpen = await seedMember("ownerOfOpen");
  ownerOfKept = await seedMember("ownerOfKept");
  admin = await seedMember("admin", "admin");
  openJobId = await seedJob(t.db, organizationId, { title: "Open", publishedAt: new Date() });
  otherOpenJobId = await seedJob(t.db, organizationId, { title: "Other", publishedAt: new Date() });
  keptJobId = await seedJob(t.db, organizationId, { title: "Kept", publishedAt: new Date() });
  waitingJobId = await seedJob(t.db, organizationId, { title: "Waiting", publishedAt: new Date() });
  nameOfJob.set(openJobId, "open");
  nameOfJob.set(otherOpenJobId, "otherOpen");
  nameOfJob.set(keptJobId, "kept");
  for (const jobId of [openJobId, otherOpenJobId, waitingJobId]) {
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [ownerOfAll.id, ownerOfOpen.id], interviewers: [] },
    });
  }
  await saveJobPeople(t.db, context(), {
    jobId: keptJobId,
    actorPersonId: null,
    people: { owners: [ownerOfAll.id, ownerOfKept.id], interviewers: [] },
  });
  await setJobAssigneeOnly(t.db, context(), {
    jobId: keptJobId,
    assigneeOnly: true,
    actorPersonId: ownerOfAll.id,
  });
});

afterAll(async () => {
  await t?.drop();
});

const reply = (threadId: string, senderPersonId: string) => ({
  schemaVersion: POST_MESSAGE_INPUT_VERSION,
  threadId,
  senderPersonId,
  body: "hello",
});

it("a reply that waited for a turn to a job only its people read is a line of the topic it turned to", async () => {
  const { candidate, threadId } = await openChat();
  const message = await writeBehind(
    async (tx) => {
      await switchThreadTopicCore(tx, { threadId, topic: { kind: "job", ref: keptJobId } });
    },
    async (tx) => await postMessageCore(tx, reply(threadId, candidate.id), "candidate"),
  );
  await publishMessageNotifications(t.db, message.id, [inAppChannel]);

  expect(
    await holds(
      sql`(SELECT created_at FROM messages WHERE id = ${message.id}) > ${turnAt(threadId, { kind: "job", ref: keptJobId })}`,
    ),
  ).toBe(true);
  const key = `message:${message.id}`;
  // The notification, the pages and the delivery log name one topic: the
  // one the chat had turned to when the reply was written.
  expect(await noticesOf(key)).toEqual([
    { to: "ownerOfAll", job: nameOfJob.get(keptJobId) },
    { to: "ownerOfKept", job: nameOfJob.get(keptJobId) },
  ]);
  const pages = await pagesOf(threadId);
  const lists = Object.entries(pages)
    .filter(([, page]) => page?.messages.includes(message.id))
    .map(([name]) => name);
  expect(lists).toEqual(["ownerOfAll", "ownerOfKept"]);
  expect(await logReaders(key)).toEqual(lists);
});

it("a turn that waited for a reply leaves the reply a line of the topic before it", async () => {
  const { candidate, threadId } = await openChat();
  const wrote = gate();
  const mayCommit = gate();
  const replying = t.db.transaction(async (tx) => {
    const message = await postMessageCore(tx, reply(threadId, candidate.id), "candidate");
    wrote.open();
    await mayCommit.opened;
    return message;
  });
  await Promise.race([wrote.opened, replying]);
  const turning = switchThreadTopic(t.other, { threadId, topic: { kind: "job", ref: keptJobId } });
  try {
    await untilLockWaiters(1);
  } finally {
    mayCommit.open();
    await Promise.allSettled([replying, turning]);
  }
  const message = await replying;
  expect(await turning).toEqual({ switched: true });
  await publishMessageNotifications(t.db, message.id, [inAppChannel]);

  expect(
    await holds(
      sql`(SELECT created_at FROM messages WHERE id = ${message.id}) < ${turnAt(threadId, { kind: "job", ref: keptJobId })}`,
    ),
  ).toBe(true);
  const key = `message:${message.id}`;
  expect(await noticesOf(key)).toEqual([
    { to: "ownerOfAll", job: "open" },
    { to: "ownerOfOpen", job: "open" },
  ]);
  const pages = await pagesOf(threadId);
  for (const [name] of readers()) {
    expect(pages[name]?.messages, name).toContain(message.id);
  }
  expect(await logReaders(key)).toEqual(readers().map(([name]) => name));
});

it("an answer to terms proposed alone is stamped by the chat, whatever instant its caller passes", async () => {
  const { candidate, threadId } = await openChat();
  const proposed = await proposeJobs(
    t.db,
    context(),
    {
      actorToken: ownerOfAll.subjectToken,
      personToken: candidate.subjectToken,
      viewer: { side: "staff", personId: ownerOfAll.id },
      jobIds: [],
      terms: true,
    },
    [inAppChannel],
  );
  const agreementId = proposed.terms?.agreementId;
  if (agreementId === undefined) throw new Error("no terms row");
  await switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: keptJobId } });
  // A caller whose clock runs behind the database's: earlier than the turn above.
  const passed = new Date(Date.now() - 60_000);
  await answerProposal(
    t.db,
    {
      organizationId,
      personToken: candidate.subjectToken,
      agreementId,
      answer: "interested",
      occurredAt: passed,
    },
    [inAppChannel],
  );

  const ownTurn = turnAt(threadId, { kind: "agreement", ref: agreementId });
  expect(
    await holds(sql`(SELECT answered_at FROM agreements WHERE id = ${agreementId}) = ${ownTurn}`),
  ).toBe(true);
  expect(await holds(sql`${ownTurn} > ${turnAt(threadId, { kind: "job", ref: keptJobId })}`)).toBe(
    true,
  );
  const outcome = await t.db.execute(
    sql`SELECT occurred_at FROM match_outcomes WHERE agreement_id = ${agreementId}`,
  );
  expect(new Date((outcome.rows[0] as { occurred_at: string }).occurred_at)).toEqual(passed);
  // The answer belongs to the period of its own turn, which follows the job
  // only its people read: a reader of that period reads the answer, on the
  // page and in the delivery log, and nobody else does.
  const pages = await pagesOf(threadId);
  expect(
    Object.fromEntries(Object.entries(pages).map(([name, page]) => [name, page?.answer])),
  ).toEqual({ ownerOfAll: "proceed", ownerOfOpen: null, ownerOfKept: "proceed", admin: null });
  expect(await logReaders(`agreement:${agreementId}:answered`)).toEqual([
    "ownerOfAll",
    "ownerOfKept",
  ]);
});

it("an answer in the chat that waited for a turn turns the chat after it", async () => {
  const { candidate, threadId } = await openChat();
  const { agreementId } = await recordAgreement(
    t.db,
    context(),
    { actorPersonId: ownerOfAll.id, threadId },
    [inAppChannel],
  );
  await writeBehind(
    async (tx) => {
      await switchThreadTopicCore(tx, { threadId, topic: { kind: "job", ref: keptJobId } });
    },
    async (tx) =>
      await answerAgreement(
        tx,
        { personToken: candidate.subjectToken, agreementId, answer: "proceed" },
        [inAppChannel],
      ),
  );

  // The history's last row is the topic the chat row says it is on.
  expect(await topicsOf(threadId)).toEqual({
    history: ["open", "kept", "agreement"],
    current: "agreement",
  });
  const ownTurn = turnAt(threadId, { kind: "agreement", ref: agreementId });
  expect(
    await holds(sql`(SELECT answered_at FROM agreements WHERE id = ${agreementId}) = ${ownTurn}`),
  ).toBe(true);
});

it("a request that waited for a turn is a line of the topic it turned to", async () => {
  const { candidate, threadId } = await openChat();
  const asked = await writeBehind(
    async (tx) => {
      await switchThreadTopicCore(tx, { threadId, topic: { kind: "job", ref: keptJobId } });
    },
    async (tx) => await requestProposal(tx, { personId: candidate.id, threadId }, [inAppChannel]),
  );

  expect(
    await holds(
      sql`(SELECT created_at FROM proposal_requests WHERE id = ${asked.requestId}) > ${turnAt(threadId, { kind: "job", ref: keptJobId })}`,
    ),
  ).toBe(true);
  const key = `proposal_request:${asked.requestId}`;
  expect(await noticesOf(key)).toEqual([
    { to: "ownerOfAll", job: "kept" },
    { to: "ownerOfKept", job: "kept" },
  ]);
  const pages = await pagesOf(threadId);
  const lists = Object.entries(pages)
    .filter(([, page]) => (page?.requestLines ?? 0) > 0)
    .map(([name]) => name);
  expect(lists).toEqual(["ownerOfAll", "ownerOfKept"]);
  expect(await logReaders(key)).toEqual(lists);
});

it("the rows a turn's own transaction writes carry the turn's instant", async () => {
  const { candidate, threadId } = await openChat();
  // The person's own interest with a note, then the company's proposal of
  // that job: the proposal completes the pair, turns the chat to the job and
  // places the note as the person's first line, in one transaction.
  await recordInterest(t.db, context(), {
    actorToken: candidate.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidate.subjectToken,
    jobId: keptJobId,
    note: "a note",
  });
  const proposed = await proposeJobs(
    t.db,
    context(),
    {
      actorToken: ownerOfAll.subjectToken,
      personToken: candidate.subjectToken,
      viewer: { side: "staff", personId: ownerOfAll.id },
      jobIds: [keptJobId],
    },
    [inAppChannel],
  );
  const interestId = proposed.jobs[0]?.interestId;
  if (interestId === undefined) throw new Error("no proposal row");
  const turn = turnAt(threadId, { kind: "job", ref: keptJobId });
  expect(
    await holds(sql`(SELECT created_at FROM interests WHERE id = ${interestId}) = ${turn}`),
  ).toBe(true);
  expect(
    await holds(
      sql`(SELECT created_at FROM messages WHERE thread_id = ${threadId} AND body = 'a note') = ${turn}`,
    ),
  ).toBe(true);
  // Both are rows of the topic the chat turned to: its readers list them.
  const pages = await pagesOf(threadId);
  expect(
    Object.entries(pages)
      .filter(([, page]) => (page?.messages.length ?? 0) > 0)
      .map(([name]) => name),
  ).toEqual(["ownerOfAll", "ownerOfKept"]);

  // An answer in the chat: the answer and its turn are one instant.
  const { agreementId } = await recordAgreement(
    t.db,
    context(),
    { actorPersonId: ownerOfAll.id, threadId },
    [inAppChannel],
  );
  await answerAgreement(
    t.db,
    { personToken: candidate.subjectToken, agreementId, answer: "proceed" },
    [inAppChannel],
  );
  expect(
    await holds(
      sql`(SELECT answered_at FROM agreements WHERE id = ${agreementId}) = ${turnAt(threadId, { kind: "agreement", ref: agreementId })}`,
    ),
  ).toBe(true);
});

it("the rows of the transaction that opened a chat carry the chat's birth and are no later proposal", async () => {
  const candidate = await seedPerson("candidate");
  await recordInterest(t.db, context(), {
    actorToken: candidate.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: candidate.subjectToken,
    jobId: openJobId,
    note: "a first line",
  });
  const proposed = await proposeJobs(
    t.db,
    context(),
    {
      actorToken: ownerOfAll.subjectToken,
      personToken: candidate.subjectToken,
      viewer: { side: "staff", personId: ownerOfAll.id },
      jobIds: [openJobId],
      terms: true,
    },
    [inAppChannel],
  );
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
  const interestId = proposed.jobs[0]?.interestId;
  const agreementId = proposed.terms?.agreementId;
  if (room === undefined || interestId === undefined || agreementId === undefined) {
    throw new Error("the proposal opened no chat");
  }
  const born = sql`(SELECT created_at FROM threads WHERE id = ${room.id})`;
  for (const stamp of [
    turnAt(room.id, { kind: "job", ref: openJobId }),
    sql`(SELECT created_at FROM interests WHERE id = ${interestId})`,
    sql`(SELECT created_at FROM agreements WHERE id = ${agreementId})`,
    sql`(SELECT created_at FROM messages WHERE thread_id = ${room.id})`,
  ]) {
    expect(await holds(sql`${stamp} = ${born}`)).toBe(true);
  }
  expect(
    await listPairProposalsSince(t.db, context(), CANDIDATE_OR_ENGINE_VIEWER, {
      personToken: candidate.subjectToken,
      threadId: room.id,
    }),
  ).toEqual([]);
});

it("a company's reply and a proposal to the same person queue on the pair's lock, whichever holds it, and both finish", async () => {
  // Both writers take the pair's lock before the person's queue row: the one
  // that comes second waits on that lock, not on a row the first holds.
  for (const holder of ["reply", "proposal"] as const) {
    const { candidate, threadId } = await openChat();
    const companyReply = (db: Parameters<typeof postMessage>[0]) =>
      postMessage(db, reply(threadId, ownerOfAll.id), "employer", [inAppChannel]);
    const proposal = {
      actorToken: ownerOfAll.subjectToken,
      personToken: candidate.subjectToken,
      viewer: { side: "staff" as const, personId: ownerOfAll.id },
      jobIds: [otherOpenJobId],
    };
    const wrote = gate();
    const mayCommit = gate();
    const holding = t.db.transaction(async (tx) => {
      await (holder === "reply"
        ? companyReply(tx)
        : proposeJobsInTx(tx, context(), proposal, [inAppChannel]));
      wrote.open();
      await mayCommit.opened;
    });
    await Promise.race([wrote.opened, holding]);
    const waiting =
      holder === "reply"
        ? proposeJobs(t.other, context(), proposal, [inAppChannel])
        : companyReply(t.other);
    try {
      await untilLockWaiters(1);
    } finally {
      mayCommit.open();
    }
    expect(await Promise.allSettled([holding, waiting]), holder).toEqual([
      expect.objectContaining({ status: "fulfilled" }),
      expect.objectContaining({ status: "fulfilled" }),
    ]);
  }
});

/** The person says interested to each job, with a note that names it. */
async function chooseJobs(candidate: Person, jobIds: readonly string[]): Promise<void> {
  for (const jobId of jobIds) {
    await recordInterest(t.db, context(), {
      actorToken: candidate.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: candidate.subjectToken,
      jobId,
      note: nameOfJob.get(jobId),
    });
  }
}

const propose = (candidate: Person, jobIds: string[], occurredAt?: Date) =>
  proposeJobs(
    t.db,
    context(),
    {
      actorToken: ownerOfAll.subjectToken,
      personToken: candidate.subjectToken,
      viewer: { side: "staff", personId: ownerOfAll.id },
      jobIds,
      terms: true,
      occurredAt,
    },
    [inAppChannel],
  );

it("turns written by one transaction each carry their own instant, in the order it wrote them in", async () => {
  // A proposal of two jobs the person already chose completes both pairs in
  // one transaction: with no chat it opens one on the first and turns it to
  // the second; with a chat it turns it twice. A job that completes nothing
  // keeps the instant it finds, before the first turn or after the last, and
  // so do the terms.
  for (const chat of ["none", "open"] as const) {
    const candidate =
      chat === "open" ? (await openChat()).candidate : await seedPerson("candidate");
    await chooseJobs(candidate, [otherOpenJobId, keptJobId]);
    const waitingFirst = chat === "open";
    const proposed = await propose(
      candidate,
      waitingFirst
        ? [waitingJobId, otherOpenJobId, keptJobId]
        : [otherOpenJobId, keptJobId, waitingJobId],
    );
    expect(proposed.jobs.filter((job) => job.state === "mutual")).toHaveLength(2);
    const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
    if (room === undefined) throw new Error("the pair has no chat");
    expect(await topicsOf(room.id), chat).toEqual({
      history: [...(chat === "open" ? ["open"] : []), "otherOpen", "kept"],
      current: "kept",
    });
    const firstTurn = turnAt(room.id, { kind: "job", ref: otherOpenJobId });
    const lastTurn = turnAt(room.id, { kind: "job", ref: keptJobId });
    expect(await holds(sql`${firstTurn} < ${lastTurn}`), chat).toBe(true);
    const rowOf = (jobId: string) =>
      sql`(SELECT created_at FROM interests WHERE id = ${proposed.jobs.find((job) => job.jobId === jobId)?.interestId ?? null})`;
    for (const stamp of [rowOf(otherOpenJobId), ...(waitingFirst ? [rowOf(waitingJobId)] : [])]) {
      expect(await holds(sql`${stamp} = ${firstTurn}`), chat).toBe(true);
    }
    for (const stamp of [
      rowOf(keptJobId),
      ...(waitingFirst ? [] : [rowOf(waitingJobId)]),
      sql`(SELECT created_at FROM agreements WHERE id = ${proposed.terms?.agreementId ?? null})`,
    ]) {
      expect(await holds(sql`${stamp} = ${lastTurn}`), chat).toBe(true);
    }
    if (chat === "none") {
      expect(
        await holds(sql`(SELECT created_at FROM threads WHERE id = ${room.id}) = ${firstTurn}`),
      ).toBe(true);
    }
  }
});

/** What each staff reader's page of the chat holds of the company's proposals and of the person's notes. */
async function proposalPagesOf(threadId: string) {
  const pages: Record<string, { notes: string[]; proposed: string[]; record: boolean }> = {};
  for (const [name, personId] of readers()) {
    const record = await readEmployerThreadRecord(
      t.db,
      context(),
      staffInboxViewer(personId),
      threadId,
    );
    const thread = record?.thread as {
      messages: { body: string }[];
      agreement: { id: string } | null;
      proposals: { jobs: { jobId: string }[]; terms: unknown }[];
    };
    pages[name] = {
      notes: thread.messages.map((message) => message.body),
      proposed: thread.proposals.flatMap((bundle) => [
        ...bundle.jobs.map((job) => nameOfJob.get(job.jobId) ?? job.jobId).sort(),
        ...(bundle.terms === null ? [] : ["terms"]),
      ]),
      record: thread.agreement !== null,
    };
  }
  return pages;
}

/** One page per reader: `kept` for the people of the job only they read, `rest` for the others. */
const eachPage = <Page>(kept: Page, rest: Page) => ({
  ownerOfAll: kept,
  ownerOfOpen: rest,
  ownerOfKept: kept,
  admin: rest,
});

for (const written of ["a job everybody reads", "a job only its people read"] as const) {
  it(`terms proposed, and proposed again, while the chat was on ${written} are a row of that topic, whatever instant their caller passes`, async () => {
    const onKept = written === "a job only its people read";
    const onTopic = onKept ? keptJobId : otherOpenJobId;
    const offTopic = onKept ? otherOpenJobId : keptJobId;
    const turn = (threadId: string, jobId: string) =>
      switchThreadTopic(t.db, { threadId, topic: { kind: "job", ref: jobId } });
    const pages = onKept
      ? eachPage(
          { notes: [], proposed: ["terms"], record: true },
          { notes: [], proposed: [], record: false },
        )
      : eachPage(
          { notes: [], proposed: ["terms"], record: true },
          { notes: [], proposed: ["terms"], record: true },
        );
    // A caller whose clock runs ahead of the database's: later than every turn below.
    const ahead = (seconds: number) => new Date(Date.now() + seconds * 1000);

    const proposed = await openChat();
    await turn(proposed.threadId, onTopic);
    await propose(proposed.candidate, [], ahead(60));
    await turn(proposed.threadId, offTopic);
    expect(await proposalPagesOf(proposed.threadId)).toEqual(pages);

    // The recorder is gone, so the next proposal of terms re-uses the row:
    // it is a row of the topic that proposal was made on.
    const again = await openChat();
    await turn(again.threadId, offTopic);
    const first = await propose(again.candidate, [], ahead(60));
    await t.db.execute(
      sql`UPDATE agreements SET recorded_by_person_id = NULL WHERE id = ${first.terms?.agreementId}`,
    );
    await turn(again.threadId, onTopic);
    const second = await propose(again.candidate, [], ahead(120));
    expect(second.terms?.agreementId).toBe(first.terms?.agreementId);
    await turn(again.threadId, offTopic);
    expect(await proposalPagesOf(again.threadId)).toEqual(pages);
  });
}

for (const order of ["kept job last", "kept job first"] as const) {
  it(`a proposal that turns the chat twice, the ${order}, leaves each job's note and row on that job's topic; one that opened the chat is no later proposal`, async () => {
    const keptLast = order === "kept job last";
    const jobIds = keptLast ? [otherOpenJobId, keptJobId] : [keptJobId, otherOpenJobId];
    const notes = jobIds.map((jobId) => nameOfJob.get(jobId) ?? jobId);
    for (const chat of ["open", "none"] as const) {
      const candidate =
        chat === "open" ? (await openChat()).candidate : await seedPerson("candidate");
      await chooseJobs(candidate, jobIds);
      await propose(candidate, jobIds);
      const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
      if (room === undefined) throw new Error("the pair has no chat");
      // The terms are written last, on the later job's topic.
      const later = (rows: string[]) => (chat === "open" ? rows : []);
      expect(await proposalPagesOf(room.id), chat).toEqual(
        eachPage(
          { notes, proposed: later(["kept", "otherOpen", "terms"]), record: true },
          {
            notes: ["otherOpen"],
            proposed: later(keptLast ? ["otherOpen"] : ["otherOpen", "terms"]),
            record: !keptLast,
          },
        ),
      );
      const own = await listPairProposalsSince(t.db, context(), CANDIDATE_OR_ENGINE_VIEWER, {
        personToken: candidate.subjectToken,
        threadId: room.id,
      });
      expect(
        own.map((bundle) => bundle.jobs.length),
        chat,
      ).toEqual(chat === "open" ? [2] : []);
    }
  });
}
