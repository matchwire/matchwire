import { randomUUID } from "node:crypto";
import {
  addTalentPoolMember,
  answerAgreement,
  closeDb,
  confirmInterviewSlot,
  createStaffInvitation,
  evaluationRequestItems,
  evaluationRequests,
  getDb,
  grantConsent,
  interviewSlots,
  jobs,
  markStaffOnboarded,
  matchCards,
  matchDeclines,
  openThread,
  organizations,
  persons,
  postMessage,
  proposeConversationInterviewSlot,
  proposeInterviewSlot,
  proposeJobs,
  recordAgreement,
  requestEvaluation,
  requestProposal,
  saveJobPeople,
  saveTalentPool,
  saveThreadWorkstate,
  setJobAssigneeOnly,
  staffRecordViewer,
  switchThreadTopic,
  threadParticipants,
  threads,
  transitionCandidacy,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  futureSlotStart,
  openCandidacyForTest,
  reachMutualForTest,
  seedEngineExposure,
  surfaceForTest,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  OPEN_THREAD_INPUT_VERSION,
  type OrgMemberRole,
  POST_MESSAGE_INPUT_VERSION,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { acceptInvitation, signInStaff } from "../auth/staff-actions.server";
import { i18nextMiddleware } from "../i18n/i18next.server";

/**
 * The world the web's staff-side confidentiality tests stand on (ADR-0149),
 * on a real database (ADR-0056): one organization, three signed-in staff
 * members — a job's assignee, a member with no assignment and an admin — and
 * the seeds that hang a selection record, an interview slot, a chat, a
 * matched card, a pass record and a pool off a job only its people see. It
 * also carries how those tests call a route's loader or action and how they
 * compare two answers. It asserts nothing.
 */

export interface Staff {
  cookie: string;
  personId: string;
  token: string;
}

/** Filled by `openWorld`; one per test file. */
export const world = {} as {
  t: TestDb;
  organizationId: string;
  assignee: Staff;
  colleague: Staff;
  admin: Staff;
};
let previousUrl: string | undefined;

/** A fresh database with the organization and its three staff members signed in. */
export async function openWorld(): Promise<void> {
  world.t = await createTestDb();
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = world.t.url;
  await closeDb();
  await truncateAll(world.t.db);
  world.organizationId = first(
    await world.t.db
      .insert(organizations)
      .values({ name: "Hiring org", requireStaffTwoFactor: false })
      .returning(),
  ).id;
  const inviterId = (await seedPerson("Inviter")).id;
  world.assignee = await staffSession(inviterId, "member");
  world.colleague = await staffSession(inviterId, "member");
  world.admin = await staffSession(inviterId, "admin");
}

export async function closeWorld(): Promise<void> {
  digestQuery = undefined;
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await world.t.drop();
}

export async function seedPerson(name: string) {
  return first(
    await world.t.db
      .insert(persons)
      .values({
        name,
        email: `${randomUUID()}@example.com`,
        resume: {
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name },
          mobility: "open_to_move",
          openToWork: true,
        },
      })
      .returning(),
  );
}

/** Invite, accept and sign in one staff member. */
async function staffSession(inviterId: string, role: OrgMemberRole): Promise<Staff> {
  const { organizationId } = world;
  const email = `staff-${randomUUID()}@example.com`;
  const password = "staff password 123";
  const created = await createStaffInvitation(
    getDb(),
    { organizationId },
    { email, role, invitedByPersonId: inviterId },
  );
  const accepted = await acceptInvitation(new Request("http://localhost/org/invite"), {
    token: created.token,
    name: "Staff member",
    password,
  });
  if (!accepted.ok) throw new Error("invitation acceptance failed");
  const signedIn = await signInStaff(new Request("http://localhost/org/signin"), {
    email,
    password,
  });
  if (!signedIn.ok) throw new Error("staff sign-in failed");
  const person = first(await world.t.db.select().from(persons).where(eq(persons.email, email)));
  const cookie = signedIn.headers
    .getSetCookie()
    .map((line) => line.split(";")[0])
    .join("; ");
  return { cookie, personId: person.id, token: person.subjectToken };
}

