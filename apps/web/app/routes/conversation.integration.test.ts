import { randomUUID } from "node:crypto";
import {
  answerAgreement,
  answerProposal,
  answerProposalTermsCore,
  candidacies,
  candidacyTransitions,
  closeDb,
  getDb,
  jobs,
  messages,
  notificationDeliveries,
  openThread,
  organizations,
  orgMemberships,
  passMatchCard,
  persons,
  postMessage,
  proposalRequests,
  proposeJobs,
  recordAgreement,
  recordProposalTermsCore,
  SHARING_END_GRACE_MS,
  staffRecordViewer,
  transitionCandidacy,
  withTransaction,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedConversationInterviewSlotForTest,
  seedEngineExposure,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  MESSAGE_BODY_MAX_LENGTH,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "../auth/candidate-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";
import enCommon from "../locales/en/common.json";
import { action as conversationAction, loader as conversationLoader } from "./conversation";

/**
 * With a real database (ADR-0056), the conversation room's own action and
 * loader: a reply answers with its intent and an over-ceiling reply is refused
 * before any write; the loader carries an open agreement until it is answered,
 * the proposal lines with their open answer, and a request for another job,
 * which stays one row while it is open.
 */

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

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
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
});

function cookieOf(headers: Headers): string {
  return headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
}

async function candidateSession(): Promise<{ cookie: string; personId: string }> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(new Request("http://localhost/signin"), {
    email,
    password: "correct horse battery",
  });
  if (!result.ok) throw new Error("candidate sign-up failed");
  const [person] = await t.db
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.email, email));
  if (person === undefined) throw new Error("person missing after sign-up");
  return { cookie: cookieOf(result.headers), personId: person.id };
}

/**
 * One received scout: employer + published job + job-subject thread with a pitch. `orgId` names the
 * employer that owns it — the inbox spans companies, so a fixture can put a thread under any of them.
 */
async function seedConversation(
  candidateId: string,
  orgId: string = organizationId,
): Promise<{ threadId: string; jobId: string; employerId: string }> {
  const employer = first(
    await t.db
      .insert(persons)
      .values({
        name: "Hiring Member",
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hiring Member" },
          // biome-ignore lint/suspicious/noExplicitAny: test fixture resume.
        } as any,
      })
      .returning(),
  );
  // The seated staff member holds the company's voice as an admin.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: orgId, personId: employer.id, role: "admin" });
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: orgId,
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
  );
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: orgId,
    subject: { kind: "job", ref: job.id },
    participants: [
      { personId: candidateId, role: "candidate" },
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
  return { threadId: thread.id, jobId: job.id, employerId: employer.id };
}

const statusOf = (result: unknown): number | undefined =>
  (result as { init?: { status?: number } }).init?.status;

/** Run one reply POST through the room's own action, in English for copy assertions. */
async function runReply(cookie: string, threadId: string, body: string): Promise<unknown> {
  const form = new FormData();
  form.set("_action", "reply");
  form.set("body", body);
  const request = new Request(`http://localhost/conversations/${threadId}`, {
    method: "POST",
    body: form,
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { conversationId: threadId };
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await conversationAction({
      request,
      context,
      params,
    } as unknown as Parameters<typeof conversationAction>[0]);
    return new Response(null);
  });
  return result;
}

describe("intent echoed on success", () => {
  it("returns ok and reply intent so the rail can identify the action", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedConversation(personId);

    const result = await runReply(cookie, threadId, "Can I work remotely?");
    expect(result).toEqual({ ok: true, intent: "reply" });
    // The reply itself landed beside the seeded pitch.
    expect(await getDb().select().from(messages)).toHaveLength(2);
  });
});

describe("reply limits (ADR-0153)", () => {
  it("over-ceiling reply body 400s with the length copy BEFORE the write seam — no new message row", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId } = await seedConversation(personId);

    const result = await runReply(cookie, threadId, "a".repeat(MESSAGE_BODY_MAX_LENGTH + 1));

    expect(statusOf(result)).toBe(400);
    expect((result as { data?: unknown }).data).toEqual({
      error: `Keep the message within ${MESSAGE_BODY_MAX_LENGTH} characters.`,
    });
    // The seeded scout pitch stays the thread's only message.
    expect(await getDb().select().from(messages)).toHaveLength(1);
  });
});

type ConversationLoaderData = Awaited<ReturnType<typeof conversationLoader>>;

