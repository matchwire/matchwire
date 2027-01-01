import { behindUncommitted } from "./testing/lock-race";
import {
  type JobExternalPublicationReference,
  withJobExternalPublicationAuthority,
} from "./job-external-publication-authority";
import {
  CANDIDATE_PROFILE_VERSION,
  OPEN_THREAD_INPUT_VERSION,
  POST_MESSAGE_INPUT_VERSION,
  REPLY_ASSIST_NOTICE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { createHash, randomUUID } from "node:crypto";
import {
  type BeforeWriteHook,
  type CandidateAccountClose,
  candidateAccountCloseBeforeSweepSlot,
  bearerKeyExtensionSlot,
  editionMetadataSlot,
  type PersonErasure,
  personErasureBeforeSweepSlot,
} from "@matchwire/edition";
import {
  loadInlineEdition,
  oneBearerKeyExtension,
  oneBeforeWriteHook,
} from "@matchwire/edition/testing";
import { staffRecordViewer } from "./person-record-visibility";
import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addAvailabilitySlot } from "./availability-slots";
import { hashOAuthToken } from "./oauth-tokens";
import { deleteCandidateAccount } from "./candidate-account";
import { transitionCandidacy } from "./candidacies";
import { setPersonAvatarDisplayRef, setPersonAvatarRef } from "./candidate-profile";
import { ErasureRefusedError, erasePerson, type NonDbErasureEdges } from "./delete-person";
import { recordEmailAttemptOutcome } from "./email-delivery";
import { recordEmailSuppression } from "./email-suppression";
import { requestEvaluation } from "./evaluation-requests";
import { recordInterest } from "./interests";
import { saveCandidateEvaluation } from "./evaluations";
import { recordAgentActivityEventsIfNew } from "./agent-activity";
import { PERSON_ERASURE_CLASSIFICATION } from "./erasure-coverage";
import { upsertOrgSourceConnection } from "./organization-source-connections";
import { upsertPersonCalendarConnection } from "./person-calendar-connections";
import { confirmInterviewSlot, proposeInterviewSlot } from "./interview-slots";
import { openThread, postMessage } from "./messaging";
import { createImportSources, markImportSourceThumbnailReady } from "./profile-import-sources";
import { addCandidateRefusal, dismissCandidateRefusalSuggestion } from "./candidate-refusals";
import { dismissSuggestion } from "./candidate-suggestions";
import { dismissFrameConsultation } from "./frame-consultation";
import { recordSmsCodeSend } from "./sms-code-sends";
import { recordSmsAttemptOutcome } from "./sms-delivery";
import { recordSmsAttempt } from "./sms-spend-ledger";
import { registerMatchDeclineCore } from "./match-declines";
import { type Transaction, withTransaction } from "./transaction";
import { grantReplyAssistConsent } from "./reply-assist-consent";
import { grantStandingDelegation } from "./standing-delegations";
import {
  agentActivityEvents,
  type NewMatchRanking,
  availabilitySignals,
  candidacyTransitions,
  candidacyDecisionRecords,
  candidateAuthAccounts,
  candidatePrivateConditions,
  conditionCompileResidues,
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthOauthRefreshTokens,
  candidateAuthPasskeys,
  candidateAuthSessions,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  candidateEvaluations,
  candidateJobAssessments,
  consentRecords,
  contactShareRecords,
  materialRequests,
  emailDeliveries,
  emailSuppressions,
  employments,
  evaluationRequestItems,
  evaluationRequests,
  interests,
  interviewSlots,
  jobFitReports,
  jobs,
  matchCards,
  jobExternalPublications,
  jobExternalPublicationChanges,
  jobStaffAssignments,
  matchDeclines,
  matchRankings,
  conversationAskedFacts,
  conversationReplyDrafts,
  interestNoteDrafts,
  messages,
  notificationDeliveries,
  notificationPreferences,
  draftingInstructions,
  personWebhookEndpoints,
  pushSubscriptions,
  smsDeliveries,
  organizations,
  orgMemberships,
  orgSignupRequests,
  orgStaffInvitations,
  organizationSourceConnections,
  persons,
  phoneVerificationRequests,
  profileVersions,
  protectedAttributes,
  chunks,
  staffAuthAccounts,
  staffAuthOauthAccessTokens,
  staffAuthOauthClients,
  staffAuthOauthConsents,
  staffAuthOauthRefreshTokens,
  staffAuthPasskeys,
  staffAuthSsoProviders,
  staffAuthSessions,
  staffAuthTwoFactors,
  staffAuthUsers,
  talentPoolMembers,
  talentPools,
  threadParticipants,
  threads,
  threadWorkstates,
  agreements,
  proposalRequests,
  erasedSelectionCounts,
  requisitions,
  EMBEDDING_DIMENSIONS,
} from "./schema";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  seedJob,
  futureSlotStart,
  type TestDb,
  surfaceForTest,
  truncateAll,
} from "./testing/harness";
import { restoreCommunityEdition } from "./testing/pair-milestones";
import { staffInboxViewer } from "./employer-inbox";
import { saveThreadWorkstate } from "./thread-workstates";

/**
 * Behavioral counterpart of the DB-free erasure coverage gate
 * (`erasure-coverage.test.ts`): a full fixture touching every
 * table classified `erased_cascade` / `erased_set_null` / `erased_in_sweep`
 * in `PERSON_ERASURE_CLASSIFICATION`, erased through the `erasePerson` choke
 * point against the real schema (ADR-0056/0092). Extends the existing
 * `deletePerson` suites; never replaces them.
 */

/**
 * The ADR-0149 write viewer these fixtures pass. Every job under test here is
 * ordinary (`assignee_only` false), so the axis is inert and an unbound
 * subject writes exactly as a bound one does — stating none says the case is
 * not about visibility, and leaves the gate's own pins to name a real
 * subject. A fixture job that ever becomes confidential refuses here, which
 * is the gate working.
 */
const fixtureWriter = () => staffInboxViewer(null);

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };
const embedding = Array.from({ length: 1536 }, () => 0.1);

/** Recording fake for the REQUIRED non-DB edge: captures every call for assertion. */
function recordingErasureEdges() {
  const storedObjectCalls: string[][] = [];
  const edges: NonDbErasureEdges = {
    deleteStoredObjects: async (keys) => {
      storedObjectCalls.push([...keys]);
    },
  };
  return { edges, storedObjectCalls };
}

/** For suites that only need erasure to happen, not to observe the edges. */
const noopErasureEdges: NonDbErasureEdges = {
  deleteStoredObjects: async () => {},
};

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await restoreCommunityEdition();
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // The fixtures that grant an external publication by key: the key arm asks
  // the edition, and this suite's module lets every key publish as
  // the person asked about — authority is the publication suites' subject.
  await loadInlineEdition((registry) => {
    registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
    registry.register(
      bearerKeyExtensionSlot,
      oneBearerKeyExtension(
        () => null,
        ({ personId }) => ({ viewerPersonId: personId }),
      ),
    );
  });
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedPerson(overrides: { name?: string; email?: string } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        email: overrides.email,
        resume,
      })
      .returning(),
  );
}

/**
 * Three notifications one person was sent, each accepted by the provider: a
 * mail, the message digest's mail (it hangs on an `in_app` row), and a text.
 */
async function seedAcceptedSends(recipientToken: string) {
  const notify = async (channel: "email" | "in_app" | "sms") =>
    first(
      await t.db
        .insert(notificationDeliveries)
        .values({
          organizationId,
          provenance: "observed",
          occurredAt: new Date(),
          recipientToken,
          kind: channel === "in_app" ? "message_received" : "interview_reminder",
          channel,
          subjectKind: "thread",
          subjectRef: randomUUID(),
        })
        .returning({ id: notificationDeliveries.id }),
    ).id;
  const emailIds: string[] = [];
  for (const channel of ["email", "in_app"] as const) {
    const { id } = first(
      await t.db
        .insert(emailDeliveries)
        .values({ notificationDeliveryId: await notify(channel) })
        .returning({ id: emailDeliveries.id }),
    );
    await recordEmailAttemptOutcome(t.db, id, {
      kind: "succeeded",
      messageId: `<${id}@mail.example.com>`,
      response: `250 queued as ${id}`,
    });
    emailIds.push(id);
  }
  const sms = first(
    await t.db
      .insert(smsDeliveries)
      .values({ notificationDeliveryId: await notify("sms") })
      .returning({ id: smsDeliveries.id }),
  );
  await recordSmsAttemptOutcome(t.db, sms.id, {
    kind: "succeeded",
    providerMessageId: `SM_${sms.id}`,
  });
  // A text the provider never accepted: its attempt row holds no id, so there
  // is nothing to delete, and the row must not stop an erasure.
  await t.db.insert(smsDeliveries).values({ notificationDeliveryId: await notify("sms") });
  const emails = () =>
    t.db
      .select()
      .from(emailDeliveries)
      .where(inArray(emailDeliveries.id, emailIds))
      .orderBy(emailDeliveries.id);
  const texts = () => t.db.select().from(smsDeliveries).where(eq(smsDeliveries.id, sms.id));
  return async () => ({ emails: await emails(), texts: await texts() });
}

/**
 * A text and a code send of the person's, and the ids the provider gave them —
 * what the deletion jobs of an erasure must name, no more and no less.
 */
async function seedSmsFootprint(person: { id: string; subjectToken: string }) {
  const sends = await seedAcceptedSends(person.subjectToken);
  const codeSendId = `SM_code_${randomUUID()}`;
  await recordSmsCodeSend(t.db, {
    personId: person.id,
    purpose: "two_factor",
    providerMessageId: codeSendId,
  });
  const before = await sends();
  return { sends, before, ids: [first(before.texts).providerMessageId, codeSendId] };
}

/** The queued `sms:delete_provider_record` jobs, as the worker would read them. */
async function smsRecordDeletionJobs(db: Pick<typeof t.db, "execute"> = t.db) {
  const result = await db.execute<{ payload: unknown; max_attempts: number; delay: number }>(
    sql`SELECT p.payload, j.max_attempts,
               extract(epoch FROM j.run_at - j.created_at)::float8 AS delay
        FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'sms:delete_provider_record'`,
  );
  return result.rows;
}

/** One job per id, each with the id alone in its payload, and nobody else's. */
async function expectSmsRecordDeletionJobs(ids: readonly (string | null)[]) {
  const jobs = await smsRecordDeletionJobs();
  expect(jobs.map((job) => JSON.stringify(job.payload)).sort()).toEqual(
    ids.map((providerMessageId) => JSON.stringify({ providerMessageId })).sort(),
  );
  for (const job of jobs) {
    expect(job.max_attempts).toBe(25);
    // Not at once: the provider refuses a message it is still processing. The
    // bounds are wide because the two times come from two clocks.
    expect(job.delay).toBeGreaterThan(30);
    expect(job.delay).toBeLessThan(600);
  }
}

async function count(query: ReturnType<typeof sql>): Promise<number> {
  const result = await t.db.execute(query);
  return Number((result.rows[0] as { count: string | number }).count);
}

/**
 * One person touching every erased table (plus survivors and a counterparty).
 * Returns the ids the assertions key on.
 */
