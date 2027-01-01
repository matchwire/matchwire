import { randomUUID } from "node:crypto";
import {
  addCandidateRefusal,
  candidacies,
  requisitions,
  agreements,
  setDisclosurePolicy,
  matchCards,
  answerAgreement,
  consentRecords,
  proposeConversationInterviewSlot,
  recordAgreement,
  threadTopics,
  closeDb,
  confirmInterviewSlot,
  getCandidateProposalForPerson,
  interests,
  interviewSlots,
  jobs,
  openThread,
  organizations,
  orgMemberships,
  type Person,
  persons,
  notificationDeliveries,
  postMessage,
  proposeJobs,
  recordInterest,
  threadParticipants,
  threads,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  seedEngineExposure,
  type TestDb,
  truncateAll,
  openCandidacyForTest,
  seedInterviewSlotForTest,
} from "@matchwire/db/testing";
import {
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signUpCandidate } from "./auth/candidate-actions.server";
import { i18nextMiddleware } from "./i18n/i18next.server";
import enMessages from "./locales/en/messages.json";
import { action as decisionsAction, loader as decisionsLoader } from "./routes/decisions";
import { loader as decisionDetailLoader } from "./routes/decision-detail";
import { loader as homeLoader } from "./routes/home";
import { action as conversationAction } from "./routes/conversation";

/**
 * With a real database (ADR-0056), `/decisions` is the single candidate
 * decision route and validates input before dispatching to domain verbs. The
 * suite covers slot decisions and their compensation, numbered page navigation,
 * composed application records, indistinguishable detail 404s, and redirects
 * for completed decisions.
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

interface SignedInCandidate {
  cookie: string;
  personId: string;
  subjectToken: string;
}

async function signedInCandidate(): Promise<SignedInCandidate> {
  const email = `cand-${randomUUID()}@example.com`;
  const result = await signUpCandidate(
    new Request("http://localhost/signin", { headers: { "accept-language": "en" } }),
    { email, password: "correct horse battery" },
  );
  const hasSignUpFailed = !("ok" in result && result.ok);
  if (hasSignUpFailed) throw new Error("sign-up failed");
  const cookie = result.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");
  const rows = await t.db.select().from(persons).where(eq(persons.email, email));
  const person = rows.at(-1);
  if (person === undefined) throw new Error("sign-up anchored no person");
  // The realm-switching route applies its own onboarding gate, so fixtures must
  // represent candidates who have completed onboarding.
  await t.db.update(persons).set({ onboardedAt: new Date() }).where(eq(persons.id, person.id));
  return { cookie, personId: person.id, subjectToken: person.subjectToken };
}

async function seedPerson(name: string): Promise<Person> {
  return first(
    await t.db
      .insert(persons)
      .values({ name, resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } } })
      .returning(),
  );
}

async function seedJob(title = "Founding Engineer", company = organizationId): Promise<string> {
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: company,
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

/** An untriaged received scout for the person. */
async function seedOwnConversation(personId: string): Promise<{ threadId: string; jobId: string }> {
  const employer = await seedPerson("Hana Recruiter");
  // The seated staff member holds the company's voice as an admin.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  const jobId = await seedJob();
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId, role: "candidate" },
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
  return { threadId: thread.id, jobId };
}

async function seedOwnProposal(
  person: SignedInCandidate,
  titles: string[],
  options: { terms?: true } = {},
): Promise<{ jobIds: string[]; employerToken: string; agreementId: string | null }> {
  const employer = await seedPerson("Hana Recruiter");
  // The seated staff member holds the company's voice as an admin.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: employer.id, role: "admin" });
  // Match-ready (structured material, a desired location, an intention): the engine's
  // eligibility predicate admits the person, so the proposal lands instead
  // of refusing with cannot_propose; the desired salary feeds the card's match.
  await t.db
    .update(persons)
    .set({
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Taro Candidate" },
        skills: [{ name: "TypeScript", provenance: "provided" }],
        // Work experience satisfies the readiness check.
        work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
        desiredLocations: ["JP-13"],
        mobility: "open_to_move",
        openToWork: true,
        desiredSalaries: [{ currency: "JPY", min: 8_000_000, unit: "YEAR" }],
      },
    })
    .where(eq(persons.id, person.personId));
  const jobIds: string[] = [];
  for (const title of titles) jobIds.push(await seedJob(title));
  await seedEngineExposure(
    t.db,
    { organizationId },
    { personToken: person.subjectToken, jobId: jobIds[0] as string },
  );
  const proposed = await proposeJobs(
    t.db,
    { organizationId },
    {
      actorToken: employer.subjectToken,
      personToken: person.subjectToken,
      jobIds,
      ...(options.terms !== undefined && { terms: options.terms }),
    },
  );
  return {
    jobIds,
    employerToken: employer.subjectToken,
    agreementId: proposed.terms?.agreementId ?? null,
  };
}

/** Unresponded proposed slots on the person's own fresh candidacy (future by default; `startsAt` overrides per index). */
describe("decisions action when no time works (D-139)", () => {
  it("attaches the declineAll message only to the first declined slot", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 3);
    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "declineAll",
        declineSlotIds: seed.slotIds,
        availabilityNote: " Saturday mornings ",
      }),
    ).toEqual({ ok: true });
    const slots = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.candidacyId, seed.candidacyId));
    const byId = new Map(slots.map((slot) => [slot.id, slot]));
    expect(seed.slotIds.map((id) => byId.get(id)?.candidateResponse)).toEqual([
      "declined",
      "declined",
      "declined",
    ]);
    expect(seed.slotIds.map((id) => byId.get(id)?.candidateAvailabilityNote)).toEqual([
      "Saturday mornings",
      null,
      null,
    ]);
  });
});

describe("decisions action — the person's cancel of a confirmed interview (D-139)", () => {
  it("slotOp=cancel reaches the cancel entrance with the words trimmed onto the row; a blank line is nothing said; a still-proposed slot refuses slot_not_confirmed with zero writes", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 2);
    const [confirmed, proposed] = seed.slotIds;
    await confirmInterviewSlot(t.db, { organizationId }, { slotId: confirmed as string });

    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "cancel",
        cancelSlotId: proposed as string,
        availabilityNote: "   ",
      }),
    ).toEqual({ refused: "slot_not_confirmed" });
    const [stillProposed] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, proposed as string));
    expect(stillProposed).toMatchObject({ status: "proposed", candidateAvailabilityNote: null });

    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "cancel",
        cancelSlotId: confirmed as string,
        availabilityNote: " Saturday mornings ",
      }),
    ).toEqual({ ok: true });
    const [cancelled] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, confirmed as string));
    expect(cancelled).toMatchObject({
      status: "cancelled",
      cancelledBy: "candidate",
      cancelledByPersonId: session.personId,
      candidateAvailabilityNote: "Saturday mornings",
    });

    // The boundary: a garbage slot id never reaches the dispatcher.
    expect(
      await decide(session.cookie, { kind: "slot", slotOp: "cancel", cancelSlotId: "garbage" }),
    ).toEqual({ refused: "invalid_submission" });
  });
});