/** One published job every staff member sees, owned by `ownerPersonId`. */
export async function seedJob(ownerPersonId: string): Promise<{ jobId: string; title: string }> {
  const { organizationId } = world;
  const title = `Job ${randomUUID()}`;
  const jobId = first(
    await world.t.db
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
  await saveJobPeople(
    getDb(),
    { organizationId },
    { jobId, actorPersonId: null, people: { owners: [ownerPersonId], interviewers: [] } },
  );
  return { jobId, title };
}

/** `personId`'s card on the job, drawn a day ago. */
async function drawCard(jobId: string, personId: string): Promise<string> {
  const { organizationId } = world;
  return first(
    await world.t.db
      .insert(matchCards)
      .values({
        personId,
        jobId,
        organizationId,
        drawnAt: new Date(Date.now() - 86_400_000),
        round: 1,
        position: 0,
      })
      .returning({ id: matchCards.id }),
  ).id;
}

/** The job's people have been shown `personId` as its match: the pair stands on the job. */
async function showMatch(jobId: string, personId: string): Promise<void> {
  const { organizationId, t } = world;
  const { subjectToken: personToken } = first(
    await t.db
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId)),
  );
  await seedEngineExposure(t.db, { organizationId }, { personToken, jobId });
}

/** Flip the job to `assignee_only`, as its owner. */
const hideJob = (jobId: string, ownerPersonId: string) =>
  setJobAssigneeOnly(
    getDb(),
    { organizationId: world.organizationId },
    { jobId, actorPersonId: ownerPersonId, assigneeOnly: true },
  );

// --- a job in mid-selection: what a write may name --------------------------

/** Every reference a write may name, for one job and the pair standing on it. */
export interface Refs {
  jobId: string;
  candidacyId: string;
  slotId: string;
  threadId: string;
  /** The pair's candidate. */
  personId: string;
  /** A matched candidate's card on the job. */
  cardId: string;
  /** The chat of a second pair on the job: mutual, with no selection record yet. */
  mutualThreadId: string;
  /** The terms agreed in the chat. */
  agreementId: string;
  /** A pool of the organization's, anchored to no job. */
  poolId: string;
}

export const ABSENT = "00000000-0000-4000-8000-00000000dead";
export const absentRefs = (visible: Pick<Refs, "personId" | "poolId">): Refs => ({
  jobId: ABSENT,
  candidacyId: ABSENT,
  slotId: ABSENT,
  threadId: ABSENT,
  // The candidate room is the person's page; only the job it names is absent.
  personId: visible.personId,
  cardId: ABSENT,
  mutualThreadId: ABSENT,
  agreementId: ABSENT,
  // A pool is the organization's, whatever job the request names.
  poolId: visible.poolId,
});

/**
 * One published job owned by `ownerPersonId`, in mid-selection: a selection
 * record at `applied` with one proposed slot, the pair's chat, and a second
 * person's matched card. `assigneeOnly` flips the flag last, as its owner.
 */
export async function seedJobInSelection(input: {
  ownerPersonId: string;
  assigneeOnly: boolean;
}): Promise<Refs> {
  const { organizationId, t } = world;
  const { jobId } = await seedJob(input.ownerPersonId);
  const candidate = await seedPerson("Candidate One");
  const { candidacy } = await openCandidacyForTest(t.db, { personId: candidate.id, jobId });
  const slot = await proposeInterviewSlot(
    getDb(),
    { organizationId },
    { candidacyId: candidacy.id, startsAt: futureSlotStart(20) },
  );
  const threadId = first(
    await t.db
      .insert(threads)
      .values({ organizationId, subjectKind: "job", subjectRef: jobId })
      .returning(),
  ).id;
  await t.db.insert(threadParticipants).values([
    { organizationId, threadId, personId: candidate.id, role: "candidate" },
    { organizationId, threadId, personId: input.ownerPersonId, role: "employer" },
  ]);
  const matched = await seedPerson("Candidate Two");
  const cardId = await drawCard(jobId, matched.id);
  // A second pair that has only reached mutual: its chat is where the first
  // interview proposal opens the selection record.
  const mutual = await seedPerson("Candidate Three");
  const mutualThreadId = (
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: mutual.id, role: "candidate" },
        { personId: input.ownerPersonId, role: "employer" },
      ],
    })
  ).id;
  await reachMutualForTest(t.db, { personId: mutual.id, jobId });
  // A selection record and a mutual pair both begin where the job met its
  // person, so the job drew each of them.
  for (const personId of [candidate.id, mutual.id]) {
    await surfaceForTest(t.db, { organizationId, personId, jobId });
  }
  const pool = await saveTalentPool(
    getDb(),
    { organizationId },
    { personId: input.ownerPersonId },
    { name: `Pool ${randomUUID()}` },
  );
  if (input.assigneeOnly) await hideJob(jobId, input.ownerPersonId);
  return {
    jobId,
    candidacyId: candidacy.id,
    slotId: slot.id,
    threadId,
    personId: candidate.id,
    cardId,
    mutualThreadId,
    agreementId: ABSENT,
    poolId: pool.id,
  };
}