async function seedFullFixture() {
  // Mixed-case on purpose: the raw insert bypasses the write-path
  // normalization, modeling a legacy pre-backfill row — the sweep's lower()
  // comparison must still clear the invitation addressed to this person.
  const person = await seedPerson({
    name: "Erase Me",
    email: `Erase-Me-${randomUUID()}@Example.COM`,
  });
  const counterpart = await seedPerson({ name: "Counterparty" });
  // The counterparty speaks for the company as an admin: the chat
  // below has no job, so only the organization's admins hold its voice.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: counterpart.id, role: "admin" });

  // erased_cascade: profile_versions / restricted.protected_attributes /
  // org_memberships.
  await t.db.insert(profileVersions).values({ personId: person.id, version: 1, resume });
  await t.db.insert(protectedAttributes).values({ personId: person.id, kind: "gender" });
  await t.db.insert(notificationPreferences).values({
    personId: person.id,
    kind: "mutual_interest",
    channel: "email",
    enabled: false,
  });
  // erased_cascade: the person's own drafting instruction per moment
  // dies with them.
  await t.db.insert(draftingInstructions).values({
    personId: person.id,
    moment: "match",
    instruction: "Polite tone, up to three sentences.",
  });
  await t.db.insert(pushSubscriptions).values({
    personId: person.id,
    endpoint: `https://push.example.com/${randomUUID()}`,
    p256dh: "test-p256dh",
    auth: "test-auth",
  });
  await t.db.insert(personWebhookEndpoints).values({
    personId: person.id,
    url: `https://hooks.example.com/${randomUUID()}`,
    secret: "mw_whsec_erase-fixture",
  });
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: person.id, role: "member" });
  await t.db.insert(consentRecords).values({
    provenance: "provided",
    occurredAt: new Date(),
    personToken: person.subjectToken,
    granteeOrganizationId: otherOrganizationId,
    kind: "granted",
    level: "anonymous",
  });

  // erased_in_sweep: chunks (polymorphic person owner).
  await t.db.insert(chunks).values({
    ownerType: "person",
    ownerId: person.id,
    source: "resume",
    section: "summary",
    text: "senior engineer",
    embedding,
    embeddingModel: "fake-model",
    embeddingDims: EMBEDDING_DIMENSIONS,
  });

  // erased_cascade via thread spine: thread_participants + messages; the
  // counterparty writes too (their side must survive).
  const thread = await openThread(t.db, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: organizationId,
    participants: [
      { personId: person.id, role: "candidate" },
      { personId: counterpart.id, role: "employer" },
    ],
  });
  await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: person.id,
      body: "erase me later",
    },
    "candidate",
  );
  const counterpartMessage = await postMessage(
    t.db,
    {
      schemaVersion: POST_MESSAGE_INPUT_VERSION,
      threadId: thread.id,
      senderPersonId: counterpart.id,
      body: "counterparty message",
    },
    "employer",
  );
  // erased_set_null: the agreement record (ADR-0229) survives the candidate
  // it is about, its candidate reference cleared — the seat of the selection
  // history recorded on it; the recorder (the counterpart) stays.
  const [agreement] = await t.db
    .insert(agreements)
    .values({
      organizationId,
      personId: person.id,
      threadId: thread.id,
      origin: "chat",
      recordedByPersonId: counterpart.id,
      recordedAt: new Date(),
    })
    .returning({ id: agreements.id });
  if (agreement === undefined) throw new Error("fixture agreement not inserted");
  // erased_cascade: the proposal request (ADR-0231) is the candidate's own
  // move and dies with them.
  await t.db.insert(proposalRequests).values({
    organizationId,
    personId: person.id,
    threadId: thread.id,
    requestedAt: new Date(),
  });
  // erased_cascade: matchwire's draft of the person's next reply
  // dies with its owner.
  await t.db.insert(conversationReplyDrafts).values({
    threadId: thread.id,
    personId: person.id,
    messageId: counterpartMessage.message.id,
    body: "Thank you for reaching out.",
    generatedAt: new Date(),
  });
  // erased_cascade: a fact the company asked the person for in the chat
  // dies with its owner.
  await t.db.insert(conversationAskedFacts).values({
    threadId: thread.id,
    personId: person.id,
    messageId: counterpartMessage.message.id,
    sectionId: "desiredSalary",
    recordedAt: new Date(),
  });
  // erased_set_null: the workstate assignment clears, the status survives.
  await saveThreadWorkstate(
    t.db,
    context(),
    {
      threadId: thread.id,
      patch: { status: "in_progress", assigneePersonId: person.id },
    },
    fixtureWriter(),
  );

  // erased_cascade transitively: candidacies → interview_slots (also writes
  // the surviving capture rows: candidacy_transitions + interests).
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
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
  // The candidate's own interested verb (a capture row that must survive
  // the erasure unlinkably), then the record.
  await recordInterest(t.db, context(), {
    actorToken: person.subjectToken,
    direction: "person_to_job",
    kind: "interested",
    personToken: person.subjectToken,
    jobId: job.id,
  });
  // erased_cascade: matchwire's draft of the person's note for a job they
  // found themselves dies with its owner.
  await t.db.insert(interestNoteDrafts).values({
    personId: person.id,
    jobId: job.id,
    body: "Your job interests me.",
    generatedAt: new Date(),
  });
  const { candidacy } = await openCandidacyForTest(t.db, { personId: person.id, jobId: job.id });
  // erased_cascade: a material request dies with its asked CANDIDATE
  // (`person_id` CASCADE — the row carries the ask's note); the filing
  // STAFF's erasure merely clears the hand (`requested_by_person_id` SET
  // NULL, asserted in the resolver-axes direction of the classification).
  // Raw insert — production writes go only through material-requests.ts.
  await t.db.insert(materialRequests).values({
    organizationId: organizationId,
    jobId: job.id,
    personId: person.id,
    origin: "adhoc",
    kind: "resume",
    note: "erase-fixture request note",
    requestedByPersonId: counterpart.id,
  });
  // erased_cascade: the person's per-job staff assignments die with them; the job and the
  // counterpart's row survive.
  await t.db.insert(jobStaffAssignments).values([
    { organizationId: organizationId, jobId: job.id, personId: person.id, role: "owner" },
    {
      organizationId: organizationId,
      jobId: job.id,
      personId: counterpart.id,
      role: "interviewer",
    },
  ]);
  await proposeInterviewSlot(t.db, context(), {
    candidacyId: candidacy.id,
    startsAt: futureSlotStart(1),
  });
  // A second job of the same organization for the candidate-derived rows
  // below (assessment, fit report, rankings).
  const secondJob = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title: "Platform Engineer",
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title: "Platform Engineer",
          description: "Run the marketplace.",
          hiringOrganization: { name: "matchwire" },
        },
        publishedAt: new Date(),
      })
      .returning(),
  );
  // erased_cascade: the candidate agent's assessment is candidate-derived free text
  // behind a real `person_id` FK, so the row dies with its person. Raw insert — production writes go only
  // through the upsert choke point.
  await t.db.insert(candidateJobAssessments).values({
    organizationId: organizationId,
    jobId: secondJob.id,
    personId: person.id,
    payload: {
      gaps: ["summary"],
    },
    inputDigest: "digest-erasure-fixture",
    generatedAt: new Date(),
  });
  // erased_cascade: a fit report's judgments seat candidate-derived evidence text, the
  // candidate_job_assessments posture — dies with its person. Raw insert — production writes go only
  // through the upsert choke point.
  await t.db.insert(jobFitReports).values({
    organizationId: organizationId,
    jobId: secondJob.id,
    personId: person.id,
    payload: {
      briefVersion: 1,
      profileVersion: null,
      disclosureLevel: "full",
      judgments: [
        {
          criterionId: "meet-1",
          verdict: "supports",
          evidence: { text: "Evidence for deletion fixture." },
        },
      ],
      reading: "positive",
    },
    inputDigest: "digest-erasure-fixture",
    modelId: "claude-haiku-test",
    generatedAt: new Date(),
  });
  // erased_cascade: precomputed ranking rows in BOTH directions of the
  // same pair — the person's forward table (`person_to_job`) and the job's
  // (`job_to_person`, whose stored snippet is resume-derived text). Either row
  // alone would satisfy a `>= 1` floor, so the dedicated test below pins `>= 2`.
  // Raw inserts — production writes go only through the replace choke point.
  await t.db.insert(matchRankings).values(
    (["person_to_job", "job_to_person"] as const).map(
      (direction): NewMatchRanking => ({
        direction,
        organizationId: organizationId,
        personId: person.id,
        jobId: secondJob.id,
        rank: 0,
        forwardScore: 0.5,
        fusedScore: 0.03,
        rankingCount: 2,
        retrievers: ["dense", "bm25"],
        sections: [{ section: "skills", weight: 0.02, snippet: "Deletion fixture excerpt." }],
        profileVersion: null,
        jobVersion: null,
        rankerVersion: "test-ranker",
        computedAt: new Date(),
      }),
    ),
  );
  // erased_set_null detail: a slot the person confirmed on someone
  // else's candidacy — the row survives (it belongs to the counterpart's
  // pipeline) with the confirmer axis cleared, the thread_workstates posture.
  const { candidacy: counterpartCandidacy } = await openCandidacyForTest(t.db, {
    personId: counterpart.id,
    jobId: job.id,
  });
  const confirmedByPersonSlot = await proposeInterviewSlot(t.db, context(), {
    candidacyId: counterpartCandidacy.id,
    startsAt: futureSlotStart(1),
  });
  await confirmInterviewSlot(t.db, context(), {
    slotId: confirmedByPersonSlot.id,
    actorPersonId: person.id,
  });
  // erased_cascade: the candidate's availability slots die with the person (person_id
  // CASCADE; erasable, never capture).
  await addAvailabilitySlot(t.db, {
    personId: person.id,
    startsAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
    endsAt: new Date(Date.now() + 26 * 60 * 60 * 1000),
    source: "manual",
  });
  // erased_cascade: the candidate's calendar connections are personal assets that die with the
  // person (person_id CASCADE, ADR-0169) — tokens, account id, and email leave no residue.
  await upsertPersonCalendarConnection(t.db, {
    personId: person.id,
    provider: "google_calendar",
    externalAccountId: "erase-fixture-google-sub",
    accountEmail: "erase-fixture-calendar@example.com",
    accessToken: "erase-fixture-calendar-access",
    refreshToken: "erase-fixture-calendar-refresh",
  });
  // erased_cascade: candidate_standing_delegations / delegation dies with the person (person_id CASCADE;
  // erasable preference, never capture). The consumption log is a pseudonymous survivor instead.
  await grantStandingDelegation(t.db, {
    personId: person.id,
    verb: "slots",
  });
  // erased_cascade: reply_assist_consents / the consent to reply assistance dies with the person.
  await grantReplyAssistConsent(t.db, {
    personId: person.id,
    noticeVersion: REPLY_ASSIST_NOTICE_VERSION,
  });
  // Private preferences disappear with the person.
  await t.db.insert(candidatePrivateConditions).values({
    personId: person.id,
    text: "Accept up to 10 million in entertainment",
    position: 0,
    classification: "subjective",
    enabled: true,
    rule: null,
  });
  // erased_cascade: condition_compile_residues / the uncompilable fragments are the same PII-bearing free
  // text and die with the person (person_id CASCADE). Raw insert — same choke ownership.
  await t.db.insert(conditionCompileResidues).values({
    personId: person.id,
    fragment: "Accept up to 10 million in entertainment",
    kind: "subjective",
    conceptTags: ["industry-preference"],
    digest: createHash("sha256").update("Accept up to 10 million in entertainment").digest("hex"),
  });
  // Private preferences disappear with the person.
  await addCandidateRefusal(t.db, {
    personId: person.id,
    refusedOrgId: otherOrganizationId,
  });
  // Private preferences disappear with the person.
  await dismissCandidateRefusalSuggestion(t.db, {
    personId: person.id,
    organizationId: otherOrganizationId,
  });
  // erased_cascade: match_declines / a reasoned decline against the person dies with them
  // (person_id CASCADE — ADR-0137).
  await withTransaction(t.db, (tx) =>
    registerMatchDeclineCore(tx, context(), {
      personId: person.id,
      seat: { kind: "job", jobId: job.id },
      kind: "requirements_unmet",
      decidedBy: counterpart.id,
    }),
  );
  // erased_set_null detail: a decline the person DECIDED against the
  // counterpart — the row belongs to the counterpart's suppression history
  // and survives with the decider axis cleared (the confirmed_by shape).
  const counterpartDecline = await withTransaction(t.db, (tx) =>
    registerMatchDeclineCore(tx, context(), {
      personId: counterpart.id,
      seat: { kind: "job", jobId: job.id },
      kind: "company_unfit",
      note: "erase-fixture decline reason",
      decidedBy: person.id,
    }),
  );
  // Seed directly because normal writes require an active screening decision.
  await t.db.insert(candidacyDecisionRecords).values({
    organizationId: organizationId,
    candidacyId: candidacy.id,
    jobId: job.id,
    personId: person.id,
    stage: "doc",
    aspectAnswers: [{ aspect: "Screening impression", type: "choice", answer: "Want to meet" }],
    decidingNote: "erase-fixture deciding factor",
    handoffNote: "erase-fixture handoff",
  });
  // A record about the counterpart survives the person's erasure untouched:
  // the ledger carries no decider axis (the deciding actor lives in
  // candidacy_transitions).
  const counterpartDecisionRecord = first(
    await t.db
      .insert(candidacyDecisionRecords)
      .values({
        organizationId: organizationId,
        candidacyId: counterpartCandidacy.id,
        jobId: job.id,
        personId: counterpart.id,
        stage: "doc",
        aspectAnswers: [],
        decidingNote: "erase-fixture counterpart decision",
      })
      .returning(),
  );
  // erased_cascade: suggestion_dismissals / "Requests for you" responses die with the person (person_id CASCADE;
  // erasable preference, never capture).
  await dismissSuggestion(t.db, {
    personId: person.id,
    ruleKey: "skills_empty",
    sourceRef: "skills",
    kind: "later",
  });
  // erased_cascade: frame_consultation_dismissals / frame-card responses take the same posture
  // (person_id CASCADE; erasable preference, never capture).
  await dismissFrameConsultation(t.db, { personId: person.id, axis: "salary" });
  // erased_cascade: sms_spend_ledger / the person's daily SMS attempt counter
  // (ADR-0213) dies with them (person_id CASCADE; operating counter, never
  // capture — holds no numbers and no bodies).
  await recordSmsAttempt(t.db, { personId: person.id, now: new Date() });
  // erased_cascade: sms_code_sends / the receipt of a verification or
  // two-factor code SMS dies with them (person_id CASCADE;
  // operating state, never capture — holds no numbers, bodies or codes).
  const codeSendProviderId = `SM_erase_${person.id}`;
  await recordSmsCodeSend(t.db, {
    personId: person.id,
    purpose: "verification",
    providerMessageId: codeSendProviderId,
  });
  // Only file references require removal from object storage.
  const storedObjectKeys = [
    `imports/${organizationId}/${person.id}/resume-abc123.pdf`,
    `imports/${organizationId}/${person.id}/resume-def456.json`,
  ];
  const importRows = await createImportSources(t.db, {
    personId: person.id,
    sources: [
      { kind: "url", ref: "https://example.com/profile", label: "example.com" },
      { kind: "file_document", ref: storedObjectKeys[0] ?? "", label: "resume.pdf" },
      { kind: "file_json_resume", ref: storedObjectKeys[1] ?? "", label: "resume.json" },
      { kind: "file_json_resume", ref: "inline:resume.json", label: "resume-inline.json" },
      { kind: "lapras", ref: "lapras", label: "LAPRAS" },
    ],
    thumbnails: true,
  });
  const pdfRow = importRows.find((row) => row.kind === "file_document");
  if (pdfRow === undefined) throw new Error("fixture lost its file_document row");
  const thumbnailKey = `imports/${organizationId}/${person.id}/thumbnails/${pdfRow.id}-ab12cd34.png`;
  await markImportSourceThumbnailReady(t.db, pdfRow.id, thumbnailKey);
  storedObjectKeys.push(thumbnailKey);
  // The avatar objects — the original (`persons.avatar_ref`, ADR-0157) AND
  // the worker-rendered display raster (`avatar_display_ref`, ADR-0158) —
  // are stored objects too and must BOTH ride the same edge.
  const avatarKey = `avatars/${person.id}/avatar-ab12cd34.jpg`;
  await setPersonAvatarRef(t.db, { personId: person.id, avatarRef: avatarKey });
  storedObjectKeys.push(avatarKey);
  const avatarDisplayKey = `avatars/${person.id}/display-cd34ef56.jpg`;
  await setPersonAvatarDisplayRef(t.db, {
    personId: person.id,
    expectedSourceRef: avatarKey,
    displayRef: avatarDisplayKey,
  });
  storedObjectKeys.push(avatarDisplayKey);
  // A real state transition, so the surviving funnel history has a row.
  await transitionCandidacy(t.db, staffRecordViewer(context()), {
    candidacyId: candidacy.id,
    to: "screening_passed",
  });

  // erased_cascade: the employment tenure record dies with the
  // person (person_id CASCADE; candidacy_id would carry it too). Raw insert
  // in production shape — production writes go only through
  // transitionCandidacy's converted step.
  await t.db.insert(employments).values({
    organizationId: organizationId,
    personId: person.id,
    candidacyId: candidacy.id,
    startDate: "2026-07-01",
    state: "active",
    source: "converted",
  });

  // erased_cascade: talent-pool membership dies with the
  // person; the pool itself is no_person_data and must survive.
  const pool = first(
    await t.db
      .insert(talentPools)
      .values({ organizationId: organizationId, kind: "pool", name: "ML infrastructure" })
      .returning(),
  );
  await t.db.insert(talentPoolMembers).values({
    organizationId: organizationId,
    poolId: pool.id,
    personId: person.id,
    source: "manual",
  });

  // erased_cascade: match_cards / a drawn match card is the
  // person's own decision state on a pair (person_id CASCADE; mutable
  // working state, never capture) — seeded as a row because the draw
  // itself needs the whole eligibility fixture the scan builds. It is also
  // how the organization met the person, so it stands before the evaluation.
  await t.db.insert(matchCards).values({
    personId: person.id,
    jobId: job.id,
    organizationId,
    round: 1,
    position: 0,
  });

  // erased_cascade: the candidate evaluation (comment free text included)
  // dies with the person. The counterpart named in request B below was met
  // on the job too.
  await surfaceForTest(t.db, { organizationId, personId: counterpart.id, jobId: job.id });
  await saveCandidateEvaluation(
    t.db,
    context(),
    { personId: null },
    {
      personId: person.id,
      grade: "A",
      note: "erase this comment with the person",
    },
  );

  // erased_cascade: evaluation_requests + evaluation_request_items
  // — BOTH request axes and the item axis. Request A dies with the person as
  // its REQUESTER; request B (filed by the surviving counterpart, who needs a
  // membership to act as evaluator) survives with the person's ITEM removed
  // and the counterpart's item remaining — no ghost entries.
  await t.db
    .insert(orgMemberships)
    .values({ organizationId: organizationId, personId: counterpart.id, role: "member" })
    .onConflictDoNothing();
  await requestEvaluation(
    t.db,
    context(),
    { personId: null },
    {
      jobId: job.id,
      requesterPersonId: person.id,
      evaluatorPersonId: counterpart.id,
      personIds: [counterpart.id],
    },
  );
  await requestEvaluation(
    t.db,
    context(),
    { personId: null },
    {
      jobId: job.id,
      requesterPersonId: counterpart.id,
      evaluatorPersonId: counterpart.id,
      personIds: [person.id, counterpart.id],
    },
  );

  // Outbound source connections (ADR-0148): erased_in_sweep takes the Google
  // Drive row whose account is the calendar account the person connected
  // above; the other organization's row names an account nobody has tied to
  // the person, so it stays.
  for (const [connectionOrganizationId, accountLabel] of [
    [organizationId, "Erase-Fixture-Calendar@Example.com"],
    [otherOrganizationId, "erase-fixture@example.com"],
  ] as const) {
    await upsertOrgSourceConnection(
      t.db,
      { organizationId: connectionOrganizationId },
      {
        provider: "google_drive",
        accessToken: "erase-fixture-access",
        refreshToken: "erase-fixture-refresh",
        accountLabel,
      },
    );
  }
  // pseudonymous_survivor: an explicit capture row keyed by the token.
  await t.db.insert(availabilitySignals).values({
    provenance: "provided",
    occurredAt: new Date(),
    personToken: person.subjectToken,
    kind: "actively_looking",
  });

  // pseudonymous_survivor: a contact-share grant row — value-free
  // (channel + reason only), so it survives erasure unlinkably. The phone
  // subject, because the fixture's real milestone writers already seam-wrote
  // the email grant (the person has an email and reaches scheduling).
  await t.db.insert(contactShareRecords).values({
    provenance: "provided",
    occurredAt: new Date(),
    personToken: person.subjectToken,
    granteeOrganizationId: organizationId,
    subject: "phone",
    grantTrigger: "scheduling",
  });

  // pseudonymous_survivor: the agent-activity capture row, written
  // through its choke point (the report funnel's pre-funnel stage source).
  await recordAgentActivityEventsIfNew(t.db, context(), [
    { personId: person.id, kind: "considered", jobId: job.id, provenance: "inferred" },
  ]);
  // erased_cascade: the candidate-realm login identity — auth user
  // anchored on the person, with a live session and a credential account
  // hanging off it (the transitive CASCADE chain user → session/account).
  const authUser = first(
    await t.db
      .insert(candidateAuthUsers)
      .values({
        personId: person.id,
        name: "Erase Me",
        email: `erase-me-${randomUUID()}@example.com`,
      })
      .returning(),
  );
  // Two live sessions (say, two browsers): the erasure must remove them all.
  const candidateSessionTokens = [randomUUID(), randomUUID()];
  await t.db.insert(candidateAuthSessions).values(
    candidateSessionTokens.map((token) => ({
      userId: authUser.id,
      token,
      expiresAt: new Date(Date.now() + 60_000),
    })),
  );
  await t.db.insert(candidateAuthAccounts).values({
    userId: authUser.id,
    accountId: authUser.id,
    providerId: "credential",
    password: "scrypt-hash-placeholder",
  });
  // Candidate-chosen second factors: TOTP registration + passkey
  // hang off the auth user through the same transitive CASCADE chain.
  await t.db.insert(candidateAuthTwoFactors).values({
    userId: authUser.id,
    secret: "totp-secret-placeholder",
    backupCodes: "encrypted-backup-codes",
  });
  await t.db.insert(candidateAuthPasskeys).values({
    userId: authUser.id,
    publicKey: "public-key-placeholder",
    credentialID: randomUUID(),
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
  });
  // MCP OAuth surface: a third-party client the person registered
  // (erased_set_null — the client row survives, the registrant link clears),
  // holding a live token + consent for the person (both CASCADE via the
  // auth user).
  const oauthClient = first(
    await t.db
      .insert(candidateAuthOauthClients)
      .values({
        name: "erase-fixture MCP client",
        clientId: `erase-client-${randomUUID()}`,
        redirectUris: ["https://client.example/callback"],
        userId: authUser.id,
      })
      .returning(),
  );
  await t.db.insert(candidateAuthOauthAccessTokens).values({
    token: hashOAuthToken(`erase-at-${randomUUID()}`),
    expiresAt: new Date(Date.now() + 60_000),
    clientId: oauthClient.clientId,
    userId: authUser.id,
    scopes: ["profile:read", "search:read"],
  });
  await t.db.insert(candidateAuthOauthConsents).values({
    clientId: oauthClient.clientId,
    userId: authUser.id,
    scopes: ["profile:read", "search:read"],
  });
  // The 1.7 refresh-token row: person-bound through the same
  // auth-user CASCADE as the access token.
  await t.db.insert(candidateAuthOauthRefreshTokens).values({
    token: `erase-rt17-${randomUUID()}`,
    clientId: oauthClient.clientId,
    userId: authUser.id,
    expiresAt: new Date(Date.now() + 120_000),
    scopes: ["profile:read", "search:read", "offline_access"],
  });
  // erased_cascade: the staff-realm login identity — auth user
  // with session, credential account, TOTP registration, and passkey — plus
  // an invitation the person SENT (dies with its inviter).
  const staffUser = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        organizationId: organizationId,
        personId: person.id,
        name: "Erase Me (staff)",
        email: `erase-me-staff-${randomUUID()}@example.com`,
      })
      .returning(),
  );
  const staffSessionTokens = [randomUUID()];
  await t.db.insert(staffAuthSessions).values(
    staffSessionTokens.map((token) => ({
      userId: staffUser.id,
      token,
      expiresAt: new Date(Date.now() + 60_000),
    })),
  );
  await t.db.insert(staffAuthAccounts).values({
    userId: staffUser.id,
    accountId: staffUser.id,
    providerId: "credential",
    password: "scrypt-hash-placeholder",
  });
  await t.db.insert(staffAuthTwoFactors).values({
    userId: staffUser.id,
    secret: "totp-secret-placeholder",
    backupCodes: "encrypted-backup-codes",
  });
  await t.db.insert(staffAuthPasskeys).values({
    userId: staffUser.id,
    publicKey: "public-key-placeholder",
    credentialID: randomUUID(),
    counter: 0,
    deviceType: "singleDevice",
    backedUp: false,
  });
  // Staff MCP OAuth surface: the candidate trio's symmetric twin —
  // a third-party client the staff member registered (erased_set_null — the
  // client row survives, the registrant link clears), holding a live token +
  // consent for the member (both CASCADE via the staff auth user).
  const staffOauthClient = first(
    await t.db
      .insert(staffAuthOauthClients)
      .values({
        name: "erase-fixture staff MCP client",
        clientId: `erase-staff-client-${randomUUID()}`,
        redirectUris: ["https://client.example/callback"],
        userId: staffUser.id,
      })
      .returning(),
  );
  const staffOauthToken = first(
    await t.db
      .insert(staffAuthOauthAccessTokens)
      .values({
        token: hashOAuthToken(`erase-staff-at-${randomUUID()}`),
        expiresAt: new Date(Date.now() + 60_000),
        clientId: staffOauthClient.clientId,
        userId: staffUser.id,
        scopes: ["posting:read", "posting:write", "pipeline:read"],
      })
      .returning(),
  );
  await t.db.insert(staffAuthOauthConsents).values({
    clientId: staffOauthClient.clientId,
    userId: staffUser.id,
    scopes: ["posting:read", "pipeline:read"],
  });
  await t.db.insert(staffAuthOauthRefreshTokens).values({
    token: `erase-staff-rt17-${randomUUID()}`,
    clientId: staffOauthClient.clientId,
    userId: staffUser.id,
    expiresAt: new Date(Date.now() + 120_000),
    scopes: ["posting:read", "pipeline:read", "offline_access"],
  });
  // Organization IdP the person registered (erased_set_null — the org's SSO
  // configuration survives its registrant, the audit reference clears).
  await t.db.insert(staffAuthSsoProviders).values({
    organizationId: organizationId,
    userId: staffUser.id,
    issuer: "https://accounts.google.com",
    domain: "erase-fixture.example",
    providerId: `google-${randomUUID()}`,
    oidcConfig: JSON.stringify({ clientId: "erase-fixture" }),
  });
  await t.db.insert(orgStaffInvitations).values({
    organizationId: organizationId,
    email: `invitee-${randomUUID()}@example.com`,
    role: "member",
    tokenHash: randomUUID(),
    invitedByPersonId: person.id,
    expiresAt: new Date(Date.now() + 60_000),
  });
  // ... and one ADDRESSED TO the erased person's email from the counterpart:
  // the invitee has no FK, so the deletePerson sweep is what clears it.
  // Lowercased as every production invitation write is
  // (createStaffInvitationInputSchema) — the sweep must match it against
  // the person's mixed-case legacy email.
  await t.db.insert(orgStaffInvitations).values({
    organizationId: organizationId,
    email: person.email!.toLowerCase(),
    role: "member",
    tokenHash: randomUUID(),
    invitedByPersonId: counterpart.id,
    expiresAt: new Date(Date.now() + 60_000),
  });
  // A pending self-serve signup addressed to the person's email: FK-less
  // pre-account PII (ADR-0120) — only the deletePerson sweep clears it.
  await t.db.insert(orgSignupRequests).values({
    companyName: "erase-fixture Ltd.",
    founderName: "Erase Fixture",
    email: person.email!.toLowerCase(),
    locale: "ja",
    tokenHash: randomUUID(),
    expiresAt: new Date(Date.now() + 60_000),
  });

  // An in-flight phone verification: person FK CASCADE erases it.
  await t.db.insert(phoneVerificationRequests).values({
    personId: person.id,
    phone: "+819012345678",
    codeHash: randomUUID(),
    contactUse: true,
    expiresAt: new Date(Date.now() + 60_000),
  });

  // A provider hard-bounce verdict for the person's address (ADR-0124):
  // pseudonymous_survivor — the ledger stores only the address hash and
  // must outlive the person to keep protecting sender reputation.
  await recordEmailSuppression(t.db, {
    email: person.email!,
    reason: "hard_bounce",
    source: "resend",
    eventAt: new Date(),
  });

  // The key store is the EE module's: the api reference below names
  // a key id the suite's permissive extension answers for, and no row exists
  // in this tree. The bound key's CASCADE and the hook's token-keyed
  // revocation are the EE package's own integration suite.
  const boundCredentialId = randomUUID();

  const publicationPermission = first(
    await t.db
      .insert(jobExternalPublications)
      .values({
        jobId: job.id,
        organizationId,
        version: 3,
        policyVersion: 1,
        originalPublishedAt: new Date(1000),
        validThrough: new Date(4000),
        stopReason: "withdrawn",
      })
      .returning(),
  );
  await t.db
    .insert(orgMemberships)
    .values({ organizationId, personId: counterpart.id, role: "member" })
    .onConflictDoNothing();
  const nextStaff = first(
    await t.db
      .insert(staffAuthUsers)
      .values({
        organizationId,
        personId: counterpart.id,
        name: "next staff",
        email: `next-${randomUUID()}@example.com`,
      })
      .returning(),
  );
  const common = { organizationId, personId: person.id };
  const refs: JobExternalPublicationReference[] = [
    { ...common, kind: "ui", userId: staffUser.id },
    { ...common, kind: "api", credentialId: boundCredentialId },
    {
      ...common,
      kind: "oauth",
      userId: staffUser.id,
      credentialId: staffOauthToken.id,
      clientId: staffOauthClient.clientId,
    },
    { organizationId, personId: counterpart.id, kind: "ui", userId: nextStaff.id },
  ];
  const publicationChanges = [];
  for (const [index, reference] of refs.entries()) {
    publicationChanges.push(
      await withJobExternalPublicationAuthority(t.db, reference, async ({ tx, attribution }) => {
        const fact = {
          jobId: job.id,
          organizationId,
          version: index + 1,
          postingVersion: 1,
          policyVersion: 1,
          operation: index === 1 ? ("withdraw" as const) : ("grant" as const),
          subjectToken: attribution.subjectToken,
          actorKind: attribution.kind,
          credentialId: "credentialId" in attribution ? attribution.credentialId : null,
          clientId: "clientId" in attribution ? attribution.clientId : null,
        };
        const stored = first(
          await tx.insert(jobExternalPublicationChanges).values(fact).returning(),
        );
        expect(stored).toMatchObject(fact);
        expect(Object.keys(attribution).sort()).toEqual(
          reference.kind === "ui"
            ? ["kind", "subjectToken"]
            : reference.kind === "api"
              ? ["credentialId", "kind", "subjectToken"]
              : ["clientId", "credentialId", "kind", "subjectToken"],
        );
        return stored;
      }),
    );
  }
  expect(publicationChanges[0]?.subjectToken).not.toBe(publicationChanges[3]?.subjectToken);
  return {
    publicationChanges,
    staffOauthTokenId: staffOauthToken.id,
    staffOauthClientId: staffOauthClient.id,
    publicationPermission,
    person,
    counterpart,
    thread,
    candidacy,
    confirmedByPersonSlotId: confirmedByPersonSlot.id,
    counterpartDeclineId: counterpartDecline.id,
    counterpartDecisionRecordId: counterpartDecisionRecord.id,
    agreementId: agreement.id,
    counterpartMessageId: counterpartMessage.message.id,
    authUserId: authUser.id,
    staffUserId: staffUser.id,
    storedObjectKeys,
    codeSendProviderId,
    personEmail: person.email!,
  };
}