function slotStartsAt(index: number) {
  return new Date(Date.now() + (index + 14) * 86_400_000);
}

async function seedOwnSlots(
  personId: string,
  slotCount = 1,
  startsAt: (index: number) => Date = (index) => slotStartsAt(index),
): Promise<{ candidacyId: string; slotIds: string[]; jobId: string }> {
  const jobId = await seedJob();
  // The candidate's own interested verb (the meet record), then the record.
  const [person] = await t.db
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (person === undefined) throw new Error("seed person missing");
  await recordInterest(
    t.db,
    { organizationId },
    {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId,
    },
  );
  const { candidacy } = await openCandidacyForTest(t.db, { personId, jobId });
  const slotIds: string[] = [];
  for (let index = 0; index < slotCount; index++) {
    const slot = await seedInterviewSlotForTest(
      t.db,
      { organizationId },
      // Keep slots future-relative because freshness compares with real `now()`.
      { candidacyId: candidacy.id, startsAt: startsAt(index) },
    );
    slotIds.push(slot.id);
  }
  return { candidacyId: candidacy.id, slotIds, jobId };
}

function formRequest(cookie: string, fields: Record<string, string | string[]>): Request {
  const body = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") body.set(key, value);
    else for (const entry of value) body.append(key, entry);
  }
  return new Request("http://localhost/decisions", {
    method: "POST",
    body,
    headers: { cookie },
  });
}