async function runConversationLoader(
  cookie: string,
  threadId: string,
): Promise<ConversationLoaderData> {
  const request = new Request(`http://localhost/conversations/${threadId}`, {
    headers: { cookie, "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  const params = { conversationId: threadId };
  let result: ConversationLoaderData | undefined;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    result = await conversationLoader({
      request,
      context,
      params,
    } as unknown as Parameters<typeof conversationLoader>[0]);
    return new Response(null);
  });
  if (result === undefined) throw new Error("loader returned nothing");
  return result;
}

describe("agreement record links and agreed terms topics", () => {
  it("loads openAgreement and on proceed switches topics, records one event and removes the link", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, jobId, employerId } = await seedConversation(personId);
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    if (person === undefined) throw new Error("person missing");

    expect((await runConversationLoader(cookie, threadId)).openAgreement).toBeNull();
    const recorded = await recordAgreement(
      getDb(),
      { organizationId },
      { actorPersonId: employerId, threadId },
    );
    const waiting = await runConversationLoader(cookie, threadId);
    expect(waiting.openAgreement).toMatchObject({ id: recorded.agreementId });
    // The record's own instant renders no row: history keeps one sentence, at the answer.
    expect(waiting.events.some((event) => event.type === "agreementReached")).toBe(false);
    expect(waiting.detail.topic).toMatchObject({ kind: "job", jobId });

    await answerAgreement(getDb(), {
      personToken: person.subjectToken,
      agreementId: recorded.agreementId,
      answer: "proceed",
    });
    const agreed = await runConversationLoader(cookie, threadId);
    expect(agreed.openAgreement).toBeNull();
    expect(agreed.detail.topic).toMatchObject({
      kind: "agreement",
      agreementId: recorded.agreementId,
    });
    expect(agreed.detail.earlierTopics).toMatchObject([{ kind: "job", jobId }]);
    expect(agreed.detail.jobId).toBeNull();
    expect(agreed.job).toBeNull();
    const reached = agreed.events.filter((event) => event.type === "agreementReached");
    expect(reached).toHaveLength(1);
    expect(reached[0]).toMatchObject({ agreementId: recorded.agreementId });
    // No message was written by either move.
    expect(await getDb().select().from(messages)).toHaveLength(1);
  });

  it("removes only the link on decline without changing topic or adding events", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, jobId, employerId } = await seedConversation(personId);
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    if (person === undefined) throw new Error("person missing");
    const recorded = await recordAgreement(
      getDb(),
      { organizationId },
      { actorPersonId: employerId, threadId },
    );
    await answerAgreement(getDb(), {
      personToken: person.subjectToken,
      agreementId: recorded.agreementId,
      answer: "decline",
    });
    const declined = await runConversationLoader(cookie, threadId);
    expect(declined.openAgreement).toBeNull();
    expect(declined.detail.topic).toMatchObject({ kind: "job", jobId });
    expect(declined.events.some((event) => event.type === "agreementReached")).toBe(false);
  });
});

describe("starts independent terms chats with agreedTermsOpened and no agreementReached", () => {
  it("starts events with one agreedTermsOpened after interest in terms and shows an agreement topic without a link", async () => {
    const { cookie, personId } = await candidateSession();
    const employer = first(
      await getDb()
        .insert(persons)
        .values({
          name: "Hana Recruiter",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Recruiter" } },
        })
        .returning(),
    );
    const { agreementId } = await withTransaction(getDb(), (tx) =>
      recordProposalTermsCore(tx, {
        organizationId,
        personId,
        actorPersonId: employer.id,
        occurredAt: new Date("2026-07-01T00:00:00Z"),
      }),
    );
    const answered = await withTransaction(getDb(), (tx) =>
      answerProposalTermsCore(tx, {
        agreementId,
        personId,
        answer: "interested",
        occurredAt: new Date("2026-07-02T00:00:00Z"),
      }),
    );
    const born = await runConversationLoader(cookie, answered.threadId as string);
    expect(born.events.map((event) => event.type)).toEqual(["agreedTermsOpened"]);
    expect(born.events.some((event) => event.type === "agreementReached")).toBe(false);
    expect(born.detail.topic).toMatchObject({ kind: "agreement", agreementId });
    expect(born.detail.earlierTopics).toEqual([]);
    expect(born.detail.openedByMutualAt).not.toBeNull();
    expect(born.openAgreement).toBeNull();
    expect(born.job).toBeNull();
  });
});

