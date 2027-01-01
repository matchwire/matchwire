import { randomUUID } from "node:crypto";
import {
  addAvailabilitySlot,
  agreements,
  answerAgreement,
  candidacies,
  candidacyDecisionRecords,
  candidacyTransitions,
  closeDb,
  confirmInterviewSlot,
  proposeInterviewSlot,
  getConversationReplyDraft,
  setConversationReplyDraft,
  contactShareRecords,
  createStaffInvitation,
  deletePerson,
  endSelection,
  getDb,
  interests,
  interviewSlots,
  jobEvaluationForms,
  jobs,
  matchDeclines,
  messages,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  persons,
  postMessage,
  proposeConversationInterviewSlot,
  recordCandidateInterviewVerdict,
  recordInterest,
  requestProposal,
  requisitions,
  saveJobPeople,
  setJobAssigneeOnly,
  switchThreadTopic,
  threadParticipants,
  threads,
  threadWorkstates,
} from "@matchwire/db";
import {
  createTestDb,
  recordSelectionCommits,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  futureSlotStart,
  openCandidacyForTest,
} from "@matchwire/db/testing";
import {
  MESSAGE_BODY_MAX_LENGTH,
  interviewDraftText,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import {
  type EditionRegistry,
  editionMetadataSlot,
  messageThreadSlotsAsidePoint,
  organizationRelationshipGateSlot,
} from "@matchwire/edition";
import { loadInlineEdition, oneRelationshipGate } from "@matchwire/edition/testing";
import { and, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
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
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import enCommon from "../locales/en/common.json";
import enIntent from "../locales/en/intent.json";
import enMessages from "../locales/en/messages.json";
import enPipeline from "../locales/en/pipeline.json";
import enStaffDecisions from "../locales/en/staffDecisions.json";
import { endSelectionForEmployer } from "../pipeline.server";
import { restoreCommunityEdition } from "../testing/paused-organizations";
import { action, loader } from "./message-thread";

/**
 * With a real database (ADR-0056), the thread action's ADR-0153 length
 * ceilings answer over-ceiling bodies with the translated length copy and a
 * 400 BEFORE any write seam runs — reject, never truncate. The length copy
 * (not a seam refusal label) proves the ceiling branch answered, and the
 * tables stay empty because the seams were never entered.
 */

const fragments = vi.hoisted(() => ({
  loads: {} as Record<string, unknown>,
  texts: {} as Record<string, unknown>,
}));
vi.mock("../edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return fragments.loads;
  },
  get editionWebFragmentTexts() {
    return fragments.texts;
  },
}));

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;
let inviterId: string;

beforeAll(async () => {
  t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db
      .insert(organizations)
      .values({ name: "Hiring Company", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  inviterId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Inviter",
        email: `inviter-${randomUUID()}@example.com`,
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Inviter" } },
      })
      .returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

/** Invite + accept + sign in one staff member; returns their session cookie. */
async function staffCookie(): Promise<string> {
  return (await staffSession()).cookie;
}

/** Invite + accept + sign in one staff member; returns their session cookie and person id. */
async function staffSession(): Promise<{ cookie: string; personId: string }> {
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role: "member", invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff Member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const person = first(
    await t.db.select({ id: persons.id }).from(persons).where(eq(persons.email, email)),
  );
  return { cookie: cookieOf(signedIn.headers), personId: person.id };
}

/**
 * Give the session staff member the company's voice in the chat: seat them as
 * the employer participant AND make them an admin of the organization — the
 * voice is the routing job's staff and the admins who can see it,
 * and an admin routes nothing, so the addressee assertions stand.
 */
async function seatAsEmployerParticipant(threadId: string, personId: string): Promise<void> {
  await t.db
    .update(threadParticipants)
    .set({ personId })
    .where(and(eq(threadParticipants.threadId, threadId), eq(threadParticipants.role, "employer")));
  await t.db
    .update(orgMemberships)
    .set({ role: "admin" })
    .where(
      and(eq(orgMemberships.organizationId, organizationId), eq(orgMemberships.personId, personId)),
    );
}

async function runAction(
  threadId: string,
  cookie: string,
  fields: Record<string, string>,
): Promise<unknown> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  const request = new Request(`http://localhost/messages/${threadId}`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { threadId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await action({ request, context, params } as unknown as Parameters<typeof action>[0]);
    return new Response(null);
  });
  return result;
}

type LoaderData = Awaited<ReturnType<typeof loader>>;

async function runLoader(threadId: string, cookie: string, query = ""): Promise<LoaderData> {
  const request = new Request(`http://localhost/messages/${threadId}${query}`, {
    headers: { cookie },
  });
  const context = new RouterContextProvider();
  const params = { threadId };
  let result: LoaderData | undefined;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await loader({ request, context, params } as unknown as Parameters<typeof loader>[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;
const dataOf = (result: unknown): unknown => (result as { data?: unknown }).data;

it.each(["reply", "close", "erase", "topic"])(
  "rechecks the interview draft when the chat changes (%s)",
  async (change) => {
    const { cookie, personId } = await staffSession();
    const { threadId, jobId, candidatePersonId } = await seedMutualConversation();
    await seatAsEmployerParticipant(threadId, personId);
    const { candidacy } = await openCandidacyForTest(t.db, { personId: candidatePersonId, jobId });
    const startsAt = futureSlotStart(5);
    const slot = await proposeInterviewSlot(
      t.db,
      { organizationId },
      { candidacyId: candidacy.id, startsAt },
    );
    const { confirmedAt } = await confirmInterviewSlot(
      t.db,
      { organizationId },
      { slotId: slot.id, actorPersonId: personId },
    );
    const read = async () => (await runLoader(threadId, cookie)).interviewDraft;
    const before = async () => ({
      messages: await t.db.select({ id: messages.id }).from(messages),
      notices: await t.db
        .select({ id: notificationDeliveries.id })
        .from(notificationDeliveries)
        .orderBy(notificationDeliveries.id),
      draft: await getConversationReplyDraft(t.db, { threadId, personId: candidatePersonId }),
    });
    const initial = await before();
    if (change === "reply") {
      const messageId = first(initial.messages).id;
      expect(
        await setConversationReplyDraft(t.db, {
          personId: candidatePersonId,
          threadId,
          messageId,
          body: "Candidate's own draft",
          generatedAt: new Date(),
        }),
      ).toBe(true);
      initial.draft = "Candidate's own draft";
    }
    expect(await read()).toEqual({
      body: interviewDraftText(startsAt, "en", null),
      source: { kind: "interview_confirmed", occurredAt: confirmedAt?.toISOString() },
    });
    if (change === "reply") expect(await before()).toEqual(initial);
    if (change === "reply")
      await runAction(threadId, cookie, { _action: "reply", body: "Edited reply" });
    if (change === "close")
      await t.db.update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    if (change === "erase") await deletePerson(getDb(), candidatePersonId);
    if (change === "topic")
      await switchThreadTopic(t.db, {
        threadId,
        topic: { kind: "job", ref: (await seedMutualConversation()).jobId },
      });
    expect(await read()).toBeUndefined();
  },
);

/** A chat after mutual interest, before a candidacy opens. */
async function seedMutualConversation(): Promise<{
  threadId: string;
  candidatePersonId: string;
  candidateToken: string;
  jobId: string;
}> {
  const candidate = first(
    await t.db
      .insert(persons)
      .values({
        name: "Taro Candidate",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Taro Candidate" } },
      })
      .returning(),
  );
  const employer = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hana Recruiter",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Recruiter" } },
      })
      .returning(),
  );
  // The seated staff member holds the company's voice as an admin.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  const jobId = first(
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
        publishedAt: new Date(),
      })
      .returning(),
  ).id;
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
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
      body: "I saw your profile and wanted to get in touch.",
    },
    "employer",
  );
  await seedEngineExposure(
    t.db,
    { organizationId },
    { personToken: candidate.subjectToken, jobId },
  );
  // The employer's move is the proposal (`offered`), the candidate's the
  // `interested` answer — the pair folds mutual in either order.
  for (const [actorToken, direction, kind] of [
    [employer.subjectToken, "job_to_person", "offered"],
    [candidate.subjectToken, "person_to_job", "interested"],
  ] as const) {
    await recordInterest(
      t.db,
      { organizationId },
      { actorToken, direction, kind, personToken: candidate.subjectToken, jobId },
    );
  }
  return {
    threadId: thread.id,
    candidatePersonId: candidate.id,
    candidateToken: candidate.subjectToken,
    jobId,
  };
}