/**
 * Rows referencing the target person, per erased table — keyed by the
 * registry so a NEWLY classified erased table without fixture coverage
 * fails this suite (the behavioral gate keeps pace with the declaration).
 */
function erasedRowCounts(fixture: {
  person: { id: string };
  candidacy: { id: string };
  authUserId: string;
  staffUserId: string;
  personEmail: string;
}): Record<string, () => Promise<number>> {
  const personId = fixture.person.id;
  return {
    candidate_auth_users: () =>
      count(sql`SELECT count(*) AS count FROM candidate_auth_users WHERE person_id = ${personId}`),
    // Keyed by the captured auth-user id (not a join) so
    // an orphaned session/account row is caught if the CASCADE edge breaks.
    candidate_auth_sessions: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_sessions WHERE user_id = ${fixture.authUserId}`,
      ),
    candidate_auth_accounts: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_accounts WHERE user_id = ${fixture.authUserId}`,
      ),
    candidate_auth_oauth_clients: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_oauth_clients WHERE user_id = ${fixture.authUserId}`,
      ),
    candidate_auth_oauth_access_tokens: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_oauth_access_tokens WHERE user_id = ${fixture.authUserId}`,
      ),
    candidate_auth_oauth_consents: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_oauth_consents WHERE user_id = ${fixture.authUserId}`,
      ),
    candidate_auth_oauth_refresh_tokens: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_oauth_refresh_tokens WHERE user_id = ${fixture.authUserId}`,
      ),
    candidate_auth_two_factors: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_two_factors WHERE user_id = ${fixture.authUserId}`,
      ),
    candidate_auth_passkeys: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_auth_passkeys WHERE user_id = ${fixture.authUserId}`,
      ),
    staff_auth_users: () =>
      count(sql`SELECT count(*) AS count FROM staff_auth_users WHERE person_id = ${personId}`),
    staff_auth_sessions: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_sessions WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_accounts: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_accounts WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_two_factors: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_two_factors WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_passkeys: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_passkeys WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_oauth_clients: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_oauth_clients WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_oauth_access_tokens: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_oauth_access_tokens WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_oauth_consents: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_oauth_consents WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_oauth_refresh_tokens: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_oauth_refresh_tokens WHERE user_id = ${fixture.staffUserId}`,
      ),
    staff_auth_sso_providers: () =>
      count(
        sql`SELECT count(*) AS count FROM staff_auth_sso_providers WHERE user_id = ${fixture.staffUserId}`,
      ),
    // Both invitation edges: rows the person SENT (inviter FK CASCADE) and
    // rows addressed to their email through the deletePerson sweep —
    // case-insensitively, since the fixture's person email is mixed-case
    // while the invitation is stored lowercase.
    org_staff_invitations: () =>
      count(
        sql`SELECT count(*) AS count FROM org_staff_invitations
             WHERE invited_by_person_id = ${personId} OR lower(email) = lower(${fixture.personEmail})`,
      ),
    org_signup_requests: () =>
      count(
        sql`SELECT count(*) AS count FROM org_signup_requests
             WHERE lower(email) = lower(${fixture.personEmail})`,
      ),
    organization_source_connections: () =>
      count(
        sql`SELECT count(*) AS count FROM organization_source_connections
             WHERE lower(account_label) = 'erase-fixture-calendar@example.com'`,
      ),
    phone_verification_requests: () =>
      count(
        sql`SELECT count(*) AS count FROM phone_verification_requests WHERE person_id = ${personId}`,
      ),
    persons: () => count(sql`SELECT count(*) AS count FROM persons WHERE id = ${personId}`),
    profile_versions: () =>
      count(sql`SELECT count(*) AS count FROM profile_versions WHERE person_id = ${personId}`),
    chunks: () =>
      count(
        sql`SELECT count(*) AS count FROM chunks WHERE owner_type = 'person' AND owner_id = ${personId}`,
      ),
    "restricted.protected_attributes": () =>
      count(
        sql`SELECT count(*) AS count FROM restricted.protected_attributes WHERE person_id = ${personId}`,
      ),
    notification_preferences: () =>
      count(
        sql`SELECT count(*) AS count FROM notification_preferences WHERE person_id = ${personId}`,
      ),
    drafting_instructions: () =>
      count(sql`SELECT count(*) AS count FROM drafting_instructions WHERE person_id = ${personId}`),
    push_subscriptions: () =>
      count(sql`SELECT count(*) AS count FROM push_subscriptions WHERE person_id = ${personId}`),
    person_webhook_endpoints: () =>
      count(
        sql`SELECT count(*) AS count FROM person_webhook_endpoints WHERE person_id = ${personId}`,
      ),
    org_memberships: () =>
      count(sql`SELECT count(*) AS count FROM org_memberships WHERE person_id = ${personId}`),
    job_staff_assignments: () =>
      count(sql`SELECT count(*) AS count FROM job_staff_assignments WHERE person_id = ${personId}`),
    // The agreement record (ADR-0229) stops naming the candidate it is about.
    agreements: () =>
      count(sql`SELECT count(*) AS count FROM agreements WHERE person_id = ${personId}`),
    conversation_reply_drafts: () =>
      count(
        sql`SELECT count(*) AS count FROM conversation_reply_drafts WHERE person_id = ${personId}`,
      ),
    interest_note_drafts: () =>
      count(sql`SELECT count(*) AS count FROM interest_note_drafts WHERE person_id = ${personId}`),
    conversation_asked_facts: () =>
      count(
        sql`SELECT count(*) AS count FROM conversation_asked_facts WHERE person_id = ${personId}`,
      ),
    proposal_requests: () =>
      count(sql`SELECT count(*) AS count FROM proposal_requests WHERE person_id = ${personId}`),
    thread_participants: () =>
      count(sql`SELECT count(*) AS count FROM thread_participants WHERE person_id = ${personId}`),
    messages: () =>
      count(sql`SELECT count(*) AS count FROM messages WHERE sender_person_id = ${personId}`),
    material_requests: () =>
      count(sql`SELECT count(*) AS count FROM material_requests WHERE person_id = ${personId}`),
    talent_pool_members: () =>
      count(sql`SELECT count(*) AS count FROM talent_pool_members WHERE person_id = ${personId}`),
    candidate_evaluations: () =>
      count(sql`SELECT count(*) AS count FROM candidate_evaluations WHERE person_id = ${personId}`),
    evaluation_requests: () =>
      count(
        sql`SELECT count(*) AS count FROM evaluation_requests
             WHERE requester_person_id = ${personId} OR evaluator_person_id = ${personId}`,
      ),
    evaluation_request_items: () =>
      count(
        sql`SELECT count(*) AS count FROM evaluation_request_items WHERE person_id = ${personId}`,
      ),
    thread_workstates: () =>
      count(
        sql`SELECT count(*) AS count FROM thread_workstates WHERE assignee_person_id = ${personId}`,
      ),
    candidacies: () =>
      count(sql`SELECT count(*) AS count FROM candidacies WHERE person_id = ${personId}`),
    interview_slots: () =>
      count(
        sql`SELECT count(*) AS count FROM interview_slots WHERE candidacy_id = ${fixture.candidacy.id}`,
      ),
    candidate_job_assessments: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_job_assessments WHERE person_id = ${personId}`,
      ),
    job_fit_reports: () =>
      count(sql`SELECT count(*) AS count FROM job_fit_reports WHERE person_id = ${personId}`),
    employments: () =>
      count(sql`SELECT count(*) AS count FROM employments WHERE person_id = ${personId}`),
    availability_slots: () =>
      count(sql`SELECT count(*) AS count FROM availability_slots WHERE person_id = ${personId}`),
    person_calendar_connections: () =>
      count(
        sql`SELECT count(*) AS count FROM person_calendar_connections WHERE person_id = ${personId}`,
      ),
    candidate_standing_delegations: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_standing_delegations WHERE person_id = ${personId}`,
      ),
    reply_assist_consents: () =>
      count(sql`SELECT count(*) AS count FROM reply_assist_consents WHERE person_id = ${personId}`),
    candidate_private_conditions: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_private_conditions WHERE person_id = ${personId}`,
      ),
    condition_compile_residues: () =>
      count(
        sql`SELECT count(*) AS count FROM condition_compile_residues WHERE person_id = ${personId}`,
      ),
    candidate_refusals: () =>
      count(sql`SELECT count(*) AS count FROM candidate_refusals WHERE person_id = ${personId}`),
    candidate_refusal_suggestion_dismissals: () =>
      count(
        sql`SELECT count(*) AS count FROM candidate_refusal_suggestion_dismissals WHERE person_id = ${personId}`,
      ),
    candidacy_decision_records: () =>
      count(
        sql`SELECT count(*) AS count FROM candidacy_decision_records WHERE person_id = ${personId}`,
      ),
    match_declines: () =>
      count(sql`SELECT count(*) AS count FROM match_declines WHERE person_id = ${personId}`),
    match_rankings: () =>
      count(sql`SELECT count(*) AS count FROM match_rankings WHERE person_id = ${personId}`),
    match_cards: () =>
      count(sql`SELECT count(*) AS count FROM match_cards WHERE person_id = ${personId}`),
    profile_import_sources: () =>
      count(
        sql`SELECT count(*) AS count FROM profile_import_sources WHERE person_id = ${personId}`,
      ),
    suggestion_dismissals: () =>
      count(sql`SELECT count(*) AS count FROM suggestion_dismissals WHERE person_id = ${personId}`),
    frame_consultation_dismissals: () =>
      count(
        sql`SELECT count(*) AS count FROM frame_consultation_dismissals WHERE person_id = ${personId}`,
      ),
    sms_spend_ledger: () =>
      count(sql`SELECT count(*) AS count FROM sms_spend_ledger WHERE person_id = ${personId}`),
    sms_code_sends: () =>
      count(sql`SELECT count(*) AS count FROM sms_code_sends WHERE person_id = ${personId}`),
  };
}