// The same staff member records terms across cases. Give each agreement its
// own start so confirming one interview leaves every other case free.
let nextAgreementMinute = 0;

/**
 * A job with terms agreed in its chat (ADR-0229): the pair's chat opened on
 * the job, its topic is now the agreed terms, the candidate has written in
 * it, and one proposed slot stands on the seat those terms opened. The
 * references name the chat, the terms, the seat's selection record and the
 * seat's slot; no card is drawn. Last, the owner makes the job `assignee_only`.
 */
export async function seedAgreedTermsOnJob(input: { ownerPersonId: string }): Promise<Refs> {
  const { organizationId, t } = world;
  const context = { organizationId };
  const { jobId } = await seedJob(input.ownerPersonId);
  const candidate = await seedPerson("Candidate One");
  const threadId = (
    await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId,
      subject: { kind: "job", ref: jobId },
      participants: [
        { personId: candidate.id, role: "candidate" },
        { personId: input.ownerPersonId, role: "employer" },
      ],
    })
  ).id;
  const { agreementId } = await recordAgreement(getDb(), context, {
    actorPersonId: input.ownerPersonId,
    threadId,
  });
  await answerAgreement(getDb(), {
    personToken: candidate.subjectToken,
    agreementId,
    answer: "proceed",
  });
  const startsAt = futureSlotStart(21);
  startsAt.setUTCMinutes(nextAgreementMinute++);
  const slot = await proposeConversationInterviewSlot(getDb(), context, {
    topic: { kind: "agreement", agreementId },
    personId: candidate.id,
    startsAt,
  });
  await candidateSays(threadId, candidate.id);
  const pool = await saveTalentPool(
    getDb(),
    context,
    { personId: input.ownerPersonId },
    { name: `Pool ${randomUUID()}` },
  );
  await hideJob(jobId, input.ownerPersonId);
  return {
    jobId,
    candidacyId: slot.candidacyId ?? "",
    slotId: slot.id,
    threadId,
    personId: candidate.id,
    cardId: ABSENT,
    // The chat's next proposal lands on the seat the terms opened.
    mutualThreadId: threadId,
    agreementId,
    poolId: pool.id,
  };
}

/** One line in the chat, from either side. */
async function says(
  threadId: string,
  personId: string,
  side: "candidate" | "employer",
  body: string,
): Promise<void> {
  // A later line is later on the clock that orders the chat.
  await new Promise((resolve) => setTimeout(resolve, 5));
  await postMessage(
    world.t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId,
      senderPersonId: personId,
      body,
    },
    side,
  );
}

/**
 * The chat `personId` and the organization hold on `jobId`, a job everyone
 * sees, the pair mutual on it: one line from each side, the company's last.
 */
async function seedChatOnJob(jobId: string, ownerPersonId: string, personId: string) {
  const { organizationId, t } = world;
  const chat = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId, role: "candidate" },
      { personId: ownerPersonId, role: "employer" },
    ],
  });
  await reachMutualForTest(t.db, { personId, jobId });
  await says(chat.id, personId, "candidate", "Thank you for reaching out.");
  await says(chat.id, ownerPersonId, "employer", "Glad to hear from you.");
  return chat.id;
}

/** The pair becomes mutual on `jobId`, and their one chat takes it as its topic (ADR-0142). */
async function turnChatToJob(threadId: string, personId: string, jobId: string): Promise<void> {
  await reachMutualForTest(world.t.db, { personId, jobId });
  // Nothing more is written when the mutual has already turned the chat.
  await switchThreadTopic(world.t.db, { threadId, topic: { kind: "job", ref: jobId } });
}

/**
 * A pair's one chat whose topic moved on (ADR-0142): it opened on a job
 * everyone sees, both sides wrote in it, and the pair then became mutual on a
 * second job of `ownerPersonId`'s — the chat's topic now — where the
 * candidate has written again. The references name the chat and the second
 * job; no selection record, slot or card. Last, the owner makes the second
 * job `assignee_only`.
 */
export async function seedChatTurnedToJob(input: { ownerPersonId: string }): Promise<Refs> {
  const { organizationId } = world;
  const first = await seedJob(input.ownerPersonId);
  const candidate = await seedPerson("Candidate One");
  const threadId = await seedChatOnJob(first.jobId, input.ownerPersonId, candidate.id);
  const { jobId } = await seedJob(input.ownerPersonId);
  await turnChatToJob(threadId, candidate.id, jobId);
  await says(threadId, candidate.id, "candidate", "One more question, if I may.");
  const pool = await saveTalentPool(
    getDb(),
    { organizationId },
    { personId: input.ownerPersonId },
    { name: `Pool ${randomUUID()}` },
  );
  await hideJob(jobId, input.ownerPersonId);
  return {
    jobId,
    candidacyId: ABSENT,
    slotId: ABSENT,
    threadId,
    personId: candidate.id,
    cardId: ABSENT,
    mutualThreadId: threadId,
    agreementId: ABSENT,
    poolId: pool.id,
  };
}