describe("combining shared candidate contacts", () => {
  it("combines ledger and current values, preserves closed-room contacts and omits erased candidates", async () => {
    const cookie = await staffCookie();
    const { threadId, candidatePersonId, candidateToken } = await seedMutualConversation();
    await getDb()
      .update(persons)
      .set({
        email: "hanako@example.com",
        phone: "+818012345678",
        phoneContactUse: true,
      })
      .where(eq(persons.id, candidatePersonId));
    expect((await runLoader(threadId, cookie)).sharedContacts).toBeNull();

    // Planted directly — the route test sits outside the writer sweep.
    await getDb()
      .insert(contactShareRecords)
      .values(
        (["email", "phone"] as const).map((subject) => ({
          provenance: "provided" as const,
          occurredAt: new Date(),
          personToken: candidateToken,
          granteeOrganizationId: organizationId,
          subject,
          grantTrigger: "scheduling" as const,
        })),
      );
    const shared = { email: "hanako@example.com", phone: "+81 8012345678" };
    expect((await runLoader(threadId, cookie)).sharedContacts).toEqual(shared);

    await getDb().update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    expect((await runLoader(threadId, cookie)).sharedContacts).toEqual(shared);

    await deletePerson(getDb(), candidatePersonId);
    const erased = await runLoader(threadId, cookie);
    expect(erased.detail.candidatePersonId).toBeNull();
    expect(erased.sharedContacts).toBeNull();
  });
});

describe("rejecting proposed slots at or before now on the date field", () => {
  it("returns a date-specific 400 without adding slots or selection records for past dates", async () => {
    const cookie = await staffCookie();
    const { threadId } = await seedMutualConversation();
    const refused = await runAction(threadId, cookie, {
      _action: "propose-slot",
      date: "2020-01-01",
      start: "10:00",
      timeZone: "Asia/Tokyo",
    });
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({ error: enMessages.slots.slotInPast, field: "date" });
    expect(await getDb().select().from(interviewSlots)).toHaveLength(0);
    expect(await getDb().select().from(candidacies)).toHaveLength(0);
  });

  it("identifies missing date or start with the same message and omits field only for missing time zone", async () => {
    const cookie = await staffCookie();
    const { threadId } = await seedMutualConversation();
    const noDate = await runAction(threadId, cookie, {
      _action: "propose-slot",
      start: "10:00",
      timeZone: "Asia/Tokyo",
    });
    expect(statusOf(noDate)).toBe(400);
    expect(dataOf(noDate)).toEqual({ error: enMessages.slots.startsAtRequired, field: "date" });
    const noStart = await runAction(threadId, cookie, {
      _action: "propose-slot",
      date: futureSlotStart(7).toISOString().slice(0, 10),
      timeZone: "Asia/Tokyo",
    });
    expect(statusOf(noStart)).toBe(400);
    expect(dataOf(noStart)).toEqual({ error: enMessages.slots.startsAtRequired, field: "start" });
    const noZone = await runAction(threadId, cookie, {
      _action: "propose-slot",
      date: futureSlotStart(7).toISOString().slice(0, 10),
      start: "10:00",
    });
    expect(statusOf(noZone)).toBe(400);
    expect(dataOf(noZone)).toEqual({ error: enMessages.slots.startsAtRequired });
    expect(await getDb().select().from(interviewSlots)).toHaveLength(0);
  });
});

describe("same-day contact details for propose-slot (ADR-0217, D-044)", () => {
  const base = {
    _action: "propose-slot",
    // A week ahead of the run (ADR-0140): the choke refuses a start at or before now.
    date: futureSlotStart(7).toISOString().slice(0, 10),
    start: "09:00",
    timeZone: "Asia/Tokyo",
  };

  it("returns null for blank contact fields and trims supplied phone, email and note", async () => {
    const cookie = await staffCookie();
    const { threadId } = await seedMutualConversation();
    expect(await runAction(threadId, cookie, { ...base, contactNote: " " })).toEqual({
      ok: true,
      intent: "propose-slot",
    });
    expect(
      await runAction(threadId, cookie, {
        ...base,
        start: "10:00",
        contactPhone: " 090-1234-5678 ",
        contactEmail: "interviewer@example.com",
        contactNote: "Interviewer assigned",
      }),
    ).toEqual({ ok: true, intent: "propose-slot" });
    const rows = await getDb().select({ contact: interviewSlots.contact }).from(interviewSlots);
    expect(rows.map((row) => row.contact)).toEqual([
      null,
      { phone: "090-1234-5678", email: "interviewer@example.com", note: "Interviewer assigned" },
    ]);
  });

  it("rejects note-only and invalid email with distinct 400 responses and no writes", async () => {
    const cookie = await staffCookie();
    const { threadId } = await seedMutualConversation();
    const noteOnly = await runAction(threadId, cookie, {
      ...base,
      contactNote: "Interviewer assigned",
    });
    expect(statusOf(noteOnly)).toBe(400);
    expect(dataOf(noteOnly)).toEqual({ error: enMessages.slots.contactChannelRequired });
    const invalid = await runAction(threadId, cookie, { ...base, contactEmail: "not-an-address" });
    expect(statusOf(invalid)).toBe(400);
    expect(dataOf(invalid)).toEqual({ error: enMessages.slots.contactInvalid });
    expect(await getDb().select().from(interviewSlots)).toHaveLength(0);
  });
});

describe("message body limit (ADR-0153)", () => {
  it("over-ceiling reply body 400s with the length copy BEFORE the write seam — no message row", async () => {
    const cookie = await staffCookie();

    const result = await runAction(randomUUID(), cookie, {
      _action: "reply",
      body: "a".repeat(MESSAGE_BODY_MAX_LENGTH + 1),
    });

    expect(statusOf(result)).toBe(400);
    // The refusal belongs to the body field: it renders under the composer, not in the Banner.
    expect(dataOf(result)).toEqual({
      error: `Keep the message within ${MESSAGE_BODY_MAX_LENGTH} characters.`,
      field: "body",
    });
    expect(await getDb().select().from(messages)).toHaveLength(0);
  });
});

describe("agreement recording", () => {
  it("writes one pending agreement without messages and rejects repetition as already_recorded", async () => {
    const { cookie, personId } = await staffSession();
    const { threadId } = await seedMutualConversation();
    await seatAsEmployerParticipant(threadId, personId);
    const messagesBefore = (await getDb().select().from(messages)).length;

    expect(await runAction(threadId, cookie, { _action: "record-agreement" })).toEqual({
      ok: true,
      intent: "record-agreement",
    });
    const rows = await getDb().select().from(agreements);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ answer: null, origin: "chat", threadId });
    // The record is the fact only: no message, no free text anywhere.
    expect(await getDb().select().from(messages)).toHaveLength(messagesBefore);
    const { detail } = await runLoader(threadId, cookie);
    expect(detail.agreement).toMatchObject({ id: rows[0]?.id, answer: null });
    expect(detail.topic).toMatchObject({ kind: "job" });

    const twice = await runAction(threadId, cookie, { _action: "record-agreement" });
    expect(statusOf(twice)).toBe(400);
    expect(dataOf(twice)).toEqual({ error: enMessages.refusal.already_recorded });
    expect(await getDb().select().from(agreements)).toHaveLength(1);
  });

  it("updates the topic after proceeding, rejects duplicate agreements and permits recording after decline", async () => {
    const { cookie, personId } = await staffSession();
    const { threadId, candidateToken } = await seedMutualConversation();
    await seatAsEmployerParticipant(threadId, personId);
    expect(await runAction(threadId, cookie, { _action: "record-agreement" })).toMatchObject({
      ok: true,
    });
    const firstRecord = first(await getDb().select().from(agreements));
    await answerAgreement(getDb(), {
      personToken: candidateToken,
      agreementId: firstRecord.id,
      answer: "decline",
    });
    const declined = await runLoader(threadId, cookie);
    expect(declined.detail.agreement).toMatchObject({ id: firstRecord.id, answer: "decline" });
    expect(declined.detail.topic).toMatchObject({ kind: "job" });

    expect(await runAction(threadId, cookie, { _action: "record-agreement" })).toEqual({
      ok: true,
      intent: "record-agreement",
    });
    const second = (await getDb().select().from(agreements)).find(
      (row) => row.id !== firstRecord.id,
    );
    if (second === undefined) throw new Error("the second record was not written");
    await answerAgreement(getDb(), {
      personToken: candidateToken,
      agreementId: second.id,
      answer: "proceed",
    });
    const agreed = await runLoader(threadId, cookie);
    expect(agreed.detail.topic).toMatchObject({ kind: "agreement", agreementId: second.id });
    expect(agreed.detail.earlierTopics.map((topic) => topic.kind)).toEqual(["job"]);
    expect(agreed.detail.agreement).toMatchObject({ id: second.id, answer: "proceed" });
    expect(agreed.detail.jobId).toBeNull();

    const again = await runAction(threadId, cookie, { _action: "record-agreement" });
    expect(statusOf(again)).toBe(400);
    expect(dataOf(again)).toEqual({ error: enMessages.refusal.already_agreed });
    expect(await getDb().select().from(agreements)).toHaveLength(2);
  });

  it("creates and loads slots on the agreement with null job_id in agreed terms chats", async () => {
    const { cookie, personId } = await staffSession();
    const { threadId, candidateToken } = await seedMutualConversation();
    await seatAsEmployerParticipant(threadId, personId);
    expect(await runAction(threadId, cookie, { _action: "record-agreement" })).toMatchObject({
      ok: true,
    });
    const record = first(await getDb().select().from(agreements));
    await answerAgreement(getDb(), {
      personToken: candidateToken,
      agreementId: record.id,
      answer: "proceed",
    });
    const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    expect(
      await runAction(threadId, cookie, {
        _action: "propose-slot",
        date: day,
        start: "14:00",
        end: "15:00",
        timeZone: "Asia/Tokyo",
      }),
    ).toEqual({ ok: true, intent: "propose-slot" });
    const [seat] = await getDb().select().from(requisitions);
    expect(seat).toMatchObject({ jobId: null, agreementId: record.id });
    const { detail } = await runLoader(threadId, cookie);
    expect(detail.topic).toMatchObject({ kind: "agreement", agreementId: record.id });
    expect(detail.interviewSlots).toHaveLength(1);
    expect(detail.interviewSlots[0]).toMatchObject({ status: "proposed" });
  });

  it("returns thread_not_found or not_thread_staff with 400 and no writes", async () => {
    const cookie = await staffCookie();
    const missing = await runAction(randomUUID(), cookie, { _action: "record-agreement" });
    expect(statusOf(missing)).toBe(400);
    expect(dataOf(missing)).toEqual({ error: enMessages.refusal.thread_not_found });
    const { threadId } = await seedMutualConversation();
    const offChat = await runAction(threadId, cookie, { _action: "record-agreement" });
    expect(statusOf(offChat)).toBe(400);
    expect(dataOf(offChat)).toEqual({ error: enMessages.refusal.not_thread_staff });
    expect(await getDb().select().from(agreements)).toHaveLength(0);
  });
});