describe("erasePerson full-fixture sweep", () => {
  it("match_rankings: the fixture seeds BOTH directions of the pair and erasure clears both", async () => {
    const fixture = await seedFullFixture();
    const before = await t.db
      .select({ direction: matchRankings.direction })
      .from(matchRankings)
      .where(eq(matchRankings.personId, fixture.person.id));
    // Not the registry's `>= 1` floor: one seeded direction would pass that
    // while the other side's rows stayed untested.
    expect(before.length).toBeGreaterThanOrEqual(2);
    expect(new Set(before.map((row) => row.direction))).toEqual(
      new Set(["person_to_job", "job_to_person"]),
    );

    await erasePerson(t.db, fixture.person.id, noopErasureEdges);

    const after = await t.db
      .select({ id: matchRankings.id })
      .from(matchRankings)
      .where(eq(matchRankings.personId, fixture.person.id));
    expect(after).toHaveLength(0);
  });

  it("erases every classified erased table, SET NULLs the workstate, and leaves survivors unlinkable", async () => {
    const fixture = await seedFullFixture();
    const counts = erasedRowCounts(fixture);

    // The fixture must cover EVERY table the registry claims is erased —
    // classify a new table and this suite refuses to pass until it is seeded
    // and asserted here.
    const erasedTables = Object.entries(PERSON_ERASURE_CLASSIFICATION)
      .filter(([, entry]) =>
        ["identity_root", "erased_cascade", "erased_set_null", "erased_in_sweep"].includes(
          entry.posture,
        ),
      )
      .map(([table]) => table)
      .sort();
    expect(Object.keys(counts).sort()).toEqual(erasedTables);
    for (const table of erasedTables) {
      expect(await counts[table]?.(), `fixture must seed ${table}`).toBeGreaterThanOrEqual(1);
    }

    const personSms = await seedSmsFootprint(fixture.person);
    const counterpartSms = await seedSmsFootprint(fixture.counterpart);
    const { sends: personSends, before: personSendsBefore } = personSms;
    const { sends: counterpartSends, before: counterpartSendsBefore } = counterpartSms;
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const { edges, storedObjectCalls } = recordingErasureEdges();
    await erasePerson(t.db, fixture.person.id, edges);
    expect(await t.db.select().from(jobExternalPublications)).toEqual([
      fixture.publicationPermission,
    ]);

    // Every text and code the person was sent is asked to be deleted at the
    // provider, the fixture's own code send included; the counterpart's are not.
    await expectSmsRecordDeletionJobs([fixture.codeSendProviderId, ...personSms.ids]);

    // The non-DB edge received the person's FULL external footprint: every
    // stored-object ref (and only those — inline/url/lapras excluded).
    expect(storedObjectCalls).toHaveLength(1);
    expect([...(storedObjectCalls[0] ?? [])].sort()).toEqual([...fixture.storedObjectKeys].sort());

    for (const table of erasedTables) {
      expect(await counts[table]?.(), `${table} must hold zero rows for the erased person`).toBe(0);
    }

    // erased_set_null detail: the workstate ROW survives, status intact.
    const workstates = await t.db.select().from(threadWorkstates);
    expect(workstates).toHaveLength(1);
    expect(first(workstates).assigneePersonId).toBeNull();
    expect(first(workstates).status).toBe("in_progress");

    // erased_set_null detail: the slot the person confirmed on the counterpart's candidacy survives — status
    // intact, confirmer cleared (the decision log read then honestly omits it: no invented names).
    const [confirmedSlot] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, fixture.confirmedByPersonSlotId));
    expect(confirmedSlot?.status).toBe("confirmed");
    expect(confirmedSlot?.confirmedByPersonId).toBeNull();

    // erased_set_null detail: the decline the person DECIDED against the
    // counterpart survives (the counterpart's suppression history), reason
    // intact, the decider axis cleared.
    const [counterpartDecline] = await t.db
      .select()
      .from(matchDeclines)
      .where(eq(matchDeclines.id, fixture.counterpartDeclineId));
    expect(counterpartDecline?.kind).toBe("company_unfit");
    expect(counterpartDecline?.decidedBy).toBeNull();

    // The ledger row about the counterpart survives — the
    // recording intact; the ledger carries no decider axis to clear.
    const [counterpartDecisionRecord] = await t.db
      .select()
      .from(candidacyDecisionRecords)
      .where(eq(candidacyDecisionRecords.id, fixture.counterpartDecisionRecordId));
    expect(counterpartDecisionRecord?.decidingNote).toBe("erase-fixture counterpart decision");

    // erased_set_null detail: the agreement record survives as the seat of
    // the selection history recorded on it — chat, recorder,
    // instants and answer intact, the candidate reference cleared.
    const [survivingAgreement] = await t.db
      .select()
      .from(agreements)
      .where(eq(agreements.id, fixture.agreementId));
    expect(survivingAgreement?.personId).toBeNull();
    expect(survivingAgreement?.threadId).toBe(fixture.thread.id);
    expect(survivingAgreement?.recordedByPersonId).toBe(fixture.counterpart.id);

    // erased_set_null detail: the organization's IdP registration survives the
    // registrant, the audit reference cleared.
    const ssoProviders = await t.db.select().from(staffAuthSsoProviders);
    expect(ssoProviders).toHaveLength(1);
    expect(first(ssoProviders).userId).toBeNull();
    expect(first(ssoProviders).domain).toBe("erase-fixture.example");

    // erased_set_null detail: the MCP OAuth client registration survives its
    // registrant (other persons' connections may hang off it), the
    // provenance link cleared — while the person's own token and consent
    // died with the auth user (asserted to zero above).
    const oauthClients = await t.db.select().from(candidateAuthOauthClients);
    expect(oauthClients).toHaveLength(1);
    expect(first(oauthClients).userId).toBeNull();
    expect(first(oauthClients).name).toBe("erase-fixture MCP client");

    // erased_set_null detail: the STAFF realm's client registration
    // behaves the same way — the row survives, the registrant
    // link clears, the member's own token and consent are zero above.
    const staffOauthClients = await t.db.select().from(staffAuthOauthClients);
    expect(staffOauthClients).toHaveLength(1);
    expect(first(staffOauthClients).userId).toBeNull();
    expect(first(staffOauthClients).name).toBe("erase-fixture staff MCP client");

    // A connection of an account that is not proved to be the person's stays
    // with its organization (ADR-0148).
    const connectionRows = await t.db.select().from(organizationSourceConnections);
    expect(connectionRows).toHaveLength(1);
    expect(first(connectionRows).accountLabel).toBe("erase-fixture@example.com");

    // Survivors: capture rows persist but their token resolves to no person.
    const signals = await t.db.select().from(availabilitySignals);
    expect(signals).toHaveLength(1);
    const token = first(signals).personToken;
    expect(
      await count(sql`SELECT count(*) AS count FROM persons WHERE subject_token = ${token}`),
    ).toBe(0);
    expect((await t.db.select().from(consentRecords)).length).toBeGreaterThanOrEqual(1);
    // The surviving grants have no field for contact details.
    const contactShares = await t.db.select().from(contactShareRecords);
    expect(contactShares.map((row) => row.subject)).toContain("phone");
    expect(contactShares.length).toBeGreaterThanOrEqual(1);
    expect((await t.db.select().from(candidacyTransitions)).length).toBeGreaterThanOrEqual(1);
    expect((await t.db.select().from(interests)).length).toBeGreaterThanOrEqual(1);
    expect((await t.db.select().from(notificationDeliveries)).length).toBeGreaterThanOrEqual(1);
    // The attempt rows of those notifications survive as well, without the ids
    // that open the mail and SMS services' own records; the outcome stays, and
    // so does every value of the counterpart's rows.
    expect(personSendsBefore.emails).toHaveLength(2);
    expect(await personSends()).toEqual({
      emails: personSendsBefore.emails.map((row) => ({
        ...row,
        messageId: null,
        smtpResponse: null,
        updatedAt: expect.any(Date),
      })),
      texts: personSendsBefore.texts.map((row) => ({
        ...row,
        providerMessageId: null,
        updatedAt: expect.any(Date),
      })),
    });
    expect(await counterpartSends()).toEqual(counterpartSendsBefore);
    for (const row of counterpartSendsBefore.emails) {
      expect(row).toMatchObject({
        attempts: 1,
        deliveredAt: expect.any(Date),
        messageId: expect.any(String),
        smtpResponse: expect.any(String),
      });
    }
    expect(first(counterpartSendsBefore.texts).providerMessageId).toEqual(expect.any(String));
    // The agent-activity capture row survives unlinkably too.
    expect(await t.db.select().from(agentActivityEvents)).toHaveLength(1);
    // The suppression ledger row survives erasure (pseudonymous_survivor,
    // ADR-0124): hash-only — no address is left behind, the block stands.
    expect(await t.db.select().from(emailSuppressions)).toHaveLength(1);

    // The evaluation row, its note included, died with the person.
    expect(await t.db.select().from(candidateEvaluations)).toHaveLength(0);

    // The request the person filed died with them; the counterpart's
    // request survives with the erased person's item removed (no ghosts).
    const remainingRequests = await t.db.select().from(evaluationRequests);
    expect(remainingRequests).toHaveLength(1);
    expect(first(remainingRequests).requesterPersonId).toBe(fixture.counterpart.id);
    const remainingItems = await t.db.select().from(evaluationRequestItems);
    expect(remainingItems).toHaveLength(1);
    expect(first(remainingItems).personId).toBe(fixture.counterpart.id);

    // The person's staff assignment died; the job and the
    // counterpart's assignment survive (CASCADE follows the person only).
    const remainingAssignments = await t.db.select().from(jobStaffAssignments);
    expect(remainingAssignments).toHaveLength(1);
    expect(first(remainingAssignments).personId).toBe(fixture.counterpart.id);

    // The membership row died with the person, while the pool survives.
    expect(await t.db.select().from(talentPools)).toHaveLength(1);
    expect(await t.db.select().from(talentPoolMembers)).toHaveLength(0);

    // The counterparty side of the conversation is intact.
    expect(await t.db.select().from(threads)).toHaveLength(1);
    const participants = await t.db.select().from(threadParticipants);
    expect(participants).toHaveLength(1);
    expect(first(participants).personId).toBe(fixture.counterpart.id);
    const remainingMessages = await t.db.select().from(messages);
    expect(remainingMessages).toHaveLength(1);
    expect(first(remainingMessages).senderPersonId).toBe(fixture.counterpart.id);
  });
});