/** Run a loader/action inside the real i18n middleware (getInstance(context)). */
async function runWithI18n<T>(
  request: Request,
  fn: (context: RouterContextProvider) => Promise<T>,
): Promise<T> {
  const context = new RouterContextProvider();
  let result!: T;
  await (
    i18nextMiddleware as unknown as (
      args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
  )({ request, context, params: {} }, async () => {
    result = await fn(context);
    return undefined;
  });
  return result;
}

type Unwrapped<T> = T extends { type: string; data: infer D } ? D : T;

function payloadOf<T>(result: T): Unwrapped<T> {
  const isWrappedData =
    typeof result === "object" &&
    result !== null &&
    "type" in result &&
    (result as { type: unknown }).type === "DataWithResponseInit";
  if (isWrappedData) {
    return (result as unknown as { data: Unwrapped<T> }).data;
  }
  return result as Unwrapped<T>;
}

const decide = async (cookie: string, fields: Record<string, string | string[]>) =>
  payloadOf(
    await decisionsAction({
      request: formRequest(cookie, { _action: "decide", ...fields }),
      params: {},
      context: new RouterContextProvider(),
    } as never),
  );

const loadDecisions = async (cookie: string, search = "") => {
  const result = await runWithI18n(
    new Request(`http://localhost/decisions${search}`, { headers: { cookie } }),
    (context) =>
      decisionsLoader({
        request: new Request(`http://localhost/decisions${search}`, { headers: { cookie } }),
        params: {},
        context,
      } as never),
  );
  // This suite exercises only the candidate branch of the realm union.
  const answer = payloadOf(result);
  if (answer.realm !== "candidate") throw new Error("expected the candidate view");
  return answer;
};

const loadDetail = async (cookie: string, kind: string, ref: string) =>
  runWithI18n(
    new Request(`http://localhost/decisions/${kind}/${ref}`, { headers: { cookie } }),
    (context) =>
      decisionDetailLoader({
        request: new Request(`http://localhost/decisions/${kind}/${ref}`, { headers: { cookie } }),
        params: { kind, ref },
        context,
      } as never),
  );

const personInterests = async (personToken: string) =>
  t.db
    .select()
    .from(interests)
    .where(
      and(eq(interests.organizationId, organizationId), eq(interests.personToken, personToken)),
    )
    .orderBy(asc(interests.createdAt), asc(interests.id));

describe("answers to terms without a job create a mutual match on interest and nothing on decline", () => {
  /** The company's terms proposal to the signed-in person — the row of the same one item. */
  async function seedOwnTerms(person: SignedInCandidate): Promise<string> {
    const employer = await seedPerson("Hana Recruiter");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" });
    const jobId = await seedJob("SRE");
    await seedEngineExposure(t.db, { organizationId }, { personToken: person.subjectToken, jobId });
    const proposed = await proposeJobs(
      t.db,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken: person.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    return proposed.terms?.agreementId as string;
  }

  it("tells the candidate why interest was refused and keeps the proposal in Decisions", async () => {
    const session = await signedInCandidate();
    const agreementId = await seedOwnTerms(session);
    await addCandidateRefusal(t.db, { personId: session.personId, refusedOrgId: organizationId });
    expect(
      await decide(session.cookie, {
        kind: "proposal",
        organizationId,
        agreementId,
        answer: "interested",
      }),
    ).toEqual({ refused: "refused_organization" });
    const queue = await loadDecisions(session.cookie);
    expect(queue.entries.find((entry) => entry.kind === "proposal")).toMatchObject({
      ref: organizationId,
      terms: { agreementId, answer: null },
    });
  });

  it("turns interest in terms into an agreement topic, clears the decision, records the proposal and sends one agreement_answered notice", async () => {
    const session = await signedInCandidate();
    const agreementId = await seedOwnTerms(session);
    const queue = await loadDecisions(session.cookie);
    const item = queue.entries.find((entry) => entry.kind === "proposal");
    expect(item).toMatchObject({ kind: "proposal", ref: organizationId });
    expect(item).not.toHaveProperty("jobs");
    expect(item?.kind === "proposal" ? item.terms : null).toMatchObject({
      agreementId,
      answer: null,
    });
    expect(
      await decide(session.cookie, {
        kind: "proposal",
        organizationId,
        agreementId,
        answer: "interested",
      }),
    ).toEqual({ ok: true, threadId: expect.any(String) });
    const [thread] = await t.db.select().from(threads);
    expect(thread).toMatchObject({ subjectKind: "agreement", subjectRef: agreementId });
    const topics = await t.db.select().from(threadTopics);
    expect(topics.map((topic) => [topic.kind, topic.ref])).toEqual([["agreement", agreementId]]);
    expect(await t.db.select().from(interests)).toEqual([]);
    expect(
      (await t.db.select().from(notificationDeliveries))
        .filter((delivery) => delivery.channel === "in_app")
        .map((delivery) => delivery.kind)
        .sort(),
    ).toEqual(["agreement_answered", "proposal_received"]);
    const after = await loadDecisions(session.cookie);
    expect(after.entries.filter((entry) => entry.kind === "proposal")).toEqual([]);
    expect(after.entries.filter((entry) => entry.kind === "agreement")).toEqual([]);
    const log = await loadDecisions(session.cookie, "?tab=log");
    expect(log.logEntries.map((record) => record.recordType)).toEqual(["agreement"]);
    expect(log.logEntries[0]).toMatchObject({ ref: agreementId, via: "proposal" });
    // The answered fold still resolves on the seat page, with the chat door.
    const seat = payloadOf(await loadDetail(session.cookie, "proposal", organizationId)) as {
      view: { open?: boolean; decision?: { terms: { answer: { threadId: string } } } } | null;
    };
    expect(seat.view?.open).toBe(false);
    expect(seat.view?.decision?.terms.answer.threadId).toBe(thread?.id);
    // Answered once: no open proposal remains for the row.
    expect(
      await decide(session.cookie, {
        kind: "proposal",
        organizationId,
        agreementId,
        answer: "pass",
      }),
    ).toEqual({ refused: "no_open_proposal" });
  });

  it("clears a decline without a thread, notice or history and rejects missing agreementId with 400 and no writes", async () => {
    const session = await signedInCandidate();
    const agreementId = await seedOwnTerms(session);
    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;
    for (const body of [
      { kind: "proposal", organizationId, jobId: randomUUID(), answer: "pass" },
      { kind: "proposal", organizationId, answer: "pass" },
    ]) {
      expect(await decide(session.cookie, body as Parameters<typeof decide>[1])).toEqual({
        refused: "invalid_submission",
      });
      expect(first(await t.db.select().from(agreements)).answer).toBeNull();
    }
    expect(
      await decide(session.cookie, {
        kind: "proposal",
        organizationId,
        agreementId,
        answer: "pass",
      }),
    ).toEqual({ ok: true });
    expect(first(await t.db.select().from(agreements))).toMatchObject({
      answer: "decline",
      threadId: null,
    });
    expect(await t.db.select().from(threads)).toEqual([]);
    expect((await t.db.select().from(notificationDeliveries)).length).toBe(deliveriesBefore);
    expect((await loadDecisions(session.cookie)).entries).toEqual([]);
    expect((await loadDecisions(session.cookie, "?tab=log")).logEntries).toEqual([]);
  });
});

describe("answers job proposals on match cards and handles terms per company without recording declines", () => {
  it("shows three job cards outside the proposal queue, opens chat on interest, silently clears declines and rejects job answers through proposal", async () => {
    const session = await signedInCandidate();
    const { jobIds } = await seedOwnProposal(session, ["SRE", "Platform", "SRM"]);
    const [jobA, jobB, jobC] = jobIds as [string, string, string];
    const proposedCards = async () => {
      const queue = await loadDecisions(session.cookie, "?tab=match");
      return queue.entries.flatMap((entry) =>
        entry.kind === "match" ? [[entry.jobId, entry.origin, entry.proposal !== null]] : [],
      );
    };

    // No item of kind proposal: one match card per proposed job, outside the round, every one waiting.
    const queue = await loadDecisions(session.cookie);
    expect(queue.entries.filter((entry) => entry.kind === "proposal")).toEqual([]);
    expect(queue.counts.proposal).toBe(0);
    expect(queue.counts.match).toBe(3);
    // One batch shares one instant, so the cards order by job id inside it —
    // the set is what the proposal promises.
    expect((await proposedCards()).map(([jobId]) => jobId).sort()).toEqual(
      [jobA, jobB, jobC].sort(),
    );
    expect(
      (await proposedCards()).every(([, origin, waits]) => origin === "proposal" && waits),
    ).toBe(true);
    // The card carries its own four-axis fit (the proposal item's match chips are not needed).
    const card = (await loadDecisions(session.cookie, "?tab=match")).entries[0];
    expect(card?.kind === "match" ? card.fit : null).toMatchObject({ salary: expect.any(String) });

    // Interested on the card: the pair folds mutual on the spot and the company's chat opens.
    expect(
      await decide(session.cookie, { kind: "match", jobId: jobA, answer: "interested" }),
    ).toEqual({ ok: true, mutual: true, final: true });
    expect(await t.db.select().from(threads)).toHaveLength(1);
    expect((await proposedCards()).map(([jobId]) => jobId).sort()).toEqual([jobB, jobC].sort());

    // Pass on the card: nothing enters history, nobody is notified, the other card stays.
    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;
    expect(await decide(session.cookie, { kind: "match", jobId: jobB, answer: "passed" })).toEqual({
      ok: true,
      final: true,
    });
    expect((await t.db.select().from(notificationDeliveries)).length).toBe(deliveriesBefore);
    const log = await loadDecisions(session.cookie, "?tab=log");
    // The interested that answered a proposal names the proposal in the log.
    expect(log.logEntries).toMatchObject([
      { recordType: "interest", outcome: "interested", via: "proposal", jobId: jobA },
    ]);
    expect((await proposedCards()).map(([jobId]) => jobId)).toEqual([jobC]);

    // Answering the same job again refuses: no open card stands for it.
    expect(await decide(session.cookie, { kind: "match", jobId: jobB, answer: "passed" })).toEqual({
      refused: "no_open_card",
    });

    // The proposal kind takes no job: the shape is refused and nothing is written —
    // the card is the one door, and the last card leaves through it.
    const beforeRetiredDoor = await personInterests(session.subjectToken);
    expect(
      await decide(session.cookie, {
        kind: "proposal",
        organizationId,
        jobId: jobC,
        answer: "pass",
      }),
    ).toEqual({ refused: "invalid_submission" });
    expect(await personInterests(session.subjectToken)).toEqual(beforeRetiredDoor);
    expect(await proposedCards()).toEqual([[jobC, "proposal", true]]);
    expect(await decide(session.cookie, { kind: "match", jobId: jobC, answer: "passed" })).toEqual({
      ok: true,
      final: true,
    });
    expect(await proposedCards()).toEqual([]);
    expect((await loadDecisions(session.cookie)).counts.match).toBe(0);
    expect((await personInterests(session.subjectToken)).map((row) => row.kind).sort()).toEqual([
      "interested",
      "offered",
      "offered",
      "offered",
      "passed",
      "passed",
    ]);
    // A company that proposed jobs alone has no seat — answered or not.
    const seat = (await loadDetail(session.cookie, "proposal", organizationId)) as {
      init?: { status?: number };
    };
    expect(seat.init?.status).toBe(404);

    // A pass leaves the company free to propose again: the same job stands as a fresh card.
    const [row] = await t.db
      .select({ token: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, session.personId));
    await proposeJobs(
      t.db,
      { organizationId },
      { actorToken: randomUUID(), personToken: row?.token as string, jobIds: [jobC] },
    );
    expect(await proposedCards()).toEqual([[jobC, "proposal", true]]);
    expect(
      (await loadDecisions(session.cookie)).entries.filter((entry) => entry.kind === "proposal"),
    ).toEqual([]);
  });

  it("returns open terms with a decision and no job rows, keeps answered details and returns 404 for job-only, missing or invalid proposals", async () => {
    const session = await signedInCandidate();
    const { agreementId } = await seedOwnProposal(session, ["SRE"], { terms: true });
    const queue = await loadDecisions(session.cookie);
    const item = queue.entries.find((entry) => entry.kind === "proposal");
    expect(item).toMatchObject({ kind: "proposal", ref: organizationId });
    expect(item).not.toHaveProperty("jobs");
    expect(queue.counts.proposal).toBe(1);
    type Seat = {
      view: {
        kind: string;
        open?: boolean;
        decision?: {
          waitingSince: Date | string;
          terms: { answer: unknown };
        };
      } | null;
    };
    const open = payloadOf(await loadDetail(session.cookie, "proposal", organizationId)) as Seat;
    expect(open.view?.kind).toBe("proposal");
    expect(open.view?.open).toBe(true);
    expect(open.view?.decision).not.toHaveProperty("jobs");
    expect(open.view?.decision?.terms).toMatchObject({ answer: null });
    const openRead = await getCandidateProposalForPerson(t.db, {
      personId: session.personId,
      organizationId,
    });
    const openArrival = openRead?.waitingSince?.toISOString();
    expect(openArrival).toBeDefined();
    expect(new Date(open.view?.decision?.waitingSince ?? 0).toISOString()).toBe(openArrival);
    expect(new Date(item?.waitingSince ?? 0).toISOString()).toBe(openArrival);

    // The terms answered: the item leaves the queue, the seat still resolves as the answered fold.
    expect(
      await decide(session.cookie, {
        kind: "proposal",
        organizationId,
        agreementId: agreementId as string,
        answer: "interested",
      }),
    ).toEqual({ ok: true, threadId: expect.any(String) });
    expect(
      (await loadDecisions(session.cookie)).entries.filter((entry) => entry.kind === "proposal"),
    ).toEqual([]);
    const answered = payloadOf(
      await loadDetail(session.cookie, "proposal", organizationId),
    ) as Seat;
    expect(answered.view?.kind).toBe("proposal");
    expect(answered.view?.open).toBe(false);
    expect(answered.view?.decision?.terms?.answer).toMatchObject({ kind: "interested" });
    const [termsRow] = await t.db
      .select({ recordedAt: agreements.recordedAt })
      .from(agreements)
      .where(eq(agreements.id, agreementId as string));
    expect(new Date(answered.view?.decision?.waitingSince ?? 0).toISOString()).toBe(
      termsRow?.recordedAt.toISOString(),
    );

    // Jobs alone make no seat: another person the company proposed a job to reads the same 404.
    const jobsOnly = await signedInCandidate();
    await seedOwnProposal(jobsOnly, ["Platform"]);
    for (const [cookie, ref] of [
      [jobsOnly.cookie, organizationId],
      [session.cookie, randomUUID()],
      [session.cookie, "not-a-uuid"],
    ] as const) {
      const result = (await loadDetail(cookie, "proposal", ref)) as {
        init?: { status?: number };
      };
      expect(result.init?.status, ref).toBe(404);
    }
  });

  it("accepts only organizationId, agreementId and answer at the Zod boundary and rejects jobId alone without writes", async () => {
    const session = await signedInCandidate();
    const { jobIds, agreementId } = await seedOwnProposal(session, ["SRE"], { terms: true });
    const malformed: Array<Record<string, string | string[]>> = [
      { kind: "proposal", organizationId, jobId: jobIds[0] as string, answer: "pass" },
      { kind: "proposal", organizationId, jobId: jobIds[0] as string, answer: "interested" },
      { kind: "proposal", organizationId, agreementId: agreementId as string },
      { kind: "proposal", organizationId, agreementId: agreementId as string, answer: "maybe" },
      { kind: "proposal", agreementId: agreementId as string, answer: "pass" },
    ];
    for (const fields of malformed) {
      expect(await decide(session.cookie, fields), JSON.stringify(fields)).toEqual({
        refused: "invalid_submission",
      });
    }
    expect(await personInterests(session.subjectToken)).toHaveLength(1);
  });
});

describe("reads existing consent before checking name disclosure per company on pages with matches", () => {
  const loadHome = async (cookie: string) => {
    const loaded = payloadOf(
      await runWithI18n(new Request("http://localhost/", { headers: { cookie } }), (context) =>
        homeLoader({
          request: new Request("http://localhost/", { headers: { cookie } }),
          params: {},
          context,
        } as never),
      ),
    );
    if (loaded.view !== "candidate") throw new Error("expected the candidate home");
    return loaded;
  };

  it("skips lookup without matches and defaults to disclosure unless a mutual match already disclosed the name", async () => {
    const session = await signedInCandidate();
    expect((await loadDecisions(session.cookie)).mutualOpensByOrganization).toBeNull();
    expect((await loadHome(session.cookie)).mutualOpensByOrganization).toBeNull();

    const { jobIds } = await seedOwnProposal(session, ["SRE", "Platform"]);
    const [jobA] = jobIds as [string, string];
    const policy = (policy: "on_match" | "private") =>
      setDisclosurePolicy(t.db, {
        personId: session.personId,
        actorPersonId: session.personId,
        subject: "email",
        policy,
      });
    await policy("on_match");
    const repeated = await loadDecisions(session.cookie, "?tab=match");
    expect(repeated.interestPreviews).toEqual({
      [organizationId]: { name: "opens", email: "opens", phone: "unavailable", documents: [] },
    });
    expect(repeated.mutualOpensByOrganization).toEqual({
      [organizationId]: true,
    });
    expect((await loadHome(session.cookie)).mutualOpensByOrganization).toEqual({
      [organizationId]: true,
    });

    // The interested on one proposed card completes the mutual on the spot and
    // opens the name to the company (default on_match) — the other card of the
    // same company now reads the record first (D-040): nothing to name.
    expect(
      await decide(session.cookie, { kind: "match", jobId: jobA, answer: "interested" }),
    ).toEqual({ ok: true, mutual: true, final: true });
    expect((await loadDecisions(session.cookie, "?tab=match")).mutualOpensByOrganization).toEqual({
      [organizationId]: false,
    });
    expect((await loadHome(session.cookie)).mutualOpensByOrganization).toEqual({
      [organizationId]: false,
    });
    await policy("private");
    const other = first(await t.db.insert(organizations).values({ name: "Other" }).returning()).id;
    const jobId = await seedJob("Engineer", other);
    await t.db
      .insert(matchCards)
      .values({ personId: session.personId, organizationId: other, jobId, round: 1, position: 0 });
    for (const page of [
      await loadDecisions(session.cookie, "?tab=match"),
      await loadHome(session.cookie),
    ]) {
      expect(page.interestPreviews).toEqual({
        [organizationId]: { name: "open", email: "open", phone: "unavailable", documents: [] },
        [other]: { name: "opens", email: "private", phone: "unavailable", documents: [] },
      });
      expect(page.mutualOpensByOrganization).toEqual({ [organizationId]: false, [other]: true });
    }
  });

  it("checks proposal-only pages in three loaders and records consent on interest before clearing disclosure", async () => {
    const session = await signedInCandidate();
    const employer = await seedPerson("Hana Recruiter");
    await t.db
      .insert(orgMemberships)
      .values({ organizationId, personId: employer.id, role: "admin" });
    const jobId = await seedJob("SRE");
    await seedEngineExposure(
      t.db,
      { organizationId },
      { personToken: session.subjectToken, jobId },
    );
    const proposed = await proposeJobs(
      t.db,
      { organizationId },
      {
        actorToken: employer.subjectToken,
        personToken: session.subjectToken,
        jobIds: [],
        terms: true,
      },
    );
    const agreementId = proposed.terms?.agreementId as string;

    // No match card anywhere: the proposal card alone pays the read.
    const queue = await loadDecisions(session.cookie);
    expect(queue.entries.map((entry) => entry.kind)).toEqual(["proposal"]);
    expect(queue.interestPreviews).toBeNull();
    expect(queue.mutualOpensByOrganization).toEqual({ [organizationId]: true });
    expect((await loadHome(session.cookie)).mutualOpensByOrganization).toEqual({
      [organizationId]: true,
    });
    const seat = payloadOf(await loadDetail(session.cookie, "proposal", organizationId)) as {
      view: { open?: boolean; mutualOpensName?: boolean } | null;
    };
    expect(seat.view).toMatchObject({ open: true, mutualOpensName: true });

    expect(
      await decide(session.cookie, {
        kind: "proposal",
        organizationId,
        agreementId,
        answer: "interested",
      }),
    ).toEqual({ ok: true, threadId: expect.any(String) });
    const grants = await t.db.select().from(consentRecords);
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({
      personToken: session.subjectToken,
      granteeOrganizationId: organizationId,
      kind: "granted",
      level: "full",
      grantTrigger: "mutual_interest",
    });
    // The answered seat reads the record first: nothing left to name.
    const after = payloadOf(await loadDetail(session.cookie, "proposal", organizationId)) as {
      view: { open?: boolean; mutualOpensName?: boolean } | null;
    };
    expect(after.view).toMatchObject({ open: false, mutualOpensName: false });
    expect((await loadDecisions(session.cookie)).mutualOpensByOrganization).toBeNull();
  });
});

describe("decisions action lifecycle", () => {
  it("rejects kind=meet with 400 invalid_submission even for an owned pending chat without writing interests", async () => {
    const session = await signedInCandidate();
    const conversation = await seedOwnConversation(session.personId);
    for (const decision of ["accept", "decline"]) {
      expect(
        await decide(session.cookie, { kind: "meet", threadId: conversation.threadId, decision }),
      ).toEqual({ refused: "invalid_submission" });
    }
    expect(await personInterests(session.subjectToken)).toEqual([]);
    // The chat stays what it was: no decision, and nothing in the log.
    const data = await loadDecisions(session.cookie);
    expect(data.entries).toEqual([]);
    expect((await loadDecisions(session.cookie, "?tab=log")).logEntries).toEqual([]);
  });

  it("returns 400 invalid_submission before dispatch or writes on Zod validation failure", async () => {
    const session = await signedInCandidate();
    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "respond",
        respondSlotId: "garbage",
        response: "accepted",
      }),
    ).toEqual({ refused: "invalid_submission" });
    expect(await decide(session.cookie, { kind: "nope" })).toEqual({
      refused: "invalid_submission",
    });
    expect(await personInterests(session.subjectToken)).toEqual([]);
  });

  it("accepts one slot, declines the rest and undoes with the opposite response to the same slot", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 3);
    const [chosen, ...rest] = seed.slotIds;

    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "choose",
        chooseSlotId: chosen as string,
        declineSlotIds: rest,
      }),
    ).toEqual({ ok: true });
    const slots = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.candidacyId, seed.candidacyId));
    expect(slots.find((slot) => slot.id === chosen)?.candidateResponse).toBe("accepted");
    for (const other of rest) {
      expect(slots.find((slot) => slot.id === other)?.candidateResponse).toBe("declined");
    }

    // Once every slot has a response, the slot decision leaves its tab.
    expect((await loadDecisions(session.cookie)).counts.slot).toBe(0);

    // Undo responds oppositely to the selected slot (latest response wins).
    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "respond",
        respondSlotId: chosen as string,
        response: "declined",
      }),
    ).toEqual({ ok: true });
    const [undone] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, chosen as string));
    expect(undone?.candidateResponse).toBe("declined");
  });
});