describe("passing and declining an agreement", () => {
  /** The agreed-terms seat with ONE confirmed slot whose window already closed. */
  async function seedAgreedSeat(): Promise<{
    cookie: string;
    threadId: string;
    agreementId: string;
    slotId: string;
    candidatePersonId: string;
  }> {
    const { cookie, personId } = await staffSession();
    const { threadId, candidateToken, candidatePersonId } = await seedMutualConversation();
    await seatAsEmployerParticipant(threadId, personId);
    expect(await runAction(threadId, cookie, { _action: "record-agreement" })).toMatchObject({
      ok: true,
    });
    const record = first(await getDb().select().from(agreements));
    await answerAgreement(getDb(), {
      personToken: candidateToken,
      agreementId: record.id,
      answer: "proceed",
    });
    const slotId = await proposeDoneSlot(threadId, cookie);
    return { cookie, threadId, agreementId: record.id, slotId, candidatePersonId };
  }

  /** Propose through the action, then move the slot into the past as confirmed — the clock is the one thing no verb moves. */
  async function proposeDoneSlot(threadId: string, cookie: string): Promise<string> {
    const day = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
    expect(
      await runAction(threadId, cookie, {
        _action: "propose-slot",
        date: day,
        start: "14:00",
        end: "15:00",
        timeZone: "Asia/Tokyo",
      }),
    ).toEqual({ ok: true, intent: "propose-slot" });
    const rows = await getDb().select().from(interviewSlots);
    const slot = rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime()).at(-1);
    if (slot === undefined) throw new Error("propose-slot wrote no row");
    const now = Date.now();
    const dayInPast = now - 86_400_000;
    await getDb()
      .update(interviewSlots)
      .set({
        status: "confirmed",
        candidateResponse: "accepted",
        respondedAt: new Date(dayInPast),
        confirmedAt: new Date(dayInPast),
        startsAt: new Date(now - 3 * 3_600_000),
        endsAt: new Date(now - 2 * 3_600_000),
      })
      .where(eq(interviewSlots.id, slot.id));
    return slot.id;
  }

  it("loads completed verdicts, records only employer_verdict on pass and retains applied without decision history", async () => {
    const { cookie, threadId, slotId } = await seedAgreedSeat();
    const before = await runLoader(threadId, cookie);
    expect(before.detail.candidacy).toMatchObject({ state: "applied" });
    expect(before.detail.interviewSlots).toEqual([
      expect.objectContaining({
        id: slotId,
        done: true,
        employerVerdict: null,
        employerVerdictAt: null,
        candidateVerdict: null,
        candidateVerdictAt: null,
      }),
    ]);
    expect(
      await runAction(threadId, cookie, {
        _action: "record-verdict",
        slotId,
        verdict: "passed",
      }),
    ).toEqual({ ok: true, intent: "record-verdict", verdict: "passed" });
    const slot = first(await getDb().select().from(interviewSlots));
    expect(slot.employerVerdict).toBe("passed");
    expect(slot.employerVerdictAt).not.toBeNull();
    expect(first(await getDb().select().from(candidacies)).state).toBe("applied");
    expect(await getDb().select().from(candidacyDecisionRecords)).toEqual([]);
    const after = await runLoader(threadId, cookie);
    expect(after.detail.candidacy).toMatchObject({ state: "applied" });
    expect(after.detail.interviewSlots[0]).toMatchObject({ employerVerdict: "passed" });
  });

  it("records a terminal decline with reason against the agreement without a job and reloads declined", async () => {
    const { cookie, threadId, agreementId, slotId } = await seedAgreedSeat();
    expect(
      await runAction(threadId, cookie, {
        _action: "record-verdict",
        slotId,
        verdict: "declined",
        declineKind: "requirements_unmet",
      }),
    ).toEqual({ ok: true, intent: "record-verdict", verdict: "declined" });
    expect(first(await getDb().select().from(interviewSlots)).employerVerdict).toBe("declined");
    expect(first(await getDb().select().from(candidacies)).state).toBe("declined");
    expect(await getDb().select().from(matchDeclines)).toEqual([
      expect.objectContaining({ jobId: null, agreementId, kind: "requirements_unmet" }),
    ]);
    const { detail } = await runLoader(threadId, cookie);
    expect(detail.candidacy).toMatchObject({ state: "declined" });
  });

  it("rejects inconsistent reasons and unrelated slots without writes and distinguishes unfinished interviews from inactive candidacies", async () => {
    const { cookie, threadId, slotId, candidatePersonId } = await seedAgreedSeat();
    const noReason = await runAction(threadId, cookie, {
      _action: "record-verdict",
      slotId,
      verdict: "declined",
    });
    expect(statusOf(noReason)).toBe(400);
    expect(dataOf(noReason)).toEqual({ error: enStaffDecisions.declineReason.required });
    const stray = await runAction(threadId, cookie, {
      _action: "record-verdict",
      slotId,
      verdict: "passed",
      declineKind: "requirements_unmet",
    });
    expect(statusOf(stray)).toBe(400);
    expect(dataOf(stray)).toEqual({ error: enCommon.error.invalidSubmission });
    const foreign = await runAction(threadId, cookie, {
      _action: "record-verdict",
      slotId: randomUUID(),
      verdict: "passed",
    });
    expect(statusOf(foreign)).toBe(400);
    expect(dataOf(foreign)).toEqual({ error: enCommon.error.invalidSubmission });
    expect(first(await getDb().select().from(interviewSlots)).employerVerdict).toBeNull();
    expect(first(await getDb().select().from(candidacies)).state).toBe("applied");

    // The slot's window still ahead: the choke refuses — the interview did
    // not happen (one confirmed slot per candidacy, so the SAME row moves).
    const now = Date.now();
    await getDb()
      .update(interviewSlots)
      .set({ startsAt: new Date(now + 3 * 3_600_000), endsAt: new Date(now + 4 * 3_600_000) })
      .where(eq(interviewSlots.id, slotId));
    const notDone = await runAction(threadId, cookie, {
      _action: "record-verdict",
      slotId,
      verdict: "passed",
    });
    expect(statusOf(notDone)).toBe(400);
    expect(dataOf(notDone)).toEqual({ error: enPipeline.refusal.interview_not_done });
    await getDb()
      .update(interviewSlots)
      .set({ startsAt: new Date(now - 3 * 3_600_000), endsAt: new Date(now - 2 * 3_600_000) })
      .where(eq(interviewSlots.id, slotId));

    // The candidate withdrew (the seat ended): no active candidacy is left to judge.
    await recordCandidateInterviewVerdict(getDb(), {
      personId: candidatePersonId,
      slotId,
      verdict: "withdraw",
    });
    expect(first(await getDb().select().from(candidacies)).state).toBe("withdrawn");
    const ended = await runAction(threadId, cookie, {
      _action: "record-verdict",
      slotId,
      verdict: "passed",
    });
    expect(statusOf(ended)).toBe(400);
    expect(dataOf(ended)).toEqual({ error: enPipeline.refusal.candidacy_not_active });
    expect(first(await getDb().select().from(interviewSlots)).employerVerdict).toBeNull();
  });

  it("rejects record-verdict in job chats with 400 invalidSubmission because job decisions use pipeline", async () => {
    const { cookie, personId } = await staffSession();
    const { threadId } = await seedMutualConversation();
    await seatAsEmployerParticipant(threadId, personId);
    const slotId = await proposeDoneSlot(threadId, cookie);
    const { detail } = await runLoader(threadId, cookie);
    expect(detail.candidacy).toMatchObject({ state: "applied" });
    expect(detail.interviewSlots[0]).toMatchObject({ id: slotId, done: true });
    const onJob = await runAction(threadId, cookie, {
      _action: "record-verdict",
      slotId,
      verdict: "passed",
    });
    expect(statusOf(onJob)).toBe(400);
    expect(dataOf(onJob)).toEqual({ error: enCommon.error.invalidSubmission });
    expect(first(await getDb().select().from(interviewSlots)).employerVerdict).toBeNull();
  });
});

