import {
  type AnonymousCandidateProfile,
  type AvailabilitySignalKind,
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  candidateProfileSchema,
  deriveJobFacts,
  deriveOpenToWork,
  disclosedIntent,
  type DisclosedIntentFieldsOutput,
  type DisclosureContext,
  type IntentStripped,
  type InterestLensEntry,
  interestKindDirectionViolation,
  interestLensEntrySchema,
  isLaterEvent,
  isProposalOpen,
  type JobFrameAxis,
  type JobFacts,
  JOB_FIT_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  OPEN_THREAD_INPUT_VERSION,
  type PairInterestState,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  POST_MESSAGE_INPUT_VERSION,
  projectCandidateProfile,
  type RecordInterestInput,
  recordInterestInputSchema,
  mutualSince,
  resolveInterestState,
  type SaveIntentInput,
  saveIntentInputSchema,
  type SideJobDesire,
  STRONG_INTEREST_KINDS,
  stripIntentFields,
  type StrongInterestKind,
  type WeakInterestKind,
} from "@matchwire/schema";
import { and, asc, eq, gt, inArray, or, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import {
  AgreementRefusedError,
  answerProposalTermsCore,
  publishAgreementNotifications,
  recordProposalTermsCore,
  standingTermsRefusal,
} from "./agreements";
import { getCandidateProposalForPerson } from "./candidate-decisions";
import { beginProfileCommit, type ProfileOrigin } from "./candidate-profile-commit";
import { writeCandidateProfile } from "./candidate-profile";
import {
  dismissFrameConsultation,
  FrameConsultationNotFoundError,
  requireFrameAnswerInTx,
} from "./frame-consultation";
import { sameUuid, UUID_PATTERN } from "./ids";
import { toInterestEvent } from "./interest-events";
import { activeOrgRefusal } from "./candidate-refusals";
import { resolveCandidateIdentities } from "./candidate-visibility";
import { defaultChannels } from "./notification-channels";
import { recordMaterialAutoOpens } from "./material-disclosure";
import { type RequisitionSeat, seatNotificationSubject } from "./seat";
import {
  answerMatchCard,
  latestMatchCardAnswerInTx,
  type MatchCardAnswer,
  openJobOffersInTx,
  reopenMatchCard,
} from "./match-cards";
import {
  findOpenThreadForPair,
  MessagingRefusedError,
  openThreadCore,
  postMessageCore,
  switchThreadTopicCore,
} from "./messaging";
import { advanceConversationInstant, lockInterestPair } from "./pair-lock";
import { latestAgreementSeatByPerson, type SeatedAgreementRecord } from "./seat-staff";
import {
  announcePairMilestone,
  announceSelectionCommit,
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import { listJobPostingSelectors } from "./job-posting";
import { jobRecruitingSql } from "./job-recruitment";
import { canRenewInterest, listWithdrawnSelections } from "./renewed-interest";
import { candidateMatchingIntentSql, matchEligibilitySql } from "./match-eligibility";
import { enqueueJobInTx } from "./queue";
import {
  type JobPostingViewer,
  jobRefVisibilitySql,
  jobVisibilityCondition,
} from "./job-visibility";
import { intentViewerScopeOf, resolveIntentViewerScopes } from "./intent-visibility";
import {
  agreements,
  type AvailabilitySignal,
  availabilitySignals,
  candidacies,
  impressions,
  type Interest,
  interests,
  jobs,
  type MatchOutcome,
  matchOutcomes,
  messages,
  organizations,
  persons,
  requisitions,
  type Thread,
  threadParticipants,
  threads,
  threadTopics,
} from "./schema";
import { type AnyDb, type OuterDb, type Transaction, withTransaction } from "./transaction";

/**
 * The intent/interest seam (ADR-0084): the choke points through which every expression of job-change intent,
 * side-job interest, availability, saved interest, and strong interest flows. The web UI and interest MCP tools both call these; nothing else
 * writes `interests`, `availability_signals`, or the `mutual_interest` rows of `match_outcomes`.
 *
 * Conventions enforced here:
 * - Every write Zod-parses its input before touching the DB; every refusal is the typed
 *   {@link InterestRefusedError} and writes NOTHING.
 * - Expression is asymmetric by side (ADR-0070): the EMPLOYER acts only inside its own organization — a
 *   `job_to_person` verb on another employer's posting refuses exactly like a missing job. The CANDIDATE
 *   belongs to no organization and answers any employer's published posting; the posting's own
 *   `organization_id` then keys the pair, the written row, the opened thread, and the notifications.
 *   Reads/notifications stay disclosure-gated (ADR-0067).
 * - Mutual detection happens IN the writing transaction (pair fold via `resolveInterestState`); notifications
 *   publish row-first AFTER commit with dedupe keys, re-issuable via {@link publishInterestNotifications}.
 * - Mutual opens the conversation (ADR-0142): the mutual transition composes `openThreadCore` in the same
 *   transaction and opens the pair's empty job-subject thread — unless the pair already has an open chat,
 *   whose topic the job then becomes. Thread/participant inserts stay inside messaging.ts's choke.
 * - Negative and weak verbs (`not_interested`/`withdrawn`/`declined`/`saved`/`dismissed`) never notify and never
 *   surface to the counterpart — the counterpart observes only loss of mutuality.
 * - Mutual interest is a fixed fact (D-059): on a mutual pair a strong verb other than the side's own yes
 *   (`interested`, `offered`) refuses `already_mutual` and writes nothing. A company that stops there ends
 *   the selection on the job (`endSelection`); interest rows keep the fact that both wanted to talk.
 * - The candidate's `interested` may carry a `note` to the company (product canon §6) — the one free
 *   text the counterpart reads; it settles the pair's open match card in the same transaction
 *   (`answerMatchCard`), and on the mutual transition it becomes the candidate's first bubble in the chat.
 */

/** Why {@link recordInterest} or {@link saveIntent} refused. Refusals write NOTHING. */
export type InterestRefusalReason =
  /** No such job — or, for an employer verb, a job belonging to another organization (indistinguishable — no existence oracle). */
  | "job_not_found"
  /** The person token resolves to no person. */
  | "person_not_found"
  /** A candidate verb (`person_to_job`) targets an unpublished job. */
  | "job_not_published"
  /**
   * `person_to_job` × `interested` (the application) toward a job whose
   * recruitment is not taking anyone: the requisition is `on_hold`, `filled`
   * or `closed` (a missing seat row is `open`). Read in the writing
   * transaction inside the pair lock, so a close committed a moment earlier
   * is seen and nothing is written. Only the ACTUAL recruitment stop gates
   * the person's own hand — a reached listing deadline, a withdrawn or absent
   * external permission never do (the market's job has no deadline), and
   * `saved` / `dismissed` / `withdrawn` never meet this gate (a withdrawal
   * must reach a closed job too). The same reason, the same sentence, when
   * the job's ORGANIZATION is not taking new relationships now (ADR-0133):
   * the caller's injected answer (`organizationMatchingPaused`) is asked in
   * the same place, and the two stops are indistinguishable by design —
   * the person is told the job is not accepting, never why.
   */
  | "job_not_accepting"
  /** `rationale` is allowed only on `withdrawn` / `declined`. */
  | "rationale_not_allowed"
  /** `note` is allowed only on `person_to_job` × `interested`. */
  | "note_not_allowed"
  /**
   * The core's gate: a strong verb other than the side's own yes
   * (`withdrawn` / `not_interested` / `passed` from the person, `declined` /
   * `not_interested` from the company) on a pair whose prior fold is mutual.
   * Mutual interest is a fixed fact (D-059, ADR-0235 §2), so nothing is
   * undone and nothing is written; every door — the card's undo
   * ({@link undoMatchCardInterest}), the job page, MCP — meets it here.
   */
  | "already_mutual"
  /** `withdrawn` is seeker-initiated (`person_to_job` only); `declined` hirer-initiated (`job_to_person` only). */
  | "kind_direction_mismatch"
  /** `occurredAt` predates an existing event of the pair (streams append in order). */
  | "occurred_at_out_of_order"
  /**
   * The candidate excluded this company from matching (ADR-0137). They must
   * remove the exclusion before expressing interest in a job or answering
   * “Interested” to proposed terms. They can still save, pass or withdraw.
   */
  | "refused_organization"
  /**
   * The proposal (`job_to_person` × `offered`) toward a person the
   * organization may not see — ADR-0143's premise on the CANDIDATE axis:
   * no exposure row shows this person to the organization under any of its
   * jobs the acting viewer can see, the person's own `interested` stands
   * toward none of them, and no proposal of the organization stands on any
   * of them. ONE
   * message for every unformed case (never shown / dormant supply): the
   * refusal must not become a refusal oracle (ADR-0137). A person the
   * organization was shown and who then refused it is inside the premise
   * and meets `cannot_propose`.
   */
  | "pair_not_formed"
  /**
   * A proposed job the matching rules exclude for this person — the same
   * predicate the matching engine serves by (`matchEligibilitySql`), so the
   * refusal is matching, not a judgment, and carries NO reason: only the job
   * ids ({@link InterestRefusedError.jobIds}). The person's active refusal
   * of the organization is one of those rules and excludes every job; it
   * excludes the terms row too. So do the person's intentions when they leave
   * the person outside matching, unless the person came to the organization
   * themselves. Those two are the terms row's only `cannot_propose`, and the
   * refusal names the row ({@link InterestRefusedError.terms}) only when the
   * terms were proposed alone. Nothing is written.
   */
  | "cannot_propose"
  /**
   * A proposed job already awaiting the person's answer, or already mutual —
   * a pass, by contrast, allows another proposal. For the terms row
   * ({@link InterestRefusedError.terms}): a record of the pair awaits its
   * answer, or selection on the current terms has not ended.
   */
  | "already_proposed"
  /**
   * A proposed job that is not recruiting: on hold, filled or closed. The
   * organization's own knowledge, so the refusal says it and names the jobs
   * ({@link InterestRefusedError.jobIds}), and a job the person already chose
   * meets it too. Nothing is written.
   */
  | "not_accepting"
  /** The answer verb found no OPEN proposal for the pair — a job, or the terms row — nothing to answer, nothing written. */
  | "no_open_proposal";

/**
 * A refusal the CALLER resolved and hands in for this writer to throw
 * verbatim — the edition's one question answered for the organization or for
 * one job (ADR-0133), carried through by a layer that interprets neither
 * word nor sentence. A structural type: the answer is the caller's, and this
 * package reads the edition only to announce what it committed
 * (`announcePairMilestone`).
 */
export interface CallerRefusal {
  readonly reason: string;
  readonly message: string;
  /**
   * Set on an organization's refusal that also reaches a job the person chose
   * first ({@link ProposeJobsInput.organizationRefusal}). Not read on a job's
   * refusal, which applies to that job alone.
   */
  readonly appliesToChosenJobs?: true;
}

/**
 * Stable, non-leaky refusal safe to surface verbatim. `reason` is one of
 * this writer's own words, or — with `relayed` set — a word the caller
 * handed in through {@link CallerRefusal}, which this layer never reads:
 * a reader switching on the word keeps a `default` arm.
 */
export class InterestRefusedError extends Error {
  override name = "InterestRefusedError";
  /** The job ids a per-job proposal refusal names (`not_accepting` / `cannot_propose` / `already_proposed` / the volume gates); absent otherwise. */
  readonly jobIds?: readonly string[];
  /** `true` when the refusal names the terms row (`cannot_propose`, `already_proposed`, or a relayed organization refusal, of a terms proposal); absent otherwise. */
  readonly terms?: true;
  /** `true` when `reason` and the message are a caller's refusal relayed verbatim ({@link CallerRefusal}); absent otherwise. */
  readonly relayed?: true;
  constructor(
    readonly reason: InterestRefusalReason | (string & {}),
    message: string,
    jobIds?: readonly string[],
    terms?: boolean,
    relayed?: boolean,
  ) {
    super(message);
    if (jobIds !== undefined) this.jobIds = jobIds;
    if (terms === true) this.terms = true;
    if (relayed === true) this.relayed = true;
  }
}

const REFUSAL_MESSAGES: Record<InterestRefusalReason, string> = {
  job_not_found: "no such job in this organization",
  person_not_found: "no such person in this organization",
  job_not_published: "candidate interest requires a published job",
  job_not_accepting:
    "this job is not accepting interest now: its recruitment is on hold, filled or closed",
  not_accepting: "these jobs are not recruiting now: on hold, filled or closed",
  rationale_not_allowed:
    "rationale is allowed only on candidate withdrawals (withdrawn) and employer declines (declined)",
  note_not_allowed: "note is allowed only on the candidate's own interested (person_to_job)",
  already_mutual: "the pair is mutual — mutual interest is a fixed fact and cannot be undone",
  kind_direction_mismatch:
    "interested / passed / withdrawn are person_to_job only; offered (the proposal) / declined are job_to_person only",
  occurred_at_out_of_order:
    "occurredAt predates an existing event of this pair — the pair's stream appends in order",
  pair_not_formed:
    "a proposal reaches only a candidate the organization may see — matched to one of its jobs, or one who said interested to one of them",
  refused_organization:
    "this organization is on the person's non-matching companies list — remove the designation first, then say interested",
  cannot_propose: "cannot propose these jobs or these terms",
  already_proposed:
    "these jobs — or the terms independent of any job posting — are already proposed (awaiting an answer) or mutual",
  no_open_proposal: "no open proposal from this company for this job or these terms",
};

function refuse(reason: InterestRefusalReason, jobIds?: readonly string[], terms?: boolean): never {
  throw new InterestRefusedError(reason, REFUSAL_MESSAGES[reason], jobIds, terms);
}

/** Throw a caller's refusal as it came — word and sentence verbatim, marked `relayed`. */
function relay(refusal: CallerRefusal, jobIds: readonly string[], terms: boolean): never {
  throw new InterestRefusedError(refusal.reason, refusal.message, jobIds, terms, true);
}

/**
 * The caller can ask whether the job's organization is taking new
 * relationships now (ADR-0133). A callback rather than a boolean because the
 * organization is read from the job row inside the choke, the way the
 * proposal's `jobRefusal` is asked per job; a function never rides the
 * strict contract, so it is stripped before the parse. Asked only on the
 * candidate's own `interested` (`person_to_job`), after the seat, inside the
 * pair's locks; every other verb and direction never reads it. Absent = the
 * organization arm does not exist (today's choke verbatim). The callback is
 * handed the choke's transaction, so an answer that has to be read is read
 * through it and never on a second connection (ADR-0265).
 */
export type RecordInterestChokeInput = RecordInterestInput & {
  /** Only an application to a job on the current card may also dismiss it. */
  frameAxis?: JobFrameAxis;
  organizationMatchingPaused?: (
    organizationId: string,
    tx: Transaction,
    jobId: string,
  ) => Promise<boolean>;
  /**
   * The acting staff viewer of an `offered` row (ADR-0149): the proposal's
   * premise is read as theirs, exactly as {@link proposeJobsInTx} read it at
   * the batch's entrance. Like the callback above it never rides the strict
   * contract. No other verb reads it; absent = the unbound staff viewer,
   * which holds no assignee-only job (fail closed). Every product caller
   * states a staff viewer; the value with no staff face is for a seed that
   * forges the organization's answer with no member behind it.
   */
  viewer?: JobPostingViewer;
};

export interface RecordInterestResult {
  interest: Interest;
  /** The `mutual_interest` outcome row when this event completed the pair or renewed its interest. */
  outcome: MatchOutcome | null;
  /** True ⇔ the person showed interest again after withdrawing from the job's selection (ADR-0142). */
  renewed: boolean;
  /** The pair's folded state after this event. */
  state: PairInterestState;
  /**
   * The empty conversation the mutual transition opened (ADR-0142), present
   * only when this event completed or renewed the pair AND the pair had no open
   * chat and a resolvable, distinct employer counterpart.
   * Additive: absent on every non-opening write, so existing consumers (the
   * strict MCP `express_interest` output included) see the historical shape
   * bit-for-bit.
   */
  openedThread?: Thread;
  /**
   * false ⇔ the post-commit publish step failed; the interest/outcome rows
   * stand — re-issue with {@link publishInterestNotifications} (idempotent).
   */
  notificationsPublished: boolean;
  notifications: PublishNotificationResult[];
}

export { toInterestEvent };

/**
 * Whether an `offered` written on top of `prior` is a NEW proposal — the
 * transition the candidate's agent, the job's fit re-judge and the
 * `proposal_received` delivery all key on. A pair with no standing offer
 * transitions; so does a pair whose standing offer was answered with a pass
 * (product canon §3 4.: a pass leaves the company free to propose again,
 * and the re-proposal is a new question). A repeat on an OPEN or mutual
 * pair moves nothing (the proposal writer refuses it as already_proposed).
 */
function proposalReopens(prior: PairInterestState): boolean {
  return prior.jobToPerson.strong?.kind !== "offered" || !isProposalOpen(prior);
}

/**
 * The note on the candidate side's WINNING `interested` row —
 * what the company reads before mutual interest — or null when the standing
 * strong verb is another, or the row carries none. Read from the fold's own
 * event id, so a withdrawn-then-re-interested pair reads the latest note.
 */
function winningInterestedNote(pair: readonly Interest[], state: PairInterestState): string | null {
  const strong = state.personToJob.strong;
  if (strong === undefined || strong.kind !== "interested") return null;
  return pair.find((row) => row.id === strong.eventId)?.note ?? null;
}

async function pairRows(
  db: AnyDb | Transaction,
  organizationId: string,
  personToken: string,
  jobId: string,
): Promise<Interest[]> {
  return await db
    .select()
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, organizationId),
        eq(interests.personToken, personToken),
        eq(interests.jobId, jobId),
      ),
    );
}

/**
 * Record one interest verb — the `interests` write path. In order:
 *
 * 1. Zod-parses the input; refuses (typed, nothing written) a rationale on a non-negative kind and a
 *    kind↔direction mismatch (`withdrawn` = `person_to_job`, `declined` = `job_to_person`, ADR-0066).
 * 2. One `withTransaction` transaction resolves the person by token and the job by id (a missing one, or for an
 *    employer verb another organization's posting → refuse, ADR-0084), refuses a candidate verb on
 *    an unpublished job, appends the `interests` row (provenance fixed `"provided"`), folds the pair's prior/new
 *    state, and WHEN the strong states transition into mutual appends exactly one `match_outcomes` row
 *    (`mutual_interest`, `detail` = the two winning interest event ids) and opens the pair's empty
 *    conversation through `openThreadCore`, or makes the job the topic of the pair's open chat
 *    when one stands (mutual opens the conversation, ADR-0142). The person's `interested` after they
 *    withdrew from the job's selection does the same once per withdrawal (`listWithdrawnSelections`).
 * 3. AFTER commit, publishes the event's notifications via {@link publishInterestNotifications} (row-first,
 *    at-least-once): a publish failure returns `notificationsPublished: false` and never unwrites the rows.
 * 4. AFTER commit, when the event completed the pair, announces the mutual opening to the edition's
 *    after-commit hooks ({@link announcePairMilestone}, `mutual_opening` on the job) — the milestone
 *    a loaded module reacts to (ADR-0132); community announces to nobody.
 */