describe("decision tabs by kind and numbered pages", () => {
  it("reaches all 105 waiting decisions and 210 records while keeping the newest three on the rail", async () => {
    const { cookie, personId } = await signedInCandidate();
    const rows = Array.from({ length: 105 }, (_, index) => ({
      id: randomUUID(),
      jobId: randomUUID(),
      requisitionId: randomUUID(),
      answeredId: randomUUID(),
      title: `Role ${index}`,
    }));
    const now = Date.now();
    const appliedAt = new Date(now - 86_400_000);
    await t.db.insert(jobs).values(
      rows.map(({ jobId, title }) => ({
        organizationId,
        id: jobId,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
      })),
    );
    await t.db.insert(requisitions).values(
      rows.map(({ jobId, requisitionId }) => ({
        id: requisitionId,
        organizationId,
        jobId,
      })),
    );
    await t.db.insert(candidacies).values(
      rows.map(({ id, requisitionId }) => ({
        organizationId,
        id,
        personId,
        requisitionId,
        state: "applied" as const,
        appliedAt,
        stateChangedAt: appliedAt,
      })),
    );
    // One unanswered slot per application. The earlier answers and applications
    // form two groups of records tied by time across page boundaries.
    await t.db.insert(interviewSlots).values(
      rows.flatMap(({ id, answeredId }, index) => [
        {
          organizationId,
          candidacyId: id,
          startsAt: slotStartsAt(index + 1),
          createdAt: new Date(now - 1000 + index),
        },
        {
          organizationId,
          candidacyId: id,
          id: answeredId,
          startsAt: slotStartsAt(index),
          createdAt: appliedAt,
          candidateResponse: "declined" as const,
          respondedAt: new Date(now - 2000),
        },
      ]),
    );
    const records = [
      ...rows.map((row) => row.answeredId).sort(),
      ...rows.map((row) => row.id).sort(),
    ];
    for (let page = 1; page <= 11; page++) {
      const result = await loadDecisions(cookie, `?tab=slot&page=${page}`);
      expect(result).toMatchObject({ page, pageCount: 11, kindTotal: 105 });
      expect(result.entries.map((entry) => entry.ref)).toEqual(
        rows.slice((page - 1) * 10, page * 10).map((row) => row.id),
      );
    }
    for (let page = 1; page <= 21; page++) {
      const result = await loadDecisions(cookie, `?tab=log&logPage=${page}`);
      expect(result).toMatchObject({ logPage: page, logPageCount: 21, logTotal: 210 });
      expect(result.logEntries.map((entry) => entry.ref)).toEqual(
        records.slice((page - 1) * 10, page * 10),
      );
      expect(result.railRecords.map((entry) => entry.ref)).toEqual(records.slice(0, 3));
    }
  });

  it("splits 11 slots into 10 and 1 without duplicate keys, clamps pages and defaults obsolete tabs to the first populated kind", async () => {
    const session = await signedInCandidate();
    // Eleven slot decisions (one candidacy each), and one chat with no verb
    // of the person's — no decision at all.
    for (let index = 0; index < 11; index++) {
      await seedOwnSlots(session.personId, 1);
    }
    await seedOwnConversation(session.personId);

    const page1 = await loadDecisions(session.cookie, "?page=1");
    expect(page1.tab).toBe("slot");
    expect(page1.tabs).toEqual(["slot"]);
    expect(page1.counts.slot).toBe(11);
    expect(page1.kindTotal).toBe(11);
    expect(page1.pageCount).toBe(2);
    expect(page1.entries).toHaveLength(10);
    expect(page1.entries.every((entry) => entry.kind === "slot")).toBe(true);

    const page2 = await loadDecisions(session.cookie, "?tab=slot&page=2");
    expect(page2.entries).toHaveLength(1);
    const keys = [...page1.entries, ...page2.entries].map((entry) => `${entry.kind}:${entry.ref}`);
    expect(new Set(keys).size).toBe(11);

    const clamped = await loadDecisions(session.cookie, "?tab=slot&page=99");
    expect(clamped.page).toBe(2);
    expect(clamped.entries).toHaveLength(1);

    // A retired kind's token and a garbage token fall back to the first
    // standing kind; a standing kind's tab named at zero stays open (the
    // tab the person just emptied), with its own empty page.
    expect((await loadDecisions(session.cookie, "?tab=meet")).tab).toBe("slot");
    expect((await loadDecisions(session.cookie, "?tab=garbage")).tab).toBe("slot");
    const emptied = await loadDecisions(session.cookie, "?tab=frame");
    expect(emptied.tab).toBe("frame");
    expect(emptied.tabs).toEqual(["slot", "frame"]);
    expect(emptied.kindTotal).toBe(0);
    expect(emptied.entries).toEqual([]);
    expect((await loadDecisions(session.cookie, "?tab=log")).tab).toBe("log");
  });

  it("preserves interest in seeded history and omits chat without a thread", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 1); // the seed writes the interested row

    const log = await loadDecisions(session.cookie, "?tab=log");
    const composed = log.logEntries.find(
      (record) => record.recordType === "interest" && record.jobId === seed.jobId,
    );
    expect(composed).toMatchObject({
      recordType: "interest",
      outcome: "interested",
    });
    expect(log.interestThreadByJob[seed.jobId]).toBeUndefined();
  });
});

