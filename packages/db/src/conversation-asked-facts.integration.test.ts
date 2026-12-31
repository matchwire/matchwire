import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addCandidateRefusal } from "./candidate-refusals";
import {
  getConversationCompanyNamesForPerson,
  listStandingConversationAskedFacts,
  recordConversationAskedFacts,
} from "./conversation-asked-facts";
import { readConversationReplyMaterial } from "./conversation-reply-drafts";
import { deletePerson } from "./delete-person";
import { answerProposal, proposeJobs, recordInterest } from "./interests";
import { openThread, postMessage } from "./messaging";
import {
  conversationAskedFacts,
  jobStaffAssignments,
  jobs,
  organizations,
  orgMemberships,
  type Person,
  persons,
  threads,
} from "./schema";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "./testing/harness";

/**
 * Real-database coverage of the asked-fact seam: the one writer's guards and
 * its additive fold, the three deaths of a row (its owner, the message it
 * names, its chat), the read-time standing rule, and the unreplied half of the
 * reply material a detection reads.
 */

const resume = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Test Person" },
  mobility: "open_to_move" as const,
  openToWork: true,
};

let t: TestDb;
let organizationId: string;
let candidate: Person;
let employer: Person;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Sample Ltd." }).returning(),
  ).id;
  candidate = await seedPerson("Candidate");
  employer = await seedPerson("Employer");
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "member" });
});

async function seedPerson(name: string): Promise<Person> {
  return first(await t.db.insert(persons).values({ name, resume }).returning());
}

async function seedJob(title = "Founding Engineer"): Promise<string> {
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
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
  await t.db
    .insert(jobStaffAssignments)
    .values({ organizationId, jobId, personId: employer.id, role: "owner" });
  return jobId;
}

async function seedChat(
  input: { candidateId?: string } = {},
): Promise<{ threadId: string; jobId: string }> {
  const jobId = await seedJob();
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: input.candidateId ?? candidate.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  return { threadId: thread.id, jobId };
}

/** Keep message timestamps ordered deterministically. */
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function say(
  threadId: string,
  side: "candidate" | "employer",
  body: string,
): Promise<{ id: string; createdAt: Date }> {
  await tick();
  const posted = await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId,
      senderPersonId: side === "candidate" ? candidate.id : employer.id,
      body,
    },
    side,
  );
  return { id: posted.message.id, createdAt: posted.message.createdAt };
}

const recordedAt = new Date("2026-01-01T00:00:00Z");

const rowCount = async (): Promise<number> =>
  (await t.db.select({ id: conversationAskedFacts.id }).from(conversationAskedFacts)).length;

const standing = () => listStandingConversationAskedFacts(t.db, { personId: candidate.id });

/** A chat where the company asked for the desired salary, recorded. */
async function askedChat(): Promise<{
  threadId: string;
  jobId: string;
  message: { id: string; createdAt: Date };
}> {
  const chat = await seedChat();
  const message = await say(
    chat.threadId,
    "employer",
    "Could you share your desired salary if comfortable?",
  );
  await recordConversationAskedFacts(t.db, {
    threadId: chat.threadId,
    personId: candidate.id,
    asked: [{ messageId: message.id, sectionId: "desiredSalary" }],
    recordedAt,
  });
  return { ...chat, message };
}