/** Walk the record to `accepted`, where the hire can be registered. */
export async function acceptOffer(refs: Refs, actorToken: string): Promise<void> {
  await transitionCandidacy(getDb(), staffRecordViewer({ organizationId: world.organizationId }), {
    candidacyId: refs.candidacyId,
    to: "accepted",
    actorToken,
  });
}

/** Move the slot into the past as a confirmed interview — the clock is the one thing no verb moves. */
export async function holdInterview(refs: Refs): Promise<void> {
  const now = Date.now();
  await world.t.db
    .update(interviewSlots)
    .set({
      status: "confirmed",
      candidateResponse: "accepted",
      respondedAt: new Date(now - 86_400_000),
      confirmedAt: new Date(now - 86_400_000),
      startsAt: new Date(now - 3 * 3_600_000),
      endsAt: new Date(now - 2 * 3_600_000),
    })
    .where(eq(interviewSlots.id, refs.slotId));
}

// --- a job with what a page may show ----------------------------------------

/** Mark a proposed slot confirmed, the candidate having accepted it. */
export async function confirmSlotForTest(slotId: string): Promise<void> {
  await world.t.db
    .update(interviewSlots)
    .set({
      status: "confirmed",
      candidateResponse: "accepted",
      respondedAt: new Date(),
      confirmedAt: new Date(),
    })
    .where(eq(interviewSlots.id, slotId));
}

// --- a world read twice: before a job only its people see, and after ---------

/**
 * What a page's request may name before the job exists: a job everyone sees
 * in mid-selection, and the people the later job's records will stand on.
 */
export interface SweepRefs extends Refs {
  /** Matched on the later job. */
  matchedPersonId: string;
  /** Passed over for the later job only. */
  jobDeclinedPersonId: string;
  /** Passed over for the whole organization, recorded on the later job. */
  orgDeclinedPersonId: string;
  /** Reaches mutual on the later job. */
  mutualPersonId: string;
  /**
   * Agrees terms in a chat of the later job, and is given an interview on
   * them; shown as a match of the job everyone sees from the start, so the
   * proposal's premise holds for every staff member — and proposed that job,
   * their name disclosed, so its page lists them in both readings.
   */
  agreedPersonId: string;
  /** The person of `mutualThreadId`, a chat everyone reads, who asked there for another job; proposed the later job. */
  proposedPersonId: string;
  /** The pool anchored to the later job; nothing holds it until then. */
  boundPoolId: string;
  /** A chat on the job everyone sees, closed by the team, whose topic moves on to the later job. */
  turnedThreadId: string;
  turnedPersonId: string;
  /** A chat on the job everyone sees whose topic is the later job for a time, and then the first again. */
  returnedThreadId: string;
  returnedPersonId: string;
}

/** What only the later job's people may be shown, by kind. */
export interface Needles {
  job: string;
  title: string;
  candidacy: string;
  slot: string;
  thread: string;
  card: string;
  /** The pass record that holds for the job alone. */
  decline: string;
  /** The pass record that holds for the whole organization, recorded on the job. */
  organizationDecline: string;
  /** The open evaluation request on the job. */
  evaluationRequest: string;
  /** The terms agreed in the job's chat. */
  agreement: string;
  /** The chat those terms were agreed in. */
  agreedThread: string;
  /** The confirmed interview on the seat those terms opened. */
  seatSlot: string;
  /** The request behind the evaluation saved on that seat. */
  seatEvaluation: string;
  /** The evaluation request still open on that seat. */
  seatOpenRequest: string;
  /** The pass recorded on that seat. */
  seatDecline: string;
  /** A line written in a chat after its topic moved on to the job. */
  laterLine: string;
  /** A line written in a chat while its topic was the job. */
  betweenLine: string;
}

/** Every staff member has finished the first-run steps, so the shell and the home answer in full. */
export async function finishFirstRun(): Promise<void> {
  const { organizationId, assignee, colleague, admin } = world;
  for (const { personId } of [assignee, colleague, admin]) {
    await markStaffOnboarded(getDb(), { organizationId }, { personId });
  }
}

const candidateSays = (threadId: string, personId: string) =>
  postMessage(
    world.t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId,
      senderPersonId: personId,
      body: "Thank you for reaching out.",
    },
    "candidate",
  );