describe("candidate decision writes", () => {
  it("rejects room triage with 400 and no writes", async () => {
    const session = await signedInCandidate();
    const viaThread = await seedOwnConversation(session.personId);

    // The scout thread accepts only reply actions. A forged legacy accept action
    // is invalid and cannot create an interest row.
    const form = new FormData();
    form.set("_action", "accept");
    const result = await runWithI18n(
      new Request(`http://localhost/conversations/${viaThread.threadId}`, {
        headers: { cookie: session.cookie },
      }),
      (context) =>
        conversationAction({
          request: new Request(`http://localhost/conversations/${viaThread.threadId}`, {
            method: "POST",
            body: form,
            headers: { cookie: session.cookie },
          }),
          params: { threadId: viaThread.threadId },
          context,
        } as never),
    );
    const isDataWithResponseInit =
      typeof result === "object" && result !== null && "init" in result;
    const status = isDataWithResponseInit
      ? (result as { init: { status?: number } | null }).init?.status
      : undefined;
    expect(status).toBe(400);
    expect(payloadOf(result)).toHaveProperty("error");

    // The removed path writes zero rows.
    expect(await personInterests(session.subjectToken)).toEqual([]);
  });
});

describe("decision detail loader", () => {
  it("includes job facts in slot details", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 1);

    const data = payloadOf(await loadDetail(session.cookie, "slot", seed.candidacyId));
    if (data.view === null || data.view.kind !== "slot") {
      throw new Error("expected the slot view");
    }
    expect(data.view.job).toMatchObject({
      title: "Founding Engineer",
      summary: "Build the marketplace.",
      published: true,
    });
  });

  it("matches list time, company and slots with and without _panel=1", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 2);
    const queue = await loadDecisions(session.cookie);
    const entry = queue.entries.find((candidate) => candidate.kind === "slot");
    if (entry?.kind !== "slot") throw new Error("expected the slot entry");
    const listArrival = new Date(entry.waitingSince).toISOString();
    expect(new Date(listArrival).getTime()).toBeGreaterThan(0);
    expect(entry.subject.companyName).toBe("organization A");

    for (const search of ["", "?_panel=1"]) {
      const url = `http://localhost/decisions/slot/${seed.candidacyId}${search}`;
      const request = new Request(url, { headers: { cookie: session.cookie } });
      const data = payloadOf(
        await runWithI18n(request, (context) =>
          decisionDetailLoader({
            request,
            params: { kind: "slot", ref: seed.candidacyId },
            context,
          } as never),
        ),
      ) as {
        view: {
          kind: string;
          decision?: {
            waitingSince: Date | string;
            subject: { companyName: string };
            slots: { slotId: string }[];
          };
        } | null;
      };
      expect(data.view?.kind, search).toBe("slot");
      expect(new Date(data.view?.decision?.waitingSince ?? 0).toISOString(), search).toBe(
        listArrival,
      );
      expect(data.view?.decision?.subject.companyName, search).toBe(entry.subject.companyName);
      expect(
        data.view?.decision?.slots.map((slot) => slot.slotId),
        search,
      ).toEqual(entry.slots.map((slot) => slot.slotId));
    }
  });

  it("omits candidacies with only past unanswered slots and renders their details collapsed", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 1, () => new Date(Date.now() - 86_400_000));
    expect(
      (await loadDecisions(session.cookie)).entries.filter((entry) => entry.kind === "slot"),
    ).toEqual([]);
    const data = payloadOf(await loadDetail(session.cookie, "slot", seed.candidacyId)) as {
      view: { kind: string } | null;
    };
    expect(data.view?.kind).toBe("fold");
  });

  it("redirects match decisions to job pages and returns 404 for invalid references", async () => {
    const session = await signedInCandidate();
    const jobId = await seedJob();
    // The loader THROWS the redirect (the router's convention), so it is caught.
    const moved = await loadDetail(session.cookie, "match", jobId).catch((thrown) => thrown);
    expect(moved).toBeInstanceOf(Response);
    expect((moved as Response).status).toBe(302);
    expect((moved as Response).headers.get("location")).toBe(`/search/${jobId}`);
    const garbage = (await loadDetail(session.cookie, "match", "not-a-job")) as unknown as {
      init: { status: number } | null;
      data: { view: unknown };
    };
    expect(garbage.init?.status).toBe(404);
    expect(garbage.data.view).toBeNull();
  });

  it("returns the same 404 for invalid kinds, malformed or foreign references and obsolete meeting decisions", async () => {
    const session = await signedInCandidate();
    const foreign = (await seedOwnConversation((await seedPerson("Colleague")).id)).threadId;
    const own = (await seedOwnConversation(session.personId)).threadId;

    const expect404 = async (kind: string, ref: string) => {
      // Return `view: null` with 404 so the shell can render an indistinguishable
      // not-found state without an existence oracle.
      const result = (await loadDetail(session.cookie, kind, ref)) as unknown as {
        init: { status: number } | null;
        data: { view: unknown };
      };
      expect(result.init?.status).toBe(404);
      expect(result.data.view).toBeNull();
    };
    await expect404("nope", randomUUID());
    await expect404("meet", "not-a-uuid");
    await expect404("meet", randomUUID());
    await expect404("meet", foreign);
    // The person's OWN undecided chat is no seat either: the kind's seat is gone.
    await expect404("meet", own);
    await expect404("continue", randomUUID());
    await expect404("slot", randomUUID());
  });

  it("returns 200 and collapsed details with state, last transition and engagement link for fully answered slots (R4)", async () => {
    const session = await signedInCandidate();
    const seed = await seedOwnSlots(session.personId, 1);
    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "respond",
        respondSlotId: seed.slotIds[0] as string,
        response: "accepted",
      }),
    ).toEqual({ ok: true });

    const data = payloadOf(await loadDetail(session.cookie, "slot", seed.candidacyId)) as {
      view: {
        kind: string;
        fold?: { state: { family: string; state?: string }; room: { href: string } | null };
      } | null;
    };
    expect(data.view?.kind).toBe("fold");
    expect(data.view?.fold?.state.family).toBe("candidacy");
    expect(data.view?.fold?.room?.href).toMatch(/^\/engagements\//);
  });
});

