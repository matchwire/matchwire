import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  CONVERSATION_REPLY_MESSAGE_MAX_LENGTH,
  getConversationReplyDraft,
  readConversationReplyMaterial,
  setConversationReplyDraft,
} from "./conversation-reply-drafts";
import { deletePerson } from "./delete-person";
import { answerProposal, proposeJobs, recordInterest } from "./interests";
import { openThread, postMessage } from "./messaging";
import {
  conversationReplyDrafts,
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
  input: { candidateId?: string; jobId?: string } = {},
): Promise<{ threadId: string; jobId: string }> {
  const jobId = input.jobId ?? (await seedJob());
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

async function say(
  threadId: string,
  side: "candidate" | "employer",
  body: string,
  senderPersonId = side === "candidate" ? candidate.id : employer.id,
): Promise<string> {
  // Keep message timestamps ordered deterministically.
  await new Promise((resolve) => setTimeout(resolve, 5));
  const posted = await postMessage(
    t.db,
    { schemaVersion: POST_MESSAGE_INPUT_VERSION, threadId, senderPersonId, body },
    side,
  );
  return posted.message.id;
}

const draftFor = (threadId: string, messageId: string, body = "Thank you for reaching out.") => ({
  threadId,
  personId: candidate.id,
  messageId,
  body,
  generatedAt: new Date("2026-01-01T00:00:00Z"),
});

const rowCount = async (): Promise<number> =>
  (await t.db.select({ id: conversationReplyDrafts.id }).from(conversationReplyDrafts)).length;

describe("readConversationReplyMaterial — the material window (AC1)", () => {
  it("returns the company's latest ten messages and the person's replies after the oldest of them, oldest first, speaker-tagged", async () => {
    const { threadId } = await seedChat();
    await say(threadId, "candidate", "Personal note before the window");
    await say(threadId, "employer", "Company 1 message (outside window)");
    await say(threadId, "candidate", "Personal response before the window");
    for (let index = 2; index <= 6; index += 1)
      await say(threadId, "employer", `Company ${index} message`);
    await say(threadId, "candidate", "Personal response in the middle");
    for (let index = 7; index <= 11; index += 1)
      await say(threadId, "employer", `Company ${index} message`);

    const material = await readConversationReplyMaterial(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(material?.window.map((message) => [message.speaker, message.body])).toEqual([
      ["company", "Company 2 message"],
      ["company", "Company 3 message"],
      ["company", "Company 4 message"],
      ["company", "Company 5 message"],
      ["company", "Company 6 message"],
      ["person", "Personal response in the middle"],
      ["company", "Company 7 message"],
      ["company", "Company 8 message"],
      ["company", "Company 9 message"],
      ["company", "Company 10 message"],
      ["company", "Company 11 message"],
    ]);
    expect(material?.window.filter((message) => message.speaker === "company")).toHaveLength(10);
    for (const message of material?.window ?? []) expect(message.createdAt).toBeInstanceOf(Date);
  });

  it("cuts each body at the per-message cap", async () => {
    const { threadId } = await seedChat();
    await say(threadId, "employer", "€".repeat(CONVERSATION_REPLY_MESSAGE_MAX_LENGTH + 500));
    await say(threadId, "candidate", "b".repeat(CONVERSATION_REPLY_MESSAGE_MAX_LENGTH + 1));
    const material = await readConversationReplyMaterial(t.db, {
      personId: candidate.id,
      threadId,
    });
    expect(CONVERSATION_REPLY_MESSAGE_MAX_LENGTH).toBe(2_000);
    expect(material?.window.map((message) => message.body.length)).toEqual([2_000, 2_000]);
  });

  it("names the company, the topic and whose the newest message is; an empty chat has no window", async () => {
    const { threadId } = await seedChat({ jobId: await seedJob("SRE") });
    const empty = await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId });
    expect(empty).toMatchObject({
      companyName: "Sample Ltd.",
      topic: { kind: "job", jobTitle: "SRE" },
      closed: false,
      passed: false,
      latestMessage: null,
      draftStands: false,
      window: [],
    });
    const messageId = await say(threadId, "employer", "Nice to meet you.");
    const asked = await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId });
    expect(asked?.latestMessage).toEqual({ id: messageId, speaker: "company" });
    const replyId = await say(threadId, "candidate", "Best regards!");
    const replied = await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId });
    expect(replied?.latestMessage).toEqual({ id: replyId, speaker: "person" });
  });

  it("a chat about the agreed terms has an agreement topic and no job title", async () => {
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
    const material = await readConversationReplyMaterial(t.db, {
      personId: candidate.id,
      threadId: answered.threadId as string,
    });
    expect(material?.topic).toEqual({ kind: "agreement" });
  });

  it("reports a closed room, a passed topic and a standing draft", async () => {
    const { threadId, jobId } = await seedChat();
    const messageId = await say(threadId, "employer", "Are you available?");
    await setConversationReplyDraft(t.db, draftFor(threadId, messageId));
    expect(
      await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId }),
    ).toMatchObject({ draftStands: true, passed: false, closed: false });

    await recordInterest(
      t.db,
      { organizationId },
      {
        actorToken: candidate.subjectToken,
        direction: "person_to_job",
        kind: "not_interested",
        personToken: candidate.subjectToken,
        jobId,
      },
    );
    expect(
      await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId }),
    ).toMatchObject({ passed: true });

    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    expect(
      await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId }),
    ).toMatchObject({ closed: true, draftStands: false });
  });

  it("somebody else's chat, a chat that does not exist and a garbage id are one null", async () => {
    const { threadId } = await seedChat();
    const stranger = await seedPerson("Stranger");
    expect(
      await readConversationReplyMaterial(t.db, { personId: stranger.id, threadId }),
    ).toBeNull();
    expect(
      await readConversationReplyMaterial(t.db, { personId: employer.id, threadId }),
    ).toBeNull();
    expect(
      await readConversationReplyMaterial(t.db, {
        personId: candidate.id,
        threadId: crypto.randomUUID(),
      }),
    ).toBeNull();
    expect(
      await readConversationReplyMaterial(t.db, { personId: candidate.id, threadId: "nope" }),
    ).toBeNull();
  });
});

