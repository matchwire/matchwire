import type { DetectAskedProfileFactsInput, DraftConversationReplyInput } from "@matchwire/agent";
import {
  type AnyDb,
  ASSESSMENT_RUN_LOCALE,
  answerProposal,
  closeDb,
  conversationAskedFacts,
  conversationReplyDrafts,
  dismissSuggestion,
  getConversationReplyDraft,
  grantReplyAssistConsent,
  jobStaffAssignments,
  jobs,
  llmSpendLedger,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  type Person,
  persons,
  postMessage,
  proposeJobs,
  recordInterest,
  setConversationReplyDraft,
  threads,
  withdrawReplyAssistConsent,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  type CandidateProfile,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  REPLY_ASSIST_NOTICE_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CONVERSATION_REPLY_DRAFT_LANE,
  runConversationReplyDraft,
} from "./conversation-reply-draft";

/**
 * The chat's unanswered-message run against a real database (ADR-0056): when
 * the draft arm generates, what it hands the generator and what it writes;
 * when the asked-fact arm detects, what it hands the detection and what it
 * records; and every case where a run must end without calling a model. Both
 * LLM seams are injected, so this file spends nothing and needs no API key.
 */

const NOW = new Date("2026-09-17T03:00:00Z"); // clock-free: the runner receives now: () => NOW for generated_at and the ledger date

let t: TestDb;
let savedDatabaseUrl: string | undefined;
let organizationId: string;
let employer: Person;

beforeAll(async () => {
  t = await createTestDb();
  savedDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  if (savedDatabaseUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDatabaseUrl;
  await closeDb();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Sample Ltd." }).returning(),
  ).id;
  employer = await seedPerson({ name: "Hana Recruiter" });
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "member" });
});

/**
 * A person whose profile carries facts a draft may use AND facts it never may
 * (the name, the desired salary); the contact channel lives on the account
 * row, out of the generator's reach by construction.
 */
async function seedPerson(
  input: {
    name?: string;
    /** Leave these askable sections EMPTY (the default profile fills all eight). */
    empty?: ReadonlyArray<"desiredSalaries" | "languages" | "certificates">;
  } = {},
): Promise<Person> {
  const filled = {
    desiredSalaries: [{ currency: "JPY", min: 9_876_000, unit: "YEAR" }],
    languages: [{ language: "en", fluency: "business" }],
    certificates: [{ name: "AWS Certified Solutions Architect" }],
  };
  for (const section of input.empty ?? []) delete filled[section];
  const name = input.name ?? "Taro Candidate";
  return first(
    await t.db
      .insert(persons)
      .values({
        name,
        email: `${crypto.randomUUID()}@example.com`,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: {
            name,
            label: "Payment infrastructure SRE",
            summary: "Seven years in payments.",
          },
          work: [
            {
              name: "Payments Ltd.",
              position: "SRE",
              summary: "Operating payment infrastructure.",
            },
          ],
          skills: [{ name: "Kubernetes" }],
          desiredLocations: ["JP-13"],
          education: [
            { institution: "Tokyo Institute of Technology", studyType: "Bachelor degree" },
          ],
          ...filled,
          mobility: "actively_looking",
        } as unknown as CandidateProfile,
        onboardedAt: new Date("2026-08-01T00:00:00Z"),
      })
      .returning(),
  );
}