describe("passing on a job with mutual interest before an interview", () => {
  const written = async () => ({
    candidacies: (await getDb().select().from(candidacies)).length,
    transitions: (await getDb().select().from(candidacyTransitions)).length,
    declines: (await getDb().select().from(matchDeclines)).length,
    deliveries: (await getDb().select().from(notificationDeliveries)).length,
  });
  const theJob = async (threadId: string) =>
    first(await getDb().select().from(threads).where(eq(threads.id, threadId)))
      .subjectRef as string;
  const passOn = (threadId: string, cookie: string, fields: Record<string, string>) =>
    runAction(threadId, cookie, { _action: "end-job-selection", ...fields });

  it("ends the pair's selection with the reason and the staff member as actor, tells the person, keeps the row with its state, and refuses a second pass", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedMutualConversation();
    const neighbour = await seedMutualConversation();
    for (const { threadId } of [own, neighbour])
      await seatAsEmployerParticipant(threadId, personId);
    const jobId = await theJob(own.threadId);
    expect((await runLoader(own.threadId, cookie)).detail.mutualJobs).toEqual([
      { jobId, jobTitle: expect.any(String), mutualSince: expect.any(Date), state: null },
    ]);

    // No reason, an id the chat does not hold, garbage: each refused, nothing written.
    const start = await written();
    const noReason = await passOn(own.threadId, cookie, { jobId });
    expect(statusOf(noReason)).toBe(400);
    expect(dataOf(noReason)).toEqual({ error: enStaffDecisions.declineReason.required });
    for (const other of [randomUUID(), "not-a-uuid"]) {
      const refused = await passOn(own.threadId, cookie, {
        jobId: other,
        declineKind: "requirements_unmet",
      });
      expect(statusOf(refused)).toBe(400);
      expect(dataOf(refused)).toEqual({ error: enCommon.error.invalidSubmission });
    }
    expect(await written()).toEqual(start);

    const fields = { jobId, declineKind: "requirements_unmet" };
    expect(await passOn(own.threadId, cookie, fields)).toEqual({
      ok: true,
      intent: "end-job-selection",
    });
    const staffToken = first(
      await t.db.select().from(persons).where(eq(persons.id, personId)),
    ).subjectToken;
    expect(await getDb().select().from(candidacies)).toMatchObject([
      { personId: own.candidatePersonId, state: "declined" },
    ]);
    expect(await getDb().select().from(candidacyTransitions)).toMatchObject([
      { toState: "declined", actorToken: staffToken, jobId, agreementId: null },
    ]);
    expect(await getDb().select().from(matchDeclines)).toMatchObject([
      { jobId, agreementId: null, kind: "requirements_unmet", decidedBy: personId },
    ]);
    const sent = (await getDb().select().from(notificationDeliveries)).filter(
      (row) => row.kind === "candidacy_stage_changed",
    );
    expect(new Set(sent.map((row) => row.recipientToken))).toEqual(new Set([own.candidateToken]));

    expect((await runLoader(own.threadId, cookie)).detail.mutualJobs).toMatchObject([
      { jobId, state: "declined" },
    ]);
    const after = await written();
    const again = await passOn(own.threadId, cookie, fields);
    expect(statusOf(again)).toBe(400);
    expect(dataOf(again)).toEqual({ error: enPipeline.refusal.invalid_transition });
    expect(await written()).toEqual(after);
    expect((await runLoader(neighbour.threadId, cookie)).detail.mutualJobs).toMatchObject([
      { state: null },
    ]);
  });

  it("refuses in a closed chat, writes nothing, and works again once the chat is open", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedMutualConversation();
    await seatAsEmployerParticipant(own.threadId, personId);
    const fields = { jobId: await theJob(own.threadId), declineKind: "requirements_unmet" };
    const close = (closedAt: Date | null) =>
      getDb().update(threads).set({ closedAt }).where(eq(threads.id, own.threadId));
    const start = await written();
    await close(new Date());
    const refused = await passOn(own.threadId, cookie, fields);
    expect(statusOf(refused)).toBe(400);
    expect(dataOf(refused)).toEqual({ error: enCommon.error.invalidSubmission });
    expect(await written()).toEqual(start);
    await close(null);
    expect(await passOn(own.threadId, cookie, fields)).toMatchObject({ ok: true });
  });

  it("answers with the required questions when a colleague's proposal opened the record first", async () => {
    const { personId } = await staffSession();
    const own = await seedMutualConversation();
    await seatAsEmployerParticipant(own.threadId, personId);
    const jobId = await theJob(own.threadId);
    await getDb()
      .insert(jobEvaluationForms)
      .values({
        jobId,
        organizationId,
        aspects: { doc: [{ type: "text", label: "Impression", required: true }], interview: [] },
      });
    // What the page's action does when the proposal commits after the page was read.
    await proposeConversationInterviewSlot(
      t.db,
      { organizationId },
      {
        topic: { kind: "job", jobId },
        personId: own.candidatePersonId,
        startsAt: futureSlotStart(24),
      },
    );
    expect(
      await endSelectionForEmployer(
        { organizationId },
        {
          personId,
          seat: { kind: "job", jobId, personId: own.candidatePersonId },
          decline: { kind: "requirements_unmet" },
        },
      ),
    ).toEqual({ refused: "required_unanswered" });
    expect(await getDb().select().from(candidacies)).toMatchObject([{ state: "applied" }]);
    expect(await getDb().select().from(matchDeclines)).toHaveLength(0);
  });

  it("two passes sent at once write one end", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedMutualConversation();
    await seatAsEmployerParticipant(own.threadId, personId);
    const fields = { jobId: await theJob(own.threadId), declineKind: "requirements_unmet" };
    const answers = await Promise.all([
      passOn(own.threadId, cookie, fields),
      passOn(own.threadId, cookie, fields),
    ]);
    expect(answers.filter((answer) => statusOf(answer) === 400)).toHaveLength(1);
    expect(await getDb().select().from(candidacyTransitions)).toHaveLength(1);
    expect(await getDb().select().from(matchDeclines)).toHaveLength(1);
  });

  it("neither shows nor ends a job kept to its assignees, for a colleague who reads the chat's later topic only", async () => {
    const assignee = await staffSession();
    const own = await seedMutualConversation();
    await seatAsEmployerParticipant(own.threadId, assignee.personId);
    const jobId = await theJob(own.threadId);
    const hidden = first(await t.db.select().from(jobs).where(eq(jobs.id, jobId)));
    const later = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Platform Lead",
          posting: { ...hidden.posting, title: "Platform Lead" },
          publishedAt: new Date(),
        })
        .returning(),
    );
    await saveJobPeople(
      t.db,
      { organizationId },
      {
        jobId,
        actorPersonId: assignee.personId,
        people: { owners: [assignee.personId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      t.db,
      { organizationId },
      { jobId, assigneeOnly: true, actorPersonId: assignee.personId },
    );
    await switchThreadTopic(t.db, {
      threadId: own.threadId,
      topic: { kind: "job", ref: later.id },
    });
    const colleague = await staffSession();
    expect((await runLoader(own.threadId, colleague.cookie)).detail.mutualJobs).toEqual([]);
    const fields = { jobId, declineKind: "requirements_unmet" };
    expect(statusOf(await passOn(own.threadId, colleague.cookie, fields))).toBe(400);
    // The write's own check, without the page's list in front of it.
    expect(
      await endSelectionForEmployer(
        { organizationId },
        {
          personId: colleague.personId,
          seat: { kind: "job", jobId, personId: own.candidatePersonId },
          decline: { kind: "requirements_unmet" },
        },
      ),
    ).toEqual({ refused: "job_not_available" });
    expect(await getDb().select().from(candidacies)).toHaveLength(0);
    expect(await passOn(own.threadId, assignee.cookie, fields)).toEqual({
      ok: true,
      intent: "end-job-selection",
    });
  });

  it("shows a person's withdrawal in the row and offers no interview proposal after it", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedMutualConversation();
    await seatAsEmployerParticipant(own.threadId, personId);
    const jobId = await theJob(own.threadId);
    await endSelection(
      getDb(),
      { side: "candidate", personId: own.candidatePersonId },
      { seat: { kind: "job", jobId, personId: own.candidatePersonId } },
    );
    const { detail } = await runLoader(own.threadId, cookie);
    expect(detail).toMatchObject({
      awaitsRenewedInterest: true,
      mutualJobs: [{ jobId, state: "withdrawn" }],
    });
    const late = await passOn(own.threadId, cookie, { jobId, declineKind: "requirements_unmet" });
    expect(statusOf(late)).toBe(400);
    expect(await getDb().select().from(matchDeclines)).toHaveLength(0);
  });

  it("takes no pass from the row once an interview is proposed: the selection's own page ends it", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedMutualConversation();
    await seatAsEmployerParticipant(own.threadId, personId);
    const jobId = await theJob(own.threadId);
    await proposeConversationInterviewSlot(
      getDb(),
      { organizationId },
      {
        topic: { kind: "job", jobId },
        personId: own.candidatePersonId,
        startsAt: futureSlotStart(20),
      },
    );
    expect((await runLoader(own.threadId, cookie)).detail.mutualJobs).toEqual([]);
    const refused = await passOn(own.threadId, cookie, {
      jobId,
      declineKind: "requirements_unmet",
    });
    expect(statusOf(refused)).toBe(400);
    expect(first(await getDb().select().from(candidacies)).state).toBe("applied");
  });
});

