import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answerAgreement, recordAgreement } from "./agreements";
import { getCandidacyForPerson, listCandidaciesForPerson } from "./candidacies";
import { getConversationForPerson, listConversationsForPerson } from "./conversation-inbox";
import { listPersonInterests } from "./interests";
import { getInterviewSlotParent, proposeConversationInterviewSlot } from "./interview-slots";
import { setJobAssigneeOnly } from "./job-posting";
import { saveJobPeople } from "./job-staff";
import { findOpenThreadForPair } from "./messaging";
import { CANDIDATE_VIEWER } from "./person-record-visibility";
import { organizations, orgMemberships, type Person, persons } from "./schema";
import { futureSlotStart } from "./testing/dates";
import {
  createTestDb,
  first,
  reachMutualForTest,
  seedJob,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * A job only its assignees see narrows what the staff read, never what the
 * person reads (ADR-0149): every chat, selection record, slot and pair of
 * theirs on such a job is there for them.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;
let organizationId: string;
let assignee: Person;
let openJobId: string;
let restrictedJobId: string;

/** One pair's records: the chat, and the selection record and slot where the pair has them. */
interface Pair {
  person: Person;
  threadId: string;
  candidacyId?: string;
  slotId?: string;
}
/** Every record on the job only its assignees see. */
let restricted: Required<Pair>;
/** Every record on the job the whole staff sees. */
let open: Required<Pair>;
/** A chat that turned from the restricted job to the open one. */
let turnedOpen: Pair;
/** A chat that turned from the open job to the restricted one. */
let turnedRestricted: Pair;
/** Terms agreed in the restricted job's chat, and the selection record on them. */
let agreed: Required<Pair>;

const context = () => ({ organizationId });

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: resume as CandidateProfile })
      .returning(),
  );
}

async function seedPair(name: string, jobIds: readonly string[]): Promise<Pair> {
  const person = await seedPerson(name);
  for (const jobId of jobIds) {
    await reachMutualForTest(t.db, {
      personId: person.id,
      jobId,
      employerToken: assignee.subjectToken,
    });
  }
  const room = await findOpenThreadForPair(t.db, { organizationId, personId: person.id });
  if (room === undefined) throw new Error("the mutual did not open the pair's chat");
  return { person, threadId: room.id };
}

async function seedSlot(
  pair: Pair,
  topic: Parameters<typeof proposeConversationInterviewSlot>[2]["topic"],
): Promise<Required<Pair>> {
  const slot = await proposeConversationInterviewSlot(t.db, context(), {
    topic,
    personId: pair.person.id,
    startsAt: futureSlotStart(20),
  });
  if (slot.candidacyId === null) throw new Error("the proposed slot hangs off no record");
  return { ...pair, candidacyId: slot.candidacyId, slotId: slot.id };
}

beforeAll(async () => {
  t = await createTestDb();
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Reader Ltd." }).returning(),
  ).id;
  assignee = await seedPerson("Ichiro Assignee");
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: assignee.id, role: "member" });
  openJobId = await seedJob(t.db, organizationId, { title: "Open", publishedAt: new Date() });
  restrictedJobId = await seedJob(t.db, organizationId, {
    title: "Restricted",
    publishedAt: new Date(),
  });
  for (const jobId of [openJobId, restrictedJobId]) {
    await saveJobPeople(t.db, context(), {
      jobId,
      actorPersonId: null,
      people: { owners: [assignee.id], interviewers: [] },
    });
  }
  await setJobAssigneeOnly(t.db, context(), {
    jobId: restrictedJobId,
    actorPersonId: assignee.id,
    assigneeOnly: true,
  });

  restricted = await seedSlot(await seedPair("Hana Restricted", [restrictedJobId]), {
    kind: "job",
    jobId: restrictedJobId,
  });
  open = await seedSlot(await seedPair("Hana Public", [openJobId]), {
    kind: "job",
    jobId: openJobId,
  });
  turnedOpen = await seedPair("Hana Moved", [restrictedJobId, openJobId]);
  turnedRestricted = await seedPair("Hana Reversed", [openJobId, restrictedJobId]);

  const agreedPair = await seedPair("Hana Agreement", [restrictedJobId]);
  const { agreementId } = await recordAgreement(t.db, context(), {
    actorPersonId: assignee.id,
    threadId: agreedPair.threadId,
  });
  await answerAgreement(t.db, {
    personToken: agreedPair.person.subjectToken,
    agreementId,
    answer: "proceed",
  });
  agreed = await seedSlot(agreedPair, { kind: "agreement", agreementId });
});
afterAll(async () => {
  await t.drop();
});

async function chatsOf(pair: Pair) {
  return {
    listed: (await listConversationsForPerson(t.db, pair.person.id)).map((entry) => entry.threadId),
    detail:
      (
        await getConversationForPerson(t.db, {
          personId: pair.person.id,
          threadId: pair.threadId,
        })
      )?.threadId ?? null,
  };
}

async function recordsOf(pair: Required<Pair>) {
  return {
    listed: (await listCandidaciesForPerson(t.db, CANDIDATE_VIEWER, pair.person.id)).map(
      (entry) => entry.candidacyId,
    ),
    detail:
      (
        await getCandidacyForPerson(t.db, {
          personId: pair.person.id,
          candidacyId: pair.candidacyId,
        })
      )?.candidacyId ?? null,
    slotParent:
      (await getInterviewSlotParent(t.db, CANDIDATE_VIEWER, pair.slotId))?.candidacyId ?? null,
  };
}

const wholeChat = (pair: Pair) => ({ listed: [pair.threadId], detail: pair.threadId });
const wholeRecord = (pair: Required<Pair>) => ({
  listed: [pair.candidacyId],
  detail: pair.candidacyId,
  slotParent: pair.candidacyId,
});

describe("the person", () => {
  it("reads every chat, record, slot and pair of theirs, the restricted job's included", async () => {
    for (const pair of [restricted, turnedOpen, turnedRestricted, agreed, open]) {
      expect(await chatsOf(pair), pair.person.name).toEqual(wholeChat(pair));
    }
    for (const pair of [restricted, agreed, open]) {
      expect(await recordsOf(pair), pair.person.name).toEqual(wholeRecord(pair));
    }
    expect(
      (await listPersonInterests(t.db, restricted.person.id)).map((entry) => entry.jobId),
    ).toEqual([restrictedJobId]);
  });
});