describe("erasePerson — non-DB edges are fail-closed (in-transaction rollback)", () => {
  /** Person with a file-backed import source and both realms' sessions. */
  async function seedEdgeFixture() {
    const person = await seedPerson({ name: "Edge Person" });
    const storedKey = `imports/${organizationId}/${person.id}/resume-rollback.pdf`;
    await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "file_document", ref: storedKey, label: "resume.pdf" }],
    });
    const authUser = first(
      await t.db
        .insert(candidateAuthUsers)
        .values({
          personId: person.id,
          name: "Edge Person",
          email: `edge-${randomUUID()}@example.com`,
        })
        .returning(),
    );
    await t.db.insert(candidateAuthSessions).values({
      userId: authUser.id,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    const staffUser = first(
      await t.db
        .insert(staffAuthUsers)
        .values({
          organizationId: organizationId,
          personId: person.id,
          name: "Edge Person (staff)",
          email: `edge-staff-${randomUUID()}@example.com`,
        })
        .returning(),
    );
    await t.db.insert(staffAuthSessions).values({
      userId: staffUser.id,
      token: randomUUID(),
      expiresAt: new Date(Date.now() + 60_000),
    });
    return { person };
  }

  async function expectEverythingIntact(fixture: { person: { id: string } }) {
    // The person, their import rows and both realms' session rows all rolled
    // back (the before-sweep hook's effect is the EE suite's to pin).
    expect(
      await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${fixture.person.id}`),
    ).toBe(1);
    expect(
      await count(
        sql`SELECT count(*) AS count FROM profile_import_sources WHERE person_id = ${fixture.person.id}`,
      ),
    ).toBe(1);
    expect(
      await count(
        sql`SELECT count(*) AS count FROM candidate_auth_sessions s
             JOIN candidate_auth_users u ON s.user_id = u.id WHERE u.person_id = ${fixture.person.id}`,
      ),
    ).toBe(1);
    expect(
      await count(
        sql`SELECT count(*) AS count FROM staff_auth_sessions s
             JOIN staff_auth_users u ON s.user_id = u.id WHERE u.person_id = ${fixture.person.id}`,
      ),
    ).toBe(1);
  }

  it("a throwing deleteStoredObjects edge fails the erasure and rolls EVERYTHING back", async () => {
    const fixture = await seedEdgeFixture();
    const failure = new Error("S3 unreachable");
    await expect(
      erasePerson(t.db, fixture.person.id, {
        deleteStoredObjects: async () => {
          throw failure;
        },
      }),
    ).rejects.toBe(failure);
    await expectEverythingIntact(fixture);

    // The failure is transient by contract: the SAME call succeeds on retry.
    await erasePerson(t.db, fixture.person.id, noopErasureEdges);
    expect(
      await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${fixture.person.id}`),
    ).toBe(0);
  });
});