describe("passing on agreed terms before an interview", () => {
  /** A chat whose terms were answered with proceed, and no interview proposed. */
  async function seedAgreedChat(cookie: string, personId: string) {
    const seeded = await seedMutualConversation();
    await seatAsEmployerParticipant(seeded.threadId, personId);
    expect(await runAction(seeded.threadId, cookie, { _action: "record-agreement" })).toMatchObject(
      { ok: true },
    );
    const record = first(
      await getDb().select().from(agreements).where(eq(agreements.threadId, seeded.threadId)),
    );
    await answerAgreement(getDb(), {
      personToken: seeded.candidateToken,
      agreementId: record.id,
      answer: "proceed",
    });
    return { ...seeded, agreementId: record.id };
  }

  const counts = async () => ({
    candidacies: (await getDb().select().from(candidacies)).length,
    transitions: (await getDb().select().from(candidacyTransitions)).length,
    declines: (await getDb().select().from(matchDeclines)).length,
    deliveries: (await getDb().select().from(notificationDeliveries)).length,
  });

  it("loads the chat's agreed terms as running, records the pass with its reason and the staff member as actor, tells the person, and refuses a second pass", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedAgreedChat(cookie, personId);
    // A second person with agreed terms at the same company: never touched.
    const neighbour = await seedAgreedChat(cookie, personId);
    const before = await runLoader(own.threadId, cookie);
    expect(before.detail.agreedTerms).toEqual([
      {
        agreementId: own.agreementId,
        agreedAt: expect.any(Date),
        state: null,
        running: true,
        awaitsResult: false,
      },
    ]);
    expect(before.detail.candidacy).toBeNull();

    const start = await counts();
    // No reason, a stray id, another chat's terms: each refused, nothing written.
    const noReason = await runAction(own.threadId, cookie, {
      _action: "end-agreed-terms",
      agreementId: own.agreementId,
    });
    expect(statusOf(noReason)).toBe(400);
    expect(dataOf(noReason)).toEqual({ error: enStaffDecisions.declineReason.required });
    for (const agreementId of [neighbour.agreementId, randomUUID(), "not-a-uuid"]) {
      const refused = await runAction(own.threadId, cookie, {
        _action: "end-agreed-terms",
        agreementId,
        declineKind: "requirements_unmet",
      });
      expect(statusOf(refused)).toBe(400);
      expect(dataOf(refused)).toEqual({ error: enCommon.error.invalidSubmission });
    }
    expect(await counts()).toEqual(start);

    expect(
      await runAction(own.threadId, cookie, {
        _action: "end-agreed-terms",
        agreementId: own.agreementId,
        declineKind: "requirements_unmet",
      }),
    ).toEqual({ ok: true, intent: "end-agreed-terms" });
    const staffToken = first(
      await t.db.select().from(persons).where(eq(persons.id, personId)),
    ).subjectToken;
    expect(await getDb().select().from(candidacies)).toMatchObject([
      { personId: own.candidatePersonId, state: "declined" },
    ]);
    expect(await getDb().select().from(candidacyTransitions)).toMatchObject([
      { toState: "declined", actorToken: staffToken, agreementId: own.agreementId, jobId: null },
    ]);
    expect(await getDb().select().from(matchDeclines)).toMatchObject([
      {
        jobId: null,
        agreementId: own.agreementId,
        kind: "requirements_unmet",
        decidedBy: personId,
      },
    ]);
    const sent = (await getDb().select().from(notificationDeliveries)).filter(
      (row) => row.kind === "candidacy_stage_changed",
    );
    expect(sent.length).toBeGreaterThan(0);
    expect(new Set(sent.map((row) => row.recipientToken))).toEqual(new Set([own.candidateToken]));

    const after = await runLoader(own.threadId, cookie);
    expect(after.detail.agreedTerms).toMatchObject([
      { agreementId: own.agreementId, state: "declined", running: false },
    ]);
    expect(after.detail.candidacy).toMatchObject({ state: "declined" });
    const again = await runAction(own.threadId, cookie, {
      _action: "end-agreed-terms",
      agreementId: own.agreementId,
      declineKind: "requirements_unmet",
    });
    expect(statusOf(again)).toBe(400);
    expect(await getDb().select().from(candidacyTransitions)).toHaveLength(1);
    // The neighbour's terms still run.
    expect((await runLoader(neighbour.threadId, cookie)).detail.agreedTerms).toMatchObject([
      { agreementId: neighbour.agreementId, state: null, running: true },
    ]);
  });

  it("shows the person's withdrawal to staff in the chat without a notice, and takes no pass after it", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedAgreedChat(cookie, personId);
    const deliveriesBefore = new Set(
      (await getDb().select().from(notificationDeliveries)).map((row) => row.id),
    );
    await endSelection(
      getDb(),
      { side: "candidate", personId: own.candidatePersonId },
      { seat: { kind: "agreement", agreementId: own.agreementId }, actorToken: own.candidateToken },
    );
    // Nothing is addressed to the company's staff.
    // By id, not by position: the table is partitioned by month, so a read
    // without an order can return the new rows before the old ones.
    const sent = (await getDb().select().from(notificationDeliveries)).filter(
      (row) => !deliveriesBefore.has(row.id),
    );
    expect(sent.every((row) => row.addressedTo === "candidate")).toBe(true);
    const { detail } = await runLoader(own.threadId, cookie);
    expect(detail.candidacy).toMatchObject({ state: "withdrawn" });
    expect(detail.agreedTerms).toMatchObject([
      { agreementId: own.agreementId, state: "withdrawn", running: false },
    ]);
    const late = await runAction(own.threadId, cookie, {
      _action: "end-agreed-terms",
      agreementId: own.agreementId,
      declineKind: "requirements_unmet",
    });
    expect(statusOf(late)).toBe(400);
    expect(dataOf(late)).toEqual({ error: enCommon.error.invalidSubmission });
    // A page from before the withdrawal still holds the proposal form.
    const proposal = await runAction(own.threadId, cookie, {
      _action: "propose-slot",
      date: futureSlotStart(20).toISOString().slice(0, 10),
      start: "10:00",
      timeZone: "Asia/Tokyo",
    });
    expect(statusOf(proposal)).toBe(400);
    expect(dataOf(proposal)).toEqual({ error: enMessages.slots.withdrawnTermsNote });
    expect(await getDb().select().from(candidacyTransitions)).toHaveLength(1);
    expect(await getDb().select().from(matchDeclines)).toHaveLength(0);
  });

  it("neither shows nor ends terms agreed on a job kept to its assignees, for a colleague who reads the chat's later topic only", async () => {
    const recorder = await staffSession();
    const own = await seedAgreedChat(recorder.cookie, recorder.personId);
    // The job the terms were agreed on is now its one assignee's; the chat moves to a job all staff see.
    const agreedJob = first(await t.db.select().from(jobs));
    const laterJob = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Platform Lead",
          posting: { ...agreedJob.posting, title: "Platform Lead" },
          publishedAt: new Date(),
        })
        .returning(),
    );
    await saveJobPeople(
      t.db,
      { organizationId },
      {
        jobId: agreedJob.id,
        actorPersonId: recorder.personId,
        people: { owners: [recorder.personId], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      t.db,
      { organizationId },
      { jobId: agreedJob.id, assigneeOnly: true, actorPersonId: recorder.personId },
    );
    await switchThreadTopic(t.db, {
      threadId: own.threadId,
      topic: { kind: "job", ref: laterJob.id },
    });
    const colleague = await staffSession();
    const read = await runLoader(own.threadId, colleague.cookie);
    expect(read.recordOnly).toBe(false);
    expect(read.detail.agreedTerms).toEqual([]);
    const fields = { agreementId: own.agreementId, declineKind: "requirements_unmet" };
    const refused = await runAction(own.threadId, colleague.cookie, {
      _action: "end-agreed-terms",
      ...fields,
    });
    expect(statusOf(refused)).toBe(400);
    // The write's own check, without the page's list in front of it.
    expect(
      await endSelectionForEmployer(
        { organizationId },
        {
          personId: colleague.personId,
          seat: { kind: "agreement", agreementId: own.agreementId },
          decline: { kind: "requirements_unmet" },
        },
      ),
    ).toEqual({ refused: "agreement_not_available" });
    expect(await getDb().select().from(candidacies)).toHaveLength(0);
    // The staff member who recorded the terms still finds and ends them.
    expect((await runLoader(own.threadId, recorder.cookie)).detail.agreedTerms).toMatchObject([
      { agreementId: own.agreementId, running: true },
    ]);
    expect(
      await runAction(own.threadId, recorder.cookie, { _action: "end-agreed-terms", ...fields }),
    ).toEqual({ ok: true, intent: "end-agreed-terms" });
  });

  it("takes no pass from the terms' row while a completed interview waits for its result, nor from another company's staff", async () => {
    const { cookie, personId } = await staffSession();
    const own = await seedAgreedChat(cookie, personId);
    const startsAt = new Date(Date.now() + 86_400_000);
    const slot = await proposeConversationInterviewSlot(
      getDb(),
      { organizationId },
      {
        topic: { kind: "agreement", agreementId: own.agreementId },
        personId: own.candidatePersonId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 3_600_000),
      },
    );
    // A proposed interview: the terms' row still takes the pass (running, no result waits).
    expect((await runLoader(own.threadId, cookie)).detail.agreedTerms).toMatchObject([
      { state: "applied", running: true, awaitsResult: false },
    ]);
    const now = Date.now();
    await getDb()
      .update(interviewSlots)
      .set({
        status: "confirmed",
        candidateResponse: "accepted",
        respondedAt: new Date(now - 86_400_000),
        confirmedAt: new Date(now - 86_400_000),
        startsAt: new Date(now - 3 * 3_600_000),
        endsAt: new Date(now - 2 * 3_600_000),
      })
      .where(eq(interviewSlots.id, slot.id));
    expect((await runLoader(own.threadId, cookie)).detail.agreedTerms).toMatchObject([
      { state: "applied", running: true, awaitsResult: true },
    ]);
    const waiting = await runAction(own.threadId, cookie, {
      _action: "end-agreed-terms",
      agreementId: own.agreementId,
      declineKind: "requirements_unmet",
    });
    expect(statusOf(waiting)).toBe(400);
    expect(dataOf(waiting)).toEqual({ error: enCommon.error.invalidSubmission });
    expect(first(await getDb().select().from(candidacies)).state).toBe("applied");

    // Another company's staff member posts this chat's ids: the chat does not exist for them.
    const previous = { organizationId, inviterId };
    const other = first(
      await t.db
        .insert(organizations)
        .values({ name: "organization B", requireStaffTwoFactor: false })
        .returning(),
    );
    const otherInviter = first(
      await t.db
        .insert(persons)
        .values({
          name: "Other Inviter",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Other Inviter" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: other.id, personId: otherInviter.id, role: "admin" });
    organizationId = other.id;
    inviterId = otherInviter.id;
    const outsider = await staffSession();
    organizationId = previous.organizationId;
    inviterId = previous.inviterId;
    const foreign = await runAction(own.threadId, outsider.cookie, {
      _action: "end-agreed-terms",
      agreementId: own.agreementId,
      declineKind: "requirements_unmet",
    });
    expect(statusOf(foreign)).toBe(400);
    expect(dataOf(foreign)).toEqual({ error: enMessages.refusal.thread_not_found });
    expect(first(await getDb().select().from(candidacies)).state).toBe("applied");
    expect(await getDb().select().from(matchDeclines)).toHaveLength(0);
  });
});