describe("the date the sharing ends, in a chat on agreed terms", () => {
  it("names the date once the selection on the terms has ended, and no date before", async () => {
    const { cookie, personId } = await candidateSession();
    const employer = first(
      await getDb()
        .insert(persons)
        .values({
          name: "Hana Recruiter",
          resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Hana Recruiter" } },
        })
        .returning(),
    );
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" });
    const day = 24 * 60 * 60 * 1000;
    const { agreementId } = await withTransaction(getDb(), (tx) =>
      recordProposalTermsCore(tx, {
        organizationId,
        personId,
        actorPersonId: employer.id,
        occurredAt: new Date(Date.now() - 6 * day),
      }),
    );
    const answered = await withTransaction(getDb(), (tx) =>
      answerProposalTermsCore(tx, {
        agreementId,
        personId,
        answer: "interested",
        occurredAt: new Date(Date.now() - 5 * day),
      }),
    );
    const threadId = answered.threadId as string;

    // Agreed, no interview yet: nothing has ended.
    expect((await runConversationLoader(cookie, threadId)).shareEndsAt).toBeNull();

    const startsAt = new Date(Date.now() + 2 * day);
    const slot = await seedConversationInterviewSlotForTest(
      getDb(),
      { organizationId },
      {
        topic: { kind: "agreement", agreementId },
        personId,
        startsAt,
        endsAt: new Date(startsAt.getTime() + 60 * 60 * 1000),
      },
    );
    expect((await runConversationLoader(cookie, threadId)).shareEndsAt).toBeNull();

    await transitionCandidacy(getDb(), staffRecordViewer({ organizationId }), {
      candidacyId: slot.candidacyId,
      to: "withdrawn",
    });
    const endedAt = new Date(Date.now() - 4 * day);
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: endedAt })
      .where(eq(candidacies.id, slot.candidacyId));

    const ended = await runConversationLoader(cookie, threadId);
    expect(ended.shareEndsAt).toBe(
      new Date(endedAt.getTime() + SHARING_END_GRACE_MS).toISOString(),
    );
    // The chat has no job, so it still offers no door to a job's record.
    expect(ended.detail.jobId).toBeNull();
    expect(ended.engagement).toBeNull();

    // The 14 days are over and the hourly job has not run yet: the chat is
    // still open and names no date that has already passed.
    await t.db
      .update(candidacies)
      .set({ stateChangedAt: new Date(Date.now() - SHARING_END_GRACE_MS - 60_000) })
      .where(eq(candidacies.id, slot.candidacyId));
    const overdue = await runConversationLoader(cookie, threadId);
    expect(overdue.detail.closedAt).toBeNull();
    expect(overdue.shareEndsAt).toBeNull();
  });
});