async function seedJob(title = "SRE"): Promise<string> {
  const jobId = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Operating payment infrastructure.",
          hiringOrganization: { name: "Sample Ltd." },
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

const consent = async (person: Person): Promise<void> =>
  await grantReplyAssistConsent(t.db as AnyDb, {
    personId: person.id,
    noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
  });

/** A chat whose candidate consented to reply assistance, unless `consents: false` leaves them as a new person is. */
async function seedChat(
  person: Person,
  options: { consents?: boolean } = {},
): Promise<{ threadId: string; jobId: string }> {
  if (options.consents !== false) await consent(person);
  const jobId = await seedJob();
  const thread = await openThread(t.db as AnyDb, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  return { threadId: thread.id, jobId };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

async function say(
  threadId: string,
  side: "candidate" | "employer",
  senderPersonId: string,
  body: string,
): Promise<string> {
  await tick();
  const posted = await postMessage(
    t.db as AnyDb,
    { schemaVersion: POST_MESSAGE_INPUT_VERSION, threadId, senderPersonId, body },
    side,
  );
  return posted.message.id;
}

/** What the injected detection answers with, given what it was handed. */
type Detect = (
  input: DetectAskedProfileFactsInput,
) => Array<{ messageRef: string; sectionId: string }> | null;

function seams(
  text: string | null = "Understood. I would like to hear more.",
  answer: Detect = () => [],
) {
  const generate = vi.fn(async (_input: DraftConversationReplyInput) => {
    if (text === null) throw new Error("no draft");
    return text;
  });
  const detect = vi.fn(async (input: DetectAskedProfileFactsInput) => {
    const asked = answer(input);
    if (asked === null) throw new Error("no detection");
    return { asked };
  });
  return { now: () => NOW, draft: { generate }, askedFacts: { detect }, generate, detect };
}

const ledgerCount = async (): Promise<number> =>
  (await t.db.select().from(llmSpendLedger))
    .filter((row) => row.lane === CONVERSATION_REPLY_DRAFT_LANE)
    .reduce((sum, row) => sum + row.count, 0);

describe("runConversationReplyDraft — an unanswered company message gets ONE draft (AC6)", () => {
  it("generates once from the window, writes the row for the newest message, and records one attempt", async () => {
    const person = await seedPerson();
    const { threadId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "Can you share more about your experience?");
    await say(threadId, "candidate", person.id, "I operated payment infrastructure.");
    const newest = await say(threadId, "employer", employer.id, "Do you use English at work?");
    const deps = seams();

    const result = await runConversationReplyDraft(
      t.db as AnyDb,
      { threadId, personId: person.id },
      deps,
    );

    expect(result).toEqual({ outcome: "drafted", askedFacts: 0 });
    expect(deps.generate).toHaveBeenCalledTimes(1);
    expect(deps.generate.mock.calls[0]?.[0]).toEqual({
      messages: [
        { speaker: "company", body: "Can you share more about your experience?" },
        { speaker: "person", body: "I operated payment infrastructure." },
        { speaker: "company", body: "Do you use English at work?" },
      ],
      orgName: "Sample Ltd.",
      topic: { kind: "job", jobTitle: "SRE" },
      profileSummary: expect.stringContaining("Seven years in payments."),
      locale: ASSESSMENT_RUN_LOCALE,
    });
    const rows = await t.db.select().from(conversationReplyDrafts);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      threadId,
      personId: person.id,
      messageId: newest,
      body: "Understood. I would like to hear more.",
      generatedAt: NOW,
    });
    expect(await getConversationReplyDraft(t.db as AnyDb, { personId: person.id, threadId })).toBe(
      "Understood. I would like to hear more.",
    );
    expect(await ledgerCount()).toBe(1);
  });

  it("never hands the generator the person's name, contact or desired salary", async () => {
    const person = await seedPerson();
    const { threadId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "What salary would you prefer?");
    const deps = seams();
    await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps);
    const handed = JSON.stringify(deps.generate.mock.calls[0]?.[0]);
    expect(handed).not.toContain("Taro Candidate");
    expect(handed).not.toContain("@example.com");
    expect(handed).not.toContain("9876000");
    expect(handed).not.toContain("9,876,000");
  });

  it("an attempt that yields nothing writes no row and still lands on the ledger", async () => {
    const person = await seedPerson();
    const { threadId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "Nice to meet you.");
    const deps = seams(null);
    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
    ).toEqual({ outcome: "empty", askedFacts: 0 });
    expect(await t.db.select().from(conversationReplyDrafts)).toHaveLength(0);
    expect(await ledgerCount()).toBe(1);
  });
});