/** `ownerPersonId` owns the job and interviews for it. */
const staffJob = (jobId: string, ownerPersonId: string) =>
  saveJobPeople(
    getDb(),
    { organizationId: world.organizationId },
    {
      jobId,
      actorPersonId: null,
      people: { owners: [ownerPersonId], interviewers: [ownerPersonId] },
    },
  );

/** A proposal asks that its person has work history, a place they want to work in and an intention. */
const makeProposable = (personId: string, name: string) =>
  world.t.db
    .update(persons)
    .set({
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name },
        work: [{ name: "Acme", position: "Developer", provenance: "provided" }],
        desiredLocations: ["JP-13"],
        mobility: "open_to_move",
        openToWork: true,
      },
    })
    .where(eq(persons.id, personId));

/** A person's token, which the pair's verbs name them by. */
const tokenOf = async (personId: string) =>
  first(
    await world.t.db
      .select({ token: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId)),
  ).token;

/**
 * The first reading's world: a job everyone sees with a confirmed interview,
 * a chat the candidate has written in and a pool with a member — and every
 * person a later job will need, so that adding the job adds no one.
 */
export async function seedSweepBase(ownerPersonId: string): Promise<SweepRefs> {
  const { organizationId } = world;
  const open = await seedJobInSelection({ ownerPersonId, assigneeOnly: false });
  await staffJob(open.jobId, ownerPersonId);
  await confirmSlotForTest(open.slotId);
  await candidateSays(open.threadId, open.personId);
  await addTalentPoolMember(
    getDb(),
    { organizationId },
    { poolId: open.poolId, personId: open.personId, source: "manual" },
  );
  const proposed = first(
    await world.t.db
      .select({ personId: threadParticipants.personId })
      .from(threadParticipants)
      .where(
        and(
          eq(threadParticipants.threadId, open.mutualThreadId),
          eq(threadParticipants.role, "candidate"),
        ),
      ),
  ).personId;
  await makeProposable(proposed, "Candidate Three");
  // They ask for another job before any proposal: the request stands in both readings.
  await requestProposal(getDb(), { personId: proposed, threadId: open.mutualThreadId });
  return recast(
    { ...open, boundPoolId: ABSENT, proposedPersonId: proposed } as SweepRefs,
    ownerPersonId,
  );
}

/**
 * The same world with seven more people, for another job's records to stand
 * on. Two of them already hold a chat on the job everyone sees, which
 * `ownerPersonId` answers in: the later job becomes the topic of both, of one
 * for good and of the other for a time. The team has closed the first. The
 * one who will agree terms is already a match of the job everyone sees, has
 * disclosed their name to the organization and has been proposed that job.
 */
export async function recast(refs: SweepRefs, ownerPersonId: string): Promise<SweepRefs> {
  const people = [];
  for (const name of ["Five", "Six", "Seven", "Eight", "Nine", "Ten", "Eleven"]) {
    people.push((await seedPerson(`Candidate ${name}`)).id);
  }
  const [
    matchedPersonId = "",
    jobDeclinedPersonId = "",
    orgDeclinedPersonId = "",
    mutualPersonId = "",
    agreedPersonId = "",
    turnedPersonId = "",
    returnedPersonId = "",
  ] = people;
  // The job everyone sees drew three whose pages are read, and released them
  // unanswered (no pair formed, no proposal stands): every staff member opens
  // their pages before the later job and after it. The one matched on the
  // later job alone stays unmet by every other job.
  for (const personId of [jobDeclinedPersonId, orgDeclinedPersonId, mutualPersonId]) {
    await surfaceForTest(world.t.db, {
      organizationId: world.organizationId,
      personId,
      jobId: refs.jobId,
    });
  }
  const turnedThreadId = await seedChatOnJob(refs.jobId, ownerPersonId, turnedPersonId);
  await saveThreadWorkstate(
    getDb(),
    { organizationId: world.organizationId },
    { threadId: turnedThreadId, patch: { status: "closed" } },
    { personId: ownerPersonId },
  );
  const returnedThreadId = await seedChatOnJob(refs.jobId, ownerPersonId, returnedPersonId);
  await showMatch(refs.jobId, agreedPersonId);
  // They have disclosed their name to the organization already, so agreeing
  // terms later discloses nothing; and the job everyone sees stands proposed
  // to them, unanswered: they are a row of its page from the start, with no chat.
  await grantConsent(getDb(), {
    personId: agreedPersonId,
    actorPersonId: agreedPersonId,
    granteeOrganizationId: world.organizationId,
    level: "full",
  });
  await makeProposable(agreedPersonId, "Candidate Nine");
  await proposeJobs(
    getDb(),
    { organizationId: world.organizationId },
    {
      actorToken: await tokenOf(ownerPersonId),
      personToken: await tokenOf(agreedPersonId),
      jobIds: [refs.jobId],
      viewer: { side: "staff", personId: ownerPersonId },
    },
  );
  return {
    ...refs,
    matchedPersonId,
    jobDeclinedPersonId,
    orgDeclinedPersonId,
    mutualPersonId,
    agreedPersonId,
    turnedThreadId,
    turnedPersonId,
    returnedThreadId,
    returnedPersonId,
  };
}