describe("chat proposals", () => {
  /** The propose post with repeated `jobIds` fields (FormData appends). */
  async function runPropose(
    threadId: string,
    cookie: string,
    input: { jobIds: string[]; terms?: boolean; gpc?: boolean },
  ): Promise<unknown> {
    const form = new FormData();
    form.set("_action", "propose");
    for (const jobId of input.jobIds) form.append("jobIds", jobId);
    if (input.terms) form.set("terms", "1");
    const request = new Request(`http://localhost/messages/${threadId}`, {
      method: "POST",
      body: form,
      headers: { cookie, ...(input.gpc && { "Sec-GPC": "1" }), "accept-language": "en" },
    });
    const context = new RouterContextProvider();
    const params = { threadId };
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await action({ request, context, params } as unknown as Parameters<
        typeof action
      >[0]);
      return new Response(null);
    });
    return result;
  }

  async function seedProposableJob(title: string): Promise<string> {
    return first(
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
  }

  /** The engine's eligibility predicate admits the person only with material, a desired location and an intention. */
  async function makeProposable(candidatePersonId: string): Promise<void> {
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Candidate" },
          work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
          desiredLocations: ["JP-13"],
          mobility: "open_to_move",
          openToWork: true,
        },
      })
      .where(eq(persons.id, candidatePersonId));
  }

  it("records offered, notifies once, updates proposals and picker and rejects repeats with already_proposed", async () => {
    const { cookie, personId } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await makeProposable(candidatePersonId);
    const jobB = await seedProposableJob("Job B");
    const jobC = await seedProposableJob("Job C");
    // Any full staff member proposes — the hand is the pair's, not the
    // participant's (the reply gate stays the participant's alone).
    const before = await runLoader(threadId, cookie);
    expect(before.proposal?.options.map((option) => option.title).sort()).toEqual([
      "Founding Engineer",
      "Job B",
      "Job C",
    ]);
    // The fixture's chat was opened scout-style BEFORE the pair's proposal,
    // so that proposal already reads as a later one — closed (mutual).
    expect(before.detail.proposals.map((bundle) => [bundle.jobs.length, bundle.open])).toEqual([
      [1, false],
    ]);
    const proposalDeliveries = async () =>
      (await getDb().select().from(notificationDeliveries)).filter(
        (row) => row.kind === "proposal_received",
      );
    // The fixture's birth offer already delivered one.
    const deliveriesBefore = (await proposalDeliveries()).length;

    const calls = await recordSelectionCommits(onTestFinished);
    const result = await runPropose(threadId, cookie, { jobIds: [jobB, jobC], terms: true });
    expect(calls).toMatchObject([
      { event: "terms_proposed", personId: candidatePersonId, organizationId },
    ]);
    expect(result).toEqual({
      ok: true,
      intent: "propose",
      proposed: [
        { jobId: jobB, state: "waiting" },
        { jobId: jobC, state: "waiting" },
      ],
      proposedTerms: true,
    });
    const offered = await getDb()
      .select()
      .from(interests)
      .where(and(eq(interests.direction, "job_to_person"), eq(interests.kind, "offered")));
    // The birth's offer plus the two of this proposal, at one shared instant.
    expect(offered).toHaveLength(3);
    const later = offered.filter((row) => row.jobId !== null && [jobB, jobC].includes(row.jobId));
    expect(new Set(later.map((row) => row.occurredAt.getTime())).size).toBe(1);
    expect(new Set(later.map((row) => row.actorToken)).size).toBe(1);
    // ONE proposal_received for the whole proposal (jobs and terms together).
    expect(await proposalDeliveries()).toHaveLength(deliveriesBefore + 1);

    const after = await runLoader(threadId, cookie);
    expect(after.detail.proposals).toHaveLength(2);
    expect(after.detail.proposals[1]).toMatchObject({
      jobs: [
        { jobId: jobB, title: "Job B" },
        { jobId: jobC, title: "Job C" },
      ],
      terms: { agreementId: expect.any(String) },
      open: true,
    });
    expect(after.detail.proposals[1]?.actor?.personId).toBe(personId);
    expect(
      after.proposal?.options.map((option) => [option.title, option.current?.state ?? null]),
    ).toEqual(
      expect.arrayContaining([
        ["Job B", "waiting"],
        ["Job C", "waiting"],
      ]),
    );
    expect(after.proposal?.terms?.current?.state).toBe("waiting");

    const twice = await runPropose(threadId, cookie, { jobIds: [jobB] });
    expect(statusOf(twice)).toBe(400);
    expect(dataOf(twice)).toEqual({
      error: expect.stringContaining("This job is already proposed"),
    });
    // Zero writes on the refusal: the birth's two verbs plus this proposal's two rows.
    expect(await getDb().select().from(interests)).toHaveLength(4);
  });

  it("delivers the proposal without reporting the chat request with GPC", async () => {
    const { cookie } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await makeProposable(candidatePersonId);
    const calls = await recordSelectionCommits(onTestFinished);
    const sent = await runPropose(threadId, cookie, { jobIds: [], terms: true, gpc: true });
    expect(sent).toMatchObject({ ok: true, proposedTerms: true });
    expect(calls).toEqual([]);
  });

  it("rejects closed threads, missing candidates or threads and invalid submissions without writes", async () => {
    const { cookie } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await makeProposable(candidatePersonId);
    const jobB = await seedProposableJob("Job B");
    const rowsBefore = (await getDb().select().from(interests)).length;

    const empty = await runPropose(threadId, cookie, { jobIds: [] });
    expect(statusOf(empty)).toBe(400);
    const dup = await runPropose(threadId, cookie, { jobIds: [jobB, jobB] });
    expect(statusOf(dup)).toBe(400);
    const garbage = await runPropose(threadId, cookie, { jobIds: ["not-a-uuid"] });
    expect(statusOf(garbage)).toBe(400);

    const missing = await runPropose(randomUUID(), cookie, { jobIds: [jobB] });
    expect(statusOf(missing)).toBe(400);
    expect(dataOf(missing)).toEqual({ error: enMessages.refusal.thread_not_found });

    await getDb().update(threads).set({ closedAt: new Date() }).where(eq(threads.id, threadId));
    const closed = await runPropose(threadId, cookie, { jobIds: [jobB] });
    expect(statusOf(closed)).toBe(400);
    expect(dataOf(closed)).toEqual({ error: enMessages.refusal.thread_closed });
    // A closed chat also carries no picker.
    expect((await runLoader(threadId, cookie)).proposal).toBeNull();

    await getDb().update(threads).set({ closedAt: null }).where(eq(threads.id, threadId));
    await deletePerson(getDb(), candidatePersonId);
    const erased = await runPropose(threadId, cookie, { jobIds: [jobB] });
    expect(statusOf(erased)).toBe(400);
    expect(dataOf(erased)).toEqual({ error: enMessages.refusal.thread_not_found });
    expect((await runLoader(threadId, cookie)).proposal).toBeNull();
    expect((await getDb().select().from(interests)).length).toBeLessThanOrEqual(rowsBefore);
  });
});