describe("runConversationReplyDraft — every case that must end without calling the model (AC6)", () => {
  async function unanswered(): Promise<{ person: Person; threadId: string; jobId: string }> {
    // A sparse profile: the asked-fact arm WOULD run if a gate let the run through.
    const person = await seedPerson({ empty: ["desiredSalaries"] });
    const { threadId, jobId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "Are you available?");
    return { person, threadId, jobId };
  }

  const expectSilent = async (
    payload: { threadId: string; personId: string },
    reason: string,
  ): Promise<void> => {
    const deps = seams();
    const rowsBefore = await t.db.select().from(conversationReplyDrafts);
    expect(await runConversationReplyDraft(t.db as AnyDb, payload, deps)).toEqual({
      outcome: "skipped",
      reason,
      askedFacts: 0,
    });
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.detect).not.toHaveBeenCalled();
    expect(await ledgerCount()).toBe(0);
    expect(await t.db.select().from(conversationReplyDrafts)).toEqual(rowsBefore);
  };

  it("the room is closed", async () => {
    const { person, threadId } = await unanswered();
    await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    await expectSilent({ threadId, personId: person.id }, "closed");
  });

  it("the newest message is the person's own — already answered, by hand or by their agent", async () => {
    const { person, threadId } = await unanswered();
    await say(threadId, "candidate", person.id, "I am available next week.");
    await expectSilent({ threadId, personId: person.id }, "already_replied");
  });

  it("the company has said nothing yet", async () => {
    const person = await seedPerson();
    const { threadId } = await seedChat(person);
    await expectSilent({ threadId, personId: person.id }, "already_replied");
  });

  it("the person passed on the chat's current topic", async () => {
    const { person, threadId, jobId } = await unanswered();
    await recordInterest(
      t.db as AnyDb,
      { organizationId },
      {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "not_interested",
        personToken: person.subjectToken,
        jobId,
      },
    );
    await expectSilent({ threadId, personId: person.id }, "passed");
  });

  it("a draft already stands for the newest message, and every askable section is filled", async () => {
    const person = await seedPerson();
    const { threadId } = await seedChat(person);
    const newest = await say(threadId, "employer", employer.id, "I will follow up.");
    await setConversationReplyDraft(t.db as AnyDb, {
      threadId,
      personId: person.id,
      messageId: newest,
      body: "Existing draft",
      generatedAt: NOW,
    });
    await expectSilent({ threadId, personId: person.id }, "draft_stands");
  });

  it("the person is gone, the chat is not theirs, or the chat does not exist", async () => {
    const { person, threadId } = await unanswered();
    const stranger = await seedPerson({ name: "Different user" });
    await consent(stranger);
    await expectSilent({ threadId, personId: stranger.id }, "not_found");
    await expectSilent({ threadId: crypto.randomUUID(), personId: person.id }, "not_found");
    // Nobody consented under an id that names no person.
    await expectSilent({ threadId, personId: crypto.randomUUID() }, "no_consent");
  });

  it("the person never consented to reply assistance: neither arm reads the chat", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries"] });
    const { threadId } = await seedChat(person, { consents: false });
    await say(threadId, "employer", employer.id, "What salary would you prefer?");
    await expectSilent({ threadId, personId: person.id }, "no_consent");
    expect(await t.db.select().from(conversationAskedFacts)).toHaveLength(0);
  });

  it("the person stopped reply assistance after the job was enqueued, and a run after they consent again drafts", async () => {
    const { person, threadId } = await unanswered();
    await withdrawReplyAssistConsent(t.db as AnyDb, { personId: person.id });
    await expectSilent({ threadId, personId: person.id }, "no_consent");
    await consent(person);
    const deps = seams();
    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
    ).toMatchObject({ outcome: "drafted" });
  });

  it("a draft that stood before the person stopped is left as it was", async () => {
    const { person, threadId } = await unanswered();
    await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, seams());
    await withdrawReplyAssistConsent(t.db as AnyDb, { personId: person.id });
    const deps = seams("Another draft");
    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
    ).toEqual({ outcome: "skipped", reason: "no_consent", askedFacts: 0 });
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.detect).not.toHaveBeenCalled();
    expect(await getConversationReplyDraft(t.db as AnyDb, { personId: person.id, threadId })).toBe(
      "Understood. I would like to hear more.",
    );
  });
});