describe("erasePerson — the SMS provider's records", () => {
  it("an erasure that rolls back after its sweep leaves no deletion job and keeps every id", async () => {
    const person = await seedPerson({ name: "Rolled Back" });
    const sms = await seedSmsFootprint(person);
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
    const failure = new Error("the outer write failed");
    await expect(
      withTransaction(t.db, async (tx) => {
        await erasePerson(tx, person.id, noopErasureEdges);
        // The sweep ran to its end and the jobs were there to be rolled back.
        expect(await smsRecordDeletionJobs(tx)).toHaveLength(2);
        throw failure;
      }),
    ).rejects.toBe(failure);
    await expectSmsRecordDeletionJobs([]);
    expect(await sms.sends()).toEqual(sms.before);
    expect(
      await count(sql`SELECT count(*) AS count FROM sms_code_sends WHERE person_id = ${person.id}`),
    ).toBe(1);
  });
});

describe("erasePerson — refusals (no existence oracle, zero writes)", () => {
  it("nonexistent / garbage personId → identical person_not_found, zero writes, edges never called", async () => {
    const insider = await seedPerson();
    const bystander = await seedPerson({ name: "Bystander" });

    const { edges, storedObjectCalls } = recordingErasureEdges();
    for (const [label, personId] of [
      ["nonexistent", "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"],
      ["garbage", "garbage"],
    ] as const) {
      const error = await erasePerson(t.db, personId, edges).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error, label).toBeInstanceOf(ErasureRefusedError);
      expect((error as ErasureRefusedError).reason, label).toBe("person_not_found");
    }

    // A typed refusal happens BEFORE the edges: no external delete may run
    // for a person who was never erased.
    expect(storedObjectCalls).toHaveLength(0);
    // Zero writes: both persons stand.
    expect(await t.db.select().from(persons)).toHaveLength(2);
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${insider.id}`)).toBe(
      1,
    );
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${bystander.id}`)).toBe(
      1,
    );
  });
});

/**
 * The before-sweep hook bundle: a module holding credentials under
 * the person's token revokes them inside the erasure's transaction, after
 * the core's refusals and before the non-DB edges and the sweep.
 */
describe("erasePerson — the edition's before-sweep hooks", () => {
  afterEach(restoreCommunityEdition);

  async function bootWithHook(hook: ReturnType<typeof oneBeforeWriteHook<PersonErasure>>) {
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(personErasureBeforeSweepSlot, [hook]);
    });
  }

  it("hands a registered hook the person's id, subject token and the erasure's transaction once, and the erasure completes", async () => {
    const person = await seedPerson({ name: "Hooked Person" });
    const hook = oneBeforeWriteHook<PersonErasure>();
    await bootWithHook(hook);
    await erasePerson(t.db, person.id, noopErasureEdges);
    expect(hook.calls).toHaveLength(1);
    const { db: handed, ...erasure } = hook.calls[0] ?? { db: undefined };
    expect(erasure).toEqual({ personId: person.id, subjectToken: person.subjectToken });
    // The member only a transaction has: the hook writes through the erasure itself.
    expect(typeof (handed as { rollback?: unknown } | undefined)?.rollback).toBe("function");
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${person.id}`)).toBe(0);
  });

  it("a hook that throws fails the erasure inside the transaction: the person stands, the edges are never called, and a retry erases", async () => {
    const person = await seedPerson({ name: "Hooked Person" });
    const failure = new Error("test-ee key store unreachable");
    await bootWithHook({
      ...oneBeforeWriteHook<PersonErasure>(),
      check: async () => {
        throw failure;
      },
    });
    const { edges, storedObjectCalls } = recordingErasureEdges();
    const error = await erasePerson(t.db, person.id, edges).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ErasureRefusedError);
    expect((error as Error).cause).toBe(failure);
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${person.id}`)).toBe(1);
    expect(storedObjectCalls).toHaveLength(0);
    // Transient by contract: once the module answers, the same call erases.
    await bootWithHook(oneBeforeWriteHook<PersonErasure>());
    await erasePerson(t.db, person.id, noopErasureEdges);
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${person.id}`)).toBe(0);
  });

  it("a hook's refusal is no erasure refusal: a plain error naming the code, nothing erased, the edges never called", async () => {
    const person = await seedPerson({ name: "Hooked Person" });
    await bootWithHook(oneBeforeWriteHook<PersonErasure>({ ok: false, code: "test_ee_refused" }));
    const { edges, storedObjectCalls } = recordingErasureEdges();
    const error = await erasePerson(t.db, person.id, edges).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(ErasureRefusedError);
    expect((error as Error).message).toContain("test_ee_refused");
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${person.id}`)).toBe(1);
    expect(storedObjectCalls).toHaveLength(0);
  });
});