describe("proposal eligibility in chat", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  /** A fake EE whose one question refuses the proposal alone; the room's route reads nothing else of it. */
  async function loadReservedBilling(
    gate = oneRelationshipGate(({ action }) =>
      action === "propose"
        ? {
            accepts: false,
            refusal: { reason: "test_ee_refusal", message: "test-ee refuses this one" },
          }
        : { accepts: true },
    ),
  ): Promise<void> {
    await loadInlineEdition((registry: EditionRegistry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(organizationRelationshipGateSlot, gate);
    });
  }

  it("passes through organization refusal with 409 without writing offers or terms", async () => {
    const { cookie } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Candidate" },
          work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
          desiredLocations: ["JP-13"],
        },
      })
      .where(eq(persons.id, candidatePersonId));
    const jobB = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Job B",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Job B",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    const offeredBefore = (await getDb().select().from(interests)).filter(
      (row) => row.kind === "offered",
    ).length;
    const agreementsBefore = (await getDb().select().from(agreements)).length;
    await loadReservedBilling();
    const refused = await runAction(threadId, cookie, {
      _action: "propose",
      jobIds: jobB,
      terms: "1",
    });
    expect(statusOf(refused)).toBe(409);
    // The module's own reason word, carried through verbatim into the fallback sentence.
    expect(dataOf(refused)).toEqual({
      error: enIntent.refusal.fallback.replace("{reason}", "test_ee_refusal"),
    });
    expect(
      (await getDb().select().from(interests)).filter((row) => row.kind === "offered"),
    ).toHaveLength(offeredBefore);
    expect(await getDb().select().from(agreements)).toHaveLength(agreementsBefore);
  });

  it("passes through job refusal with 409 without writing offers", async () => {
    const { cookie } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Candidate" },
          work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
          desiredLocations: ["JP-13"],
        },
      })
      .where(eq(persons.id, candidatePersonId));
    const jobB = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Job B",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Job B",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;
    const offeredBefore = (await getDb().select().from(interests)).filter(
      (row) => row.kind === "offered",
    ).length;
    const gate = oneRelationshipGate(({ jobId }) =>
      jobId === jobB
        ? {
            accepts: false,
            refusal: { reason: "test_ee_job_refusal", message: "test-ee closes this one job" },
          }
        : { accepts: true },
    );
    await loadReservedBilling(gate);
    const refused = await runAction(threadId, cookie, { _action: "propose", jobIds: jobB });
    expect(statusOf(refused)).toBe(409);
    expect(gate.calls.at(-1)).toMatchObject({ organizationId, action: "propose", jobId: jobB });
    expect(
      (await getDb().select().from(interests)).filter((row) => row.kind === "offered"),
    ).toHaveLength(offeredBefore);
  });
});

describe("pending proposal requests", () => {
  it("loads a candidate request and timestamp and clears both on proposal while retaining history", async () => {
    const { cookie } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await t.db
      .update(persons)
      .set({
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taro Candidate" },
          work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
          desiredLocations: ["JP-13"],
        },
      })
      .where(eq(persons.id, candidatePersonId));
    const jobB = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Job B",
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: "Job B",
            description: "Build the marketplace.",
            hiringOrganization: { name: "matchwire" },
          },
          publishedAt: new Date(),
        })
        .returning(),
    ).id;

    expect((await runLoader(threadId, cookie)).detail.proposalRequest).toBeNull();
    // The candidate's move (the same seam the candidate room's action calls).
    const asked = await requestProposal(getDb(), { personId: candidatePersonId, threadId });
    const open = await runLoader(threadId, cookie);
    expect(open.detail.proposalRequest).toEqual({
      requestId: asked.requestId,
      requestedAt: asked.requestedAt,
    });
    expect(open.detail.proposalRequestedAt).toEqual(asked.requestedAt);
    expect(open.detail.proposalRequests).toHaveLength(1);

    // The company answers by proposing from the chat: the request closes on
    // the same read, history keeps it.
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(await runAction(threadId, cookie, { _action: "propose", jobIds: jobB })).toMatchObject({
      ok: true,
      intent: "propose",
    });
    const after = await runLoader(threadId, cookie);
    expect(after.detail.proposalRequest).toBeNull();
    expect(after.detail.proposalRequestedAt).toBeNull();
    expect(after.detail.proposalRequests).toEqual([
      { requestId: asked.requestId, requestedAt: asked.requestedAt },
    ]);
  });
});

describe("intersecting interview availability in the room", () => {
  it("limits slotProposal to three keys without exposing candidate time outside the intersection", async () => {
    const { cookie, personId } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    // Inside the overlap's window: two days out, past the candidate's default
    // one-day boundary and well within the fourteen days after it.
    const HOUR = 3_600_000;
    const base = new Date(Math.ceil(Date.now() / HOUR) * HOUR + 48 * HOUR);
    const at = (hours: number) => new Date(base.getTime() + hours * HOUR);
    await addAvailabilitySlot(getDb(), {
      personId: candidatePersonId,
      startsAt: at(0),
      endsAt: at(4),
      source: "manual",
    });
    const evening = await addAvailabilitySlot(getDb(), {
      personId: candidatePersonId,
      startsAt: at(10),
      endsAt: at(12),
      source: "manual",
    });
    await addAvailabilitySlot(getDb(), {
      personId,
      startsAt: at(2),
      endsAt: at(6),
      source: "manual",
    });
    const data = await runLoader(threadId, cookie);
    // The loader's top-level key set is closed too: a sibling key is the
    // other door a list could take.
    expect(Object.keys(data).sort()).toEqual([
      "detail",
      "metaTitle",
      "proposal",
      "recordOnly",
      "sharedContacts",
      "slotProposal",
      "timeZone",
      "viewerPersonId",
    ]);
    expect(Object.keys(data.slotProposal ?? {}).sort()).toEqual(["basis", "basisNames", "overlap"]);
    expect(data.slotProposal).toEqual({
      basis: "viewer",
      basisNames: [],
      overlap: [{ startsAt: at(2).toISOString(), endsAt: at(4).toISOString() }],
    });
    const wire = JSON.stringify(data);
    expect(wire).not.toContain(evening.startsAt.toISOString());
    expect(wire).not.toContain(evening.id);
  });
});

