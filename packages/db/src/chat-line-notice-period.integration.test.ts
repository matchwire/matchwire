import {
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type NotificationChannel,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
} from "@matchwire/schema";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerAgreement, publishAgreementNotifications, recordAgreement } from "./agreements";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import {
  findOpenThreadForPair,
  postMessage,
  publishMessageNotifications,
  switchThreadTopic,
} from "./messaging";
import { inAppChannel, resolveNotificationJobId } from "./notifications";
import { removeOrgMember } from "./org";
import { publishProposalRequestNotifications, requestProposal } from "./proposal-requests";
import {
  agreements,
  messages,
  notificationDeliveries,
  organizations,
  orgMemberships,
  type Person,
  persons,
  proposalRequests,
  threadTopics,
} from "./schema";
import {
  createTestDb,
  first,
  reachMutualForTest,
  seedJob,
  type TestDb,
  truncateAll,
} from "./testing/harness";
import { saveThreadWorkstate } from "./thread-workstates";
import type { AnyDb } from "./transaction";

/**
 * The notification of a line of a chat — a message, an answer to agreed
 * terms, a request for another job — is addressed, and names its job, by the
 * period the line was written in (ADR-0149, ADR-0187), not by the chat's
 * topic when the notification is issued. So a turn of the chat after the
 * line was committed changes nothing about the line's notification: issued
 * at once, issued behind the turn, or issued again later, it reaches the
 * same people and carries the same job, and every channel judges the event
 * by the job its row carries.
 *
 * Every order below is set by the test: a line is committed before the chat
 * turns, and the turn is committed before the notification is read. The
 * stamps are compared inside the database, where they are whole.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
const context = () => ({ organizationId });

/** Staff by the jobs they own: every job, the two open ones, the kept one. */
let ownerOfAll: Person;
let ownerOfOpen: Person;
let ownerOfKept: Person;
let openJobId: string;
let otherOpenJobId: string;
/** A job only its assignees see. */
let keptJobId: string;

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

/** What one event told a channel, as the channel read it. */
interface Heard {
  key: string | undefined;
  job: string | null;
}

/**
 * A channel that judges an event the way a job's endpoint channel does: it
 * reads the event's job through the one resolver and rides only an event
 * that has one. `first` runs once, ahead of the first read — the seat for a
 * turn of the chat between the row's job being decided and a channel's read.
 */
function jobChannel(first?: () => Promise<void>): { channel: NotificationChannel; heard: Heard[] } {
  const heard: Heard[] = [];
  let pending = first;
  return {
    heard,
    channel: {
      name: "webhook",
      async participates(event, db) {
        const before = pending;
        pending = undefined;
        await before?.();
        const jobId = await resolveNotificationJobId(db as AnyDb, event);
        heard.push({ key: event.dedupeKey, job: jobId === null ? null : nameOf(jobId) });
        return jobId !== null;
      },
      async deliver() {},
    },
  };
}

/** A channel that takes no event: a writer runs to its commit and delivers nothing. */
const silent: NotificationChannel = {
  name: "webhook",
  async participates() {
    return false;
  },
  async deliver() {},
};

const nameOf = (jobId: string) => nameOfJob.get(jobId) ?? jobId;

/** One line of a chat, once written: the key its notification carries and its stamp, as SQL. */
interface Line {
  key: string;
  stamp: SQL;
  reissue: (channels: readonly NotificationChannel[]) => Promise<unknown>;
}

/** A fresh pair's chat, on the open job. */
async function openChat(): Promise<{ candidate: Person; threadId: string }> {
  const candidate = await seedPerson("Candidate");
  await reachMutualForTest(t.db, {
    personId: candidate.id,
    jobId: openJobId,
    employerToken: ownerOfAll.subjectToken,
  });
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: candidate.id });
  if (room === undefined) throw new Error("the pair holds no chat");
  return { candidate, threadId: room.id };
}

// A second pool plays the second party: a turn made while a writer's
// transaction is open belongs to somebody else's connection.
const turn = async (threadId: string, jobId: string) => {
  const turned = await switchThreadTopic(t.other, { threadId, topic: { kind: "job", ref: jobId } });
  expect(turned.switched).toBe(true);
};