describe("erasePerson — the organizations' source connections (ADR-0148)", () => {
  /** A connection of its own new organization by default, so that several can stand side by side. */
  async function connect(
    accountLabel: string,
    provider: "google_drive" | "notion",
    ownerId?: string,
  ) {
    const owner =
      ownerId ??
      first(await t.db.insert(organizations).values({ name: accountLabel }).returning()).id;
    await upsertOrgSourceConnection(
      t.db,
      { organizationId: owner },
      { provider, accessToken: "fake-access", refreshToken: "fake-refresh", accountLabel },
    );
  }

  it("deletes the Drive rows of every proved address and keeps the rest", async () => {
    const person = await seedPerson({ email: "typed@example.com" });
    const seatOf = async (name: string) =>
      first(await t.db.insert(organizations).values({ name }).returning()).id;
    const unverifiedSeat = await seatOf("Unverified seat");
    const secondSeat = await seatOf("Second seat");
    const user = { name: person.name, personId: person.id };
    await t.db.insert(staffAuthUsers).values([
      { ...user, organizationId, email: "staff@example.com", emailVerified: true },
      {
        ...user,
        organizationId: unverifiedSeat,
        email: "staff-unverified@example.com",
        emailVerified: false,
      },
      {
        ...user,
        organizationId: secondSeat,
        email: "second@example.com",
        emailVerified: true,
      },
    ]);
    await t.db.insert(candidateAuthUsers).values([
      {
        name: person.name,
        personId: person.id,
        email: "candidate@example.com",
        emailVerified: true,
      },
      { name: person.name, personId: person.id, email: "candidate-unverified@example.com" },
    ]);
    await upsertPersonCalendarConnection(t.db, {
      personId: person.id,
      provider: "google_calendar",
      externalAccountId: "sub",
      accountEmail: "calendar@example.com",
      accessToken: "fake-access",
    });
    const kept = [
      ["typed@example.com", "google_drive"],
      ["staff-unverified@example.com", "google_drive", unverifiedSeat],
      ["candidate-unverified@example.com", "google_drive"],
      ["shared@example.com", "google_drive"],
      ["staff@example.com", "notion", organizationId],
      // What a person holds as staff proves nothing to an organization where they have no login.
      ["staff@example.com", "google_drive"],
      ["calendar@example.com", "google_drive"],
    ] as const;
    for (const [label, provider, ownerId] of kept) await connect(label, provider, ownerId);
    await connect("Staff@Example.COM", "google_drive", organizationId);
    await connect("Candidate@example.com", "google_drive");
    await connect("CALENDAR@example.com", "google_drive", secondSeat);

    await erasePerson(t.db, person.id, noopErasureEdges);

    const rows = await t.db
      .select({
        label: organizationSourceConnections.accountLabel,
        provider: organizationSourceConnections.provider,
      })
      .from(organizationSourceConnections);
    expect(rows.map((row) => [row.label, row.provider]).sort()).toEqual(
      kept.map(([label, provider]) => [label, provider]).sort(),
    );
  });
});