describe("ending agreed terms from the chat", () => {
  async function runEnd(cookie: string, threadId: string, agreementId: string): Promise<unknown> {
    const form = new FormData();
    form.set("_action", "end-agreed-terms");
    form.set("agreementId", agreementId);
    const request = new Request(`http://localhost/conversations/${threadId}`, {
      method: "POST",
      body: form,
      headers: { cookie, "accept-language": "en" },
    });
    const context = new RouterContextProvider();
    const params = { conversationId: threadId };
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await conversationAction({
        request,
        context,
        params,
      } as unknown as Parameters<typeof conversationAction>[0]);
      return new Response(null);
    });
    return result;
  }

  /** Terms recorded in the chat and answered with proceed. */
  async function seedAgreed(personId: string, orgId: string = organizationId) {
    const seeded = await seedConversation(personId, orgId);
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    if (person === undefined) throw new Error("person missing");
    const recorded = await recordAgreement(
      getDb(),
      { organizationId: orgId },
      { actorPersonId: seeded.employerId, threadId: seeded.threadId },
    );
    await answerAgreement(getDb(), {
      personToken: person.subjectToken,
      agreementId: recorded.agreementId,
      answer: "proceed",
    });
    return { ...seeded, agreementId: recorded.agreementId, personToken: person.subjectToken };
  }

  it("the person ends their terms: the chat then shows them as withdrawn with the date the sharing ends, and a second post is refused without a write", async () => {
    const { cookie, personId } = await candidateSession();
    const own = await seedAgreed(personId);
    // Another person's terms at the same company, and this person's terms at another company.
    const neighbour = await candidateSession();
    const theirs = await seedAgreed(neighbour.personId);
    const otherOrgId = first(
      await t.db.insert(organizations).values({ name: "organization B" }).returning(),
    ).id;
    const elsewhere = await seedAgreed(personId, otherOrgId);

    const before = await runConversationLoader(cookie, own.threadId);
    expect(before.agreedTerms).toEqual([
      {
        agreementId: own.agreementId,
        agreedAt: expect.any(String),
        state: null,
        running: true,
      },
    ]);
    expect(before.shareEndsAt).toBeNull();

    // Somebody else's terms, and terms of another chat of mine, posted to this chat: refused, nothing written.
    for (const foreign of [theirs.agreementId, elsewhere.agreementId, "not-a-uuid"]) {
      const refused = await runEnd(cookie, own.threadId, foreign);
      expect(statusOf(refused)).toBe(400);
      expect(refused).toMatchObject({ data: { error: enCommon.error.invalidSubmission } });
    }
    expect(await t.db.select().from(candidacies)).toHaveLength(0);

    const deliveriesBefore = new Set(
      (await t.db.select().from(notificationDeliveries)).map((row) => row.id),
    );
    expect(await runEnd(cookie, own.threadId, own.agreementId)).toEqual({
      ok: true,
      intent: "end-agreed-terms",
    });
    expect(await t.db.select().from(candidacies)).toMatchObject([{ personId, state: "withdrawn" }]);
    expect(await t.db.select().from(candidacyTransitions)).toMatchObject([
      { toState: "withdrawn", actorToken: own.personToken, agreementId: own.agreementId },
    ]);
    // The company is not notified; the person's own notice is the only delivery.
    // By id, not by position: the table is partitioned by month, so a read
    // without an order can return the new rows before the old ones.
    const sent = (await t.db.select().from(notificationDeliveries)).filter(
      (row) => !deliveriesBefore.has(row.id),
    );
    expect(sent.every((row) => row.addressedTo === "candidate")).toBe(true);

    const after = await runConversationLoader(cookie, own.threadId);
    expect(after.agreedTerms).toMatchObject([
      { agreementId: own.agreementId, state: "withdrawn", running: false },
    ]);
    const endedAt = first(await t.db.select().from(candidacies)).stateChangedAt;
    // The pair still has its job topic's mutual interest but no selection on it, so the terms' end starts the 14 days.
    expect(after.shareEndsAt).toBe(
      new Date(endedAt.getTime() + SHARING_END_GRACE_MS).toISOString(),
    );

    const again = await runEnd(cookie, own.threadId, own.agreementId);
    expect(statusOf(again)).toBe(400);
    expect(await t.db.select().from(candidacyTransitions)).toHaveLength(1);
    // The neighbour's and the other company's terms still run.
    expect(
      (await runConversationLoader(neighbour.cookie, theirs.threadId)).agreedTerms,
    ).toMatchObject([{ agreementId: theirs.agreementId, running: true }]);
    expect((await runConversationLoader(cookie, elsewhere.threadId)).agreedTerms).toMatchObject([
      { agreementId: elsewhere.agreementId, running: true },
    ]);
  });
});

describe("subsequent proposals and links to decisions", () => {
  it("keeps a single proposed event after answering without answer labels, marking only pending proposals open", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, jobId, employerId } = await seedConversation(personId);
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    const [employer] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, employerId));
    if (person === undefined || employer === undefined) throw new Error("person missing");
    // The engine's eligibility predicate admits the person only with material
    // and a desired location — the proposal's own gate.
    await getDb()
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
      .where(eq(persons.id, personId));
    await seedEngineExposure(
      getDb(),
      { organizationId },
      { personToken: person.subjectToken, jobId },
    );
    const jobB = first(
      await getDb()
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

    expect((await runConversationLoader(cookie, threadId)).events.map((e) => e.type)).toEqual([
      "arrival",
    ]);
    // A proposal after the chat opened — the topic job (a ledger pair) AND
    // another job, plus the terms row, all at one instant.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const proposed = await proposeJobs(
      getDb(),
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [jobId, jobB],
        terms: true,
      },
    );
    const waiting = await runConversationLoader(cookie, threadId);
    const rows = waiting.events.filter((event) => event.type === "proposed");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      // Title order — the order the sentence reads them in.
      jobs: [
        { jobId, title: "Founding Engineer" },
        { jobId: jobB, title: "Job B" },
      ],
      terms: true,
      open: true,
      actorName: "Hiring Member",
    });
    // Suppress the duplicate “They proposed a job” entry for the current topic.
    expect(
      waiting.events.filter(
        (event) =>
          event.type === "timeline" &&
          event.entry.source === "interest" &&
          event.entry.direction === "job_to_person",
      ),
    ).toEqual([]);
    expect(waiting.detail.organizationId).toBe(organizationId);

    // Every row answered: the row stays, closed; the answer itself is nowhere in the events.
    for (const proposedJobId of [jobB, jobId]) {
      expect(await passMatchCard(getDb(), { personId, jobId: proposedJobId })).toMatchObject({
        proposalPassed: true,
      });
    }
    await answerProposal(getDb(), {
      personToken: person.subjectToken,
      organizationId,
      agreementId: proposed.terms?.agreementId as string,
      answer: "pass",
    });
    const answered = await runConversationLoader(cookie, threadId);
    const closedRows = answered.events.filter((event) => event.type === "proposed");
    expect(closedRows).toHaveLength(1);
    expect(closedRows[0]).toMatchObject({ open: false });
    expect(answered.events.filter((event) => event.type === "proposed")).toHaveLength(1);
  });
});