export async function recordInterest(
  db: OuterDb,
  context: DisclosureContext | null,
  input: RecordInterestChokeInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<RecordInterestResult> {
  const { interest, outcome, renewed, state, openedThread } = await withTransaction(
    db,
    async (tx) => recordInterestCore(tx, context, input, channels),
  );

  // Row-first, at-least-once: the committed rows stand; the caller re-issues
  // with publishInterestNotifications (dedupe keys make it idempotent).
  // The row that was just written carries the JOB's organization, which is
  // not the caller's when a candidate answers another employer's posting —
  // publish through it, not through the caller's context.
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "recordInterest",
    () =>
      publishInterestNotifications(
        db,
        { organizationId: interest.organizationId },
        interest.id,
        channels,
      ),
  );
  if (outcome !== null && !renewed) await announceMutualOpening("recordInterest", interest);
  return {
    interest,
    outcome,
    renewed,
    state,
    ...(openedThread !== undefined && { openedThread }),
    notificationsPublished,
    notifications,
  };
}

/**
 * The after-commit announcement of {@link recordInterest} and of the
 * proposal's mutual rows: the mutual opening is the milestone the edition's
 * after-commit hooks hear (ADR-0132), announced on the JOB's organization —
 * the row's, not the caller's — and only on the TRANSITION; a write onto an
 * already-mutual pair announces nothing (the caller's `outcome === null`, or
 * `renewed`: a renewal is no first opening of the pair).
 */
async function announceMutualOpening(
  seam: string,
  interest: { organizationId: string; jobId: string },
): Promise<void> {
  await announcePairMilestone(seam, {
    organizationId: interest.organizationId,
    jobId: interest.jobId,
    event: "mutual_opening",
  });
}

/**
 * The tx-composable core of {@link recordInterest} — same parse, refusals,
 * pair fold, advisory lock, mutual-outcome emission, and mutual thread
 * opening, riding the CALLER's `withTransaction` transaction. This lets a
 * composite writer (the conversation triage verb, which pairs the verb with
 * its evaluation) keep `recordInterest` the single `interests` writer
 * (ADR-0084) without forking its semantics. The caller owns the post-commit
 * notification step: {@link publishInterestNotifications} with the returned
 * interest id.
 *
 * Mutual opens the conversation (ADR-0142): the mutual TRANSITION — a unique
 * instant under the pair's advisory lock — composes {@link openThreadCore} in
 * this same transaction and opens the pair's empty job-subject thread, unless
 * the pair already has an open chat; then nothing opens and the job becomes
 * that chat's topic. The selection record opens
 * after the pair is mutual, so the entrance never composes an interests
 * row; a scout triage-accept completes mutual on a pair whose thread
 * already exists and inherits the skip by construction.
 */
async function recordInterestCore(
  tx: Transaction,
  context: DisclosureContext | null,
  input: RecordInterestChokeInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<{
  interest: Interest;
  outcome: MatchOutcome | null;
  renewed: boolean;
  state: PairInterestState;
  /** See {@link RecordInterestResult.openedThread} — present only when the mutual transition opened the pair's conversation. */
  openedThread?: Thread;
}> {
  const { organizationMatchingPaused, viewer, frameAxis, ...contract } = input;
  const parsed = recordInterestInputSchema.parse(contract);
  const isRationaleOnNonNegativeKind =
    parsed.rationale !== undefined && parsed.kind !== "withdrawn" && parsed.kind !== "declined";
  if (isRationaleOnNonNegativeKind) {
    refuse("rationale_not_allowed");
  }
  // The note is the candidate's word to the company on their own
  // `interested` alone: every other verb — the negatives, the
  // private marks, the employer's proposal — refuses it and writes nothing.
  const hasNoteOnOtherVerb =
    parsed.note !== undefined &&
    (parsed.kind !== "interested" || parsed.direction !== "person_to_job");
  if (hasNoteOnOtherVerb) {
    refuse("note_not_allowed");
  }
  // The kind↔direction table (`INTEREST_KIND_DIRECTION`): the employer's
  // `interested` is no longer a spelling — the employer's move is the
  // proposal (`offered`, through `proposeJobs`), and the historical rows are
  // folded as such on the read side only.
  if (interestKindDirectionViolation(parsed.kind, parsed.direction) !== null) {
    refuse("kind_direction_mismatch");
  }

  const [person] = await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.subjectToken, parsed.personToken))
    .limit(1);
  if (person === undefined) refuse("person_not_found");

  // The job is read by id alone, then its OWN organization decides what the
  // two directions may do (ADR-0070: the market is the whole install, but an
  // employer acts only inside its own):
  //
  // - person_to_job: any employer's published posting. The candidate belongs
  //   to no organization, so none of them narrows what they may answer.
  // - job_to_person: the posting must belong to the acting organization —
  //   refused with the SAME `job_not_found` as a missing id, so a foreign
  //   posting stays indistinguishable from one that does not exist.
  //
  // Everything downstream of this point (pair rows, the interests row's own
  // organization_id, thread opening, notifications) is keyed on the JOB's
  // organization, never the caller's.
  const [job] = await tx
    .select({ id: jobs.id, organizationId: jobs.organizationId, publishedAt: jobs.publishedAt })
    .from(jobs)
    .where(eq(jobs.id, parsed.jobId))
    .limit(1);
  if (job === undefined) refuse("job_not_found");
  // `context === null` is a caller with no organization to state (a candidate
  // credential, ADR-0070) — admissible only on the person_to_job arm, which
  // never reads it. On the employer arm it can equal no posting's owner, so it
  // refuses with the same indistinguishable `job_not_found`: the fail-closed
  // direction, not a widening.
  if (parsed.direction === "job_to_person" && job.organizationId !== context?.organizationId) {
    refuse("job_not_found");
  }
  if (parsed.direction === "person_to_job" && job.publishedAt === null) {
    if (frameAxis !== undefined) throw new FrameConsultationNotFoundError();
    refuse("job_not_published");
  }
  const jobContext: DisclosureContext = { organizationId: job.organizationId };

  // Serialize the (person, company) pair FIRST, then the (person, job) pair.
  // Two concurrent cross-side writes would otherwise both fold a stale prior
  // state (READ COMMITTED read skew) and either drop the mutual outcome or
  // write it twice; and two jobs of the same company completing concurrently
  // would both find no open chat and both open one — the pair's ONE chat
  // (product canon §3 6.) is application logic inside these locks. The
  // company-level lock is the OUTERMOST lock of every path that reaches this
  // core, taken before the consent locks the auto-open seam holds, so the
  // consent, job and chat-opening steps never form a lock cycle; the
  // transaction-scoped advisory locks make fold→append→detect→open atomic
  // per pair.
  const at = await lockInterestPair(tx, job.organizationId, parsed.personToken);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${parsed.personToken}:${parsed.jobId}`}, 42))`,
  );

  if (frameAxis !== undefined) {
    if (
      parsed.direction !== "person_to_job" ||
      parsed.kind !== "interested" ||
      !sameUuid(parsed.personToken, parsed.actorToken)
    ) {
      refuse("kind_direction_mismatch");
    }
    await requireFrameAnswerInTx(tx, person.id, frameAxis, job.id);
  }

  const prior = await pairRows(tx, job.organizationId, parsed.personToken, parsed.jobId);
  const priorState = resolveInterestState(prior.map(toInterestEvent));
  const occurredAt = parsed.occurredAt ?? new Date();
  const renewed =
    parsed.direction === "person_to_job" &&
    parsed.kind === "interested" &&
    (await answersWithdrawal(tx, {
      personId: person.id,
      jobId: job.id,
      mutual: priorState.mutual,
      occurredAt,
    }));

  // The designation door (ADR-0137): the person's own `interested`
  // toward an organization they excluded from matching is rejected
  // while the exclusion is bound and active. This writes nothing — no
  // interests row, no outcome, no thread, no notification. Only the explicit
  // exclusion applies. An unbound name, a revoked exclusion and an automatic
  // exclusion of a current employer leave the candidate free to apply.
  if (parsed.direction === "person_to_job" && parsed.kind === "interested") {
    const designated = await activeOrgRefusal(tx, person.id, job.organizationId);
    if (designated !== undefined) refuse("refused_organization");
  }

  // The recruitment gate (the person expressing interest, the application): the
  // seat's current state is read here, inside the pair lock and in this same
  // transaction, so a `transitionRequisition` that committed a moment ago is
  // seen (READ COMMITTED) and the application meets a stopped recruitment
  // with a typed refusal and no row. No seat row is the implicit open seat.
  // The deadline, the withdrawn permission and the absent permission are the
  // anonymous page's business, never a market refusal.
  if (parsed.direction === "person_to_job" && parsed.kind === "interested") {
    const [seat] = await tx
      .select({ state: requisitions.state })
      .from(requisitions)
      .where(
        and(
          eq(requisitions.organizationId, job.organizationId),
          eq(requisitions.jobId, parsed.jobId),
        ),
      )
      .limit(1);
    if ((seat?.state ?? "open") !== "open") refuse("job_not_accepting");
    // The organization arm of the same gate (ADR-0133): the caller's answer
    // for the job's OWN organization, asked here after the seat and inside
    // the same locks, refuses with the seat's reason and sentence — the two
    // stops are one face to the person, so nothing tells them apart. A
    // renewal is not asked: its relationship exists already, and this stop
    // ends only relationships that are not mutual yet.
    if (
      !renewed &&
      organizationMatchingPaused !== undefined &&
      (await organizationMatchingPaused(job.organizationId, tx, job.id))
    ) {
      refuse("job_not_accepting");
    }
  }

  // The premise (ADR-0143): the proposal lands only on a candidate the
  // proposing staff member may see — the engine showed the person under ANY
  // of the organization's jobs that member can see (exposure stamp), the
  // person said interested to one of them, or the organization's proposal
  // stands on one of them — evaluated on the candidate axis,
  // never per proposed job. Checked inside the pair's advisory lock so a
  // concurrent candidate-side write cannot race it; every unformed case
  // refuses with the SAME message (no refusal oracle).
  if (parsed.kind === "offered") {
    const premise = await proposalPremiseJobIds(
      tx,
      jobContext,
      viewer ?? UNBOUND_STAFF_VIEWER,
      parsed.personToken,
    );
    if (premise.size === 0) refuse("pair_not_formed");
  }

  // The pair's stream is append-IN-ORDER: an event backdated before an
  // existing event would make the write-time fold disagree with the
  // publish-time "up to this event" fold (lost/false notifications) —
  // refuse instead (ADR-0084).
  if (prior.some((event) => event.occurredAt.getTime() > occurredAt.getTime())) {
    refuse("occurred_at_out_of_order");
  }
  // Mutual interest is a fixed fact (product canon D-059, ADR-0235 §2,
  // D-087): once the pair folds mutual, every strong verb other than the
  // side's own yes (`interested` from the person, `offered` from the company)
  // refuses `already_mutual` and writes nothing — written as a RULE over the
  // fold, not a spelling, so every door (the job page's fallbacks, the no-JS
  // post, MCP `express_interest`, the card's undo) meets the one gate. Read
  // inside the pair's locks, so a proposal completing the pair a moment
  // earlier is seen. The weak marks pass untouched.
  if (
    priorState.mutual &&
    parsed.kind !== (parsed.direction === "person_to_job" ? "interested" : "offered") &&
    (STRONG_INTEREST_KINDS as readonly string[]).includes(parsed.kind)
  ) {
    refuse("already_mutual");
  }

  const [interestRow] = await tx
    .insert(interests)
    .values({
      organizationId: job.organizationId,
      provenance: "provided",
      occurredAt,
      // The database's time of the row is the pair's conversation instant:
      // the chat's page reads a proposal row by it, against the chat's birth
      // and its turns, which this transaction stamps with the same value.
      createdAt: at,
      actorToken: parsed.actorToken,
      direction: parsed.direction,
      personToken: parsed.personToken,
      jobId: parsed.jobId,
      kind: parsed.kind,
      rationale: parsed.rationale ?? null,
      note: parsed.note ?? null,
    })
    .returning();
  if (interestRow === undefined) {
    throw new Error("interest insert returned no row");
  }

  const state = resolveInterestState([...prior, interestRow].map(toInterestEvent));

  // The pair has ONE state (ADR-0235 §2): the candidate's interested — from
  // the card, the job page, a proposal's answer, a triage or
  // `express_interest` — settles the pair's open match card in this same
  // transaction, so the card folds on the next read whichever door was used.
  // No open card is no refusal: the record stands on its own.
  if (parsed.direction === "person_to_job" && parsed.kind === "interested") {
    await answerMatchCard(tx, {
      personId: person.id,
      jobId: parsed.jobId,
      answer: "interested",
      now: occurredAt,
    });
  }

  // Whether this write re-judges its own job's fit reports (the tail's
  // enqueue below) — decided BEFORE the mutual arm, because a mutual
  // transition names that job to the consent seam, which takes it together
  // with the pair's universe in the one shared key order. The two sites read
  // one condition so the seam is never told a job the tail will not take.
  const rejudgesOwnJob =
    (parsed.kind === "interested" && priorState.personToJob.strong?.kind !== "interested") ||
    (parsed.kind === "offered" && proposalReopens(priorState));

  let outcome: MatchOutcome | null = null;
  let openedThread: Thread | undefined;
  if (renewed || (!priorState.mutual && state.mutual)) {
    const personToJobInterestId = state.personToJob.strong?.eventId;
    const jobToPersonInterestId = state.jobToPerson.strong?.eventId;
    const [outcomeRow] = await tx
      .insert(matchOutcomes)
      .values({
        organizationId: job.organizationId,
        provenance: "provided",
        occurredAt: interestRow.occurredAt,
        personToken: parsed.personToken,
        jobId: parsed.jobId,
        kind: "mutual_interest",
        detail: { personToJobInterestId, jobToPersonInterestId },
      })
      .returning();
    outcome = outcomeRow ?? null;
    // Mutual opens the conversation (ADR-0142), and so does a renewal when the
    // pair's chat has closed: still inside the pair's advisory lock, so a
    // concurrent cross-side completion cannot double-open.
    const chat = await openThreadOnMutual(tx, jobContext, {
      personId: person.id,
      jobId: parsed.jobId,
      events: [...prior, interestRow],
      state,
    });
    openedThread = chat.opened;
    // The candidate's note becomes their first bubble (product
    // canon §6 “placed first in the chat when it opens”): the winning
    // `interested` row's note, posted as the person's OWN voice — no system
    // speaker exists (ADR-0142) — through the one message writer, in this
    // transaction, on the opened chat or the re-topiced one alike. No
    // message notification rides it (the mutual notification is the
    // pair's one delivery); a messaging refusal skips the bubble the way an
    // unresolvable counterpart skips the opening — bookkeeping never kills
    // the interest write.
    const winningNote = [...prior, interestRow].find(
      (event) => event.id === state.personToJob.strong?.eventId,
    )?.note;
    if (chat.threadId !== undefined && winningNote !== null && winningNote !== undefined) {
      try {
        await postMessageCore(
          tx,
          {
            schemaVersion: POST_MESSAGE_INPUT_VERSION,
            threadId: chat.threadId,
            senderPersonId: person.id,
            origin: "human",
            body: winningNote,
          },
          "candidate",
        );
      } catch (error) {
        if (!(error instanceof MessagingRefusedError)) throw error;
      }
    }
    // Record identity and material openings in the mutual transition's transaction.
    // Include this job in the ordered set of reassessments so a later enqueue updates a
    // row already locked (ADR-0200).
    await recordMaterialAutoOpens(
      tx,
      jobContext,
      {
        personId: person.id,
        seat: { kind: "job", jobId: parsed.jobId },
        reachedMilestone: "match",
        trigger: "mutual_interest",
        ...(rejudgesOwnJob && { rejudgeAlongsideJobIds: [parsed.jobId] }),
      },
      channels,
    );
  }
  // Queue rows come AFTER the locks: the mutual arm above takes
  // the pair's consent lock, and `grantConsent` holds that lock while it
  // upserts the SAME `jobKey` row (consent.ts: lock → row). Holding the key
  // row before waiting on the lock closed a cycle with the grant and one
  // side died with 40P01; now every writer holds its locks before its rows,
  // and a writer taking several key rows takes them in the one shared order
  // (`compareJobIdsForRejudge`) — this writer by naming its own job to the
  // seam, which takes the union of the pair's universe and that job at once.

  // The employer's proposal is a counterpart event the candidate's agent
  // reacts to — enqueued atomically with the row, and only on the
  // strong-state TRANSITION (the notification discipline's twin: a repeat
  // that moves no strong state wakes nobody). The candidate's own verbs and
  // the negative `declined` never wake the agent from this seam.
  if (parsed.kind === "offered" && proposalReopens(priorState)) {
    await enqueueJobInTx(
      tx,
      PERSON_CYCLE_TASK,
      { personId: person.id },
      { jobKey: personCycleJobKey(person.id) },
    );
  }

  // Either side's forming verb — the candidate's `interested`, the
  // employer's `offered` — puts the pair in front of staff (as a proposal
  // awaiting an answer, and on mutual as a conversation), so the job's fit
  // reports re-judge atomically with the row. Same transition
  // discipline as the person-cycle enqueue above: a repeat that moves no
  // strong state and the negative verbs (`declined`, `withdrawn`, `passed`)
  // enqueue nothing. Folded per job by jobKey — the mutual arm has already
  // enqueued this key in this transaction (it was named to the seam above);
  // the re-enqueue is a DO UPDATE on our own row.
  if (rejudgesOwnJob) {
    await enqueueJobInTx(
      tx,
      JOB_FIT_REJUDGE_TASK,
      { organizationId: job.organizationId, jobId: parsed.jobId },
      { maxAttempts: JOB_FIT_REJUDGE_MAX_ATTEMPTS, jobKey: jobFitRejudgeJobKey(parsed.jobId) },
    );
  }

  if (frameAxis !== undefined) {
    await dismissFrameConsultation(tx, { personId: person.id, axis: frameAxis });
  }

  // The mutual opening is the milestone the edition's after-commit hooks hear
  // (ADR-0132), but it is announced by the OUTERMOST writer after its commit
  // (`announceMutualOpening`), never from inside this transaction: a loaded
  // module reacts in a transaction of its own and must be able to read the
  // outcome row this one wrote.
  return {
    interest: interestRow,
    outcome,
    renewed,
    state,
    ...(openedThread !== undefined && { openedThread }),
  };
}

/**
 * Whether the person's `interested` at `occurredAt` renews a mutual interest
 * whose selection they withdrew from. Read under the pair's lock, so the
 * second of two presses finds the first one's outcome and renews nothing.
 */
async function answersWithdrawal(
  tx: Transaction,
  input: { personId: string; jobId: string; mutual: boolean; occurredAt: Date },
): Promise<boolean> {
  if (!input.mutual) return false;
  const [selection] = await listWithdrawnSelections(tx, {
    personIds: [input.personId],
    jobIds: [input.jobId],
  });
  return canRenewInterest(selection, input.mutual) && input.occurredAt > selection.withdrawnAt;
}