/**
 * A chat of the job's with `personId`, in which the candidate has written and
 * terms were then agreed: the chat's topic is the agreed terms, and on the
 * seat they opened stand an interview `daysAhead` days out that the job's
 * owner confirmed in their own name, a stage move the owner made, an
 * evaluation the owner saved, a request for one still open and a reasoned
 * pass. The requests and the pass are written as rows: the product files a
 * seat's requests only once an interview is over, and a pass ends the record.
 */
async function agreeTermsInJobChat(
  jobId: string,
  ownerPersonId: string,
  personId: string,
  daysAhead: number,
): Promise<{
  agreementId: string;
  slotId: string;
  threadId: string;
  savedRequestId: string;
  openRequestId: string;
  declineId: string;
}> {
  const { organizationId, t } = world;
  const context = { organizationId };
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId, role: "candidate" },
      { personId: ownerPersonId, role: "employer" },
    ],
  });
  await candidateSays(thread.id, personId);
  const { agreementId } = await recordAgreement(getDb(), context, {
    actorPersonId: ownerPersonId,
    threadId: thread.id,
  });
  const candidate = first(await t.db.select().from(persons).where(eq(persons.id, personId)));
  await answerAgreement(getDb(), {
    personToken: candidate.subjectToken,
    agreementId,
    answer: "proceed",
  });
  const slot = await proposeConversationInterviewSlot(getDb(), context, {
    topic: { kind: "agreement", agreementId },
    personId,
    startsAt: futureSlotStart(daysAhead),
  });
  await confirmInterviewSlot(getDb(), context, { slotId: slot.id, actorPersonId: ownerPersonId });
  const owner = first(await t.db.select().from(persons).where(eq(persons.id, ownerPersonId)));
  await transitionCandidacy(getDb(), staffRecordViewer(context), {
    candidacyId: slot.candidacyId ?? "",
    to: "interviewing",
    actorToken: owner.subjectToken,
  });
  const [saved, open] = await t.db
    .insert(evaluationRequests)
    .values(
      [0, 1].map(() => ({
        organizationId,
        agreementId,
        requesterPersonId: ownerPersonId,
        evaluatorPersonId: ownerPersonId,
      })),
    )
    .returning({ id: evaluationRequests.id });
  await t.db.insert(evaluationRequestItems).values([
    {
      organizationId,
      requestId: saved?.id ?? "",
      personId,
      grade: "A",
      note: `Seat ${randomUUID()}`,
      evaluatedAt: new Date(),
    },
    { organizationId, requestId: open?.id ?? "", personId },
  ]);
  const [decline] = await t.db
    .insert(matchDeclines)
    .values({
      organizationId,
      personId,
      agreementId,
      kind: "company_unfit",
      note: `Seat ${randomUUID()}`,
      decidedBy: ownerPersonId,
    })
    .returning({ id: matchDeclines.id });
  return {
    agreementId,
    slotId: slot.id,
    threadId: thread.id,
    savedRequestId: saved?.id ?? "",
    openRequestId: open?.id ?? "",
    declineId: decline?.id ?? "",
  };
}

/**
 * Add a job only `ownerPersonId` sees, with a record of every kind on it: the
 * base's candidate in selection with a confirmed interview `daysAhead` days
 * out, a matched card its people have been shown, a mutual pair and the chat
 * they write in, a pass for the job alone, a pass for the whole organization,
 * a pool anchored to the job, a proposal of the job to a person everyone
 * already has a chat with and who asked there for another job — and who asks
 * again once it is made — and an open evaluation request about the base's
 * candidate that its owner asks of themself — a request asked of anyone else
 * would be told to them, and adding the job would move their own pages. Two
 * chats that stood on the job everyone sees take the job as their topic
 * (ADR-0142): one keeps it, is written in and is taken up again by the job's
 * owner; the other is written in — the candidate's line last, waiting for a
 * reply, and the candidate's request for another job — and then turns back
 * to its first topic.
 */