describe("recordConversationAskedFacts — the one writer (AC1)", () => {
  it("adds one row per (person, message, section), and a second write of the same pair adds nothing", async () => {
    const { threadId } = await seedChat();
    const message = await say(
      threadId,
      "employer",
      "What salary do you want and what languages do you speak?",
    );
    const asked = [
      { messageId: message.id, sectionId: "desiredSalary" as const },
      { messageId: message.id, sectionId: "languages" as const },
    ];
    expect(
      await recordConversationAskedFacts(t.db, {
        threadId,
        personId: candidate.id,
        asked,
        recordedAt,
      }),
    ).toBe(2);
    expect(
      await recordConversationAskedFacts(t.db, {
        threadId,
        personId: candidate.id,
        asked: [...asked, { messageId: message.id, sectionId: "desiredSalary" }],
        recordedAt: new Date("2026-02-02T00:00:00Z"),
      }),
    ).toBe(0);
    const rows = await t.db.select().from(conversationAskedFacts);
    expect(rows.map((row) => row.sectionId).sort()).toEqual(["desiredSalary", "languages"]);
    for (const row of rows) {
      expect(row).toMatchObject({
        threadId,
        personId: candidate.id,
        messageId: message.id,
        recordedAt,
      });
    }
  });

  it("is additive — a later write with fewer pairs drops nothing", async () => {
    const { threadId } = await seedChat();
    const first = await say(threadId, "employer", "What is your desired salary?");
    const second = await say(threadId, "employer", "Do you have any certifications?");
    await recordConversationAskedFacts(t.db, {
      threadId,
      personId: candidate.id,
      asked: [{ messageId: first.id, sectionId: "desiredSalary" }],
      recordedAt,
    });
    expect(
      await recordConversationAskedFacts(t.db, {
        threadId,
        personId: candidate.id,
        asked: [{ messageId: second.id, sectionId: "certificates" }],
        recordedAt,
      }),
    ).toBe(1);
    expect(await rowCount()).toBe(2);
  });

  it("writes nothing when the person is not the chat's candidate", async () => {
    const { threadId } = await seedChat();
    const message = await say(threadId, "employer", "What is your desired salary?");
    const stranger = await seedPerson("Stranger");
    for (const personId of [stranger.id, employer.id, crypto.randomUUID(), "nope"]) {
      expect(
        await recordConversationAskedFacts(t.db, {
          threadId,
          personId,
          asked: [{ messageId: message.id, sectionId: "desiredSalary" }],
          recordedAt,
        }),
      ).toBe(0);
    }
    expect(await rowCount()).toBe(0);
  });

  it("writes nothing for the person's own message, another chat's, an unknown one or a garbage id — and still writes the good pair beside them", async () => {
    const { threadId } = await seedChat();
    const good = await say(threadId, "employer", "What is your desired salary?");
    const own = await say(threadId, "candidate", "Personal reply");
    const other = await seedChat({ candidateId: (await seedPerson("Other")).id });
    const foreign = await say(other.threadId, "employer", "Another chat");
    expect(
      await recordConversationAskedFacts(t.db, {
        threadId,
        personId: candidate.id,
        asked: [own.id, foreign.id, crypto.randomUUID(), "nope", good.id].map((messageId) => ({
          messageId,
          sectionId: "desiredSalary" as const,
        })),
        recordedAt,
      }),
    ).toBe(1);
    const rows = await t.db.select().from(conversationAskedFacts);
    expect(rows.map((row) => row.messageId)).toEqual([good.id]);
  });

  it("writes nothing for a section outside the vocabulary, and the table refuses one written around the writer", async () => {
    const { threadId } = await seedChat();
    const message = await say(threadId, "employer", "Do you have a portfolio?");
    expect(
      await recordConversationAskedFacts(t.db, {
        threadId,
        personId: candidate.id,
        // biome-ignore lint/suspicious/noExplicitAny: a value the type forbids, as a model could return it
        asked: [{ messageId: message.id, sectionId: "projects" as any }],
        recordedAt,
      }),
    ).toBe(0);
    expect(await rowCount()).toBe(0);
    await expect(
      t.db.execute(
        sql`INSERT INTO conversation_asked_facts (thread_id, person_id, message_id, section_id, recorded_at) VALUES (${threadId}, ${candidate.id}, ${message.id}, 'projects', now())`,
      ),
    ).rejects.toThrow();
  });
});

describe("an asked fact dies with its owner, the message it names, and its chat (AC1)", () => {
  it("the owner's erasure removes the row", async () => {
    await askedChat();
    expect(await rowCount()).toBe(1);
    await deletePerson(t.db, candidate.id);
    expect(await rowCount()).toBe(0);
  });

  it("the company sender's erasure removes the message and, with it, the row read from it", async () => {
    await askedChat();
    await deletePerson(t.db, employer.id);
    expect(await rowCount()).toBe(0);
  });

  it("deleting the chat removes the row", async () => {
    const { threadId } = await askedChat();
    await t.db.execute(sql`DELETE FROM threads WHERE id = ${threadId}`);
    expect(await rowCount()).toBe(0);
  });
});