async function say(
  threadId: string,
  sender: Person,
  side: "candidate" | "employer",
  channels: readonly NotificationChannel[],
): Promise<Line> {
  const posted = await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId,
      senderPersonId: sender.id,
      body: "Best regards!",
    },
    side,
    channels,
  );
  expect(posted.notificationsPublished).toBe(true);
  return {
    key: `message:${posted.message.id}`,
    stamp: sql`(SELECT ${messages.createdAt} FROM ${messages} WHERE ${messages.id} = ${posted.message.id})`,
    reissue: (lineChannels) => publishMessageNotifications(t.db, posted.message.id, lineChannels),
  };
}

async function ask(
  threadId: string,
  candidate: Person,
  channels: readonly NotificationChannel[],
): Promise<Line> {
  const asked = await requestProposal(t.db, { personId: candidate.id, threadId }, channels);
  expect(asked.notificationsPublished).toBe(true);
  return {
    key: `proposal_request:${asked.requestId}`,
    stamp: sql`(
      SELECT ${proposalRequests.createdAt} FROM ${proposalRequests}
      WHERE ${proposalRequests.id} = ${asked.requestId}
    )`,
    reissue: (lineChannels) =>
      publishProposalRequestNotifications(t.db, asked.requestId, lineChannels),
  };
}

async function record(threadId: string, recorder: Person): Promise<string> {
  const { agreementId } = await recordAgreement(
    t.db,
    context(),
    { actorPersonId: recorder.id, threadId },
    [silent],
  );
  return agreementId;
}

async function answer(
  threadId: string,
  candidate: Person,
  agreementId: string,
  channels: readonly NotificationChannel[],
): Promise<Line> {
  const answered = await answerAgreement(
    t.db,
    { personToken: candidate.subjectToken, agreementId, answer: "proceed" },
    channels,
  );
  expect(answered.topicSwitched).toBe(true);
  return {
    key: `agreement:${agreementId}:answered`,
    // An answer is placed by the history row that turned the chat to its record.
    stamp: sql`(
      SELECT ${threadTopics.openedAt} FROM ${threadTopics}
      WHERE ${threadTopics.threadId} = ${threadId}
        AND ${threadTopics.kind} = 'agreement'
        AND ${threadTopics.ref} = ${agreementId}
    )`,
    reissue: (lineChannels) =>
      publishAgreementNotifications(t.db, context(), agreementId, lineChannels),
  };
}

/** The table only the notification's read of its recipients touches, per kind of line. */
type HeldTable = "thread_workstates" | "org_memberships";

/** How many lines of all kinds the database holds for the chat, as another connection sees them. */
async function committedLines(threadId: string): Promise<number> {
  const result = await t.other.execute<{ lines: number }>(sql`
    SELECT (
      (SELECT count(*) FROM ${messages} WHERE ${messages.threadId} = ${threadId})
      + (SELECT count(*) FROM ${proposalRequests} WHERE ${proposalRequests.threadId} = ${threadId})
      + (SELECT count(*) FROM ${agreements}
          WHERE ${agreements.threadId} = ${threadId} AND ${agreements.answer} IS NOT NULL)
    )::int AS lines`);
  return result.rows[0]?.lines ?? 0;
}

/**
 * Run the production writer whole, with `between` placed after its line is
 * committed and before its notification reads who it is for. The seat is a
 * lock on a table the writer's own transaction never touches and the
 * notification's recipient read does: the writer commits, its notification
 * waits on the lock, `between` runs, the lock is released. Nothing is timed —
 * the wait that is watched for is the notification's own, and a writer that
 * settles without ever waiting fails the test.
 */