export async function addHiddenJob(
  base: SweepRefs,
  ownerPersonId: string,
  daysAhead: number,
): Promise<{ needles: Needles; boundPoolId: string }> {
  const { organizationId, t } = world;
  const context = { organizationId };
  const { jobId, title } = await seedJob(ownerPersonId);
  await staffJob(jobId, ownerPersonId);
  const { candidacy } = await openCandidacyForTest(t.db, { personId: base.personId, jobId });
  const slot = await proposeInterviewSlot(getDb(), context, {
    candidacyId: candidacy.id,
    startsAt: futureSlotStart(daysAhead),
  });
  await confirmSlotForTest(slot.id);
  const card = await drawCard(jobId, base.matchedPersonId);
  // Shown already, so that who reads the job's pages first decides nothing.
  await showMatch(jobId, base.matchedPersonId);
  // A pair has one chat: the job's is with someone the organization has no other chat with.
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId,
    subject: { kind: "job", ref: jobId },
    participants: [
      { personId: base.mutualPersonId, role: "candidate" },
      { personId: ownerPersonId, role: "employer" },
    ],
  });
  await reachMutualForTest(t.db, { personId: base.mutualPersonId, jobId });
  await candidateSays(thread.id, base.mutualPersonId);
  const [decline, organizationDecline] = await t.db
    .insert(matchDeclines)
    .values([
      { organizationId, personId: base.jobDeclinedPersonId, jobId, kind: "requirements_unmet" },
      { organizationId, personId: base.orgDeclinedPersonId, jobId, kind: "company_unfit" },
    ])
    .returning({ id: matchDeclines.id });
  const pool = await saveTalentPool(
    getDb(),
    context,
    { personId: ownerPersonId },
    { name: `Pool ${randomUUID()}`, jobId },
  );
  // A pool takes only a candidate the organization met: the job drew them.
  await surfaceForTest(t.db, { organizationId, personId: base.personId, jobId });
  await addTalentPoolMember(getDb(), context, {
    poolId: pool.id,
    personId: base.personId,
    source: "manual",
  });
  // A second chat of the job's moves on to terms agreed in it (ADR-0229),
  // with a confirmed interview two days after the job's own on the seat
  // those terms opened.
  const agreed = await agreeTermsInJobChat(
    jobId,
    ownerPersonId,
    base.agreedPersonId,
    daysAhead + 2,
  );
  const laterLine = `Later ${randomUUID()}`;
  await turnChatToJob(base.turnedThreadId, base.turnedPersonId, jobId);
  await says(base.turnedThreadId, base.turnedPersonId, "candidate", laterLine);
  await says(base.turnedThreadId, ownerPersonId, "employer", "Let us talk about it.");
  await saveThreadWorkstate(
    getDb(),
    context,
    {
      threadId: base.turnedThreadId,
      patch: { status: "in_progress", assigneePersonId: ownerPersonId },
    },
    { personId: ownerPersonId },
  );
  const betweenLine = `Between ${randomUUID()}`;
  await turnChatToJob(base.returnedThreadId, base.returnedPersonId, jobId);
  // The candidate's line is the last one before the chat turns back: it waits for a reply.
  await says(base.returnedThreadId, ownerPersonId, "employer", "Let us talk about it.");
  await says(base.returnedThreadId, base.returnedPersonId, "candidate", betweenLine);
  // And they ask for another job there: a request of the job's period of the chat.
  await requestProposal(getDb(), {
    personId: base.returnedPersonId,
    threadId: base.returnedThreadId,
  });
  await switchThreadTopic(t.db, {
    threadId: base.returnedThreadId,
    topic: { kind: "job", ref: base.jobId },
  });
  await hideJob(jobId, ownerPersonId);
  await proposeJobs(getDb(), context, {
    actorToken: await tokenOf(ownerPersonId),
    personToken: await tokenOf(base.proposedPersonId),
    jobIds: [jobId],
    viewer: { side: "staff", personId: ownerPersonId },
  });
  // And they ask for another job again, now that a proposal answered their first request.
  await requestProposal(getDb(), {
    personId: base.proposedPersonId,
    threadId: base.mutualThreadId,
  });
  const { request } = await requestEvaluation(
    getDb(),
    context,
    { personId: ownerPersonId },
    {
      jobId,
      requesterPersonId: ownerPersonId,
      evaluatorPersonId: ownerPersonId,
      personIds: [base.personId],
    },
  );
  return {
    needles: {
      job: jobId,
      title,
      candidacy: candidacy.id,
      slot: slot.id,
      thread: thread.id,
      card,
      decline: decline?.id ?? "",
      organizationDecline: organizationDecline?.id ?? "",
      evaluationRequest: request.id,
      agreement: agreed.agreementId,
      agreedThread: agreed.threadId,
      seatSlot: agreed.slotId,
      seatEvaluation: agreed.savedRequestId,
      seatOpenRequest: agreed.openRequestId,
      seatDecline: agreed.declineId,
      laterLine,
      betweenLine,
    },
    boundPoolId: pool.id,
  };
}