describe("listStandingConversationAskedFacts — an ask stands until the person's side replies (AC2)", () => {
  it("returns the ask with its chat, message, section and the message's own send time", async () => {
    const { threadId, message } = await askedChat();
    expect(await standing()).toEqual([
      {
        threadId,
        messageId: message.id,
        sectionId: "desiredSalary",
        askedAt: message.createdAt,
      },
    ]);
  });

  it("still stands after the company writes again", async () => {
    const { threadId, message } = await askedChat();
    await say(threadId, "employer", "Reply when convenient.");
    await say(threadId, "employer", "I will also send interview options for next week.");
    expect((await standing()).map((fact) => fact.messageId)).toEqual([message.id]);
  });

  it("stops standing after the person's reply, with no delete — and an ask sent after that reply stands on its own", async () => {
    const { threadId } = await askedChat();
    await say(threadId, "candidate", "I would like 6 million yen.");
    expect(await standing()).toEqual([]);
    expect(await rowCount()).toBe(1);

    const again = await say(threadId, "employer", "Please also share your language skills.");
    await recordConversationAskedFacts(t.db, {
      threadId,
      personId: candidate.id,
      asked: [{ messageId: again.id, sectionId: "languages" }],
      recordedAt,
    });
    expect((await standing()).map((fact) => [fact.messageId, fact.sectionId])).toEqual([
      [again.id, "languages"],
    ]);
  });

  it("a reply that came BEFORE the asking message does not settle it", async () => {
    const { threadId } = await seedChat();
    await say(threadId, "employer", "Nice to meet you.");
    await say(threadId, "candidate", "Best regards!");
    const message = await say(threadId, "employer", "What is your desired salary?");
    await recordConversationAskedFacts(t.db, {
      threadId,
      personId: candidate.id,
      asked: [{ messageId: message.id, sectionId: "desiredSalary" }],
      recordedAt,
    });
    expect((await standing()).map((fact) => fact.messageId)).toEqual([message.id]);
  });

  it("lists the newest asking message first", async () => {
    const one = await askedChat();
    const two = await askedChat();
    expect((await standing()).map((fact) => fact.threadId)).toEqual([two.threadId, one.threadId]);
  });

  it("does not stand on a closed room", async () => {
    const { threadId } = await askedChat();
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    expect(await standing()).toEqual([]);
  });

  it("does not stand once the person passed on the chat's current topic, and stands again once they are interested", async () => {
    const { jobId } = await askedChat();
    const verb = (kind: "not_interested" | "interested") =>
      recordInterest(
        t.db,
        { organizationId },
        {
          actorToken: candidate.subjectToken,
          direction: "person_to_job",
          kind,
          personToken: candidate.subjectToken,
          jobId,
        },
      );
    await verb("not_interested");
    expect(await standing()).toEqual([]);
    await tick();
    await verb("interested");
    expect(await standing()).toHaveLength(1);
  });

  it("does not stand for a company the person refuses, and stands for the others", async () => {
    await askedChat();
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "Another Ltd." }).returning(),
    ).id;
    await addCandidateRefusal(t.db, { personId: candidate.id, refusedOrgId: otherOrg });
    expect(await standing()).toHaveLength(1);
    await addCandidateRefusal(t.db, { personId: candidate.id, refusedOrgId: organizationId });
    expect(await standing()).toEqual([]);
  });

  it("stands on a chat about the agreed terms — no job, nothing to pass on", async () => {
    const job = await seedJob();
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: candidate.subjectToken, jobId: job },
    );
    const proposed = await proposeJobs(
      t.db,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken: candidate.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    const answered = await answerProposal(t.db, {
      personToken: candidate.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    const threadId = answered.threadId as string;
    const message = await say(threadId, "employer", "Where would you like to work?");
    await recordConversationAskedFacts(t.db, {
      threadId,
      personId: candidate.id,
      asked: [{ messageId: message.id, sectionId: "desiredLocations" }],
      recordedAt,
    });
    expect((await standing()).map((fact) => [fact.threadId, fact.sectionId])).toEqual([
      [threadId, "desiredLocations"],
    ]);
  });

  it("is empty for the company side, a stranger, an unknown person and a garbage id", async () => {
    await askedChat();
    const stranger = await seedPerson("Stranger");
    for (const personId of [employer.id, stranger.id, crypto.randomUUID(), "nope"]) {
      expect(await listStandingConversationAskedFacts(t.db, { personId })).toEqual([]);
    }
  });
});