async function seedOwnAgreement(
  personId: string,
): Promise<{ agreementId: string; threadId: string; jobId: string }> {
  const { threadId, jobId } = await seedOwnConversation(personId);
  const [employer] = await t.db
    .select({ personId: threadParticipants.personId })
    .from(threadParticipants)
    .where(and(eq(threadParticipants.threadId, threadId), eq(threadParticipants.role, "employer")));
  if (employer === undefined) throw new Error("no employer participant");
  // The recorder is already full staff — seedOwnConversation seats them as an
  // admin — so the proceed's `agreement_answered` has a recipient
  // (the seam's first arm) and the record passes the company's voice fence.
  const recorded = await recordAgreement(
    t.db,
    { organizationId },
    { actorPersonId: employer.personId, threadId },
  );
  return { agreementId: recorded.agreementId, threadId, jobId };
}

describe("loads slots by agreementId without a job and links answered details to the agreement chat", () => {
  it("shows a post-proceed slot with null jobTitle, agreementId and an agreed terms heading, then links to the agreement chat", async () => {
    const session = await signedInCandidate();
    const { agreementId, threadId } = await seedOwnAgreement(session.personId);
    await answerAgreement(t.db, {
      personToken: session.subjectToken,
      agreementId,
      answer: "proceed",
    });
    const slot = await proposeConversationInterviewSlot(
      t.db,
      { organizationId },
      {
        topic: { kind: "agreement", agreementId },
        personId: session.personId,
        startsAt: new Date(Date.now() + 14 * 86_400_000),
      },
    );

    const queue = await loadDecisions(session.cookie);
    const item = queue.entries.find((entry) => entry.kind === "slot");
    expect(item).toMatchObject({
      kind: "slot",
      ref: slot.candidacyId,
      agreementId,
      subject: { companyName: "organization A", jobTitle: null },
    });

    const detail = payloadOf(await loadDetail(session.cookie, "slot", slot.candidacyId)) as {
      view: {
        kind: string;
        decision?: { agreementId: string | null };
        jobId?: string | null;
        jobTitle?: string | null;
        job?: unknown;
      } | null;
    };
    expect(detail.view?.kind).toBe("slot");
    expect(detail.view?.decision?.agreementId).toBe(agreementId);
    expect(detail.view?.jobId).toBeNull();
    expect(detail.view?.job).toBeNull();
    // The harness reads in the default locale: the word is the catalog's, never inline.
    expect(detail.view?.jobTitle).toBe(enMessages.thread.topicAgreedTerms);

    expect(
      await decide(session.cookie, {
        kind: "slot",
        slotOp: "respond",
        respondSlotId: slot.id,
        response: "accepted",
      }),
    ).toEqual({ ok: true });
    const fold = payloadOf(await loadDetail(session.cookie, "slot", slot.candidacyId)) as {
      view: { kind: string; fold?: { title: string | null; room: { href: string } | null } } | null;
    };
    expect(fold.view?.kind).toBe("fold");
    expect(fold.view?.fold?.title).toBe(enMessages.thread.topicAgreedTerms);
    expect(fold.view?.fold?.room?.href).toBe(`/conversations/${threadId}`);
  });
});