/**
 * The job everyone sees, proposed by `ownerPersonId` to the person matched on
 * the job only they see (`refs.matchedPersonId`), whom nothing else ties to
 * the organization. The proposal is a fact of the job everyone sees: it
 * stands for every staff member who sees that job (ADR-0143, ADR-0149).
 */
export async function proposeOpenJobToMatchedPerson(
  refs: SweepRefs,
  ownerPersonId: string,
): Promise<void> {
  await makeProposable(refs.matchedPersonId, "Candidate Five");
  await proposeJobs(
    getDb(),
    { organizationId: world.organizationId },
    {
      actorToken: await tokenOf(ownerPersonId),
      personToken: await tokenOf(refs.matchedPersonId),
      jobIds: [refs.jobId],
      viewer: { side: "staff", personId: ownerPersonId },
    },
  );
}

// --- calling an entrance and comparing answers ------------------------------

export interface Call {
  cookie: string;
  /** Path and query, from the root. */
  url: string;
  params: Record<string, string>;
  /** Sent as a POST when present. */
  form?: Record<string, string>;
}

/** Run a route's loader or action as the session in `cookie`; a thrown response is its answer. */
export async function callEntrance(entrance: unknown, call: Call): Promise<unknown> {
  const headers = { cookie: call.cookie, "accept-language": "en" };
  let request = new Request(`http://localhost${call.url}`, { headers });
  if (call.form !== undefined) {
    const body = new FormData();
    for (const [key, value] of Object.entries(call.form)) body.set(key, value);
    request = new Request(request, { method: "POST", body });
  }
  const context = new RouterContextProvider();
  const { params } = call;
  let result: unknown;
  await i18nextMiddleware({ request, context, params } as never, async () => {
    try {
      result = await (entrance as (args: unknown) => Promise<unknown>)({
        request,
        context,
        params,
      });
    } catch (thrown) {
      // A thrown response, bare or wrapped with its status, is an answer; anything else is the test's failure.
      const answers =
        thrown instanceof Response ||
        (typeof thrown === "object" && thrown !== null && "init" in thrown);
      if (!answers) throw thrown;
      result = thrown;
    }
    return new Response(null);
  });
  return result;
}

export interface Answer {
  status: number;
  body: string;
}

/** An answer in a comparable form: its status, and its body as text. */
export async function answerOf(result: unknown): Promise<Answer> {
  if (result instanceof Response) {
    return {
      status: result.status,
      body: JSON.stringify({ location: result.headers.get("location"), text: await result.text() }),
    };
  }
  if (typeof result === "object" && result !== null && "init" in result) {
    const wrapped = result as { data?: unknown; init?: { status?: number } | null };
    return { status: wrapped.init?.status ?? 200, body: JSON.stringify(wrapped.data) };
  }
  return { status: 200, body: JSON.stringify(result) };
}

/** The answer with the caller's own references read as one placeholder. */
export const withoutRefs = (answer: Answer, refs: Iterable<string>): Answer => {
  let body = answer.body;
  for (const ref of new Set(refs)) body = body.replaceAll(ref, "<ref>");
  return { status: answer.status, body };
};

let digestQuery: string | undefined;

/**
 * One digest per table of the database — its row count and the sum of its
 * rows' 64-bit hashes, which no sort has to order: equal digests mean not
 * one row changed anywhere, short of a hash collision. The table list is
 * read once per world — a partition made later is read through its parent.
 */
export async function tableDigests(): Promise<Record<string, string>> {
  if (digestQuery === undefined) {
    const tables = await world.t.db.execute(
      sql`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables
          WHERE schemaname NOT IN ('pg_catalog', 'information_schema') ORDER BY 1`,
    );
    digestQuery = (tables.rows as { name: string }[])
      .map(
        ({ name }) =>
          `SELECT '${name}' AS name, count(*) || ':' || coalesce(sum(hashtextextended(r::text, 0)), 0) AS digest FROM ${name} r`,
      )
      .join(" UNION ALL ");
  }
  const result = await world.t.db.execute(sql.raw(digestQuery));
  return Object.fromEntries(
    (result.rows as { name: string; digest: string }[]).map((row) => [row.name, row.digest]),
  );
}