async function writeWithNoticeHeld<T>(
  table: HeldTable,
  threadId: string,
  write: () => Promise<T>,
  between: () => Promise<void>,
): Promise<T> {
  const linesBefore = await committedLines(threadId);
  const holder = await t.pool.connect();
  let open = false;
  try {
    await holder.query("BEGIN");
    open = true;
    await holder.query(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`);
    let settled = false;
    const writing = write().finally(() => {
      settled = true;
    });
    writing.catch(() => {});
    for (;;) {
      const { rows } = await holder.query<{ waiting: number }>(
        `SELECT count(*)::int AS waiting FROM pg_locks
          WHERE NOT granted AND locktype = 'relation' AND relation = $1::regclass
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`,
        [table],
      );
      if ((rows[0]?.waiting ?? 0) > 0) break;
      if (settled) throw new Error(`the writer settled without its notification reading ${table}`);
    }
    // The wait is the notification's: the line is already everybody's to read.
    expect(await committedLines(threadId)).toBe(linesBefore + 1);
    await between();
    await holder.query("COMMIT");
    open = false;
    return await writing;
  } finally {
    if (open) await holder.query("ROLLBACK");
    holder.release();
  }
}

/** True ⇔ the line's stamp is before the chat's last turn — the line is of an earlier period. */
async function writtenBeforeLastTurn(threadId: string, line: Line): Promise<boolean> {
  const result = await t.db.execute<{ before: boolean }>(sql`
    SELECT ${line.stamp} < (
      SELECT max(${threadTopics.openedAt}) FROM ${threadTopics}
      WHERE ${threadTopics.threadId} = ${threadId}
    ) AS before`);
  return result.rows[0]?.before === true;
}

/** The delivery rows of one line's notification: who, on which channel, with which job. */
async function noticesOf(line: Line) {
  const rows = await t.db
    .select({
      recipientToken: notificationDeliveries.recipientToken,
      channel: notificationDeliveries.channel,
      jobId: notificationDeliveries.jobId,
    })
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.organizationId, organizationId),
        eq(notificationDeliveries.dedupeKey, line.key),
      ),
    );
  return rows
    .map((row) => ({
      to: nameOfToken.get(row.recipientToken) ?? row.recipientToken,
      channel: row.channel,
      job: row.jobId === null ? null : nameOf(row.jobId),
    }))
    .sort((a, b) => `${a.to}/${a.channel}`.localeCompare(`${b.to}/${b.channel}`));
}

/** What a line's notification must be, whatever the chat turned to afterwards. */
interface Expected {
  to: readonly string[];
  job: string | null;
}

const rowsFor = (expected: Expected) =>
  expected.to
    .flatMap((to) => [
      { to, channel: "in_app", job: expected.job },
      ...(expected.job === null ? [] : [{ to, channel: "webhook", job: expected.job }]),
    ])
    .sort((a, b) => `${a.to}/${a.channel}`.localeCompare(`${b.to}/${b.channel}`));

/** A chat brought to the period the line is written in, and the line's writer. */
interface Scene {
  threadId: string;
  /** The production writer of the line, whole. */
  write: (channels: readonly NotificationChannel[]) => Promise<Line>;
}

interface Case {
  name: string;
  arrange: () => Promise<Scene>;
  /** The job the chat turns to after the line. */
  turnsTo: () => string;
  expected: () => Expected;
  /** The table that seats a turn inside the production writer; null when the kind has none. */
  held: HeldTable | null;
}

/** The chat on the kept job, as the scenes that write there start. */
async function chatOnKeptJob() {
  const chat = await openChat();
  await turn(chat.threadId, keptJobId);
  return chat;
}

/** A staff member who records terms in the kept job's chat and then leaves the organization. */
async function seedDepartingRecorder(): Promise<Person> {
  const recorder = await seedMember("Recording Leaver");
  await saveJobPeople(t.db, context(), {
    jobId: keptJobId,
    actorPersonId: ownerOfAll.id,
    people: { owners: [ownerOfAll.id, ownerOfKept.id], interviewers: [recorder.id] },
  });
  return recorder;
}

const ALL = "All Jobs Recruiter";
const OPEN = "Public Jobs Recruiter";
const KEPT = "Restricted Jobs Recruiter";
const CANDIDATE = "Candidate";

const CASES: readonly Case[] = [
  {
    name: "a candidate's message written while the chat was on a job only its assignees see",
    arrange: async () => {
      const { candidate, threadId } = await chatOnKeptJob();
      return { threadId, write: (channels) => say(threadId, candidate, "candidate", channels) };
    },
    turnsTo: () => otherOpenJobId,
    expected: () => ({ to: [ALL, KEPT], job: "kept" }),
    held: "thread_workstates",
  },
  {
    name: "a candidate's message written while the chat was on a job everyone sees",
    arrange: async () => {
      const { candidate, threadId } = await openChat();
      return { threadId, write: (channels) => say(threadId, candidate, "candidate", channels) };
    },
    turnsTo: () => keptJobId,
    expected: () => ({ to: [ALL, OPEN], job: "open" }),
    held: "thread_workstates",
  },
  {
    name: "a candidate's message in a chat whose assignee cannot see the job of the message's period",
    arrange: async () => {
      const { candidate, threadId } = await openChat();
      await saveThreadWorkstate(
        t.db,
        context(),
        { threadId, patch: { assigneePersonId: ownerOfOpen.id } },
        { personId: ownerOfAll.id },
      );
      await turn(threadId, keptJobId);
      return { threadId, write: (channels) => say(threadId, candidate, "candidate", channels) };
    },
    turnsTo: () => otherOpenJobId,
    expected: () => ({ to: [], job: "kept" }),
    held: "thread_workstates",
  },
  {
    name: "a staff member's message written while the chat was on a job only its assignees see",
    arrange: async () => {
      const { threadId } = await chatOnKeptJob();
      return { threadId, write: (channels) => say(threadId, ownerOfAll, "employer", channels) };
    },
    turnsTo: () => otherOpenJobId,
    expected: () => ({ to: [CANDIDATE], job: "kept" }),
    held: null,
  },
  {
    name: "a staff member's message written while the chat was on a job everyone sees",
    arrange: async () => {
      const { threadId } = await openChat();
      return { threadId, write: (channels) => say(threadId, ownerOfAll, "employer", channels) };
    },
    turnsTo: () => keptJobId,
    expected: () => ({ to: [CANDIDATE], job: "open" }),
    held: null,
  },
  {
    name: "a request for another job written while the chat was on a job everyone sees",
    arrange: async () => {
      const { candidate, threadId } = await openChat();
      return { threadId, write: (channels) => ask(threadId, candidate, channels) };
    },
    turnsTo: () => keptJobId,
    expected: () => ({ to: [ALL, OPEN], job: "open" }),
    held: "thread_workstates",
  },
  {
    name: "an answer to terms recorded in the chat of a job everyone sees",
    arrange: async () => {
      const { candidate, threadId } = await openChat();
      const agreementId = await record(threadId, ownerOfAll);
      return { threadId, write: (channels) => answer(threadId, candidate, agreementId, channels) };
    },
    turnsTo: () => keptJobId,
    expected: () => ({ to: [ALL], job: null }),
    held: "org_memberships",
  },
  {
    name: "a request for another job written while the chat was on a job only its assignees see",
    arrange: async () => {
      const { candidate, threadId } = await chatOnKeptJob();
      return { threadId, write: (channels) => ask(threadId, candidate, channels) };
    },
    turnsTo: () => otherOpenJobId,
    expected: () => ({ to: [ALL, KEPT], job: "kept" }),
    held: "thread_workstates",
  },
  {
    name: "an answer to terms recorded in the chat of a job only its assignees see",
    arrange: async () => {
      const { candidate, threadId } = await chatOnKeptJob();
      const agreementId = await record(threadId, ownerOfAll);
      return { threadId, write: (channels) => answer(threadId, candidate, agreementId, channels) };
    },
    turnsTo: () => otherOpenJobId,
    // The answer is a line of the agreed-terms period: it names no job.
    expected: () => ({ to: [ALL], job: null }),
    held: "org_memberships",
  },
  {
    name: "an answer to terms whose recorder has left the organization",
    arrange: async () => {
      const { candidate, threadId } = await chatOnKeptJob();
      const recorder = await seedDepartingRecorder();
      const agreementId = await record(threadId, recorder);
      await removeOrgMember(t.db, context(), { personId: recorder.id });
      return { threadId, write: (channels) => answer(threadId, candidate, agreementId, channels) };
    },
    turnsTo: () => otherOpenJobId,
    // Past the recorder, the owners of the job the terms were agreed on.
    expected: () => ({ to: [ALL, KEPT], job: null }),
    held: "org_memberships",
  },
  {
    name: "a candidate's message written while the chat was on agreed terms",
    arrange: async () => {
      const { candidate, threadId } = await chatOnKeptJob();
      const agreementId = await record(threadId, ownerOfAll);
      await answer(threadId, candidate, agreementId, [silent]);
      return { threadId, write: (channels) => say(threadId, candidate, "candidate", channels) };
    },
    turnsTo: () => otherOpenJobId,
    expected: () => ({ to: [ALL, KEPT], job: null }),
    held: "thread_workstates",
  },
];

beforeAll(async () => {
  t = await createTestDb();
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Duration Ltd." }).returning(),
  ).id;
  ownerOfAll = await seedMember(ALL);
  ownerOfOpen = await seedMember(OPEN);
  ownerOfKept = await seedMember(KEPT);
  await seedMember("Administrator", "admin");
  openJobId = await seedJob(t.db, organizationId, { title: "Open Role", publishedAt: new Date() });
  otherOpenJobId = await seedJob(t.db, organizationId, {
    title: "Other Open Role",
    publishedAt: new Date(),
  });
  keptJobId = await seedJob(t.db, organizationId, { title: "Kept Role", publishedAt: new Date() });
  nameOfJob.set(openJobId, "open");
  nameOfJob.set(otherOpenJobId, "other open");
  nameOfJob.set(keptJobId, "kept");
  for (const jobId of [openJobId, otherOpenJobId]) {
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

describe.each(CASES)("the notification of $name", (scene) => {
  /** Every channel heard the job the rows carry, once per recipient. */
  const expectHeard = (heard: readonly Heard[], line: Line, expected: Expected) => {
    expect(heard.filter((entry) => entry.key === line.key)).toEqual(
      expected.to.map(() => ({ key: line.key, job: expected.job })),
    );
  };

  it("is addressed and names its job by the line's period when it is issued after the chat has turned to another job", async () => {
    const { threadId, write } = await scene.arrange();
    const line = await write([silent]);
    expect(await noticesOf(line)).toEqual([]);
    await turn(threadId, scene.turnsTo());
    expect(await writtenBeforeLastTurn(threadId, line)).toBe(true);
    const { channel, heard } = jobChannel();
    await line.reissue([inAppChannel, channel]);
    expect(await noticesOf(line)).toEqual(rowsFor(scene.expected()));
    expectHeard(heard, line, scene.expected());
    // Issued again, it widens to nobody and writes nothing more.
    await line.reissue([inAppChannel, channel]);
    expect(await noticesOf(line)).toEqual(rowsFor(scene.expected()));
  });

  it.skipIf(scene.held === null)(
    "is addressed and names its job by the line's period when the chat turns between the writer's commit and its notification",
    async () => {
      const { threadId, write } = await scene.arrange();
      const { channel, heard } = jobChannel();
      const line = await writeWithNoticeHeld(
        scene.held as HeldTable,
        threadId,
        () => write([inAppChannel, channel]),
        () => turn(threadId, scene.turnsTo()),
      );
      expect(await writtenBeforeLastTurn(threadId, line)).toBe(true);
      expect(await noticesOf(line)).toEqual(rowsFor(scene.expected()));
      expectHeard(heard, line, scene.expected());
    },
  );

  it("gives a channel the job its row carries when the chat turns between the two reads", async () => {
    const { threadId, write } = await scene.arrange();
    const { channel, heard } = jobChannel(() => turn(threadId, scene.turnsTo()));
    const line = await write([inAppChannel, channel]);
    // A notification nobody receives asks no channel, so nothing turned the chat.
    const asked = scene.expected().to.length > 0;
    expect(await writtenBeforeLastTurn(threadId, line)).toBe(asked);
    expect(await noticesOf(line)).toEqual(rowsFor(scene.expected()));
    expectHeard(heard, line, scene.expected());
  });
});