describe("answers each agreement independently, switches topics on proceed and omits declines from history", () => {
  it("creates an agreement topic on proceed, clears the decision, adds history and notifies the company once", async () => {
    const session = await signedInCandidate();
    const { agreementId, threadId } = await seedOwnAgreement(session.personId);

    const queue = await loadDecisions(session.cookie);
    const item = queue.entries.find((entry) => entry.kind === "agreement");
    expect(item).toMatchObject({
      kind: "agreement",
      ref: agreementId,
      threadId,
      subject: { companyName: "organization A", jobTitle: null },
    });
    // The item carries nothing of the terms: its key set is exactly this.
    expect(Object.keys(item ?? {}).sort()).toEqual(
      ["kind", "ref", "waitingSince", "subject", "threadId"].sort(),
    );
    const open = payloadOf(await loadDetail(session.cookie, "agreement", agreementId)) as {
      view: { kind: string; answer?: unknown } | null;
    };
    expect(open.view).toMatchObject({ kind: "agreement", answer: null });

    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;
    expect(
      await decide(session.cookie, { kind: "agreement", agreementId, answer: "proceed" }),
    ).toEqual({ ok: true });
    const topics = await t.db
      .select()
      .from(threadTopics)
      .where(eq(threadTopics.threadId, threadId))
      .orderBy(asc(threadTopics.openedAt));
    expect(topics.map((row) => row.kind)).toEqual(["job", "agreement"]);
    expect(topics[1]?.ref).toBe(agreementId);
    expect((await t.db.select().from(notificationDeliveries)).length).toBe(deliveriesBefore + 1);

    const after = await loadDecisions(session.cookie);
    expect(after.entries.some((entry) => entry.kind === "agreement")).toBe(false);
    const log = await loadDecisions(session.cookie, "?tab=log");
    expect(log.logEntries.map((record) => record.recordType)).toEqual(["agreement"]);
    expect(log.logEntries[0]).toMatchObject({ ref: agreementId });
    // The answered seat still resolves — the answered fold.
    const answered = payloadOf(await loadDetail(session.cookie, "agreement", agreementId)) as {
      view: { kind: string; answer?: unknown } | null;
    };
    expect(answered.view).toMatchObject({ kind: "agreement", answer: "proceed" });
    // Written once: a second answer refuses with zero writes.
    expect(
      await decide(session.cookie, { kind: "agreement", agreementId, answer: "decline" }),
    ).toEqual({ refused: "no_open_agreement" });
  });

  it("clears only the declined decision and returns 404 no_open_agreement for invalid and foreign records", async () => {
    const session = await signedInCandidate();
    const { agreementId, threadId } = await seedOwnAgreement(session.personId);
    const deliveriesBefore = (await t.db.select().from(notificationDeliveries)).length;
    expect(
      await decide(session.cookie, { kind: "agreement", agreementId, answer: "decline" }),
    ).toEqual({ ok: true });
    const topics = await t.db
      .select()
      .from(threadTopics)
      .where(eq(threadTopics.threadId, threadId));
    expect(topics.map((row) => row.kind)).toEqual(["job"]);
    expect((await t.db.select().from(notificationDeliveries)).length).toBe(deliveriesBefore);
    const after = await loadDecisions(session.cookie);
    expect(after.entries.some((entry) => entry.kind === "agreement")).toBe(false);
    const log = await loadDecisions(session.cookie, "?tab=log");
    expect(log.logEntries).toEqual([]);
    expect(first(await t.db.select().from(agreements)).answer).toBe("decline");

    for (const ref of [randomUUID(), "not-a-uuid"]) {
      const result = (await loadDetail(session.cookie, "agreement", ref)) as {
        init?: { status?: number };
      };
      expect(result.init?.status, ref).toBe(404);
    }
    expect(
      await decide(session.cookie, {
        kind: "agreement",
        agreementId: randomUUID(),
        answer: "proceed",
      }),
    ).toEqual({ refused: "no_open_agreement" });
  });

  it("accepts only agreementId and proceed or decline at the Zod boundary without writing invalid input", async () => {
    const session = await signedInCandidate();
    const { agreementId } = await seedOwnAgreement(session.personId);
    for (const fields of [
      { kind: "agreement", agreementId },
      { kind: "agreement", agreementId, answer: "maybe" },
      { kind: "agreement", answer: "proceed" },
    ] as Array<Record<string, string>>) {
      expect(await decide(session.cookie, fields), JSON.stringify(fields)).toEqual({
        refused: "invalid_submission",
      });
    }
    expect(first(await t.db.select().from(agreements)).answer).toBeNull();
  });
});