/**
 * The chat leg of the mutual transition — a production composer of
 * `openThreadCore` and `switchThreadTopicCore` (the seat messaging.ts held
 * for the mutual-opens-the-conversation ruling, ADR-0135 → ADR-0142). Runs
 * ONLY on the transition and on a renewal after a withdrawal, inside the
 * pair's advisory lock and the caller's transaction. The chat is ONE per candidate–company and the job is its
 * topic:
 *
 * - the pair's open chat exists (`findOpenThreadForPair`, the one resolver)
 *   → the newly mutual job becomes its current topic and the earlier topics
 *   stay as history; returns `undefined` (nothing opened). The same job
 *   re-completing (withdrawn → interested) is the no-op switch;
 * - no open chat (first mutual, or a post-grace reunion beside a closed
 *   record) → opens the chat with the job as its first topic and returns it;
 * - the employer counterpart is unresolvable or equals the candidate — the
 *   opening SKIPS rather than refusing, because messaging bookkeeping must
 *   never kill the constitutional interest write (the interest row and the
 *   mutual outcome stand).
 *
 * Participants: candidate = the pair's person; employer = the actor of the
 * pair's winning `job_to_person` `offered` event — the same resolution rule
 * `publishInterestNotifications` uses for the mutual notification recipient.
 * The thread opens empty (no system speaker exists — `messages.sender_person_id`
 * is NOT NULL) and both composers stand equal; the mutual fact itself travels
 * as the existing `mutual_interest` notification, never as a message. The
 * candidate's own note, when one rides the winning `interested`, is posted by
 * the caller as the person's first bubble — the returned
 * `threadId` names the chat on both arms (opened, or re-topiced).
 */
async function openThreadOnMutual(
  tx: Transaction,
  context: DisclosureContext,
  input: {
    personId: string;
    jobId: string;
    /** The pair's full event rows (prior + the row just written) — the winning employer event's actor resolves from these, no re-read. */
    events: Interest[];
    state: PairInterestState;
  },
): Promise<{ opened?: Thread; threadId?: string }> {
  // A room the sharing-end clock CLOSED does not claim the pair's next epoch: the resolver reads
  // open chats only, so a post-grace re-mutual
  // opens a fresh room beside the closed record instead of re-topicing a
  // record that refuses every write.
  const existingThread = await findOpenThreadForPair(tx, {
    organizationId: context.organizationId,
    personId: input.personId,
  });
  if (existingThread !== undefined) {
    await switchThreadTopicCore(tx, {
      threadId: existingThread.id,
      topic: { kind: "job", ref: input.jobId },
    });
    return { threadId: existingThread.id };
  }

  const employerEventId = input.state.jobToPerson.strong?.eventId;
  const actorToken = input.events.find((event) => event.id === employerEventId)?.actorToken;
  if (actorToken === undefined) return {};
  const [employer] = await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.subjectToken, actorToken))
    .limit(1);
  if (employer === undefined || employer.id === input.personId) return {};

  const opened = await openThreadCore(tx, {
    schemaVersion: OPEN_THREAD_INPUT_VERSION,
    organizationId: context.organizationId,
    subject: { kind: "job", ref: input.jobId },
    participants: [
      { personId: input.personId, role: "candidate" },
      { personId: employer.id, role: "employer" },
    ],
  });
  return { opened, threadId: opened.id };
}

export interface UndoMatchCardInterestInput {
  /** The acting candidate's subject_token — the person side of the pair as well. */
  actorToken: string;
  jobId: string;
  /** Optional short reason on the `withdrawn` row (never surfaces to the counterpart). */
  rationale?: string;
  /** Injectable clock (defaults to now) — the `withdrawn` row's instant. */
  now?: Date;
}

/**
 * The few-seconds undo of expressing interest on a match card (ADR-0138's table: undo — append
 * `withdrawn`, reopen the card, terminal at
 * mutual). ONE transaction under the pair's locks: `withdrawn` is appended
 * through the core — the same compensating record the job page's toast has
 * always appended — and the card is reopened at its old place
 * ({@link reopenMatchCard}). The mutual gate is the core's own
 * (`already_mutual`): this entrance holds no predicate of its own,
 * so the pair folded mutual refuses from the core and writes nothing. The
 * negative verb publishes nothing, so there is no post-commit step. The
 * pass's undo needs no interest row: it calls `reopenMatchCard` alone.
 */
export async function undoMatchCardInterest(
  db: AnyDb | Transaction,
  input: UndoMatchCardInterestInput,
): Promise<{ interest: Interest; reopened: boolean; state: PairInterestState }> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.actorToken))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    const [job] = await tx
      .select({ organizationId: jobs.organizationId })
      .from(jobs)
      .where(eq(jobs.id, input.jobId))
      .limit(1);
    if (job === undefined) refuse("job_not_found");
    // The same two locks the core takes (re-entrant for this session), so
    // the core's mutual gate, the append and the reopen are one instant
    // against a concurrent proposal completing the pair.
    await lockInterestPair(tx, job.organizationId, input.actorToken);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.actorToken}:${input.jobId}`}, 42))`,
    );
    const { interest, state } = await recordInterestCore(tx, null, {
      actorToken: input.actorToken,
      direction: "person_to_job",
      kind: "withdrawn",
      personToken: input.actorToken,
      jobId: input.jobId,
      ...(input.rationale !== undefined && { rationale: input.rationale }),
      ...(input.now !== undefined && { occurredAt: input.now }),
    });
    const reopened = await reopenMatchCard(tx, { personId: person.id, jobId: input.jobId });
    return { interest, reopened, state };
  });
}

export interface WithdrawInterestInput {
  /** The acting candidate's subject_token — the person side of the pair as well. */
  actorToken: string;
  jobId: string;
  /** Optional short reason on the `withdrawn` row (never surfaces to the counterpart). */
  rationale?: string;
  /** Injectable clock (defaults to now) — the `withdrawn` row's instant. */
  now?: Date;
}

/**
 * The candidate's `withdrawn` toward a job — THE one entrance for the job
 * page's hand (its toast's undo and the standing withdrawal action) and
 * for MCP `express_interest(withdrawn)` (ADR-0138 rule 2: one class
 * per verb on every face). Forked INSIDE the pair's locks and the card's
 * lock, on the same read `undoMatchCardAnswer` takes: when the pair's last
 * answer is `interested` with no open card standing, the interest folded a
 * card, so this is {@link undoMatchCardInterest} — `withdrawn` appended and
 * the card reopened; otherwise (the pair was never carded, a card stands, or
 * the last answer is a pass the person later overrode from the job page) it
 * is the plain append through the core — a passed card is NEVER reopened by
 * withdrawing a later interest (that undo belongs to the pass's own toast).
 * The mutual gate is the core's (`already_mutual`): nothing is
 * written on a mutual pair. The negative verb publishes nothing, so there is
 * no post-commit step and `notificationsPublished` is vacuously true for
 * every caller that reports one.
 */
export async function withdrawInterest(
  db: AnyDb,
  input: WithdrawInterestInput,
): Promise<{ interest: Interest; reopened: boolean; state: PairInterestState }> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.actorToken))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    const [job] = await tx
      .select({ organizationId: jobs.organizationId })
      .from(jobs)
      .where(eq(jobs.id, input.jobId))
      .limit(1);
    if (job === undefined) refuse("job_not_found");
    // The same lock order as `undoMatchCardAnswer`: company pair, job pair,
    // then the card — so the answer read and the append are one instant.
    await lockInterestPair(tx, job.organizationId, input.actorToken);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.actorToken}:${input.jobId}`}, 42))`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`match-card:${person.id}:${input.jobId}`}, 42))`,
    );
    const answer = await latestMatchCardAnswerInTx(tx, { personId: person.id, jobId: input.jobId });
    if (answer === "interested") {
      return await undoMatchCardInterest(tx, {
        actorToken: input.actorToken,
        jobId: input.jobId,
        ...(input.rationale !== undefined && { rationale: input.rationale }),
        ...(input.now !== undefined && { now: input.now }),
      });
    }
    const { interest, state } = await recordInterestCore(tx, null, {
      actorToken: input.actorToken,
      direction: "person_to_job",
      kind: "withdrawn",
      personToken: input.actorToken,
      jobId: input.jobId,
      ...(input.rationale !== undefined && { rationale: input.rationale }),
      ...(input.now !== undefined && { occurredAt: input.now }),
    });
    return { interest, reopened: false, state };
  });
}

export interface UndoMatchCardAnswerInput {
  /** The acting candidate's subject_token — the person side of the pair as well. */
  actorToken: string;
  jobId: string;
  /**
   * The answer the caller's toast is undoing. When the card's last answer
   * is a different one, nothing is undone (`null`): the job page's interest
   * toast after an earlier pass must not reopen that pass and leave the
   * interest standing. Omitted by the card's own seat, where the toast and
   * the answer are the same row.
   */
  expect?: MatchCardAnswer;
  /** Injectable clock (defaults to now) — the `withdrawn` row's instant when the answer was interest. */
  now?: Date;
}

/**
 * The few-seconds undo of whichever answer the card took last (ADR-0138's table), forked
 * INSIDE the pair's locks so the read and the
 * write are one instant: interest → {@link undoMatchCardInterest}
 * (`withdrawn` appended, the card reopened, `already_mutual` when the pair
 * completed); a pass → {@link reopenMatchCard} alone. `null` when nothing is
 * left to undo — a card stands (the undo already landed), the pair was
 * never answered, or the last answer is not the one `expect` names — and
 * the caller decides whether that is a refusal or, on the job page, today's
 * plain withdrawal.
 */
export async function undoMatchCardAnswer(
  db: AnyDb,
  input: UndoMatchCardAnswerInput,
): Promise<{ undone: MatchCardAnswer } | null> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.actorToken))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    const [job] = await tx
      .select({ organizationId: jobs.organizationId })
      .from(jobs)
      .where(eq(jobs.id, input.jobId))
      .limit(1);
    if (job === undefined) refuse("job_not_found");
    await lockInterestPair(tx, job.organizationId, input.actorToken);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${input.actorToken}:${input.jobId}`}, 42))`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`match-card:${person.id}:${input.jobId}`}, 42))`,
    );
    const answer = await latestMatchCardAnswerInTx(tx, { personId: person.id, jobId: input.jobId });
    if (answer === null) return null;
    if (input.expect !== undefined && answer !== input.expect) return null;
    if (answer === "interested") {
      await undoMatchCardInterest(tx, {
        actorToken: input.actorToken,
        jobId: input.jobId,
        ...(input.now !== undefined && { now: input.now }),
      });
    } else {
      // A pass that answered a proposal wrote the person's `passed`
      // ({@link passMatchCard}), and an answer to a proposal has no undo
      // (D-059): a reopened row could not stand under that verb anyway, so
      // nothing is left to undo.
      const pair = await pairRows(tx, job.organizationId, input.actorToken, input.jobId);
      const strong = resolveInterestState(pair.map(toInterestEvent)).personToJob.strong;
      if (strong?.kind === "passed") return null;
      await reopenMatchCard(tx, { personId: person.id, jobId: input.jobId });
    }
    return { undone: answer };
  });
}

export interface PassMatchCardInput {
  /** The passing person (`persons.id`). */
  personId: string;
  jobId: string;
  /**
   * Injectable clock — the card's `answered_at` and the `passed` row's
   * instant. Left out, the writer reads it after its locks.
   */
  now?: Date;
}

/** What one pass settled — either may be true, and at least one is. */
export interface PassMatchCardResult {
  /** An open card of the pair took the answer. */
  cardFolded: boolean;
  /** The company's open proposal on the job took the person's `passed` — the company's own status reads it. */
  proposalPassed: boolean;
  /** The instant the pass was written with — the card's `answered_at` and the `passed` row's. */
  passedAt: Date;
}

/**
 * Passing on a match card — the ONE pass every door calls (the card, the
 * job page, MCP `pass_match_card`). One transaction under the pair's locks
 * and the card's. With no proposal on the pair it is the card's own answer
 * column and nothing else: no `interests` row, nothing for the company to
 * read (D-088). While the company's proposal on the job is OPEN
 * ({@link isProposalOpen}, on a published job) the pass is also the person's
 * answer to that proposal: `passed` is appended through the core, so the
 * company's status reads the pass and the company may propose again; it
 * notifies nobody and enters no history. A card that stands only because a
 * proposal arrived has no row to fold, so the `passed` row alone settles it.
 * `null` when neither an open card nor an open proposal is there — the
 * caller's `no_open_card`; a missing person or job is the same `null` (no
 * existence oracle).
 */