describe("setConversationReplyDraft — the one writer (AC2)", () => {
  it("upserts ONE row per (chat, person): a second write replaces message, body and clock", async () => {
    const { threadId } = await seedChat();
    const first = await say(threadId, "employer", "First message");
    expect(
      await setConversationReplyDraft(t.db, draftFor(threadId, first, "  First draft  ")),
    ).toBe(true);
    const second = await say(threadId, "employer", "Second message");
    const later = new Date("2026-02-02T00:00:00Z");
    expect(
      await setConversationReplyDraft(t.db, {
        ...draftFor(threadId, second, "Next draft"),
        generatedAt: later,
      }),
    ).toBe(true);
    const rows = await t.db.select().from(conversationReplyDrafts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      threadId,
      personId: candidate.id,
      messageId: second,
      body: "Next draft",
      generatedAt: later,
    });
  });

  it("stores the trimmed body", async () => {
    const { threadId } = await seedChat();
    const messageId = await say(threadId, "employer", "First message");
    await setConversationReplyDraft(t.db, draftFor(threadId, messageId, "  Outer spaces  "));
    expect(await getConversationReplyDraft(t.db, { personId: candidate.id, threadId })).toBe(
      "Outer spaces",
    );
  });

  it("writes nothing and answers false when the person is not the chat's candidate", async () => {
    const { threadId } = await seedChat();
    const messageId = await say(threadId, "employer", "First message");
    const stranger = await seedPerson("Stranger");
    expect(
      await setConversationReplyDraft(t.db, {
        ...draftFor(threadId, messageId),
        personId: stranger.id,
      }),
    ).toBe(false);
    // The employer participates, but not on the candidate side.
    expect(
      await setConversationReplyDraft(t.db, {
        ...draftFor(threadId, messageId),
        personId: employer.id,
      }),
    ).toBe(false);
    expect(await rowCount()).toBe(0);
  });

  it("writes nothing and answers false when the message is the person's own, another chat's, unknown or garbage", async () => {
    const { threadId } = await seedChat();
    await say(threadId, "employer", "First message");
    const own = await say(threadId, "candidate", "Personal reply");
    const other = await seedChat({ candidateId: (await seedPerson("Other")).id });
    const foreign = await say(other.threadId, "employer", "Another chat");
    for (const messageId of [own, foreign, crypto.randomUUID(), "nope"]) {
      expect(await setConversationReplyDraft(t.db, draftFor(threadId, messageId))).toBe(false);
    }
    expect(await rowCount()).toBe(0);
  });

  it("refuses an empty or over-long body before touching the database", async () => {
    const { threadId } = await seedChat();
    const messageId = await say(threadId, "employer", "First message");
    await expect(
      setConversationReplyDraft(t.db, draftFor(threadId, messageId, "   ")),
    ).rejects.toThrow(RangeError);
    await expect(
      setConversationReplyDraft(t.db, draftFor(threadId, messageId, "a".repeat(10_001))),
    ).rejects.toThrow(RangeError);
    expect(await rowCount()).toBe(0);
  });
});