describe("erasePerson last-admin guard", () => {
  it("the organization's sole admin is refused (last_admin, zero writes); with a second admin the same person erases; a non-admin member erases", async () => {
    const admin = await seedPerson({ name: "Sole Admin" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: admin.id, role: "admin" });
    await t.db.insert(staffAuthUsers).values({
      organizationId,
      personId: admin.id,
      name: admin.name,
      email: "sole-admin@example.com",
      emailVerified: true,
    });
    await upsertOrgSourceConnection(
      t.db,
      { organizationId },
      {
        provider: "google_drive",
        accessToken: "fake-access",
        accountLabel: "sole-admin@example.com",
      },
    );

    const refusal = await erasePerson(t.db, admin.id, noopErasureEdges).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(refusal).toBeInstanceOf(ErasureRefusedError);
    expect((refusal as ErasureRefusedError).reason).toBe("last_admin");
    // Zero writes: the person, the membership and the connection stand.
    expect(await t.db.select().from(persons)).toHaveLength(1);
    expect(await t.db.select().from(orgMemberships)).toHaveLength(1);
    expect(await t.db.select().from(organizationSourceConnections)).toHaveLength(1);

    // A second admin lifts the guard for the SAME person.
    const second = await seedPerson({ name: "Second Admin" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: second.id, role: "admin" });
    await erasePerson(t.db, admin.id, noopErasureEdges);
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${admin.id}`)).toBe(0);

    // A non-admin member erases fine (membership CASCADEs).
    const member = await seedPerson({ name: "Plain Member" });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: member.id, role: "member" });
    await erasePerson(t.db, member.id, noopErasureEdges);
    expect(await count(sql`SELECT count(*) AS count FROM persons WHERE id = ${member.id}`)).toBe(0);
    expect(
      await count(
        sql`SELECT count(*) AS count FROM org_memberships WHERE person_id = ${member.id}`,
      ),
    ).toBe(0);
  });
});

describe("deleteCandidateAccount — the candidate door (ADR-0219)", () => {
  async function observeHooks(check?: BeforeWriteHook<CandidateAccountClose>["check"]) {
    const close = oneBeforeWriteHook<CandidateAccountClose>();
    const erase = oneBeforeWriteHook<PersonErasure>();
    await loadInlineEdition((registry) => {
      registry.register(editionMetadataSlot, { name: "test-ee", version: "0.0.0" });
      registry.register(
        candidateAccountCloseBeforeSweepSlot,
        check ? [close, { id: "on-close", check }] : [close],
      );
      registry.register(personErasureBeforeSweepSlot, [erase]);
    });
    return { close, erase };
  }

  it("a seat holder closes the candidate side only: candidate rows go, staff/person rows and the person stand", async () => {
    const fixture = await seedFullFixture();
    // Closing a candidate account must preserve messages sent on behalf of a company. This
    // thread has no job, so the sender needs the admin role.
    await t.db
      .update(orgMemberships)
      .set({ role: "admin" })
      .where(eq(orgMemberships.personId, fixture.person.id));
    const employerThread = await openThread(t.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: organizationId,
      participants: [
        { personId: fixture.counterpart.id, role: "candidate" },
        { personId: fixture.person.id, role: "employer" },
      ],
    });
    const employerMessage = await postMessage(
      t.db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: employerThread.id,
        senderPersonId: fixture.person.id,
        body: "sent as staff — survives the candidate close",
      },
      "employer",
    );
    const counts = erasedRowCounts(fixture);
    const erasedTables = Object.entries(PERSON_ERASURE_CLASSIFICATION)
      .filter(([, entry]) => entry.account !== undefined)
      .map(([table]) => table)
      .sort();
    for (const table of erasedTables) {
      expect(await counts[table]?.(), `fixture must seed ${table}`).toBeGreaterThanOrEqual(1);
    }

    const personSms = await seedSmsFootprint(fixture.person);
    const counterpartSms = await seedSmsFootprint(fixture.counterpart);
    await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);

    const { edges, storedObjectCalls } = recordingErasureEdges();
    const { close, erase } = await observeHooks();
    const result = await deleteCandidateAccount(t.db, fixture.person.id, edges);
    expect(close.calls).toHaveLength(1);
    expect(erase.calls).toHaveLength(0);
    expect(result).toEqual({ outcome: "closed" });

    // Only a candidate is sent an SMS, so the close asks for the same
    // deletions as an erasure, and the attempt rows keep no id. The mail
    // receipts stay: the person, and the address they share, stand.
    await expectSmsRecordDeletionJobs([fixture.codeSendProviderId, ...personSms.ids]);
    expect(await personSms.sends()).toEqual({
      emails: personSms.before.emails,
      texts: personSms.before.texts.map((row) => ({
        ...row,
        providerMessageId: null,
        updatedAt: expect.any(Date),
      })),
    });
    expect(await counterpartSms.sends()).toEqual(counterpartSms.before);
    expect(await t.db.select().from(jobExternalPublications)).toEqual([
      fixture.publicationPermission,
    ]);

    // The edge received the CANDIDATE footprint only: the import objects
    // (never the avatar — the staff face shows it too).
    expect(storedObjectCalls).toHaveLength(1);
    expect([...(storedObjectCalls[0] ?? [])].sort()).toEqual(
      fixture.storedObjectKeys.filter((key) => key.startsWith("imports/")).sort(),
    );

    for (const table of erasedTables) {
      const account = PERSON_ERASURE_CLASSIFICATION[table]?.account;
      const rowCount = await counts[table]?.();
      if (table === "profile_versions") {
        // The history restarts at the identity-only version 1.
        expect(rowCount, table).toBe(1);
      } else if (table === "messages" || table === "thread_participants") {
        // The candidate-role rows are gone; the one employer-role row each
        // (the message and the participation added above) stands.
        expect(rowCount, `${table} keeps only the employer side`).toBe(1);
      } else if (account === "candidate" || account === "thread_role") {
        // What hangs off the person's candidate-role message rides its CASCADE.
        expect(rowCount, `${table} (${account}) must be swept by the candidate close`).toBe(0);
      } else {
        expect(
          rowCount,
          `${table} (${account}) must survive the candidate close`,
        ).toBeGreaterThanOrEqual(1);
      }
    }

    // The close clears the agreement record's candidate reference as erasure
    // does, and leaves the row: zero above counts the reference.
    const [closedAgreement] = await t.db
      .select({ personId: agreements.personId, threadId: agreements.threadId })
      .from(agreements)
      .where(eq(agreements.id, fixture.agreementId));
    expect(closedAgreement).toEqual({ personId: null, threadId: fixture.thread.id });

    // The person stands, as a seat-only staff member does: identity intact
    // (name, email, avatar), candidate-only columns cleared, the profile
    // reduced to the identity document.
    const [person] = await t.db.select().from(persons).where(eq(persons.id, fixture.person.id));
    expect(person).toBeDefined();
    expect(person?.name).toBe("Erase Me");
    expect(person?.email).toBe(fixture.personEmail);
    expect(person?.avatarRef).toBe(`avatars/${fixture.person.id}/avatar-ab12cd34.jpg`);
    expect(person?.subjectToken).toBe(fixture.person.subjectToken);
    expect(person?.onboardedAt).toBeNull();
    expect(person?.phone).toBeNull();
    expect(person?.resume).toEqual({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Erase Me" },
    });
    const [version] = await t.db
      .select()
      .from(profileVersions)
      .where(eq(profileVersions.personId, fixture.person.id));
    expect(version?.version).toBe(1);
    expect(version?.resume).toEqual({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Erase Me" },
    });

    // The employer side of the person's conversations survives, and so does
    // the counterpart's message in the swept candidate thread.
    expect(
      await count(
        sql`SELECT count(*) AS count FROM messages WHERE id = ${employerMessage.message.id}`,
      ),
    ).toBe(1);
    expect(
      await count(
        sql`SELECT count(*) AS count FROM thread_participants WHERE person_id = ${fixture.person.id} AND role = 'employer'`,
      ),
    ).toBe(1);
    expect(
      await count(
        sql`SELECT count(*) AS count FROM messages WHERE id = ${fixture.counterpartMessageId}`,
      ),
    ).toBe(1);

    // The staff hands the person holds on OTHER people's rows stay named:
    // the person is still here.
    const [confirmedSlot] = await t.db
      .select()
      .from(interviewSlots)
      .where(eq(interviewSlots.id, fixture.confirmedByPersonSlotId));
    expect(confirmedSlot?.confirmedByPersonId).toBe(fixture.person.id);
    const [counterpartDecline] = await t.db
      .select()
      .from(matchDeclines)
      .where(eq(matchDeclines.id, fixture.counterpartDeclineId));
    expect(counterpartDecline?.decidedBy).toBe(fixture.person.id);
    // The candidate MCP client the person registered survives with the
    // registrant cleared (its SET NULL rides the auth user's deletion).
    const clients = await t.db.select().from(candidateAuthOauthClients);
    expect(clients).toHaveLength(1);
    expect(first(clients).userId).toBeNull();
    // Pseudonymous capture stays LINKABLE while the person stands — the
    // token mint is untouched.
    expect(
      await count(
        sql`SELECT count(*) AS count FROM consent_records WHERE person_token = ${fixture.person.subjectToken}`,
      ),
    ).toBeGreaterThanOrEqual(1);
  });

  it("a stranded seat (membership without a staff login) still closes rather than erases", async () => {
    const person = await seedPerson({
      name: "Seat Only",
      email: `seat-${randomUUID()}@example.com`,
    });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: person.id, role: "admin" });
    await t.db.insert(candidateAuthUsers).values({
      personId: person.id,
      name: "Seat Only",
      email: `seat-${randomUUID()}@example.com`,
    });
    const { edges } = recordingErasureEdges();
    // The organization's SOLE admin: full erasure would refuse — the close
    // never asks, because the seat is exactly what it leaves standing.
    const { close, erase } = await observeHooks();
    expect(await deleteCandidateAccount(t.db, person.id, edges)).toEqual({ outcome: "closed" });
    expect(close.calls).toHaveLength(1);
    expect(erase.calls).toHaveLength(0);
    expect(await t.db.select().from(persons).where(eq(persons.id, person.id))).toHaveLength(1);
    expect(
      await t.db.select().from(orgMemberships).where(eq(orgMemberships.personId, person.id)),
    ).toHaveLength(1);
    expect(
      await t.db
        .select()
        .from(candidateAuthUsers)
        .where(eq(candidateAuthUsers.personId, person.id)),
    ).toHaveLength(0);
  });

  it.each(["succeeds", "fails"])(
    "a staff login alone keeps the person and the hook write follows the close when storage deletion %s",
    async (storage) => {
      const person = await seedPerson({ name: "Staff Login" });
      const login = {
        personId: person.id,
        name: person.name,
        email: `login-${randomUUID()}@example.com`,
      };
      await t.db.insert(staffAuthUsers).values({ ...login, organizationId });
      await t.db.insert(candidateAuthUsers).values(login);
      const marker = randomUUID();
      const { close, erase } = await observeHooks(async ({ db, personId }) => {
        const tx = db as Transaction;
        expect(
          await tx
            .select()
            .from(candidateAuthUsers)
            .where(eq(candidateAuthUsers.personId, personId)),
        ).toHaveLength(1);
        await tx.insert(organizations).values({ id: marker, name: "Hook write" });
        return { ok: true };
      });
      const failure = new Error("storage unavailable");
      const result = deleteCandidateAccount(t.db, person.id, {
        deleteStoredObjects: async () => {
          expect(close.calls).toHaveLength(1);
          if (storage === "fails") throw failure;
        },
      });
      if (storage === "fails") await expect(result).rejects.toBe(failure);
      else await expect(result).resolves.toEqual({ outcome: "closed" });
      expect(close.calls).toHaveLength(1);
      const { db, ...payload } = close.calls[0] ?? { db: undefined };
      expect(payload).toEqual({ personId: person.id });
      expect(typeof (db as Transaction).rollback).toBe("function");
      expect(erase.calls).toHaveLength(0);
      expect(
        await t.db.select().from(organizations).where(eq(organizations.id, marker)),
      ).toHaveLength(storage === "fails" ? 0 : 1);
      expect(
        await t.db
          .select()
          .from(candidateAuthUsers)
          .where(eq(candidateAuthUsers.personId, person.id)),
      ).toHaveLength(storage === "fails" ? 1 : 0);
      expect(
        await t.db.select().from(staffAuthUsers).where(eq(staffAuthUsers.personId, person.id)),
      ).toHaveLength(1);
    },
  );

  it.each(["refuses", "throws"])(
    "stops before storage deletion when a close hook %s",
    async (response) => {
      const person = await seedSeatHolder("Hook failure");
      const failure = new Error("close unavailable");
      const { erase } = await observeHooks(async () => {
        if (response === "throws") throw failure;
        return { ok: false, code: "close_refused" };
      });
      const { edges, storedObjectCalls } = recordingErasureEdges();
      const error = await deleteCandidateAccount(t.db, person.id, edges).catch(
        (cause: unknown) => cause,
      );
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(ErasureRefusedError);
      if (response === "throws") expect((error as Error).cause).toBe(failure);
      else expect((error as Error).message).toContain("close_refused");
      expect(storedObjectCalls).toHaveLength(0);
      expect(erase.calls).toHaveLength(0);
      expect(
        await t.db
          .select()
          .from(candidateAuthUsers)
          .where(eq(candidateAuthUsers.personId, person.id)),
      ).toHaveLength(1);
      expect(
        await t.db.select().from(orgMemberships).where(eq(orgMemberships.personId, person.id)),
      ).toHaveLength(1);
    },
  );

  it("without a seat the candidate account is the person: the door erases through erasePerson", async () => {
    const person = await seedPerson({
      name: "Candidate Only",
      email: `cand-${randomUUID()}@example.com`,
    });
    await t.db.insert(candidateAuthUsers).values({
      personId: person.id,
      name: "Candidate Only",
      email: `cand-${randomUUID()}@example.com`,
    });
    const { close, erase } = await observeHooks();
    expect(await deleteCandidateAccount(t.db, person.id, noopErasureEdges)).toEqual({
      outcome: "erased",
    });
    expect(close.calls).toHaveLength(0);
    expect(erase.calls).toHaveLength(1);
    expect(await t.db.select().from(persons).where(eq(persons.id, person.id))).toHaveLength(0);
  });

  it("nonexistent / garbage ids refuse person_not_found with zero writes and no edge calls", async () => {
    const before = await count(sql`SELECT count(*) AS count FROM persons`);
    const { edges, storedObjectCalls } = recordingErasureEdges();
    const { close, erase } = await observeHooks();
    for (const id of [randomUUID(), "not-a-uuid"]) {
      await expect(deleteCandidateAccount(t.db, id, edges)).rejects.toMatchObject({
        name: "ErasureRefusedError",
        reason: "person_not_found",
      });
    }
    expect(close.calls).toHaveLength(0);
    expect(erase.calls).toHaveLength(0);
    expect(storedObjectCalls).toHaveLength(0);
    expect(await count(sql`SELECT count(*) AS count FROM persons`)).toBe(before);
  });

  it("counts a candidate-only close once, even after rollback, retry and full erasure", async () => {
    const person = await seedSeatHolder("Closing");
    const jobId = await seedJob(t.db, organizationId);
    const opened = new Date(Date.now() - 60_000);
    await openCandidacyForTest(t.db, { personId: person.id, jobId, occurredAt: opened });
    const seat = first(await t.db.select().from(requisitions));
    const expected = [
      {
        organizationId,
        requisitionId: seat.id,
        createdAt: seat.createdAt,
        activityCount: 1,
        funnelCount: 1,
        deadlines: [new Date(opened.getTime() + 30 * 86400000)],
      },
    ];
    const abort = new Error("rollback");
    await expect(
      withTransaction(t.db, async (tx) => {
        await erasePerson(tx, person.id, noopErasureEdges);
        expect(await tx.select().from(erasedSelectionCounts)).toEqual(expected);
        throw abort;
      }),
    ).rejects.toBe(abort);
    expect(await t.db.select().from(erasedSelectionCounts)).toEqual([]);
    expect(await deleteCandidateAccount(t.db, person.id, noopErasureEdges)).toEqual({
      outcome: "closed",
    });
    expect(await t.db.select().from(erasedSelectionCounts)).toEqual(expected);
    await erasePerson(t.db, person.id, noopErasureEdges);
    expect(await t.db.select().from(erasedSelectionCounts)).toEqual(expected);
  });

  it("serializes two erasures on one seat and preserves equal deadlines", async () => {
    const jobId = await seedJob(t.db, organizationId);
    const a = await seedPerson();
    const b = await seedPerson();
    const occurredAt = new Date();
    for (const { id: personId } of [a, b])
      await openCandidacyForTest(t.db, { personId, jobId, occurredAt });
    const race = await behindUncommitted(
      t,
      (tx) => erasePerson(tx, a.id, noopErasureEdges),
      (db) => erasePerson(db, b.id, noopErasureEdges),
    );
    expect(race.outcome.error).toBeUndefined();
    const deadline = new Date(occurredAt.getTime() + 30 * 86400000);
    expect(await t.db.select().from(erasedSelectionCounts)).toMatchObject([
      { activityCount: 2, funnelCount: 2, deadlines: [deadline, deadline] },
    ]);
  });

  /** A person standing on both sides: a member seat and a candidate login. */
  async function seedSeatHolder(label: string) {
    const person = await seedPerson({ name: label, email: `${randomUUID()}@example.com` });
    await t.db
      .insert(orgMemberships)
      .values({ organizationId: organizationId, personId: person.id, role: "member" });
    await t.db.insert(candidateAuthUsers).values({
      personId: person.id,
      name: label,
      email: `${randomUUID()}@example.com`,
    });
    return person;
  }

  it("the three dismissal ledgers close symmetrically: suggestion, refusal-suggestion and frame-consultation rows all go", async () => {
    const person = await seedSeatHolder("Dismisser");
    await dismissSuggestion(t.db, {
      personId: person.id,
      ruleKey: "skills_empty",
      sourceRef: "skills",
      kind: "later",
    });
    await dismissCandidateRefusalSuggestion(t.db, {
      personId: person.id,
      organizationId: otherOrganizationId,
    });
    await dismissFrameConsultation(t.db, { personId: person.id, axis: "salary" });
    const ledgers = [
      "suggestion_dismissals",
      "candidate_refusal_suggestion_dismissals",
      "frame_consultation_dismissals",
    ] as const;
    const rows = async () =>
      Object.fromEntries(
        await Promise.all(
          ledgers.map(async (table) => [
            table,
            await count(
              sql`SELECT count(*) AS count FROM ${sql.identifier(table)} WHERE person_id = ${person.id}`,
            ),
          ]),
        ),
      );
    expect(await rows()).toEqual({
      suggestion_dismissals: 1,
      candidate_refusal_suggestion_dismissals: 1,
      frame_consultation_dismissals: 1,
    });

    expect(await deleteCandidateAccount(t.db, person.id, noopErasureEdges)).toEqual({
      outcome: "closed",
    });
    expect(await rows()).toEqual({
      suggestion_dismissals: 0,
      candidate_refusal_suggestion_dismissals: 0,
      frame_consultation_dismissals: 0,
    });
    // The seat holder stands.
    expect(await t.db.select().from(persons).where(eq(persons.id, person.id))).toHaveLength(1);
  });
});

it.each(["person", "candidate"] as const)(
  "retains external permission and attributed history after %s erasure until job deletion",
  async (scope) => {
    const fixture = await seedFullFixture();
    const isPersonErasure = scope === "person";
    if (isPersonErasure) await erasePerson(t.db, fixture.person.id, noopErasureEdges);
    else await deleteCandidateAccount(t.db, fixture.person.id, noopErasureEdges);
    expect(await t.db.select().from(jobExternalPublications)).toEqual([
      fixture.publicationPermission,
    ]);
    const historyRows = () =>
      t.db
        .select()
        .from(jobExternalPublicationChanges)
        .orderBy(jobExternalPublicationChanges.version);
    expect(await historyRows()).toEqual(fixture.publicationChanges);
    if (isPersonErasure) {
      expect(
        await t.db
          .select()
          .from(persons)
          .where(eq(persons.subjectToken, fixture.person.subjectToken)),
      ).toEqual([]);
      expect(
        await t.db
          .select()
          .from(staffAuthOauthAccessTokens)
          .where(eq(staffAuthOauthAccessTokens.id, fixture.staffOauthTokenId)),
      ).toEqual([]);
      expect(
        first(
          await t.db
            .select()
            .from(staffAuthOauthClients)
            .where(eq(staffAuthOauthClients.id, fixture.staffOauthClientId)),
        ).userId,
      ).toBeNull();
    }
    await t.db
      .delete(staffAuthOauthAccessTokens)
      .where(eq(staffAuthOauthAccessTokens.id, fixture.staffOauthTokenId));
    await t.db
      .delete(staffAuthOauthClients)
      .where(eq(staffAuthOauthClients.id, fixture.staffOauthClientId));
    expect(await historyRows()).toEqual(fixture.publicationChanges);
    expect(await t.db.select().from(jobExternalPublications)).toEqual([
      fixture.publicationPermission,
    ]);
    await t.db.delete(jobs).where(eq(jobs.id, fixture.publicationPermission.jobId));
    expect(await historyRows()).toEqual([]);
    expect(await t.db.select().from(jobExternalPublications)).toEqual([]);
  },
);