export async function passMatchCard(
  db: AnyDb,
  input: PassMatchCardInput,
): Promise<PassMatchCardResult | null> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.jobId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    const [job] = await tx
      .select({ organizationId: jobs.organizationId, publishedAt: jobs.publishedAt })
      .from(jobs)
      .where(eq(jobs.id, input.jobId))
      .limit(1);
    if (person === undefined || job === undefined) return null;
    // The undo's lock order: company pair, job pair, then the card.
    await lockInterestPair(tx, job.organizationId, person.subjectToken);
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${person.subjectToken}:${input.jobId}`}, 42))`,
    );
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`match-card:${input.personId}:${input.jobId}`}, 42))`,
    );
    // Read after the locks (`lockInterestPair`'s rule): an instant read while
    // this pass queued would predate the candidate's own row written ahead of
    // it, and the core would refuse the `passed` row as out of order.
    const now = input.now ?? new Date();
    const prior = await pairRows(tx, job.organizationId, person.subjectToken, input.jobId);
    const proposalOpen =
      job.publishedAt !== null && isProposalOpen(resolveInterestState(prior.map(toInterestEvent)));
    if (proposalOpen) {
      await recordInterestCore(tx, null, {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "passed",
        personToken: person.subjectToken,
        jobId: input.jobId,
        occurredAt: now,
      });
    }
    const cardFolded = await answerMatchCard(tx, {
      personId: input.personId,
      jobId: input.jobId,
      answer: "passed",
      now,
    });
    if (!cardFolded && !proposalOpen) return null;
    return { cardFolded, proposalPassed: proposalOpen, passedAt: now };
  });
}

/**
 * Publish (or re-publish) one interest event's notifications —
 * `recordInterest` step 3, exported as the idempotent retry path (dedupe
 * scope `(recipient, kind, channel, key)`, ADR-0068). Deterministic over the
 * committed rows: the pair is folded up to the event's position in the
 * `(occurredAt, createdAt, id)` total order, so retries re-derive the same
 * decision.
 *
 * - The event completed a mutual pair → `mutual_interest` to the candidate
 *   AND to the actor of the pair's winning employer-side `offered` event
 *   (dedupe `mutual_interest:<outcomeId>`), and NOT also `proposal_received`.
 * - The person's `interested` renewed a mutual pair after a withdrawal → the
 *   same kind to that staff member alone, keyed on the renewal's own outcome.
 *   The outcome row names the event, so a repeated `interested`, which writes
 *   none, notifies nobody.
 * - An `offered` TRANSITION short of mutual → `proposal_received` to the
 *   person through {@link publishProposalNotification} (subject the
 *   organization, dedupe `proposal:<organizationId>:<personToken>:<interestId>`);
 *   a repeat `offered` with no strong-state transition publishes nothing.
 *   `proposeJobs` publishes ONE such delivery for its whole batch and reaches
 *   this path only for the rows that completed mutual.
 * - Candidate one-sided interest and every negative/weak verb → nothing
 *   (the pull panel is the designed reveal, ADR-0084).
 */
export async function publishInterestNotifications(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  interestId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  // One withTransaction: the publishes ride it as savepoints.
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(interests)
      .where(
        and(eq(interests.id, interestId), eq(interests.organizationId, context.organizationId)),
      )
      .limit(1);
    if (row === undefined) {
      throw new RangeError(`interest ${interestId} does not exist in this organization`);
    }
    if (row.kind !== "interested" && row.kind !== "offered") {
      return []; // Negatives (a pass included) and weak verbs never notify or leave a trace.
    }

    const all = (await pairRows(tx, context.organizationId, row.personToken, row.jobId)).map(
      toInterestEvent,
    );
    const event = toInterestEvent(row);
    const upTo = all.filter((candidate) => !isLaterEvent(candidate, event));
    const stateAt = resolveInterestState(upTo);
    const statePrior = resolveInterestState(upTo.filter((candidate) => candidate.id !== event.id));

    const completedPair = stateAt.mutual && !statePrior.mutual;
    const repeatsInterested =
      stateAt.mutual &&
      statePrior.mutual &&
      row.kind === "interested" &&
      row.direction === "person_to_job";
    if (completedPair || repeatsInterested) {
      // This event completed the pair, or may have renewed it. The outcome row
      // was written in the same transaction; find it by the two winning event
      // ids in its detail.
      const winners = {
        personToJobInterestId: stateAt.personToJob.strong?.eventId,
        jobToPersonInterestId: stateAt.jobToPerson.strong?.eventId,
      };
      const outcomes = await tx
        .select()
        .from(matchOutcomes)
        .where(
          and(
            eq(matchOutcomes.organizationId, context.organizationId),
            eq(matchOutcomes.personToken, row.personToken),
            eq(matchOutcomes.jobId, row.jobId),
            eq(matchOutcomes.kind, "mutual_interest"),
          ),
        );
      const outcome = outcomes.find((candidate) => {
        const detail = candidate.detail as Record<string, unknown> | null;
        return (
          detail?.personToJobInterestId === winners.personToJobInterestId &&
          detail?.jobToPersonInterestId === winners.jobToPersonInterestId
        );
      });
      if (outcome === undefined) {
        if (repeatsInterested) return [];
        throw new RangeError(
          `no mutual_interest outcome recorded for interest ${interestId} — record the outcome before publishing`,
        );
      }
      const employerEventId = stateAt.jobToPerson.strong?.eventId;
      const [employerEvent] = await tx
        .select({ actorToken: interests.actorToken })
        .from(interests)
        .where(eq(interests.id, employerEventId ?? interestId))
        .limit(1);
      if (employerEvent === undefined) {
        throw new RangeError(`winning employer interest ${employerEventId} not found`);
      }

      const results: PublishNotificationResult[] = [];
      // The person of the pair is addressed as the candidate; the staff
      // member whose interest won is addressed as staff. A renewal is the
      // person's own act, so it is told to the staff member alone.
      const addressees = [
        ...(completedPair
          ? [{ recipientToken: row.personToken, addressedTo: "candidate" as const }]
          : []),
        { recipientToken: employerEvent.actorToken, addressedTo: "staff" as const },
      ];
      for (const { recipientToken, addressedTo } of addressees) {
        results.push(
          await publishNotification(
            tx,
            {
              schemaVersion: NOTIFICATION_EVENT_VERSION,
              kind: "mutual_interest",
              organizationId: context.organizationId,
              recipientToken,
              addressedTo,
              // Subject person = the candidate of the pair: the candidate
              // recipient is intra-organization-allowed; a future cross-organization
              // employer-side recipient is gated with zero new code (ADR-0084).
              subject: {
                kind: "person",
                ref: row.personToken,
                ownerOrganizationId: context.organizationId,
                // The pair's job: the event's job axis (ADR-0187) — the
                // row carries no trace of it, so the fire point hands it over.
                jobId: row.jobId,
              },
              dedupeKey: `mutual_interest:${outcome.id}`,
              occurredAt: row.occurredAt,
            },
            channels,
          ),
        );
      }
      return results;
    }

    const transitioned =
      stateAt.jobToPerson.strong?.eventId === event.id && proposalReopens(statePrior);
    const isLoneProposal = row.direction === "job_to_person" && transitioned && !stateAt.mutual;
    if (isLoneProposal) {
      return [
        await publishProposalNotification(
          tx,
          context,
          row,
          { kind: "job", jobId: row.jobId },
          channels,
        ),
      ];
    }

    // Candidate one-sided interest: the employer-side reveal is the pull panel
    // (listJobInterests). Membership alone does not select a responsible
    // staff recipient, so no employer push is emitted without an explicit
    // owner/subscription rule (ADR-0084).
    return [];
  });
}

/**
 * The proposal's notification (product canon §3 4.): ONE `proposal_received`
 * to the person per proposal, whose subject is the proposing ORGANIZATION —
 * the decision item is one per company — keyed on the proposal's first
 * `offered` row so a retry re-derives the same delivery — or, for a proposal
 * of terms alone, on the proposal-born agreement record's id. A proposal that
 * reuses an unanswered agreement row adds its own instant to that id, because
 * the id alone is the key of the proposal before it.
 * Shared by the per-row publisher (a lone `offered` transition) and
 * `proposeJobs` (one delivery for the whole batch, terms and jobs alike).
 * `seat` is the seat of the record the key points at — that job, or that
 * terms record — and never another of the batch: the delivery row is the
 * organization's, carries the keyed record's id, and a staff read of the
 * log hands it only to a reader of that one seat (ADR-0149).
 */
async function publishProposalNotification(
  tx: Transaction,
  context: DisclosureContext,
  row: { id: string; personToken: string; occurredAt: Date },
  seat: RequisitionSeat,
  channels: readonly NotificationChannel[],
): Promise<PublishNotificationResult> {
  return await publishNotification(
    tx,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      kind: "proposal_received",
      organizationId: context.organizationId,
      recipientToken: row.personToken,
      addressedTo: "candidate",
      subject: {
        kind: "organization",
        ref: context.organizationId,
        seat: seatNotificationSubject(seat),
      },
      dedupeKey: `proposal:${context.organizationId}:${row.personToken}:${row.id}`,
      occurredAt: row.occurredAt,
    },
    channels,
  );
}

export interface SaveIntentResult {
  version: number;
  /** One `availability_signals` row was appended per changed axis, in order. */
  emittedSignals: AvailabilitySignal[];
}

/**
 * Typed reject for an explicit `openToWork` input that contradicts the value derived from job-change intent
 * (ADR-0084). Only `saveIntent`'s own deprecated `openToWork` input earns this educational refusal — merge and
 * import paths are silently normalized by the profile write choke instead using the same normalization as
 * `normalizeMobility`. The message teaches the derivation rule; nothing is written.
 */
export class IntentOpenToWorkConflictError extends Error {
  override name = "IntentOpenToWorkConflictError";
  constructor(
    /** The job-change intent the save would store, with input merged over current state. */
    readonly mobility: string | undefined,
    /** The contradicting explicit input. */
    readonly openToWork: boolean,
    /** The value the derivation rule yields for `mobility`. */
    readonly derivedOpenToWork: boolean,
  ) {
    super(
      `openToWork is derived from mobility (ADR-0084): mobility ${
        mobility === undefined ? "unset" : `"${mobility}"`
      } derives openToWork ${derivedOpenToWork}, so an explicit openToWork ${openToWork} ` +
        'contradicts it — openToWork is true iff mobility is "open_to_move" or above. ' +
        "Omit openToWork (recommended) or change mobility; nothing was written.",
    );
  }
}

const SIDE_JOB_SIGNAL_BY_DESIRE: Record<SideJobDesire, AvailabilitySignalKind> = {
  open: "open_to_side_job",
  not_open: "not_open_to_side_job",
};

/**
 * Save the intent fields — mutable preference + capture echo in one
 * transaction. Merges the provided fields into the canonical profile through
 * the shared save path (optimistic `expectedVersion`,
 * `profile_versions` append, denorm sync — a stale version throws
 * `ProfileVersionConflictError` and nothing commits) and appends one
 * `availability_signals` row per CHANGED axis:
 *
 * - mobility change → its new kind;
 * - sideJobDesire change → `open_to_side_job` / `not_open_to_side_job`;
 * - an availability(-start)-only change re-emits the current mobility kind;
 * - `availability.earliestStartDate` rides as `effective_from` on the
 *   emitted row(s).
 *
 * `openToWork` emits no capture and is derived (ADR-0084): the save choke
 * overwrites it from mobility; the deprecated
 * explicit input here is accepted only when it matches the derivation and
 * earns the typed {@link IntentOpenToWorkConflictError} otherwise.
 * `weeklyHours` is mutable-only (never captured).
 * Reindex pairing is inherited: the nested `saveCandidateProfile`
 * savepoint enqueues `rag:reindex_person` in
 * this transaction, so it commits or rolls back with the intent save.
 */
export async function saveIntent(
  db: AnyDb,
  input: SaveIntentInput,
  origin?: ProfileOrigin,
): Promise<SaveIntentResult> {
  const parsed = saveIntentInputSchema.parse(input);
  const commit = beginProfileCommit(db, origin);
  const saved = await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id, subjectToken: persons.subjectToken, resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, parsed.personId))
      .limit(1);
    if (person === undefined) {
      throw new RangeError(`person ${parsed.personId} does not exist in this organization`);
    }
    const current = candidateProfileSchema.parse(person.resume);

    const merged: CandidateProfile = {
      ...current,
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      ...(parsed.intent.mobility !== undefined && { mobility: parsed.intent.mobility }),
      ...(parsed.intent.sideJobDesire !== undefined && {
        sideJobDesire: parsed.intent.sideJobDesire,
      }),
      ...(parsed.intent.openToWork !== undefined && { openToWork: parsed.intent.openToWork }),
      ...(parsed.intent.availability !== undefined && {
        availability: parsed.intent.availability,
      }),
    };

    // The deprecated explicit `openToWork` input is accepted only while it
    // agrees with the ADR-0084 derived value. A contradiction is a typed
    // reject before any write (the save choke below
    // would silently normalize it, but this surface teaches agents the
    // derivation rule instead). `merged.mobility` is pre-normalizeMobility;
    // a deprecated side-job value derives false on both sides, so the check
    // and the stored outcome cannot disagree.
    if (parsed.intent.openToWork !== undefined) {
      const derivedOpenToWork = deriveOpenToWork(merged.mobility);
      if (parsed.intent.openToWork !== derivedOpenToWork) {
        throw new IntentOpenToWorkConflictError(
          merged.mobility,
          parsed.intent.openToWork,
          derivedOpenToWork,
        );
      }
    }

    // The profile choke point rides this transaction as a savepoint: a version
    // conflict or duplicate email aborts the signals below with it.
    const { version } = await writeCandidateProfile(
      tx,
      {
        personId: parsed.personId,
        resume: merged,
        expectedVersion: parsed.expectedVersion,
      },
      commit,
    );

    const kinds: AvailabilitySignalKind[] = [];
    const mobilityChanged =
      parsed.intent.mobility !== undefined && parsed.intent.mobility !== current.mobility;
    if (mobilityChanged && parsed.intent.mobility !== undefined) {
      kinds.push(parsed.intent.mobility);
    }
    if (
      parsed.intent.sideJobDesire !== undefined &&
      parsed.intent.sideJobDesire !== current.sideJobDesire
    ) {
      kinds.push(SIDE_JOB_SIGNAL_BY_DESIRE[parsed.intent.sideJobDesire]);
    }
    const startChanged =
      parsed.intent.availability !== undefined &&
      parsed.intent.availability.earliestStartDate !== current.availability?.earliestStartDate;
    if (startChanged && !mobilityChanged && merged.mobility !== undefined) {
      // Availability-only change: re-emit the standing mobility kind so the
      // capture stream carries the new effective_from (weeklyHours alone is
      // mutable-only and emits nothing).
      kinds.push(merged.mobility);
    }

    let emittedSignals: AvailabilitySignal[] = [];
    if (kinds.length > 0) {
      const effectiveFrom = merged.availability?.earliestStartDate
        ? new Date(merged.availability.earliestStartDate)
        : null;
      emittedSignals = await tx
        .insert(availabilitySignals)
        .values(
          kinds.map((kind) => ({
            provenance: "provided" as const,
            occurredAt: new Date(),
            personToken: person.subjectToken,
            kind,
            effectiveFrom,
          })),
        )
        .returning();
    }
    return { version, emittedSignals };
  });
  commit?.announce();
  return saved;
}

/** One person↔job pair on the candidate's own list (`/intent`). */
export interface PersonInterestEntry {
  jobId: string;
  /** Absent when the job row is gone (capture outlives the job). */
  jobTitle: string | null;
  /** The candidate's own verbs — own-view, so negatives included. */
  mine: { strong?: StrongInterestKind; weak?: WeakInterestKind };
  /** The designed reveal: whether the employer side currently proposes this job (`offered`). */
  employerInterested: boolean;
  mutual: boolean;
  /** The note the person sent with their standing `interested`; null when none rides it or the strong verb is another. */
  note: string | null;
}

/**
 * The person's pairs, folded — own verbs (including own negatives), weak
 * flags, whether the employer side proposes the job (`offered` — already the
 * designed reveal), and the mutual flag. Counterpart negatives/rationales NEVER
 * surface — they appear only as absence of mutuality (ADR-0084).
 *
 * A pair has a row when the person recorded something on it or the employer's
 * proposal stands. Rows run newest first by those same records, and rows with
 * the same time come in no promised order. No other employer record may add
 * or move a row, because the person would learn of it.
 *
 * Scoped by PERSON alone: a candidate answers postings across the whole
 * market (ADR-0070), so an organization filter on their own list would
 * silently drop the pairs they made with every employer but one. The list
 * therefore serves the person and nobody else: it is person data, and
 * ADR-0067 rule 1 puts any cross-organization surfacing of person data behind
 * the disclosure gate. A company reads its own pairs through
 * {@link listJobInterests}.
 */
export async function listPersonInterests(
  db: AnyDb,
  personId: string,
): Promise<PersonInterestEntry[]> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return [];

    const rows = await tx
      .select()
      .from(interests)
      .where(eq(interests.personToken, person.subjectToken));
    const byJob = new Map<string, Interest[]>();
    for (const row of rows) {
      byJob.set(row.jobId, [...(byJob.get(row.jobId) ?? []), row]);
    }
    if (byJob.size === 0) return [];

    const titles = new Map<string, string>(
      (
        await tx
          .select({ id: jobs.id, title: jobs.title })
          .from(jobs)
          .where(inArray(jobs.id, [...byJob.keys()]))
      ).map((job) => [job.id, job.title]),
    );

    const entries: Array<{ latest: number; entry: PersonInterestEntry }> = [];
    for (const [jobId, pair] of byJob) {
      const state = resolveInterestState(pair.map(toInterestEvent));
      const employerStrong = state.jobToPerson.strong;
      const proposal = employerStrong?.kind === "offered" ? employerStrong : undefined;
      const visibleTimes = pair
        .filter((row) => row.direction === "person_to_job")
        .map((row) => row.occurredAt.getTime());
      if (proposal !== undefined) visibleTimes.push(proposal.occurredAt.getTime());
      if (visibleTimes.length === 0) continue;
      entries.push({
        latest: Math.max(...visibleTimes),
        entry: {
          jobId,
          jobTitle: titles.get(jobId) ?? null,
          mine: {
            ...(state.personToJob.strong && { strong: state.personToJob.strong.kind }),
            ...(state.personToJob.weak && { weak: state.personToJob.weak.kind }),
          },
          employerInterested: proposal !== undefined,
          mutual: state.mutual,
          note: winningInterestedNote(pair, state),
        },
      });
    }
    return entries.sort((a, b) => b.latest - a.latest).map(({ entry }) => entry);
  });
}

/**
 * The candidate's interested-jobs lens (`/search?tab=interests`) — one row per job the person `saved`
 * or where their `interested` stalled (non-mutual, no candidacy). A DIFFERENT projection from {@link
 * listPersonInterests} (which is the MCP `list_person_interests` contract — every pair the person acted on or
 * a standing proposal names, employer flags included): the lens excludes pairs whose home is the board (mutual,
 * or ANY-state candidacy — the engagements arms' NOT EXISTS reach) and joins the job-card facts. Mutual/verb
 * judgment stays the canonical TS fold rather than being reimplemented in SQL; the candidacy exclusion is a
 * plain existence predicate over another table. A RECORD read: no condition argument exists by construction.
 * Rows are bounded by the person's own expressions (ADR-0100); each fetched row is Zod-parsed. ADR-0084:
 * counterpart negatives/weak verbs are never read into the shape. A missing/erased person yields `[]` (fail
 * closed, no existence oracle). A gone job keeps its row with `jobTitle`/`facts` null because the record
 * outlives the job.
 *
 * Scoped by PERSON, like {@link listPersonInterests}: the lens spans every employer the person has
 * expressed anything to (ADR-0070), and the candidacy exclusion follows the same person rather than one
 * organization — a pair whose home is ANOTHER employer's board must still leave the lens.
 */
export async function listInterestLensForPerson(
  db: AnyDb,
  input: { personId: string },
): Promise<InterestLensEntry[]> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return [];

    const rows = await tx
      .select()
      .from(interests)
      .where(eq(interests.personToken, person.subjectToken));
    const byJob = new Map<string, Interest[]>();
    for (const row of rows) {
      byJob.set(row.jobId, [...(byJob.get(row.jobId) ?? []), row]);
    }
    if (byJob.size === 0) return [];

    // ANY-state candidacy ⇒ the pair's home is the board — never a duplicate row here (the engagements
    // interest-arm's NOT EXISTS, in-memory form).
    const withCandidacy = new Set<string>();
    for (const row of await tx
      .select({ jobId: requisitions.jobId })
      .from(candidacies)
      .innerJoin(
        requisitions,
        and(
          eq(requisitions.id, candidacies.requisitionId),
          eq(requisitions.organizationId, candidacies.organizationId),
        ),
      )
      .where(
        and(
          eq(candidacies.personId, input.personId),
          inArray(requisitions.jobId, [...byJob.keys()]),
        ),
      )) {
      if (row.jobId !== null) withCandidacy.add(row.jobId);
    }

    const adopted: Array<{ jobId: string; kind: "saved" | "interested"; at: Date }> = [];
    for (const [jobId, pair] of byJob) {
      if (withCandidacy.has(jobId)) continue;
      const state = resolveInterestState(pair.map(toInterestEvent));
      if (state.mutual) continue;
      const saved = state.personToJob.weak?.kind === "saved" ? state.personToJob.weak : undefined;
      const interested =
        state.personToJob.strong?.kind === "interested" ? state.personToJob.strong : undefined;
      if (interested !== undefined) {
        // Both standing verbs fold to one row carrying the strongest fact, and `at` is THAT verb's own
        // instant: the row's sentence names the verb (the person expressed interest at {at}), so a star added
        // afterwards must not move it — nor the newest-first order.
        adopted.push({ jobId, kind: "interested", at: interested.occurredAt });
      } else if (saved !== undefined) {
        adopted.push({ jobId, kind: "saved", at: saved.occurredAt });
      }
    }
    if (adopted.length === 0) return [];

    const jobRows = new Map<
      string,
      { title: string; posting: unknown; publishedAt: Date | null; companyName: string | null }
    >(
      (
        await tx
          .select({
            id: jobs.id,
            title: jobs.title,
            posting: jobs.posting,
            publishedAt: jobs.publishedAt,
            companyName: organizations.name,
          })
          .from(jobs)
          .leftJoin(organizations, eq(organizations.id, jobs.organizationId))
          .where(
            inArray(
              jobs.id,
              adopted.map((entry) => entry.jobId),
            ),
          )
      ).map((row) => [row.id, row]),
    );
    // A gone job keeps its row, but its employer is no longer knowable: the
    // lens spans employers now, so the reader's own organization is not a
    // stand-in for the counterpart. An unknown company name stays empty.

    return adopted
      .sort((a, b) => b.at.getTime() - a.at.getTime() || (a.jobId < b.jobId ? -1 : 1))
      .map((entry) => {
        const job = jobRows.get(entry.jobId);
        return interestLensEntrySchema.parse({
          jobId: entry.jobId,
          kind: entry.kind,
          at: entry.at,
          companyName: job?.companyName ?? "",
          jobTitle: job?.title ?? null,
          facts:
            job === undefined
              ? null
              : deriveJobFacts({
                  title: job.title,
                  posting: job.posting,
                  publishedAt: job.publishedAt,
                }),
        });
      });
  });
}

/** The intent fields that the schema allows this viewer to see. */
export type DisclosedIntentFields = DisclosedIntentFieldsOutput;

/** One person on a job's interest panel (`/jobs/:jobId/interest`). */
export interface JobInterestEntry {
  personToken: string;
  /**
   * Same-organization → id/name; cross-organization at `anonymous` → the pseudonymous
   * projection with the intent fields STRIPPED (ADR-0117: intent reaches a
   * viewer only as the gated `intent` output, never embedded in the
   * document); erased person → null (the pair verbs outlive the person).
   */
  person:
    | { kind: "identified"; personId: string; name: string }
    | { kind: "anonymous"; profile: IntentStripped<AnonymousCandidateProfile> }
    | null;
  /** The designed reveal: only the POSITIVE candidate state, never negatives. */
  candidateInterested: boolean;
  /**
   * The note the candidate sent with their standing `interested` (product canon §6) — the
   * company reads it before mutual interest; null
   * when none rides it. Never a negative's rationale (ADR-0084).
   */
  note: string | null;
  /** The employer side's own verbs; own-view includes declines. */
  employer: { strong?: StrongInterestKind; weak?: WeakInterestKind };
  mutual: boolean;
  /** Present only while the person's openToWork is on (visibility interplay). */
  intent?: DisclosedIntentFields;
  /**
   * When the standing mutuality completed (`mutualSince`, the reading of the
   * pair's chat too): a re-established pair carries the re-establishment
   * instant, and an answer repeated on a mutual pair moves nothing. Present only under `mutualUnmetOnly` — the
   * default shape stays bit-for-bit historical, which the strict MCP output
   * schema depends on.
   */
  mutualAt?: Date;
  /**
   * The pair's voiceless job-subject thread — the auto-opened conversation
   * (ADR-0142) still waiting for its first voice — or `null` when the pair
   * is threadless (a pre-ADR-0142 historical mutual). The band's conversation
   * door. Present only under `mutualUnmetOnly` — the default shape stays
   * bit-for-bit historical for the strict MCP output schema.
   */
  threadId?: string | null;
  /**
   * How the pair came into the organization's view on THIS job (ADR-0143's
   * two arms): `matched` when the engine showed the person under the job,
   * `expressed_interest` when the person said interested from search.
   * Present only on a formed pair — a pair holding nothing but employer
   * verbs (a proposal on a job where the person was never shown and never
   * said interested) carries no origin. The same reading the job page's
   * list and `list_proposal_options` show ({@link listPairOriginsForJob}).
   */
  origin?: PairOrigin;
}

/** Options for {@link listJobInterests}; omitted ⇒ the historical shape, bit-for-bit. */
export interface ListJobInterestsOptions {
  /**
   * Keep only pairs that are mutual NOW, have no candidacy in ANY state
   * (ended relations never re-surface), and whose conversation has not yet
   * had a voice: either no job-subject thread with the person as candidate
   * participant (a pre-ADR-0142 historical mutual) or a thread with ZERO
   * messages (the auto-opened empty conversation) — the room's
   * "mutual, waiting for a voice" band. A pair leaves the band when anyone
   * speaks (the thread flows into the ordinary conversation surfaces) or a
   * candidacy starts. The filter runs BEFORE consent
   * resolution, so a pair the band never renders writes no
   * `disclosure_events` row (exposure-or-fail posture, ADR-0072) — the
   * reason this lives here as a read-side flag rather than a web-side
   * filter. Erased persons are excluded: the band seats only counterparts
   * one can still meet. Surviving entries carry {@link JobInterestEntry.mutualAt}
   * and {@link JobInterestEntry.threadId}.
   */
  mutualUnmetOnly?: boolean;
}

/** The inbound arm's fold test — ONE expression for the per-pair and batch reads. */
function candidateSideInterested(state: PairInterestState): boolean {
  return state.personToJob.strong?.kind === "interested";
}

/** Whether the candidate side of ONE pair currently holds strong interest. */
export async function hasCandidateInterest(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; personToken: string },
): Promise<boolean> {
  const rows = await db
    .select()
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, context.organizationId),
        eq(interests.jobId, input.jobId),
        eq(interests.personToken, input.personToken),
      ),
    );
  if (rows.length === 0) return false;
  return candidateSideInterested(resolveInterestState(rows.map(toInterestEvent)));
}

/**
 * Whether ONE pair is FORMED (ADR-0143) — either arm suffices:
 *
 * - arm-inbound: the candidate currently chooses this pair
 *   ({@link hasCandidateInterest} — the SAME fold test the ADR-0133 inbound
 *   exemption uses, so exemption and formation cut at one line);
 * - arm-exposure: the engine proposed this pair — an exposure row in this
 *   organization shows the person (`item_kind='person'`, `item_ref` = the
 *   person's `subject_token`) with this job stamped as its serving context
 *   (`context.jobId`). The stamp, not the surface name, is the key: any
 *   person-direction serving surface that stamps its job forms pairs;
 *   browse/pool reads that stamp nothing never do.
 */
export async function hasInterestPairFormation(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; personToken: string },
): Promise<boolean> {
  if (await hasCandidateInterest(db, context, input)) return true;
  const exposed = await db
    .select({ id: impressions.id })
    .from(impressions)
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        eq(impressions.itemKind, "person"),
        eq(impressions.itemRef, input.personToken),
        sql`${impressions.context} ->> 'jobId' = ${input.jobId}`,
      ),
    )
    .limit(1);
  return exposed.length > 0;
}

/**
 * The contextless room picker's feed (ADR-0143): the published jobs holding
 * a FORMED pair with this person — one person-axis read of both formation
 * arms (the exposure log's distinct engine-stamped job ids ∪ the jobs whose
 * pair fold holds a standing candidate-side `interested`), intersected with
 * the published selectors and returned in the selectors' order. A missing or
 * erased person yields `[]` (fail closed, no existence oracle). The
 * organization's own standing proposal admits the person to the proposal's
 * premise but is no formed pair, so it adds no job here.
 */
export async function listFormedInterestPairJobsByPersonId(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: { personId: string },
): Promise<Array<{ jobId: string; title: string }>> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return [];
    const formed = await formedPairJobIds(tx, context, viewer, person.subjectToken);
    if (formed.size === 0) return [];

    // The staff viewer composes here (ADR-0149): an assignee-only job never
    // surfaces as a picker option for a non-assignee.
    const selectors = await listJobPostingSelectors(tx, context, viewer, { published: true });
    return selectors
      .filter((selector) => formed.has(selector.jobId))
      .map(({ jobId, title }) => ({ jobId, title }));
  });
}

/**
 * The viewer of a proposal nobody is named for — an unbound service key, or
 * a writer handed no acting member. It holds the jobs the whole staff sees
 * and no assignee-only one (ADR-0149, fail closed).
 */
const UNBOUND_STAFF_VIEWER: JobPostingViewer = { side: "staff", personId: null };

/**
 * The organization's jobs holding a FORMED pair with this person, on the
 * candidate axis (ADR-0143), as this viewer holds them (ADR-0149): the
 * exposure log's engine-stamped job ids (arm-exposure) ∪ the jobs whose pair
 * fold holds the person's standing `interested` (arm-inbound), kept only
 * where the job is one of the organization's and the viewer may see it.
 * The room's job picker reads this set; the proposal's premise reads
 * {@link proposalPremiseJobIds}, which adds the organization's own standing
 * proposal. The viewer is a required argument: no reader states a formed
 * pair without saying whose it is.
 */
async function formedPairJobIds(
  tx: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  personToken: string,
): Promise<Set<string>> {
  return await visiblePairJobIds(tx, context, viewer, personToken, { proposal: false });
}

/**
 * The proposal's premise for this viewer (ADR-0143, ADR-0149): the
 * {@link formedPairJobIds} arms ∪ the jobs whose pair fold holds the
 * organization's standing proposal (arm-proposal — waiting, mutual, or
 * passed and proposable again: exactly the rows {@link proposalCurrentState}
 * gives the job page's list), kept only where the viewer may see the job.
 * Non-empty ⇔ the proposal's whole premise holds for this viewer. The
 * proposal is a staff member's move, so its premise is read on the staff
 * face: a pair formed, or a proposal standing, only on a job the viewer
 * cannot see is, to them, no pair — the same answer as a person the
 * organization never met. A proposal row is written only through this same
 * premise, so arm-proposal holds only where some staff member already stood
 * inside it on a job this viewer can see.
 */
async function proposalPremiseJobIds(
  tx: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  personToken: string,
): Promise<Set<string>> {
  return await visiblePairJobIds(tx, context, viewer, personToken, { proposal: true });
}

/** The one body of {@link formedPairJobIds} and {@link proposalPremiseJobIds}. */
async function visiblePairJobIds(
  tx: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  personToken: string,
  arms: { proposal: boolean },
): Promise<Set<string>> {
  const formed = new Set<string>();
  for (const row of await tx
    .selectDistinct({ jobId: sql<string>`${impressions.context} ->> 'jobId'` })
    .from(impressions)
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        eq(impressions.itemKind, "person"),
        eq(impressions.itemRef, personToken),
        sql`${impressions.context} ->> 'jobId' IS NOT NULL`,
      ),
    )) {
    formed.add(row.jobId);
  }
  for (const [jobId, pair] of await pairRowsByJob(tx, context.organizationId, personToken)) {
    if (formed.has(jobId)) continue;
    const state = resolveInterestState(pair.map(toInterestEvent));
    if (
      candidateSideInterested(state) ||
      (arms.proposal && proposalCurrentState(state, null) !== null)
    ) {
      formed.add(jobId);
    }
  }
  // The exposure stamp is free-form JSON: only a well-formed id can name a job.
  const candidates = [...formed].filter((jobId) => UUID_PATTERN.test(jobId));
  if (candidates.length === 0) return new Set();
  const held = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.organizationId, context.organizationId),
        inArray(jobs.id, candidates),
        jobVisibilityCondition(viewer),
      ),
    );
  return new Set(held.map((row) => row.id));
}

async function pairRowsByJob(
  tx: AnyDb | Transaction,
  organizationId: string,
  personToken: string,
): Promise<Map<string, Interest[]>> {
  const rows = await tx
    .select()
    .from(interests)
    .where(
      and(eq(interests.organizationId, organizationId), eq(interests.personToken, personToken)),
    );
  const byJob = new Map<string, Interest[]>();
  for (const row of rows) {
    byJob.set(row.jobId, [...(byJob.get(row.jobId) ?? []), row]);
  }
  return byJob;
}

/** How one (person, job) pair came into the organization's view (ADR-0143's two arms). */
export interface PairOrigin {
  /** `matched` = the engine showed the person under this job; `expressed_interest` = the person said interested from search. */
  kind: "matched" | "expressed_interest";
  /** The earliest exposure, or the standing interested's instant. */
  at: Date;
}

/**
 * The origin of every formed pair between this person and the organization's
 * jobs — the candidate detail page's headline chip and the room's picker
 * rows (the job list's chips reuse it). Exposure wins the label when both
 * arms hold (the engine showed the person first, or the person answered the
 * match); the instant is the earliest exposure. Empty for a person outside
 * the premise.
 */
export async function listPairOriginsForPerson(
  db: AnyDb,
  context: DisclosureContext,
  input: { personToken: string },
): Promise<Map<string, PairOrigin>> {
  return await withTransaction(db, async (tx) => pairOriginsInTx(tx, context, input.personToken));
}

async function pairOriginsInTx(
  tx: Transaction,
  context: DisclosureContext,
  personToken: string,
): Promise<Map<string, PairOrigin>> {
  const origins = new Map<string, PairOrigin>();
  for (const row of await tx
    .select({
      jobId: sql<string>`${impressions.context} ->> 'jobId'`,
      at: sql<Date>`min(${impressions.occurredAt})`.mapWith((value) => new Date(value)),
    })
    .from(impressions)
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        eq(impressions.itemKind, "person"),
        eq(impressions.itemRef, personToken),
        sql`${impressions.context} ->> 'jobId' IS NOT NULL`,
      ),
    )
    .groupBy(sql`${impressions.context} ->> 'jobId'`)) {
    origins.set(row.jobId, { kind: "matched", at: row.at });
  }
  for (const [jobId, pair] of await pairRowsByJob(tx, context.organizationId, personToken)) {
    if (origins.has(jobId)) continue;
    const interested = resolveInterestState(pair.map(toInterestEvent)).personToJob.strong;
    if (interested !== undefined && interested.kind === "interested") {
      origins.set(jobId, { kind: "expressed_interest", at: interested.occurredAt });
    }
  }
  return origins;
}

/**
 * The origin of every formed pair between ONE job and the given persons —
 * the job axis of {@link listPairOriginsForPerson}, keyed by personToken:
 * the job page's list reads it for its origin chips and `list_job_interests`
 * carries it as `origin`. The same two arms, transposed, with the same
 * precedence: an exposure of the person under this job wins the label and
 * the earliest exposure is the instant; otherwise the pair fold's standing
 * candidate-side `interested` is the instant. A person the job never formed
 * a pair with has no entry. Empty `personTokens` ⇒ an empty map, no query.
 */
export async function listPairOriginsForJob(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  input: { jobId: string; personTokens: readonly string[] },
): Promise<Map<string, PairOrigin>> {
  if (input.personTokens.length === 0) return new Map();
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select()
      .from(interests)
      .where(
        and(
          eq(interests.organizationId, context.organizationId),
          eq(interests.jobId, input.jobId),
          inArray(interests.personToken, [...input.personTokens]),
        ),
      );
    const byPerson = new Map<string, Interest[]>();
    for (const row of rows) {
      byPerson.set(row.personToken, [...(byPerson.get(row.personToken) ?? []), row]);
    }
    const states = new Map<string, PairInterestState>();
    for (const [personToken, pair] of byPerson) {
      states.set(personToken, resolveInterestState(pair.map(toInterestEvent)));
    }
    return await pairOriginsForJobInTx(tx, context, input.jobId, input.personTokens, states);
  });
}

/**
 * {@link listPairOriginsForJob}'s body over pair folds the caller already
 * holds — {@link listJobInterests} folds every pair of the job once and
 * hands the surviving tokens here, so the panel's `origin` and the
 * standalone read see the same rule. Arm A is one grouped read of the
 * exposure log under this job; arm B reads the folds for the tokens arm A
 * did not label.
 */
async function pairOriginsForJobInTx(
  tx: AnyDb | Transaction,
  context: DisclosureContext,
  jobId: string,
  personTokens: readonly string[],
  states: ReadonlyMap<string, PairInterestState>,
): Promise<Map<string, PairOrigin>> {
  const origins = new Map<string, PairOrigin>();
  if (personTokens.length === 0) return origins;
  for (const row of await tx
    .select({
      personToken: impressions.itemRef,
      at: sql<Date>`min(${impressions.occurredAt})`.mapWith((value) => new Date(value)),
    })
    .from(impressions)
    .where(
      and(
        eq(impressions.organizationId, context.organizationId),
        eq(impressions.itemKind, "person"),
        inArray(impressions.itemRef, [...personTokens]),
        sql`${impressions.context} ->> 'jobId' = ${jobId}`,
      ),
    )
    .groupBy(impressions.itemRef)) {
    origins.set(row.personToken, { kind: "matched", at: row.at });
  }
  for (const personToken of personTokens) {
    if (origins.has(personToken)) continue;
    const interested = states.get(personToken)?.personToJob.strong;
    if (interested !== undefined && interested.kind === "interested") {
      origins.set(personToken, { kind: "expressed_interest", at: interested.occurredAt });
    }
  }
  return origins;
}

/**
 * The published jobs the matching rules do NOT exclude for this person —
 * the ONE predicate the matching engine serves by (`matchEligibilitySql`,
 * job→persons), so a job the engine would never show is a job the employer
 * cannot propose (product canon §3 step 4, no reason disclosed). Every
 * other job id in the input is excluded. `personCameThemselves` is
 * {@link personCameToOrganization}'s answer: it lifts the intentions rule
 * alone.
 */
async function proposableJobIds(
  tx: AnyDb | Transaction,
  context: DisclosureContext,
  personId: string,
  jobIds: readonly string[],
  personCameThemselves: boolean,
): Promise<Set<string>> {
  if (jobIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(
      and(
        eq(jobs.organizationId, context.organizationId),
        inArray(jobs.id, [...jobIds]),
        matchEligibilitySql({
          organizationId: sql`${context.organizationId}::uuid`,
          personId: sql`${personId}::uuid`,
          servedJobId: sql`${jobs.id}`,
          direction: "job->persons",
          personCameThemselves,
        }),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

/**
 * Whether the person started the relationship with this organization and it
 * still stands (ADR-0143): their `interested` stands on any of its jobs and
 * has not become mutual, or the pair's chat is open. While true, the person's
 * intentions do not stop a proposal. The organization's own `declined` does not
 * end the person's `interested`: it may turn one job down and propose another.
 * A withdrawn interest and a closed chat are not standing.
 */
async function personCameToOrganization(
  tx: AnyDb | Transaction,
  context: DisclosureContext,
  personId: string,
  byJob: ReadonlyMap<string, Interest[]>,
): Promise<boolean> {
  for (const pair of byJob.values()) {
    const state = resolveInterestState(pair.map(toInterestEvent));
    if (candidateSideInterested(state) && !state.mutual) return true;
  }
  const chat = await findOpenThreadForPair(tx, {
    organizationId: context.organizationId,
    personId,
  });
  return chat !== undefined;
}

/** Whether the person's stored intentions keep them in matching: the engine's own rule, read for the terms row. */
async function isInMatching(tx: AnyDb | Transaction, personId: string): Promise<boolean> {
  const rows = await tx
    .select({ id: persons.id })
    .from(persons)
    .where(and(eq(persons.id, personId), candidateMatchingIntentSql(sql`${persons.resume}`)));
  return rows.length > 0;
}

/** The employer-side current status of one proposable job, as the picker row shows it. */
export type ProposalCurrentState =
  | { state: "waiting"; at: Date }
  | { state: "mutual"; at: Date; threadId: string | null }
  | { state: "passed"; at: Date };

/** One row of the candidate detail page's proposal picker — every published job of the organization. */
export interface ProposalOption {
  jobId: string;
  title: string;
  /** false ⇔ the matching rules exclude the job for this person, or the job is not recruiting (no reason disclosed here) — never checkable. */
  proposable: boolean;
  /** Present only on a formed pair (the origin chip); absent otherwise. */
  origin?: PairOrigin;
  /** The note the person sent with their standing `interested` on this job — the company reads it before mutual interest; absent when none. */
  note?: string;
  /** null while nothing stands; the pair's standing proposal state otherwise. A `passed` row is proposable again. */
  current: ProposalCurrentState | null;
  facts: JobFacts;
}

/**
 * The proposal picker's rows (product canon §3 4., ADR-0143): the
 * organization's published jobs the staff viewer may see (ADR-0149), each
 * with the read-only mirror of {@link proposeJobs}'s per-job gates —
 * `proposable` is the conditions predicate, `current` the pair fold — so the
 * card never offers a checkbox the choke would refuse. `[]` for a person
 * outside the premise (no formed pair and no standing proposal on a job the
 * viewer may see) and for a missing person: the picker has no rows to offer
 * and the card says why.
 * `facts` carries the shared job-facts fragment for the row's line and the
 * comparison chips.
 */
export async function loadProposalOptions(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: { personToken: string },
): Promise<ProposalOption[]> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.personToken))
      .limit(1);
    if (person === undefined) return [];
    const premise = await proposalPremiseJobIds(tx, context, viewer, input.personToken);
    if (premise.size === 0) return [];
    const selectors = await listJobPostingSelectors(tx, context, viewer, { published: true });
    if (selectors.length === 0) return [];
    const ids = selectors.map((selector) => selector.jobId);
    const byJob = await pairRowsByJob(tx, context.organizationId, input.personToken);
    const cameThemselves = await personCameToOrganization(tx, context, person.id, byJob);
    const [proposable, origins, factsRows, openThread] = [
      await proposableJobIds(tx, context, person.id, ids, cameThemselves),
      await pairOriginsInTx(tx, context, input.personToken),
      await tx
        .select({
          id: jobs.id,
          title: jobs.title,
          posting: jobs.posting,
          publishedAt: jobs.publishedAt,
        })
        .from(jobs)
        .where(inArray(jobs.id, ids)),
      await findOpenThreadForPair(tx, {
        organizationId: context.organizationId,
        personId: person.id,
      }),
    ];
    const factsById = new Map(factsRows.map((row) => [row.id, deriveJobFacts(row)]));
    const options: ProposalOption[] = [];
    for (const selector of selectors) {
      const facts = factsById.get(selector.jobId);
      if (facts === undefined) continue;
      const pair = byJob.get(selector.jobId);
      const state =
        pair === undefined ? undefined : resolveInterestState(pair.map(toInterestEvent));
      const origin = origins.get(selector.jobId);
      const note =
        pair === undefined || state === undefined ? null : winningInterestedNote(pair, state);
      options.push({
        jobId: selector.jobId,
        title: selector.title,
        proposable: proposable.has(selector.jobId),
        ...(origin !== undefined && { origin }),
        ...(note !== null && { note }),
        current: state === undefined ? null : proposalCurrentState(state, openThread?.id ?? null),
        facts,
      });
    }
    return options;
  });
}

/** The employer-side status of one pair, derived from the fold alone. */
function proposalCurrentState(
  state: PairInterestState,
  threadId: string | null,
): ProposalCurrentState | null {
  const offered = state.jobToPerson.strong;
  if (offered === undefined || offered.kind !== "offered") return null;
  if (state.mutual) {
    const answer = state.personToJob.strong;
    const at =
      answer === undefined
        ? offered.occurredAt
        : new Date(Math.max(answer.occurredAt.getTime(), offered.occurredAt.getTime()));
    return { state: "mutual", at, threadId };
  }
  if (isProposalOpen(state)) return { state: "waiting", at: offered.occurredAt };
  const answer = state.personToJob.strong;
  // Any candidate-side strong verb after the offer that is not `interested`
  // reads as a pass on the employer side (passed / withdrawn / not_interested
  // — a negative is never distinguished for the counterpart, ADR-0084).
  return { state: "passed", at: answer?.occurredAt ?? offered.occurredAt };
}

/** One proposal's employer-side standing state as a list reads it — {@link ProposalCurrentState} without the chat door. */
export interface ProposalLedgerState {
  state: ProposalCurrentState["state"];
  at: Date;
}

/**
 * One row of a person's proposal ledger: a job the organization proposed
 * (title from the selector — the viewer's published jobs, ADR-0149) or the
 * terms row (terms independent of any job posting), each with its
 * standing state. A row exists only while a proposal stands (`current` is
 * never null here). A pass does not establish eligibility.
 */
export type ProposalLedgerEntry =
  | { kind: "job"; jobId: string; title: string; current: ProposalLedgerState }
  | { kind: "terms"; current: ProposalLedgerState };

/**
 * The proposal ledger of MANY persons at once — the job page's list reads
 * it beside every row (product canon §3 4.: the company's current status per
 * proposal). Two reads for N persons: the
 * `interests` rows of the viewer's published jobs × the tokens, folded per
 * (person, job) through the same `resolveInterestState` →
 * {@link proposalCurrentState} the picker uses; and, per person, the newest
 * `agreements` record whose seat exists for the viewer, read by the same
 * rule as {@link loadProposalTermsOption} — a person with no such record has
 * no terms row. Rows sort by `current.at` ascending (the
 * order the proposals arrived); a person with no standing proposal has no
 * entry. The formed-pair premise is the caller's: every token handed in is
 * already on a list the premise admitted. Empty `personTokens` ⇒ empty map.
 */
export async function listProposalLedgerForPersons(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: { personTokens: readonly string[] },
): Promise<Map<string, ProposalLedgerEntry[]>> {
  const tokens = [...new Set(input.personTokens)];
  if (tokens.length === 0) return new Map();
  return await withTransaction(db, async (tx) => {
    const ledger = new Map<string, ProposalLedgerEntry[]>();
    const push = (personToken: string, entry: ProposalLedgerEntry) => {
      ledger.set(personToken, [...(ledger.get(personToken) ?? []), entry]);
    };

    const selectors = await listJobPostingSelectors(tx, context, viewer, { published: true });
    if (selectors.length > 0) {
      const titleByJob = new Map(selectors.map((selector) => [selector.jobId, selector.title]));
      const rows = await tx
        .select()
        .from(interests)
        .where(
          and(
            eq(interests.organizationId, context.organizationId),
            inArray(interests.jobId, [...titleByJob.keys()]),
            inArray(interests.personToken, tokens),
          ),
        );
      const byPair = new Map<string, Interest[]>();
      for (const row of rows) {
        const key = `${row.personToken}\u0000${row.jobId}`;
        byPair.set(key, [...(byPair.get(key) ?? []), row]);
      }
      for (const pair of byPair.values()) {
        const [head] = pair;
        if (head === undefined) continue;
        const title = titleByJob.get(head.jobId);
        if (title === undefined) continue;
        const current = proposalCurrentState(resolveInterestState(pair.map(toInterestEvent)), null);
        if (current === null) continue;
        push(head.personToken, {
          kind: "job",
          jobId: head.jobId,
          title,
          current: { state: current.state, at: current.at },
        });
      }
    }

    const personRows = await tx
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(inArray(persons.subjectToken, tokens));
    if (personRows.length > 0) {
      const tokenByPersonId = new Map(personRows.map((row) => [row.id, row.subjectToken]));
      for (const [personId, latest] of await latestAgreementSeatByPerson(
        tx,
        context.organizationId,
        [...tokenByPersonId.keys()],
        seatViewer(viewer),
      )) {
        const personToken = tokenByPersonId.get(personId);
        const current = termsCurrentState(latest);
        if (personToken === undefined || current === null) continue;
        push(personToken, { kind: "terms", current: { state: current.state, at: current.at } });
      }
    }

    for (const entries of ledger.values()) {
      entries.sort((a, b) => a.current.at.getTime() - b.current.at.getTime());
    }
    return ledger;
  });
}

/**
 * Whether the organization is, or ever was, mutual with this person: at
 * least one `mutual_interest` outcome row for the pair (organization ×
 * `person_token`), whatever came after — the same one-sided fact the
 * billing engine's derived hold (the EE module) subtracts from its own count
 * of persons awaiting an answer. A candidacy opens
 * only after the pair is mutual, so a person in the pipeline reads true here
 * too. Reads every job of the organization; no billing word lives here.
 */
export async function isPersonMutualWithOrganization(
  db: AnyDb | Transaction,
  input: { organizationId: string; personToken: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: matchOutcomes.id })
    .from(matchOutcomes)
    .where(
      and(
        eq(matchOutcomes.organizationId, input.organizationId),
        eq(matchOutcomes.kind, "mutual_interest"),
        eq(matchOutcomes.personToken, input.personToken),
      ),
    )
    .limit(1);
  return row !== undefined;
}

export interface ProposeJobsInput {
  /** Presence of Sec-GPC on this request. Absent when unavailable. */
  gpc?: boolean;
  /** The acting staff member's subject_token — recorded as the proposal's actor (the mutual notification's recipient seat) and, for the terms row, the record's recorder. */
  actorToken: string;
  /** The person proposed to, as an opaque subject_token. */
  personToken: string;
  /** The organization's published jobs to propose, distinct; 1..N, or 0..N when `terms` is true. */
  jobIds: readonly string[];
  /**
   * Propose terms independent of any job posting as well (or alone) — the
   * jobless proposal (product canon §3 4.): ONE proposal-born
   * `agreements` record before any chat, the terms row of the same one
   * decision item. Nothing of the terms is written and no conditions are
   * compared: the terms row is `cannot_propose` only while the person has
   * an active refusal of the organization, or is outside matching and did
   * not come to the organization themselves. A standing record of terms is
   * answered first, with `already_proposed`.
   */
  terms?: boolean;
  /**
   * The acting staff viewer (ADR-0149): an assignee-only job the viewer may
   * not see refuses as `job_not_found`, like a missing one, and the premise
   * is read over the jobs the viewer may see — a pair formed, or a proposal
   * standing, only on a job hidden from them refuses as `pair_not_formed`,
   * like no pair at all.
   * Defaults to the unbound staff viewer, which sees no assignee-only job
   * (fail closed).
   */
  viewer?: JobPostingViewer;
  /**
   * The organization's arm of the edition's one question (ADR-0133), asked
   * for the act of proposing with no job axis and resolved by the caller,
   * because the edition extension lives above the db: `null`, or an absent
   * function, accepts; a {@link CallerRefusal} is thrown verbatim, `relayed`,
   * before the job's arm, naming the first job it reaches. A job the person
   * chose first is reached only by a refusal marked `appliesToChosenJobs`,
   * and only while the pair is not yet mutual on anything with this
   * organization. The terms row meets every refusal with no exemption
   * (`terms: true` — there is no job the person could have chosen first).
   * Which word the refusal carries, and in what order its reasons fold, is
   * the caller's — this writer reads neither. Asked once per proposal,
   * whatever it proposes, inside the pair's locks and with the writer's
   * transaction, for the reasons {@link jobRefusal} is. When the person
   * chose a job first, the answer may include that job's own refusal.
   */
  organizationRefusal?: (
    tx: Transaction,
    hasChosenJobs: boolean,
  ) => Promise<
    | CallerRefusal
    | null
    | {
        refusal: CallerRefusal | null;
        jobRefusals: ReadonlyMap<string, CallerRefusal>;
      }
  >;
  /**
   * The job's arm of the same question, resolved by the caller per job:
   * `null` accepts; a {@link CallerRefusal} is thrown verbatim, `relayed`,
   * naming the job. The interest spine reads no edition and no count itself
   * (the capture boundary pin) and never asks for a job the person chose
   * first. Absent = every job accepts. Per job, so it never reaches the terms
   * row. Asked inside the pair's locks and handed the writer's transaction,
   * so an answer that has to be read is read after the wait for those locks,
   * through that transaction and never on a second connection (ADR-0265).
   */
  jobRefusal?: (jobId: string, tx: Transaction) => Promise<CallerRefusal | null>;
  occurredAt?: Date;
}

export interface ProposeJobsResult {
  jobs: Array<{ jobId: string; interestId: string; state: "waiting" | "mutual" }>;
  /**
   * The terms row this proposal recorded, always awaiting the
   * person's answer — there is no candidate-side "interested first" for
   * terms, so a terms proposal never completes mutual on the spot. Null when
   * no terms were proposed.
   */
  terms: { agreementId: string; state: "waiting" } | null;
  /** The chat a mutual transition opened, if any (the first mutual of the pair). */
  openedThread?: Thread;
  notificationsPublished: boolean;
  notifications: PublishNotificationResult[];
}

/**
 * The employer's move: propose one or several published jobs — and/or terms
 * independent of any job posting (`terms: true`) — to a candidate
 * the organization may see (product canon §3 4.; ADR-0135, ADR-0143). ONE
 * transaction, all rows or none; every gate passes before any row is
 * written, in this order:
 *
 * 1. `jobIds` distinct and, unless `terms` is true, non-empty (a
 *    `RangeError`); every id one of the organization's PUBLISHED jobs, else
 *    `job_not_found` (a foreign or draft posting stays indistinguishable
 *    from a missing one). A terms proposal needs its actor as a person
 *    (the record's recorder), else `person_not_found`.
 * 2. the premise — a formed pair, or the organization's standing proposal,
 *    on ANY of the organization's jobs the acting viewer may see
 *    (`pair_not_formed`);
 * 3. `not_accepting` — the jobs that are on hold, filled or closed, named by
 *    id, a job the person already chose included;
 * 4. `cannot_propose` — the jobs the matching rules exclude for this person
 *    (the engine's own predicate: a registered condition, or one of two
 *    causes that exclude every job: the person's active refusal of the
 *    organization, and intentions that leave the person outside matching
 *    while they did not come to the organization themselves), named
 *    by id and with NO reason. The refusal names the jobs alone, whether or
 *    not the proposal includes terms, and never the cause (ADR-0137,
 *    ADR-0143);
 * 5. `already_proposed` — the jobs awaiting an answer or already mutual (a
 *    pass allows another proposal), and the terms row while a record of the
 *    pair awaits its answer or selection on the chat's current terms has not
 *    ended (`terms: true` on the refusal);
 * 6. `cannot_propose` for the terms row (`terms: true` on the refusal). It
 *    compares no conditions and refuses only for the two causes of step 4
 *    that exclude every job, so a proposal that names a job gets the answer
 *    of step 4;
 * 7. the volume gates, in order the organization's relayed refusal → the
 *    job's relayed refusal (both the caller's answers to the edition's one
 *    question, carried through verbatim; how the organization's own reasons
 *    rank among themselves is folded inside its one answer, on the caller's
 *    side). Before mutual interest, a job the person chose meets a marked
 *    organization refusal and its own job refusal, in that order. Once
 *    mutual, the chosen job meets neither (ADR-0132). The
 *    organization's refusal reaches the terms row too, with no exemption
 *    (the gate is one).
 *
 * Then one `job_to_person` × `offered` row per job through the one interests
 * writer ({@link recordInterestCore}): a job the person already says
 * interested to completes mutual on the spot — outcome row, the pair's chat
 * (opened or re-topiced), the milestone auto-opens — exactly as before; then
 * the terms row through the agreement seam's `recordProposalTermsCore`
 * (`origin = 'proposal'`, no chat yet, the actor as recorder), in the same
 * transaction. AFTER commit the proposal's notifications publish row-first:
 * the jobs that completed mutual notify both sides per row
 * ({@link publishInterestNotifications}), and everything awaiting an answer —
 * jobs and terms — reaches the person as ONE `proposal_received`
 * ({@link publishProposalNotification}, keyed on the first waiting job row,
 * or on the terms record when terms wait alone, with the proposal's instant
 * when it reuses that record) — one decision item per company, one delivery
 * per proposal; then each mutual row's opening is
 * announced to the edition's after-commit hooks ({@link announcePairMilestone}).
 *
 * Two halves, so that a composite writer can ride the writes in ITS
 * transaction and still announce after ITS commit: {@link proposeJobsInTx}
 * writes, {@link proposeJobsAfterCommit} publishes and announces. This
 * function takes an {@link OuterDb} — a database handle and never an open
 * transaction — so the one production composer (`proposeFromMatchedCandidate`)
 * calls the halves itself, and no caller can make the tail ride inside its
 * own transaction or announce twice.
 */
export async function proposeJobs(
  db: OuterDb,
  context: DisclosureContext,
  input: ProposeJobsInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<ProposeJobsResult> {
  const written = await withTransaction(db, (tx) => proposeJobsInTx(tx, context, input, channels));
  return await proposeJobsAfterCommit(db, context, input, written, channels);
}

/** What {@link proposeJobsInTx} wrote, for {@link proposeJobsAfterCommit} to publish and announce. */
export interface ProposeJobsWritten {
  results: ProposeJobsResult["jobs"];
  /**
   * The jobs whose `mutual_interest` outcome row THIS proposal appended — the
   * openings the tail announces, one per row, the same `outcome !== null`
   * reading `recordInterest` announces on. A job already mutual is refused
   * before any row, so today this equals the `mutual` rows; it is carried
   * separately so the announcement is tied to the row, not to a refusal.
   */
  openings: string[];
  openedThread: Thread | undefined;
  terms: { agreementId: string; personId: string; recordedAt: Date; rearmed: boolean } | null;
  /**
   * The proposal's one instant. The rows and the delivery share it. The
   * delivery's key holds it only when the terms reuse an agreement row.
   */
  occurredAt: Date;
}

/**
 * The transactional half of {@link proposeJobs}: every gate and every row,
 * in the caller's open transaction. Publishes nothing and announces nothing —
 * the caller runs {@link proposeJobsAfterCommit} once its transaction has
 * resolved.
 */
export async function proposeJobsInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: ProposeJobsInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<ProposeJobsWritten> {
  const jobIds = [...new Set(input.jobIds)];
  const terms = input.terms === true;
  if (jobIds.length !== input.jobIds.length || (jobIds.length === 0 && !terms)) {
    throw new RangeError(
      "proposeJobs takes one or more DISTINCT job ids, or terms: true (with or without jobs)",
    );
  }
  const viewer = input.viewer ?? UNBOUND_STAFF_VIEWER;
  {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.personToken))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    // The terms row names its recorder by persons.id — the employer side of
    // the chat the answer opens — so a terms proposal needs the actor as a
    // person, and never the person themself (a chat cannot have one person
    // on both sides; the record would be unanswerable).
    let actorPersonId: string | null = null;
    if (terms) {
      const [actor] = await tx
        .select({ id: persons.id })
        .from(persons)
        .where(eq(persons.subjectToken, input.actorToken))
        .limit(1);
      if (actor === undefined || actor.id === person.id) refuse("person_not_found");
      actorPersonId = actor.id;
    }
    if (jobIds.length > 0) {
      const published = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(
          and(
            eq(jobs.organizationId, context.organizationId),
            inArray(jobs.id, jobIds),
            sql`${jobs.publishedAt} IS NOT NULL`,
            jobVisibilityCondition(viewer),
          ),
        );
      if (published.length !== jobIds.length) refuse("job_not_found");
    }

    // The whole batch serializes on the (person, company) lock before any
    // gate reads: two staff proposing the same job concurrently cannot both
    // pass `already_proposed`, and a concurrent answer cannot slip between the
    // gate and the write. The agreement seam takes the same lock, so a terms
    // proposal and a chat-born record serialize on one key.
    await lockInterestPair(tx, context.organizationId, input.personToken);
    // One instant for the whole proposal: the rows share it, and the mail
    // dispatchers re-count the proposal's rows by it at send time. Read once,
    // and only AFTER the pair lock (`lockInterestPair`'s rule): an instant
    // read while this writer queued would predate the rows written ahead of
    // it — a request it answers would stay open, and the candidate's own row
    // on the same job would refuse it as out of order.
    const occurredAt = input.occurredAt ?? new Date();
    const premise = await proposalPremiseJobIds(tx, context, viewer, input.personToken);
    if (premise.size === 0) refuse("pair_not_formed");
    // Read after the premise, so a person outside it is answered as before,
    // and ahead of the rules on the person, so the reason that speaks of the
    // organization's own job is never masked by the one that explains nothing.
    if (jobIds.length > 0) {
      const recruiting = await tx
        .select({ id: jobs.id })
        .from(jobs)
        .where(and(inArray(jobs.id, jobIds), jobRecruitingSql()));
      const open = new Set(recruiting.map((row) => row.id));
      const stopped = jobIds.filter((jobId) => !open.has(jobId));
      if (stopped.length > 0) refuse("not_accepting", stopped);
    }
    // The person's refusal of the organization has no answer of its own
    // (ADR-0137): the eligibility predicate already excludes every job of
    // the organization. The answer names the excluded jobs and leaves the
    // terms out, so it is the same for every cause (ADR-0143).
    const byJob = await pairRowsByJob(tx, context.organizationId, input.personToken);
    const cameThemselves = await personCameToOrganization(tx, context, person.id, byJob);
    const proposable = await proposableJobIds(tx, context, person.id, jobIds, cameThemselves);
    const excluded = jobIds.filter((jobId) => !proposable.has(jobId));
    if (excluded.length > 0) refuse("cannot_propose", excluded);

    const standingJobIds: string[] = [];
    const chosen = new Set<string>();
    for (const jobId of jobIds) {
      const pair = byJob.get(jobId);
      if (pair === undefined) continue;
      const state = resolveInterestState(pair.map(toInterestEvent));
      if (state.mutual || isProposalOpen(state)) standingJobIds.push(jobId);
      if (candidateSideInterested(state)) chosen.add(jobId);
    }
    // The terms row's standing question is the agreement seam's gate, read
    // here so the refusal names every standing row at once (jobs and terms).
    const termsStanding =
      terms &&
      (await standingTermsRefusal(tx, {
        organizationId: context.organizationId,
        personId: person.id,
      })) !== null;
    if (standingJobIds.length > 0 || termsStanding) {
      refuse("already_proposed", standingJobIds, termsStanding);
    }
    // No condition reaches the terms row, so its exclusion is read here: the
    // person's refusal of the organization, or a person outside matching who
    // did not come to the organization themselves (ADR-0165). It is read after
    // the standing question, so a standing record gets the same answer whether
    // or not the row is excluded (ADR-0143). Both causes exclude every job
    // too, so a proposal that names a job has been answered above, unless the
    // cause was committed between the two reads: then it excludes these jobs.
    const termsExcluded =
      terms &&
      ((await activeOrgRefusal(tx, person.id, context.organizationId)) !== undefined ||
        (!cameThemselves && !(await isInMatching(tx, person.id))));
    if (termsExcluded) refuse("cannot_propose", jobIds, jobIds.length === 0);

    // A candidate's choice bypasses an unmarked organization refusal.
    // Check the job separately in the same answer, before writing any part
    // of the batch. Neither stop interrupts an existing relationship.
    const answer = (await input.organizationRefusal?.(tx, chosen.size > 0)) ?? null;
    const summary = answer !== null && "jobRefusals" in answer;
    const organizationRefusal = summary ? answer.refusal : answer;
    const jobRefusals = summary ? answer.jobRefusals : undefined;
    const checkChosen =
      chosen.size > 0 &&
      (organizationRefusal?.appliesToChosenJobs === true || (jobRefusals?.size ?? 0) > 0) &&
      !(await isPersonMutualWithOrganization(tx, {
        organizationId: context.organizationId,
        personToken: input.personToken,
      }));
    for (const jobId of jobIds) {
      const isChosen = chosen.has(jobId);
      if (
        organizationRefusal !== null &&
        (!isChosen || (checkChosen && organizationRefusal.appliesToChosenJobs))
      ) {
        relay(organizationRefusal, [jobId], false);
      }
      if (isChosen) {
        const refusal = jobRefusals?.get(jobId.toLowerCase());
        if (checkChosen && refusal !== undefined) relay(refusal, [jobId], false);
        continue;
      }
      const refusal = input.jobRefusal === undefined ? null : await input.jobRefusal(jobId, tx);
      if (refusal !== null) relay(refusal, [jobId], false);
    }
    // The terms row is new volume with no exemption: no job the person could
    // have chosen first, and no per-job answer to read.
    if (terms && organizationRefusal !== null) relay(organizationRefusal, [], true);

    const results: ProposeJobsResult["jobs"] = [];
    const openings: string[] = [];
    let openedThread: Thread | undefined;
    for (const jobId of jobIds) {
      // A job the person already chose completes the pair and turns the chat
      // to it. From the second one on, the chat turns AGAIN in this
      // transaction, so the conversation instant moves on before this job's
      // rows: the rows of the job before keep the period they were written in.
      if (openings.length > 0 && chosen.has(jobId)) {
        await advanceConversationInstant(tx, context.organizationId, input.personToken);
      }
      const result = await recordInterestCore(
        tx,
        context,
        {
          actorToken: input.actorToken,
          direction: "job_to_person",
          kind: "offered",
          personToken: input.personToken,
          jobId,
          occurredAt,
          viewer,
        },
        channels,
      );
      results.push({
        jobId,
        interestId: result.interest.id,
        state: result.state.mutual ? "mutual" : "waiting",
      });
      if (result.outcome !== null) openings.push(jobId);
      openedThread ??= result.openedThread;
    }
    let termsRow: ProposeJobsWritten["terms"] = null;
    if (actorPersonId !== null) {
      try {
        const record = await recordProposalTermsCore(tx, {
          organizationId: context.organizationId,
          personId: person.id,
          actorPersonId,
          occurredAt,
        });
        termsRow = { ...record, personId: person.id };
      } catch (error) {
        // The gate above already read the same expression under the same
        // lock; the seam's own refusal is mapped the same way should it fire.
        if (
          error instanceof AgreementRefusedError &&
          (error.reason === "already_recorded" || error.reason === "already_agreed")
        ) {
          refuse("already_proposed", standingJobIds, true);
        }
        throw error;
      }
    }
    return { results, openings, openedThread, terms: termsRow, occurredAt };
  }
}

/**
 * The after-commit half of {@link proposeJobs}: the notifications, row-first
 * and best-effort, then one `mutual_opening` announcement per job that
 * completed mutual — the milestone the edition's after-commit hooks hear
 * (ADR-0132), on the caller's organization (the job's own: a proposal is the
 * organization's move on its own jobs). Runs only once the transaction that
 * wrote `written` has resolved.
 */
export async function proposeJobsAfterCommit(
  db: OuterDb,
  context: DisclosureContext,
  input: ProposeJobsInput,
  written: ProposeJobsWritten,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<ProposeJobsResult> {
  const notifications: PublishNotificationResult[] = [];
  let notificationsPublished = true;
  const mutualRows = written.results.filter((entry) => entry.state === "mutual");
  for (const job of mutualRows) {
    const published = await publishNotificationsBestEffort("proposeJobs", () =>
      publishInterestNotifications(db, context, job.interestId, channels),
    );
    notifications.push(...published.notifications);
    notificationsPublished &&= published.notificationsPublished;
  }
  // ONE delivery for everything awaiting an answer: keyed on the first
  // waiting job row (the terms ride along), or on the terms record when the
  // terms wait alone. A reused record keeps its id, so the instant of this
  // proposal tells its delivery apart from the earlier one.
  const waiting = written.results.find((entry) => entry.state === "waiting");
  // The key and the seat name the same record, so the delivery row never
  // carries the id of a record its seat's readers cannot see.
  const delivery: { key: string; seat: RequisitionSeat } | null =
    waiting !== undefined
      ? { key: waiting.interestId, seat: { kind: "job", jobId: waiting.jobId } }
      : written.terms !== null
        ? {
            key: written.terms.rearmed
              ? `${written.terms.agreementId}:${written.terms.recordedAt.toISOString()}`
              : written.terms.agreementId,
            seat: { kind: "agreement", agreementId: written.terms.agreementId },
          }
        : null;
  if (delivery !== null) {
    const published = await publishNotificationsBestEffort("proposeJobs", () =>
      withTransaction(db, async (tx) => [
        await publishProposalNotification(
          tx,
          context,
          { id: delivery.key, personToken: input.personToken, occurredAt: written.occurredAt },
          delivery.seat,
          channels,
        ),
      ]),
    );
    notifications.push(...published.notifications);
    notificationsPublished &&= published.notificationsPublished;
  }
  for (const jobId of written.openings) {
    await announceMutualOpening("proposeJobs", { organizationId: context.organizationId, jobId });
  }
  const { terms } = written;
  if (terms) {
    announceSelectionCommit(db, input.gpc, (occurrenceId) => ({
      event: "terms_proposed",
      occurrenceId,
      organizationId: context.organizationId,
      personId: terms.personId,
      agreementId: terms.agreementId,
      occurredAt: terms.recordedAt.toISOString(),
      rearmed: terms.rearmed,
    }));
  }
  return {
    jobs: written.results,
    terms: terms && { agreementId: terms.agreementId, state: "waiting" },
    ...(written.openedThread !== undefined && { openedThread: written.openedThread }),
    notificationsPublished,
    notifications,
  };
}

/** The employer-side current status of the terms row, as the picker's last row shows it. */
export interface ProposalTermsOption {
  /**
   * The newest of the pair's agreement records whose seat exists for the
   * reading staff member (ADR-0149: the readers of the record's chat, and
   * the seat's staff), whatever its origin: `waiting` while
   * a record awaits the person's answer (a terms proposal, or a record the
   * company made in the chat — either way no new terms proposal lands),
   * `mutual` from a proceed until selection on those terms ends,
   * `passed` after a decline. Null while nothing
   * stands for this reader — including an unanswered proposal-born row whose
   * recorder is gone, which is no standing question (a new proposal re-arms
   * it). A `mutual` state names its chat only to a reader of that chat.
   */
  current: ProposalCurrentState | null;
}

/**
 * The proposal picker's terms row: no conditions are compared, so there is
 * no `proposable` field and the checkbox is never withheld. Only
 * {@link proposeJobs} answers that the terms cannot be proposed, with
 * `cannot_propose` and `terms: true`; the row does not say so in advance
 * (ADR-0143). The row comes with the pair's standing state read from the
 * agreement records as this viewer holds them: the agreement seat's one rule
 * (`latestAgreementSeatByPerson` in `seat-staff.ts`) says which record is
 * theirs, and this module never restates it. `null` for a person outside the premise (no formed
 * pair and no standing proposal on a job the viewer may see) and for a missing person, exactly as
 * {@link loadProposalOptions} answers `[]`: the picker has no rows to offer
 * and the card says why.
 */
export async function loadProposalTermsOption(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: { personToken: string },
): Promise<ProposalTermsOption | null> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.personToken))
      .limit(1);
    if (person === undefined) return null;
    const premise = await proposalPremiseJobIds(tx, context, viewer, input.personToken);
    if (premise.size === 0) return null;
    const latest = (
      await latestAgreementSeatByPerson(tx, context.organizationId, [person.id], seatViewer(viewer))
    ).get(person.id);
    return { current: latest === undefined ? null : termsCurrentState(latest) };
  });
}

/**
 * The staff member an agreement seat is read for. A non-staff viewer, which
 * no staff face passes, reads as a caller bound to no person: on nobody's
 * seat staff.
 */
function seatViewer(viewer: JobPostingViewer): { personId: string | null } {
  return { personId: viewer.side === "staff" ? viewer.personId : null };
}

/**
 * The employer-side standing state of the agreement record a reader holds —
 * the one rule {@link loadProposalTermsOption} and the ledger
 * ({@link listProposalLedgerForPersons}) read: null for an unanswered
 * proposal-born row whose recorder is gone (no standing question), waiting
 * while unanswered, mutual from proceed until selection ends, passed after a decline.
 */
function termsCurrentState(latest: SeatedAgreementRecord): ProposalCurrentState | null {
  if (latest.selectionEnded) return null;
  if (latest.answer === null) {
    if (latest.origin === "proposal" && latest.recordedByPersonId === null) return null;
    return { state: "waiting", at: latest.recordedAt };
  }
  const at = latest.answeredAt ?? latest.recordedAt;
  return latest.answer === "proceed"
    ? { state: "mutual", at, threadId: latest.threadId }
    : { state: "passed", at };
}

/**
 * One proposal as the pair's chat reads it back: every row the company
 * wrote at ONE instant — {@link proposeJobs} stamps the jobs and the terms
 * row with the same `occurredAt`, which is the proposal's only identity (no
 * batch id exists). The chat's history renders one such bundle as one
 * sentence (product canon §3 6.: a later proposal is a one-line event).
 */
export interface PairProposal {
  /** The proposal's instant — every row of the proposal shares it. */
  occurredAt: Date;
  /** The staff member who proposed; null once that person is gone (the rows survive by token). */
  actor: { personId: string; name: string } | null;
  /** The jobs proposed at that instant, title ascending (a gone job's title is null and sorts last), then job id. */
  jobs: Array<{ jobId: string; interestId: string; title: string | null }>;
  /**
   * The terms row (terms independent of any job posting) proposed at that
   * instant, if any. The record is the pair's standing terms question: an
   * unanswered row whose recorder is gone is re-armed by the next terms
   * proposal (both its instants move with it), so that row then belongs to
   * the later bundle.
   */
  terms: { agreementId: string } | null;
  /**
   * true ⇔ at least one row of THIS proposal still awaits the person's
   * answer — read from the person's own faces' folds (the match card's
   * {@link openJobOffersInTx} for a job, the proposal seat's
   * {@link getCandidateProposalForPerson} for the terms), so "open" has one
   * definition: an offer on a job that went unpublished or stopped
   * recruiting is not open here exactly as the card drops it, and is open
   * again when the job is back.
   */
  open: boolean;
  /**
   * true ⇔ the row still waiting is (or includes) the terms row — the one
   * row answered on the company's proposal seat; a waiting job row is
   * answered on the person's match card instead.
   */
  termsOpen: boolean;
}

/** A staff reader's period test of one chat (`threadInstantReadableSql` over their cut of it). */
export type ChatInstantReadable = (at: SQLWrapper) => SQL;

/**
 * A reader's page of one chat, as far as its proposal rows go: where the
 * chat begins for them (a SQL instant — the thread's birth, or for a staff
 * reader whose first period is not theirs the opening of the first that is)
 * and, for a staff reader, their period test.
 */
export interface ChatPageReading {
  bornAt: SQL;
  instantReadable?: ChatInstantReadable;
}

/**
 * Which of the company's proposal rows are rows of a reader's page of a
 * chat — the row tests {@link listPairProposalsSince} lists by, whole, and
 * the ones every read that asks "is there a proposal on this reader's page"
 * composes (a staff reader's open-request mark does), so the page and what
 * is derived from it are one reading. `jobRow` requires `interests` in
 * scope, `termsRow` requires `agreements`.
 *
 * Both rows are rows written AFTER the chat began for the reader, on the
 * rows' own `created_at` — the database's clock — and by another proposal
 * than the one that began it: a proposal that opened the chat and turned it
 * again wrote its later rows after the opening, and all of it stays the
 * opening's fact. Only a job row opens a chat, so the opening proposal is
 * the job row written at that beginning, and the rows of one proposal share
 * its instant (`occurred_at`, a terms row's `recorded_at`). The candidate
 * viewer reads every such row the company wrote to them. A staff viewer
 * reads (ADR-0149):
 *
 * - a job row when no job that viewer cannot see sits at its ref (a row
 *   whose job is gone names no job and stays) AND it was written in a period
 *   of the chat they read, on the row's `created_at`;
 * - a terms row, which names no job, when it was written in a period they
 *   read, on the row's `created_at`.
 */
export function pairProposalRowTestsSql(
  viewer: JobPostingViewer,
  page: ChatPageReading,
): { jobRow: SQL | undefined; termsRow: SQL | undefined } {
  const { bornAt, instantReadable } = page;
  const opening = alias(interests, "opening_proposal");
  const ofAnotherProposal = (row: {
    organizationId: SQLWrapper;
    personToken: SQLWrapper;
    occurredAt: SQLWrapper;
  }) => sql`NOT EXISTS (
    SELECT 1 FROM ${interests} AS ${opening}
    WHERE ${opening.organizationId} = ${row.organizationId}
      AND ${opening.personToken} = ${row.personToken}
      AND ${opening.direction} = 'job_to_person'
      AND ${opening.kind} = 'offered'
      AND ${opening.occurredAt} = ${row.occurredAt}
      AND ${opening.createdAt} = ${bornAt}
  )`;
  return {
    jobRow: and(
      gt(interests.createdAt, bornAt),
      ofAnotherProposal({
        organizationId: interests.organizationId,
        personToken: interests.personToken,
        occurredAt: interests.occurredAt,
      }),
      instantReadable?.(interests.createdAt),
      viewer.side === "staff"
        ? jobRefVisibilitySql(viewer, {
            organizationId: sql`${interests.organizationId}`,
            jobId: sql`${interests.jobId}`,
          })
        : undefined,
    ),
    termsRow: and(
      gt(agreements.createdAt, bornAt),
      ofAnotherProposal({
        organizationId: agreements.organizationId,
        personToken: sql`(SELECT ${persons.subjectToken} FROM ${persons} WHERE ${persons.id} = ${agreements.personId})`,
        occurredAt: agreements.recordedAt,
      }),
      instantReadable?.(agreements.createdAt),
    ),
  };
}

/**
 * The organization's proposals to the person WRITTEN AFTER an instant, one
 * bundle per proposal instant, oldest first — the supply of the chat's
 * proposal rows on both realms. The instant is the chat's birth
 * (`threads.created_at`, read IN SQL at the column's own microsecond
 * precision — a Date round-trip truncates to milliseconds and would let a
 * same-instant row slip past the boundary) and the boundary is read on the
 * rows' own `created_at`: ONE clock, the database's. The proposal that
 * opened the chat (an offer completing mutual on the spot) stays the opening
 * row's fact whole, never a later event — `occurred_at` is the caller's
 * clock: it groups the bundle and tells one proposal from another, and is
 * never compared with the birth.
 * Sources are the records themselves — `interests` (`job_to_person` ×
 * `offered`) and the proposal-born `agreements` rows — grouped by their
 * shared `occurred_at`; nothing is written, and which surface proposed (the
 * candidate's page, the chat, the MCP tool) is not a fact the records hold.
 * `[]` for a missing person.
 *
 * The reader decides which job rows exist (ADR-0149): a staff viewer reads
 * the job rows of the jobs that viewer can see, composed into the job-row
 * query itself, so a bundle — its jobs, its proposer, its order, its `open`
 * — is built from what remains and a bundle left with nothing is no bundle.
 * The terms row names no job and is read by its period alone. A row whose
 * job is gone names no job either and stays. The candidate viewer reads
 * every row the company wrote to them. Which rows those are is
 * {@link pairProposalRowTestsSql}'s to say.
 */
export async function listPairProposalsSince(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: {
    personToken: string;
    threadId: string;
    /**
     * A staff reader's cut of the chat (ADR-0149): where the chat begins for
     * them (a SQL instant, in place of the thread's birth) and their period
     * test (`threadInstantReadableSql`), put to each row by
     * {@link pairProposalRowTestsSql}.
     */
    reading?: Required<ChatPageReading>;
  },
): Promise<PairProposal[]> {
  return await withTransaction(db, async (tx) => {
    // The chat's birth, compared in SQL (microseconds), never as a Date.
    const bornAt =
      input.reading?.bornAt ??
      sql`(SELECT ${threads.createdAt} FROM ${threads} WHERE ${threads.id} = ${input.threadId})`;
    const onPage = pairProposalRowTestsSql(viewer, {
      bornAt,
      instantReadable: input.reading?.instantReadable,
    });
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.personToken))
      .limit(1);
    if (person === undefined) return [];
    const offered = await tx
      .select({
        id: interests.id,
        jobId: interests.jobId,
        actorToken: interests.actorToken,
        occurredAt: interests.occurredAt,
      })
      .from(interests)
      .where(
        and(
          eq(interests.organizationId, context.organizationId),
          eq(interests.personToken, input.personToken),
          eq(interests.direction, "job_to_person"),
          eq(interests.kind, "offered"),
          onPage.jobRow,
        ),
      )
      .orderBy(asc(interests.occurredAt), asc(interests.jobId));
    const termsRows = await tx
      .select({
        id: agreements.id,
        recordedAt: agreements.recordedAt,
        recordedByPersonId: agreements.recordedByPersonId,
      })
      .from(agreements)
      .where(
        and(
          eq(agreements.organizationId, context.organizationId),
          eq(agreements.personId, person.id),
          eq(agreements.origin, "proposal"),
          onPage.termsRow,
        ),
      );
    if (offered.length === 0 && termsRows.length === 0) return [];

    interface Bundle {
      occurredAt: Date;
      actorToken: string | null;
      actorPersonId: string | null;
      jobs: Array<{ jobId: string; interestId: string }>;
      terms: { agreementId: string } | null;
    }
    const bundles = new Map<number, Bundle>();
    const bundleAt = (occurredAt: Date): Bundle => {
      const key = occurredAt.getTime();
      const bundle = bundles.get(key) ?? {
        occurredAt,
        actorToken: null,
        actorPersonId: null,
        jobs: [],
        terms: null,
      };
      bundles.set(key, bundle);
      return bundle;
    };
    for (const row of offered) {
      const bundle = bundleAt(row.occurredAt);
      bundle.actorToken ??= row.actorToken;
      bundle.jobs.push({ jobId: row.jobId, interestId: row.id });
    }
    for (const row of termsRows) {
      const bundle = bundleAt(row.recordedAt);
      bundle.actorPersonId ??= row.recordedByPersonId;
      bundle.terms ??= { agreementId: row.id };
    }

    const actorTokens = [...new Set(offered.map((row) => row.actorToken))];
    const actorIds = [
      ...new Set(
        termsRows.flatMap((row) =>
          row.recordedByPersonId === null ? [] : [row.recordedByPersonId],
        ),
      ),
    ];
    const actorRows =
      actorTokens.length === 0 && actorIds.length === 0
        ? []
        : await tx
            .select({ id: persons.id, subjectToken: persons.subjectToken, name: persons.name })
            .from(persons)
            .where(
              or(
                ...(actorTokens.length === 0 ? [] : [inArray(persons.subjectToken, actorTokens)]),
                ...(actorIds.length === 0 ? [] : [inArray(persons.id, actorIds)]),
              ),
            );
    const actorByToken = new Map(actorRows.map((row) => [row.subjectToken, row]));
    const actorById = new Map(actorRows.map((row) => [row.id, row]));
    const jobIds = [...new Set(offered.map((row) => row.jobId))];
    const titleByJob = new Map(
      jobIds.length === 0
        ? []
        : (
            await tx
              .select({ id: jobs.id, title: jobs.title })
              .from(jobs)
              .where(inArray(jobs.id, jobIds))
          ).map((row) => [row.id, row.title] as const),
    );
    // "Open" is the person's own faces' fold and nothing else: a job row is
    // open while its proposal stands on the person's match card
    // (`openJobOffersInTx`), the terms row while the proposal seat lists it
    // as unanswered.
    const seat = await getCandidateProposalForPerson(tx, {
      personId: person.id,
      organizationId: context.organizationId,
    });
    const openInterestIds = new Set(
      (await openJobOffersInTx(tx, person.id))
        .filter((offer) => offer.organizationId === context.organizationId)
        .map((offer) => offer.interestId),
    );
    const openTermsId =
      seat?.terms != null && seat.terms.answer === null ? seat.terms.agreementId : null;

    return [...bundles.values()]
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())
      .map((bundle) => {
        const actor =
          (bundle.actorToken === null ? undefined : actorByToken.get(bundle.actorToken)) ??
          (bundle.actorPersonId === null ? undefined : actorById.get(bundle.actorPersonId));
        return {
          occurredAt: bundle.occurredAt,
          actor: actor === undefined ? null : { personId: actor.id, name: actor.name },
          // The rows of a proposal carry no order of their own (its jobs can
          // share one `created_at`); the title order is the order the
          // sentence reads them in.
          jobs: bundle.jobs
            .map((job) => ({ ...job, title: titleByJob.get(job.jobId) ?? null }))
            .sort(
              (a, b) =>
                (a.title === null ? 1 : 0) - (b.title === null ? 1 : 0) ||
                (a.title ?? "").localeCompare(b.title ?? "") ||
                (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0),
            ),
          terms: bundle.terms,
          open:
            bundle.jobs.some((job) => openInterestIds.has(job.interestId)) ||
            (bundle.terms !== null && bundle.terms.agreementId === openTermsId),
          termsOpen: bundle.terms !== null && bundle.terms.agreementId === openTermsId,
        };
      });
  });
}

/** The answer to a company's proposal of terms independent of any job posting. */
export interface AnswerProposalTermsInput {
  /** The answering person, as an opaque subject_token (the actor of the answer). */
  personToken: string;
  /** The proposing organization (the decision item's ref). */
  organizationId: string;
  /** The proposal-born agreement record being answered (`agreements.id`). */
  agreementId: string;
  answer: "interested" | "pass";
  /**
   * Whether the proposing organization is taking new relationships now
   * (ADR-0133) — the caller's answer, resolved above this package like
   * `proposeJobs`'s own; the organization is the input's, so a boolean is
   * enough. True refuses `interested` with `job_not_accepting` before
   * anything is written (the proposal stays open, answerable once the
   * organization is taking relationships again); `pass` never reads it.
   */
  organizationMatchingPaused?: boolean;
  /**
   * The caller's instant for the pair's outcome row
   * (`match_outcomes.occurred_at`); left out, that row takes the answer's
   * own instant. The answer (`agreements.answered_at`) is always the pair's
   * conversation instant.
   */
  occurredAt?: Date;
}

/**
 * The terms row's answer: no interests row and no pair fold exist
 * for it, and `mutual` is the answer itself (interested = mutual interest
 * that holds no job).
 */
export interface AnswerProposalTermsResult {
  agreementId: string;
  mutual: boolean;
  /** The pair's chat after an interested answer (opened now with the agreed terms as its topic, or re-topiced); null on a pass. */
  threadId: string | null;
  notificationsPublished: boolean;
  notifications: PublishNotificationResult[];
}

/**
 * The candidate's answer to a company's proposal of terms independent of any
 * job posting (product canon §3 4.; the terms row): the agreement
 * seam's `answerProposalTermsCore` under the pair lock, then the company's
 * notification — `interested` writes `proceed` and opens the pair's chat
 * with the agreed terms as its topic from the start (or turns the standing
 * chat to them), notifying the company (`agreement_answered`) and nobody
 * else; `pass` writes `decline` and nothing else. Refuses `job_not_accepting`
 * for `interested` while the caller says the organization is not taking new
 * relationships (`organizationMatchingPaused`), then `refused_organization`
 * if the candidate excluded the company. A pass skips both checks.
 * Refuses `no_open_proposal` unless this company has an open proposal for
 * this person with the given id and a recorder who still exists.
 * No rationale rides an answer. A proposal on a job is not answered
 * here: it is the pair's match card ({@link recordInterest} /
 * {@link passMatchCard}).
 */
export async function answerProposal(
  db: OuterDb,
  input: AnswerProposalTermsInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<AnswerProposalTermsResult> {
  // One spelling from here on: the pair lock's key, the record's organization
  // and what the hooks hear are all the row's lower case, whatever the caller wrote.
  const organizationId = input.organizationId.toLowerCase();
  const context: DisclosureContext = { organizationId };
  const written = await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, input.personToken))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    await lockInterestPair(tx, organizationId, input.personToken);
    // Check the company before looking up the agreement so neither refusal
    // reveals whether the supplied id belongs to an open proposal.
    if (input.answer === "interested") {
      if (input.organizationMatchingPaused === true) refuse("job_not_accepting");
      if (await activeOrgRefusal(tx, person.id, organizationId)) refuse("refused_organization");
    }
    try {
      const result = await answerProposalTermsCore(tx, {
        agreementId: input.agreementId,
        personId: person.id,
        answer: input.answer,
        ...(input.occurredAt !== undefined && { occurredAt: input.occurredAt }),
      });
      // The decision item's ref is the organization: a record of another
      // organization is no open proposal of THIS one (the write rolls back).
      if (result.organizationId !== organizationId) refuse("no_open_proposal");
      // Interested is mutual interest that holds no job (product canon §3 4.),
      // and a mutual is the match milestone on every road to it (D-001,
      // ADR-0200 "or given as the answer to a proposal"): the ONE
      // auto-open seam runs here as it does in `recordInterestCore`'s mutual
      // arm, on the agreed-terms seat (ADR-0229 — no declared
      // materials, nothing to rejudge), so the identity grant the proposal
      // card promises (`decisions:match.interestConsequenceMutualOpens`) and
      // the person's milestone-policied contacts open under the same rules
      // as a mutual over a job — the record first, then the policy (D-040):
      // a name already open, or one the person closed by hand, stands.
      if (result.answer === "proceed") {
        await recordMaterialAutoOpens(
          tx,
          context,
          {
            personId: person.id,
            seat: { kind: "agreement", agreementId: input.agreementId },
            reachedMilestone: "match",
            trigger: "mutual_interest",
          },
          channels,
        );
      }
      return result;
    } catch (error) {
      // No existence oracle: the seam's `no_open_agreement` is this face's
      // `no_open_proposal`, one answer for answered, foreign and missing.
      if (error instanceof AgreementRefusedError && error.reason === "no_open_agreement") {
        refuse("no_open_proposal");
      }
      throw error;
    }
  });
  const mutual = written.answer === "proceed";
  // A pass notifies nobody (the company's own status reads it); the
  // interested answer reaches the company as `agreement_answered` — the
  // person's own move needs no notification of its own.
  const { notifications, notificationsPublished } = mutual
    ? await publishNotificationsBestEffort("answerProposal", () =>
        publishAgreementNotifications(db, context, input.agreementId, channels),
      )
    : { notifications: [], notificationsPublished: true };
  // The mutual opening is the milestone the edition's after-commit hooks hear
  // (ADR-0132), announced after the commit as the job road announces it; the
  // agreed terms name no job.
  if (mutual) {
    await announcePairMilestone("answerProposal", {
      organizationId,
      jobId: null,
      event: "mutual_opening",
    });
  }
  return {
    agreementId: input.agreementId,
    mutual,
    threadId: written.threadId,
    notificationsPublished,
    notifications,
  };
}

/**
 * A job's folded pairs — entries for persons whose candidate strong state is
 * `interested` or with any employer-side verbs. An entry renders identified
 * only under the organization's active full grant (ADR-0200); otherwise the
 * documented anonymous arm carries the pseudonymous, intent-stripped
 * projection. Intent appears only while that person's `openToWork` is true
 * (ADR-0084, bit-for-bit). A job outside the context's organization yields
 * an empty list (fail closed). With
 * {@link ListJobInterestsOptions.mutualUnmetOnly} the list narrows to the
 * room's "mutual, not yet met" band.
 */
export async function listJobInterests(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  jobId: string,
  options?: ListJobInterestsOptions,
): Promise<JobInterestEntry[]> {
  const mutualUnmetOnly = options?.mutualUnmetOnly === true;
  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, jobId),
          eq(jobs.organizationId, context.organizationId),
          // ADR-0149: an invisible assignee-only job answers the same
          // benign empty shape as a missing one.
          jobVisibilityCondition(viewer),
        ),
      )
      .limit(1);
    if (job === undefined) return [];

    const rows = await tx
      .select()
      .from(interests)
      .where(and(eq(interests.organizationId, context.organizationId), eq(interests.jobId, jobId)));
    const byPerson = new Map<string, Interest[]>();
    for (const row of rows) {
      byPerson.set(row.personToken, [...(byPerson.get(row.personToken) ?? []), row]);
    }

    // Fold first; then resolve persons and consent set-based with one
    // bulk query each instead of per-pair round-trips; `subject_token` is
    // globally unique, so the persons query needs no organization predicate.
    const folded: {
      personToken: string;
      state: ReturnType<typeof resolveInterestState>;
      since: Date | null;
      candidateInterested: boolean;
      note: string | null;
    }[] = [];
    for (const [personToken, pair] of byPerson) {
      const events = pair.map(toInterestEvent);
      const state = resolveInterestState(events);
      const candidateInterested = state.personToJob.strong?.kind === "interested";
      const hasEmployerVerbs =
        state.jobToPerson.strong !== undefined || state.jobToPerson.weak !== undefined;
      if (!candidateInterested && !hasEmployerVerbs) continue;
      folded.push({
        personToken,
        state,
        // Only under the flag: the default shape stays bit-for-bit historical
        // (the strict MCP output schema rejects unknown keys).
        since: mutualUnmetOnly ? mutualSince(events) : null,
        candidateInterested,
        note: winningInterestedNote(pair, state),
      });
    }

    let kept = mutualUnmetOnly ? folded.filter((entry) => entry.state.mutual) : folded;

    const tokens = kept.map((entry) => entry.personToken);
    const personRows =
      tokens.length === 0
        ? []
        : await tx
            .select({
              id: persons.id,
              subjectToken: persons.subjectToken,
              name: persons.name,
              resume: persons.resume,
            })
            .from(persons)
            .where(inArray(persons.subjectToken, tokens));
    const personByToken = new Map(personRows.map((row) => [row.subjectToken, row]));

    // Under the flag: the pair's conversation door — the latest job-subject
    // thread id per person, populated by the filter below for surviving rows.
    const bandThreadIdByPersonId = new Map<string, string>();
    if (mutualUnmetOnly) {
      // The band's predicates evaluated in bulk — no per-row round-trips: a
      // candidacy in ANY state hands the pair to the pipeline (ended
      // relations never re-surface, unless the person renewed their interest
      // after withdrawing), and a VOICED thread (≥1 message) hands
      // it to the conversation surfaces; a voiceless thread keeps its row —
      // the auto-opened conversation still waiting for a first voice
      // (ADR-0142). An erased person (no persons row) cannot be met.
      const personIds = kept
        .map((entry) => personByToken.get(entry.personToken)?.id)
        .filter((id): id is string => id !== undefined);
      const candidacyIds = new Set<string>();
      const threadRows: { personId: string; threadId: string; createdAt: Date }[] = [];
      const renewedAtByPersonId = new Map<string, Date>();
      if (personIds.length > 0) {
        for (const selection of await listWithdrawnSelections(tx, { personIds, jobIds: [jobId] })) {
          if (selection.renewedAt !== null) {
            renewedAtByPersonId.set(selection.personId, selection.renewedAt);
          }
        }
        for (const row of await tx
          .select({
            personId: threadParticipants.personId,
            threadId: threads.id,
            createdAt: threads.createdAt,
            closedAt: threads.closedAt,
          })
          .from(threads)
          .innerJoin(
            threadParticipants,
            and(
              eq(threadParticipants.threadId, threads.id),
              eq(threadParticipants.role, "candidate"),
              inArray(threadParticipants.personId, personIds),
            ),
          )
          .where(
            and(
              eq(threads.organizationId, context.organizationId),
              // The pair's chat that has (or had) this job as a topic: one
              // chat per pair, so the door for this job is the pair's chat.
              sql`EXISTS (
                SELECT 1 FROM ${threadTopics}
                WHERE ${threadTopics.threadId} = ${threads.id}
                  AND ${threadTopics.kind} = 'job'
                  AND ${threadTopics.ref} = ${jobId}
              )`,
            ),
          )) {
          // A renewed interest is talked about in the open chat. What was said
          // in a chat that closed before it is the ended selection's.
          if (row.closedAt !== null && renewedAtByPersonId.has(row.personId)) continue;
          threadRows.push(row);
        }
        for (const row of await tx
          .select({ personId: candidacies.personId })
          .from(candidacies)
          .innerJoin(
            requisitions,
            and(
              eq(requisitions.id, candidacies.requisitionId),
              eq(requisitions.organizationId, candidacies.organizationId),
            ),
          )
          .where(
            and(
              eq(candidacies.organizationId, context.organizationId),
              eq(requisitions.jobId, jobId),
              inArray(candidacies.personId, personIds),
            ),
          )) {
          if (!renewedAtByPersonId.has(row.personId)) candidacyIds.add(row.personId);
        }
      }
      // Voice probe across ALL the pair's threads (one bulk existence read):
      // any message anywhere in the pair's conversation means a voice exists.
      const voicedThreadIds = new Set<string>();
      if (threadRows.length > 0) {
        for (const row of await tx
          .selectDistinct({ threadId: messages.threadId })
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, context.organizationId),
              inArray(
                messages.threadId,
                threadRows.map((row) => row.threadId),
              ),
            ),
          )) {
          voicedThreadIds.add(row.threadId);
        }
      }
      const threadsByPersonId = new Map<string, { threadId: string; createdAt: Date }[]>();
      for (const row of threadRows) {
        threadsByPersonId.set(row.personId, [
          ...(threadsByPersonId.get(row.personId) ?? []),
          { threadId: row.threadId, createdAt: row.createdAt },
        ]);
      }
      kept = kept.filter((entry) => {
        const person = personByToken.get(entry.personToken);
        if (person === undefined || candidacyIds.has(person.id)) return false;
        const pairThreads = threadsByPersonId.get(person.id);
        if (pairThreads === undefined) return true; // threadless historical mutual
        if (pairThreads.some((thread) => voicedThreadIds.has(thread.threadId))) return false;
        // The door: the latest thread (the engagements threadProbe rule —
        // created_at DESC, id DESC).
        const [latest] = [...pairThreads].sort(
          (a, b) =>
            b.createdAt.getTime() - a.createdAt.getTime() ||
            (a.threadId < b.threadId ? 1 : a.threadId > b.threadId ? -1 : 0),
        );
        if (latest !== undefined) bandThreadIdByPersonId.set(person.id, latest.threadId);
        return true;
      });
      kept = kept.map((entry) => {
        const renewedAt = renewedAtByPersonId.get(personByToken.get(entry.personToken)?.id ?? "");
        return renewedAt === undefined ? entry : { ...entry, since: renewedAt };
      });
    }

    // The cross-organization viewer geometry (ADR-0117), batch-resolved
    // through the deny-list seam: same-employer blind (both intent axes) plus
    // the person's active exclusions. The scope reaches the row PROJECTION
    // only — row selection, counts and order above never read it.
    const keptPersonIds = [
      ...new Set(
        kept.flatMap((entry) => {
          const person = personByToken.get(entry.personToken);
          return person === undefined ? [] : [person.id];
        }),
      ),
    ];
    const intentScopes = await resolveIntentViewerScopes(tx, {
      personIds: keptPersonIds,
      viewerOrgId: context.organizationId,
    });
    // The consent fold (ADR-0200): the identified arm opens only under an
    // active full grant; every other pair renders the documented anonymous
    // arm — the pseudonymous, intent-stripped projection (ADR-0117).
    const identities = await resolveCandidateIdentities(
      tx,
      context,
      kept.map((entry) => entry.personToken),
    );
    // The pair's origin on THIS job, from the folds already in hand (one
    // grouped exposure read for the surviving rows) — present on every
    // shape, flag or not, because the panel's chip and the band's chip read
    // the same fact.
    const origins = await pairOriginsForJobInTx(
      tx,
      context,
      jobId,
      kept.map((entry) => entry.personToken),
      new Map(kept.map((entry) => [entry.personToken, entry.state])),
    );
    const entries: JobInterestEntry[] = [];
    for (const { personToken, state, since, candidateInterested, note } of kept) {
      const person = personByToken.get(personToken);
      const origin = origins.get(personToken);

      let personBlock: JobInterestEntry["person"] = null;
      let intent: DisclosedIntentFields | undefined;
      if (person !== undefined) {
        const resume = candidateProfileSchema.parse(person.resume);
        personBlock =
          identities.get(personToken)?.level === "full"
            ? { kind: "identified", personId: person.id, name: person.name }
            : {
                kind: "anonymous",
                profile: stripIntentFields(projectCandidateProfile(resume, "anonymous")),
              };
        intent = disclosedIntent(resume, intentViewerScopeOf(intentScopes, person.id));
      }

      entries.push({
        personToken,
        person: personBlock,
        candidateInterested,
        note,
        employer: {
          ...(state.jobToPerson.strong && { strong: state.jobToPerson.strong.kind }),
          ...(state.jobToPerson.weak && { weak: state.jobToPerson.weak.kind }),
        },
        mutual: state.mutual,
        ...(intent !== undefined && { intent }),
        ...(origin !== undefined && { origin }),
        ...(since !== null && { mutualAt: since }),
        // Only under the flag (same bit-for-bit rule as mutualAt): the band's
        // conversation door, null for a threadless historical mutual.
        ...(mutualUnmetOnly && {
          threadId: person !== undefined ? (bandThreadIdByPersonId.get(person.id) ?? null) : null,
        }),
      });
    }
    return entries.sort((a, b) => a.personToken.localeCompare(b.personToken));
  });
}