describe("readConversationReplyMaterial — the unreplied company messages", () => {
  const unreplied = async (threadId: string) =>
    (
      await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId })
    )?.unreplied.map((message) => message.body);

  it("is every company message after the person's side's last message, oldest first, each with its id", async () => {
    const { threadId } = await seedChat();
    await say(threadId, "employer", "Answered message");
    await say(threadId, "candidate", "Personal response");
    const first = await say(threadId, "employer", "First unanswered message");
    const second = await say(threadId, "employer", "Second unanswered message");
    const material = await readConversationReplyMaterial(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(material?.unreplied).toEqual([
      { id: first.id, body: "First unanswered message", createdAt: first.createdAt },
      { id: second.id, body: "Second unanswered message", createdAt: second.createdAt },
    ]);
    // The draft arm's window is untouched by the unreplied half.
    expect(material?.window.map((message) => message.body)).toEqual([
      "Answered message",
      "Personal response",
      "First unanswered message",
      "Second unanswered message",
    ]);
  });

  it("is all of the window's company messages when the person's side never spoke, capped at the window's ten", async () => {
    const { threadId } = await seedChat();
    for (let index = 1; index <= 12; index += 1)
      await say(threadId, "employer", `Company ${index} message`);
    expect(await unreplied(threadId)).toEqual(
      Array.from({ length: 10 }, (_, index) => `Company ${index + 3} message`),
    );
  });

  it("is empty once the person's side has the last word, and on an empty chat", async () => {
    const { threadId } = await seedChat();
    expect(await unreplied(threadId)).toEqual([]);
    await say(threadId, "employer", "What is your desired salary?");
    await say(threadId, "candidate", "I would like 6 million yen.");
    expect(await unreplied(threadId)).toEqual([]);
  });

  it("cuts each body at the per-message cap", async () => {
    const { threadId } = await seedChat();
    await say(threadId, "employer", "€".repeat(2_500));
    const material = await readConversationReplyMaterial(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(material?.unreplied.map((message) => message.body.length)).toEqual([2_000]);
  });
});

describe("getConversationCompanyNamesForPerson — the name the asked-fact card shows", () => {
  it("names the company of each of the person's chats from the chat's own organization", async () => {
    const one = await seedChat();
    expect(
      await getConversationCompanyNamesForPerson(t.db, {
        personId: candidate.id,
        threadIds: [one.threadId, one.threadId],
      }),
    ).toEqual({ [one.threadId]: "Sample Ltd." });
  });

  it("leaves out a chat that is not the person's, an unknown chat and a garbage id — and answers nothing to the company side", async () => {
    const mine = await seedChat();
    const other = await seedChat({ candidateId: (await seedPerson("Other")).id });
    expect(
      await getConversationCompanyNamesForPerson(t.db, {
        personId: candidate.id,
        threadIds: [mine.threadId, other.threadId, crypto.randomUUID(), "nope"],
      }),
    ).toEqual({ [mine.threadId]: "Sample Ltd." });
    for (const personId of [employer.id, crypto.randomUUID(), "nope"]) {
      expect(
        await getConversationCompanyNamesForPerson(t.db, { personId, threadIds: [mine.threadId] }),
      ).toEqual({});
    }
    expect(
      await getConversationCompanyNamesForPerson(t.db, { personId: candidate.id, threadIds: [] }),
    ).toEqual({});
  });
});