describe("message-thread.slots-aside loader", () => {
  afterEach(() => {
    fragments.loads = {};
  });

  /** The room's one proposed slot, from the room (the employer's move, the record open). */
  async function proposeSlot(threadId: string, candidatePersonId: string): Promise<void> {
    const job = first(
      await t.db.select({ id: jobs.id }).from(jobs).where(eq(jobs.organizationId, organizationId)),
    );
    const startsAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await proposeConversationInterviewSlot(
      t.db,
      { organizationId },
      {
        topic: { kind: "job", jobId: job.id },
        personId: candidatePersonId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
      },
    );
    const detail = await runLoader(threadId, (await staffSession()).cookie);
    expect(detail.detail.interviewSlots.some((slot) => slot.status === "proposed")).toBe(true);
  }

  it("omits absent extension data and rejects purchase-credits as an unknown intent", async () => {
    const { cookie } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await proposeSlot(threadId, candidatePersonId);
    const detail = await runLoader(threadId, cookie);
    expect(Object.hasOwn(detail, messageThreadSlotsAsidePoint.id)).toBe(false);
    for (const key of Object.keys(detail)) expect(key).not.toMatch(/billing/i);
    const purchase = await runAction(threadId, cookie, {
      _action: "purchase-credits",
      priceId: "price_small",
    });
    const unknown = await runAction(threadId, cookie, { _action: "totally-unknown" });
    expect(statusOf(purchase)).toBe(400);
    expect(dataOf(purchase)).toEqual(dataOf(unknown));
    expect(dataOf(purchase)).toEqual({ error: enCommon.error.invalidSubmission });
  });

  it("passes organization, request URL and proposed slot status and exposes only non-null extension responses", async () => {
    const { cookie } = await staffSession();
    const { threadId, candidatePersonId } = await seedMutualConversation();
    await proposeSlot(threadId, candidatePersonId);
    const received: unknown[] = [];
    let answer: unknown = { marker: "x" };
    fragments.loads = {
      [messageThreadSlotsAsidePoint.id]: async (args: unknown) => {
        received.push(args);
        return answer;
      },
    };
    const query = "?mwBilling=success&mwBillingSession=cs_123";
    const detail = await runLoader(threadId, cookie, query);
    expect(received).toEqual([
      {
        organizationId,
        url: `http://localhost/messages/${threadId}${query}`,
        hasConfirmableProposedSlot: true,
      },
    ]);
    expect((detail as Record<string, unknown>)[messageThreadSlotsAsidePoint.id]).toEqual({
      marker: "x",
    });

    answer = null;
    const without = await runLoader(threadId, cookie);
    expect(Object.hasOwn(without, messageThreadSlotsAsidePoint.id)).toBe(false);
    expect(received).toHaveLength(2);
  });

  it("passes hasConfirmableProposedSlot false without slots", async () => {
    const { cookie } = await staffSession();
    const { threadId } = await seedMutualConversation();
    const received: unknown[] = [];
    fragments.loads = {
      [messageThreadSlotsAsidePoint.id]: async (args: unknown) => {
        received.push(args);
        return { marker: "y" };
      },
    };
    const detail = await runLoader(threadId, cookie);
    expect(received).toEqual([
      {
        organizationId,
        url: `http://localhost/messages/${threadId}`,
        hasConfirmableProposedSlot: false,
      },
    ]);
    expect((detail as Record<string, unknown>)[messageThreadSlotsAsidePoint.id]).toEqual({
      marker: "y",
    });
  });
});

describe("chat history after a topic moves to an inaccessible job (ADR-0149)", () => {
  const ASSIGNED_TITLE = "Assigned Role 2f6a";

  /** The mutual chat, turned to a job read by its one assignee alone, with one line written after. */
  async function seedTurnedConversation() {
    const seeded = await seedMutualConversation();
    const assignee = first(
      await t.db
        .select({ personId: threadParticipants.personId })
        .from(threadParticipants)
        .where(
          and(
            eq(threadParticipants.threadId, seeded.threadId),
            eq(threadParticipants.role, "employer"),
          ),
        ),
    ).personId;
    const assignedJob = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: ASSIGNED_TITLE,
          posting: {
            schemaVersion: JOB_POSTING_VERSION,
            title: ASSIGNED_TITLE,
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
        jobId: assignedJob,
        actorPersonId: assignee,
        people: { owners: [assignee], interviewers: [] },
      },
    );
    await setJobAssigneeOnly(
      t.db,
      { organizationId },
      { jobId: assignedJob, assigneeOnly: true, actorPersonId: assignee },
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    await switchThreadTopic(t.db, {
      threadId: seeded.threadId,
      topic: { kind: "job", ref: assignedJob },
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: seeded.threadId,
        senderPersonId: seeded.candidatePersonId,
        body: "Message after moving.",
      },
      "candidate",
    );
    return { ...seeded, assignee, assignedJob };
  }

  const writes = async () => ({
    messages: await t.db.select().from(messages),
    workstates: await t.db.select().from(threadWorkstates),
    agreements: await t.db.select().from(agreements),
    slots: await t.db.select().from(interviewSlots),
    interests: await t.db.select().from(interests),
  });

  it("returns earlier messages and recordOnly without action data or the inaccessible job", async () => {
    const { threadId, assignedJob, assignee } = await seedTurnedConversation();
    const { cookie, personId } = await staffSession();

    const read = await runLoader(threadId, cookie);
    expect(read.recordOnly).toBe(true);
    expect(read.detail.messages.map((message) => message.body)).toEqual([
      "I saw your profile and wanted to get in touch.",
    ]);
    expect(read.detail).toMatchObject({
      viewerCanReply: false,
      earlierTopics: [],
      workstate: { status: "closed", assigneePersonId: null },
    });
    expect(read.proposal).toBeNull();
    expect(read.slotProposal).toBeNull();
    const answer = JSON.stringify(read);
    expect(answer).not.toContain(assignedJob);
    expect(answer).not.toContain(ASSIGNED_TITLE);
    expect(answer).not.toContain("Message after moving.");

    // Staffed on the job the chat turned to, the same person reads the live chat.
    await saveJobPeople(
      t.db,
      { organizationId },
      {
        jobId: assignedJob,
        actorPersonId: assignee,
        people: { owners: [assignee], interviewers: [personId] },
      },
    );
    const live = await runLoader(threadId, cookie);
    expect(live.recordOnly).toBe(false);
    expect(live.detail.messages).toHaveLength(2);
    expect(live.detail.viewerCanReply).toBe(true);
    expect(JSON.stringify(live)).toContain(ASSIGNED_TITLE);
  });

  it("rejects every record-only write like a nonexistent thread without writing", async () => {
    const { threadId } = await seedTurnedConversation();
    const { cookie } = await staffSession();
    const before = await writes();
    const hands: Record<string, string>[] = [
      { _action: "reply", body: "Reply to the record." },
      { _action: "set-status", status: "in_progress" },
      { _action: "assign" },
      { _action: "unassign" },
      { _action: "record-agreement" },
      {
        _action: "propose-slot",
        date: futureSlotStart(20).toISOString().slice(0, 10),
        start: "10:00",
        timeZone: "Asia/Tokyo",
      },
      { _action: "propose", terms: "1" },
      { _action: "record-verdict", slotId: randomUUID(), verdict: "passed" },
      {
        _action: "end-agreed-terms",
        agreementId: randomUUID(),
        declineKind: "requirements_unmet",
      },
    ];
    const missing = randomUUID();
    for (const hand of hands) {
      const onRecord = await runAction(threadId, cookie, hand);
      const onNothing = await runAction(missing, cookie, hand);
      expect(statusOf(onRecord)).toBe(400);
      expect([hand._action, dataOf(onRecord)]).toEqual([hand._action, dataOf(onNothing)]);
    }
    expect(await writes()).toEqual(before);
  });
});