describe("getConversationReplyDraft — a draft stands only while it answers the newest message (AC2)", () => {
  it("stands, then stops standing after the person's reply — with no delete", async () => {
    const { threadId } = await seedChat();
    const messageId = await say(threadId, "employer", "Are you available?");
    await setConversationReplyDraft(
      t.db,
      draftFor(threadId, messageId, "I am available next week."),
    );
    expect(await getConversationReplyDraft(t.db, { personId: candidate.id, threadId })).toBe(
      "I am available next week.",
    );
    await say(threadId, "candidate", "I am available next week.");
    expect(await getConversationReplyDraft(t.db, { personId: candidate.id, threadId })).toBeNull();
    expect(await rowCount()).toBe(1);
  });

  it("stops standing after the company's next message, and stands again once re-prepared for it", async () => {
    const { threadId } = await seedChat();
    const first = await say(threadId, "employer", "First message");
    await setConversationReplyDraft(t.db, draftFor(threadId, first, "Draft for the first message"));
    const second = await say(threadId, "employer", "Second message");
    expect(await getConversationReplyDraft(t.db, { personId: candidate.id, threadId })).toBeNull();
    await setConversationReplyDraft(
      t.db,
      draftFor(threadId, second, "Draft for the second message"),
    );
    expect(await getConversationReplyDraft(t.db, { personId: candidate.id, threadId })).toBe(
      "Draft for the second message",
    );
  });

  it("is null on a closed room", async () => {
    const { threadId } = await seedChat();
    const messageId = await say(threadId, "employer", "First message");
    await setConversationReplyDraft(t.db, draftFor(threadId, messageId));
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    expect(await getConversationReplyDraft(t.db, { personId: candidate.id, threadId })).toBeNull();
  });

  it("is the same null for the company side, a stranger, an unknown chat and garbage ids", async () => {
    const { threadId } = await seedChat();
    const messageId = await say(threadId, "employer", "First message");
    await setConversationReplyDraft(t.db, draftFor(threadId, messageId));
    const stranger = await seedPerson("Stranger");
    for (const input of [
      { personId: employer.id, threadId },
      { personId: stranger.id, threadId },
      { personId: candidate.id, threadId: crypto.randomUUID() },
      { personId: candidate.id, threadId: "nope" },
      { personId: "nope", threadId },
    ]) {
      expect(await getConversationReplyDraft(t.db, input)).toBeNull();
    }
  });
});

describe("a draft dies with its owner, the message it answers, and its chat (AC3)", () => {
  async function standingDraft(): Promise<{ threadId: string; messageId: string }> {
    const { threadId } = await seedChat();
    const messageId = await say(threadId, "employer", "First message");
    await setConversationReplyDraft(t.db, draftFor(threadId, messageId));
    expect(await rowCount()).toBe(1);
    return { threadId, messageId };
  }

  it("the owner's erasure removes the row", async () => {
    await standingDraft();
    await deletePerson(t.db, candidate.id);
    expect(await rowCount()).toBe(0);
  });

  it("the company sender's erasure removes the message and, with it, the draft written from it", async () => {
    await standingDraft();
    await deletePerson(t.db, employer.id);
    expect(await rowCount()).toBe(0);
  });

  it("deleting the chat removes the row", async () => {
    const { threadId } = await standingDraft();
    await t.db.execute(sql`DELETE FROM threads WHERE id = ${threadId}`);
    expect(await rowCount()).toBe(0);
  });
});