describe("runConversationReplyDraft — the asked-fact arm", () => {
  const askedRows = async () =>
    (await t.db.select().from(conversationAskedFacts)).map((row) => ({
      threadId: row.threadId,
      personId: row.personId,
      messageId: row.messageId,
      sectionId: row.sectionId,
      recordedAt: row.recordedAt,
    }));

  it("detects once over the unreplied company messages, records the pair, and lands one more attempt on the ledger", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries", "certificates"] });
    const { threadId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "Can you share more about your experience?");
    await say(threadId, "candidate", person.id, "I operated payment infrastructure.");
    const asking = await say(threadId, "employer", employer.id, "What is your desired salary?");
    const newest = await say(threadId, "employer", employer.id, "Can we talk next week?");
    const deps = seams(undefined, () => [{ messageRef: "msg-a", sectionId: "desiredSalary" }]);

    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
    ).toEqual({ outcome: "drafted", askedFacts: 1 });

    expect(deps.detect).toHaveBeenCalledTimes(1);
    // Only the company's messages AFTER the person's side's last message — and nothing of the person.
    expect(deps.detect.mock.calls[0]?.[0]).toEqual({
      messages: [
        { ref: "msg-a", messageId: asking, body: "What is your desired salary?" },
        { ref: "msg-b", messageId: newest, body: "Can we talk next week?" },
      ],
      sections: ["desiredSalary", "certificates"],
    });
    const handed = JSON.stringify(deps.detect.mock.calls[0]?.[0]);
    expect(handed).not.toContain("I operated payment infrastructure.");
    expect(handed).not.toContain("Can you share more about your experience?");
    expect(handed).not.toContain("Taro Candidate");
    expect(handed).not.toContain("Seven years in payments.");

    expect(await askedRows()).toEqual([
      {
        threadId,
        personId: person.id,
        messageId: asking,
        sectionId: "desiredSalary",
        recordedAt: NOW,
      },
    ]);
    // One attempt for the detection, one for the draft.
    expect(await ledgerCount()).toBe(2);
  });

  it("omits permanently declined sections and skips detection when none remain empty", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries", "certificates"] });
    const { threadId } = await seedChat(person);
    await say(
      threadId,
      "employer",
      employer.id,
      "What are your desired salary and qualifications?",
    );
    await dismissSuggestion(t.db as AnyDb, {
      personId: person.id,
      ruleKey: "desired_salary_empty",
      sourceRef: "desiredSalary",
      kind: "none",
    });
    const deps = seams();
    await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps);
    expect(deps.detect.mock.calls[0]?.[0].sections).toEqual(["certificates"]);

    await dismissSuggestion(t.db as AnyDb, {
      personId: person.id,
      ruleKey: "certificates_empty",
      sourceRef: "certificates",
      kind: "none",
    });
    await t.db.delete(conversationReplyDrafts);
    const silent = seams();
    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, silent),
    ).toEqual({ outcome: "drafted", askedFacts: 0 });
    expect(silent.detect).not.toHaveBeenCalled();
  });

  it("runs although a draft already stands for the newest message — the draft arm alone stops", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries"] });
    const { threadId } = await seedChat(person);
    const newest = await say(threadId, "employer", employer.id, "What is your desired salary?");
    await setConversationReplyDraft(t.db as AnyDb, {
      threadId,
      personId: person.id,
      messageId: newest,
      body: "Existing draft",
      generatedAt: NOW,
    });
    const deps = seams(undefined, () => [{ messageRef: "msg-a", sectionId: "desiredSalary" }]);
    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
    ).toEqual({ outcome: "skipped", reason: "draft_stands", askedFacts: 1 });
    expect(deps.generate).not.toHaveBeenCalled();
    expect(deps.detect).toHaveBeenCalledTimes(1);
    expect(await ledgerCount()).toBe(1);
  });

  it("a detection that finds nothing, or fails, records nothing — and the draft arm runs as ever", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries"] });
    const { threadId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "Can we talk next week?");
    for (const answer of [() => [], () => null] satisfies Detect[]) {
      await t.db.delete(conversationReplyDrafts);
      const deps = seams(undefined, answer);
      expect(
        await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
      ).toEqual({ outcome: "drafted", askedFacts: 0 });
      expect(deps.detect).toHaveBeenCalledTimes(1);
      expect(deps.generate).toHaveBeenCalledTimes(1);
    }
    expect(await askedRows()).toEqual([]);
  });

  it("a draft that yields nothing does not undo what the detection recorded", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries"] });
    const { threadId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "What is your desired salary?");
    const deps = seams(null, () => [{ messageRef: "msg-a", sectionId: "desiredSalary" }]);
    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
    ).toEqual({ outcome: "empty", askedFacts: 1 });
    expect(await askedRows()).toHaveLength(1);
  });

  it("records for a person who is not looking, and on a chat about the agreed terms", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries"] });
    const job = await seedJob();
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: person.subjectToken, jobId: job },
    );
    const proposed = await proposeJobs(
      t.db as AnyDb,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    await t.db
      .update(persons)
      .set({
        resume: { ...person.resume, mobility: "not_looking" } as unknown as CandidateProfile,
      })
      .where(eq(persons.id, person.id));
    const answered = await answerProposal(t.db as AnyDb, {
      personToken: person.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "interested",
    });
    const threadId = answered.threadId as string;
    await consent(person);
    await say(threadId, "employer", employer.id, "What is your desired salary?");
    const deps = seams(undefined, () => [{ messageRef: "msg-a", sectionId: "desiredSalary" }]);
    expect(
      await runConversationReplyDraft(t.db as AnyDb, { threadId, personId: person.id }, deps),
    ).toEqual({ outcome: "drafted", askedFacts: 1 });
  });

  it("writes no notification of its own", async () => {
    const person = await seedPerson({ empty: ["desiredSalaries"] });
    const { threadId } = await seedChat(person);
    await say(threadId, "employer", employer.id, "What is your desired salary?");
    const before = await t.db.select().from(notificationDeliveries);
    await runConversationReplyDraft(
      t.db as AnyDb,
      { threadId, personId: person.id },
      seams(undefined, () => [{ messageRef: "msg-a", sectionId: "desiredSalary" }]),
    );
    const after = await t.db.select().from(notificationDeliveries);
    expect(after).toHaveLength(before.length);
    expect(new Set(after.map((row) => row.kind))).toEqual(new Set(["message_received"]));
  });
});