describe("requesting a different job proposal", () => {
  async function runRequest(cookie: string, threadId: string): Promise<unknown> {
    const form = new FormData();
    form.set("_action", "request-proposal");
    const request = new Request(`http://localhost/conversations/${threadId}`, {
      method: "POST",
      body: form,
      headers: { cookie, "accept-language": "en" },
    });
    const context = new RouterContextProvider();
    const params = { conversationId: threadId };
    let result: unknown;
    await i18nextMiddleware({ request, context, params } as never, async () => {
      result = await conversationAction({
        request,
        context,
        params,
      } as unknown as Parameters<typeof conversationAction>[0]);
      return new Response(null);
    });
    return result;
  }

  it("orders request and response events and rejects duplicate or foreign requests with 400 and no writes", async () => {
    const { cookie, personId } = await candidateSession();
    const { threadId, jobId, employerId } = await seedConversation(personId);
    const [person] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId));
    const [employer] = await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, employerId));
    if (person === undefined || employer === undefined) throw new Error("person missing");
    const requestRows = async () => await getDb().select().from(proposalRequests);

    // The move: one row, the loader reads it open, the record has its line.
    expect(await runRequest(cookie, threadId)).toEqual({ ok: true, intent: "request-proposal" });
    const [row] = await requestRows();
    expect(row).toMatchObject({ organizationId, personId, threadId });
    const asked = await runConversationLoader(cookie, threadId);
    expect(asked.detail.proposalRequest).toEqual({
      requestId: row?.id,
      requestedAt: row?.requestedAt,
    });
    expect(asked.events.map((event) => event.type)).toEqual(["arrival", "proposalRequested"]);
    expect(asked.events[1]).toMatchObject({ id: `proposalRequested:${row?.id}` });

    // A second request while one is open: the room's own words, no row.
    const again = await runRequest(cookie, threadId);
    expect(statusOf(again)).toBe(400);
    expect((again as { data?: unknown }).data).toEqual({
      error: "You already asked for another job. The request closes with their next proposal.",
    });
    expect(await requestRows()).toHaveLength(1);

    // Somebody else's chat: the one refusal, no row.
    const { personId: otherId } = await candidateSession();
    const other = await seedConversation(otherId);
    const foreign = await runRequest(cookie, other.threadId);
    expect(statusOf(foreign)).toBe(400);
    expect((foreign as { data?: unknown }).data).toEqual({
      error: "The request needs an open chat.",
    });
    expect(await requestRows()).toHaveLength(1);

    // The company's next proposal: the loader lays the request's line before
    // the proposal's (the fold that closes the request is packages/db's).
    await getDb()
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
      .where(eq(persons.id, personId));
    await seedEngineExposure(
      getDb(),
      { organizationId },
      { personToken: person.subjectToken, jobId },
    );
    const jobB = first(
      await getDb()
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
    await new Promise((resolve) => setTimeout(resolve, 5));
    await proposeJobs(
      getDb(),
      { organizationId },
      { actorToken: employer.subjectToken, personToken: person.subjectToken, jobIds: [jobB] },
    );
    const closed = await runConversationLoader(cookie, threadId);
    expect(closed.events.map((event) => event.type)).toEqual([
      "arrival",
      "proposalRequested",
      "proposed",
    ]);
  });
});
