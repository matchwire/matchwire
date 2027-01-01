import {
  addedNotificationKindSend,
  CANDIDATE_NOTIFICATION_FOLDED_KINDS,
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  isNotificationPreferenceKind,
  isStaffNotificationPreferenceKind,
  type NotificationKind,
  notificationPreferenceKindFor,
  type NotificationRecipientRealm,
  type NotificationSubjectKind,
  type StaffNotificationPreferenceKind,
  UUID_PATTERN,
} from "@matchwire/schema";

/**
 * Open the subject in the recipient's own realm. Resolve missing identifiers at send time
 * so a staff link cannot lead to the candidate screen (ADR-0147).
 */

/**
 * Debrief reminders share the interview completion preference. Cancellations share the
 * schedule update preference. Each still needs its own wording.
 */
export const CANDIDATE_NOTIFICATION_MAIL_KINDS = [
  ...CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  ...CANDIDATE_NOTIFICATION_FOLDED_KINDS,
] as const satisfies readonly NotificationKind[];
export type CandidateNotificationMailKind = (typeof CANDIDATE_NOTIFICATION_MAIL_KINDS)[number];

export function isCandidateNotificationMailKind(
  kind: NotificationKind,
): kind is CandidateNotificationMailKind {
  return (CANDIDATE_NOTIFICATION_MAIL_KINDS as readonly NotificationKind[]).includes(kind);
}

/**
 * The candidate landings are bare paths: `/` and `/decisions…` are the candidate's by path
 * (ADR-0240), whatever sessions the browser holds, and mail sent earlier with the old `?realm=` pin still
 * arrives through the web's 301. `packages/*` cannot import `apps/web`: these spell the same paths as
 * `apps/web/app/lib/candidate-home.ts` (and `seatUrlFor` in `packages/mcp/src/patrol-tools.ts`).
 */
const CANDIDATE_HOME_LANDING = "/";
const CANDIDATE_DECISIONS_LANDING = "/decisions";
/** The matched jobs tab shows each proposal on the pair's card (ADR-0235 §2). */
const CANDIDATE_MATCH_TAB_LANDING = "/decisions?tab=match";

/**
 * The candidate-realm per-kind static fallback — where a link lands when
 * direct resolution fails (unresolvable subject, unexpected subject kind,
 * malformed ref). Deliberately conservative: the decision queue for
 * decision-shaped kinds, the home board for kinds whose subject has no
 * decision seat.
 */
export const NOTIFICATION_LANDING_FALLBACKS: Record<CandidateNotificationMailKind, string> = {
  proposal_received: CANDIDATE_DECISIONS_LANDING,
  mutual_interest: CANDIDATE_HOME_LANDING,
  interview_schedule_updated: CANDIDATE_DECISIONS_LANDING,
  candidacy_stage_changed: CANDIDATE_DECISIONS_LANDING,
  message_received: CANDIDATE_DECISIONS_LANDING,
  interview_completed: CANDIDATE_DECISIONS_LANDING,
  interview_reminder: CANDIDATE_HOME_LANDING,
  interview_slot_response_nudge: CANDIDATE_DECISIONS_LANDING,
  interview_debrief_reminder: CANDIDATE_DECISIONS_LANDING,
  interview_cancelled: CANDIDATE_DECISIONS_LANDING,
  agreement_recorded: CANDIDATE_DECISIONS_LANDING,
  material_request_received: "/decisions?tab=material",
};

/**
 * The staff home — the staff-side twin of `CANDIDATE_HOME_LANDING`.
 * `packages/*` cannot import `apps/web`, so this is the jobs-side twin of
 * `apps/web/app/lib/staff-home.ts`.
 */
const STAFF_HOME_LANDING = "/org";

/**
 * The staff decisions list (D-126) — the jobs-side twin of
 * `STAFF_DECISIONS_HREF` in `apps/web/app/lib/staff-home.ts`. Staff mail and
 * push land here and under it; `/decisions…` is the candidate landing's path.
 */
const STAFF_DECISIONS_LANDING = "/org/decisions";

/**
 * The staff-realm fallback, keyed by the preference ROW (folded kinds land
 * per their carrying row): the staff decision queue and the per-kind list
 * faces — every value is a valid staff-shell path for all roles that can
 * receive the row.
 */
export const STAFF_NOTIFICATION_LANDING_FALLBACKS: Record<StaffNotificationPreferenceKind, string> =
  {
    mutual_interest: STAFF_HOME_LANDING,
    interview_schedule_updated: STAFF_DECISIONS_LANDING,
    interview_reminder: STAFF_HOME_LANDING,
    interview_completed: STAFF_DECISIONS_LANDING,
    candidacy_advance_pending: STAFF_DECISIONS_LANDING,
    evaluation_requested: "/evaluation-requests",
    message_received: "/messages",
    proposal_requested: "/messages",
    agreement_answered: "/messages",
  };

/**
 * The TOTAL fallback: the realm's per-kind entry when the kind belongs to
 * that realm's catalog, else the realm-safe root — a link is always a valid
 * path even on a structurally-unreachable branch.
 */
export function notificationLandingFallbackFor(
  kind: NotificationKind,
  realm: NotificationRecipientRealm,
): string {
  if (realm === "staff") {
    const added = addedNotificationKindSend(kind);
    if (added !== undefined) return added.path;
    const row = notificationPreferenceKindFor(kind);
    return isNotificationPreferenceKind(row) && isStaffNotificationPreferenceKind(row)
      ? STAFF_NOTIFICATION_LANDING_FALLBACKS[row]
      : STAFF_HOME_LANDING;
  }
  return isCandidateNotificationMailKind(kind)
    ? NOTIFICATION_LANDING_FALLBACKS[kind]
    : CANDIDATE_HOME_LANDING;
}

/** The bounded send-time lookups a direct landing may need. */
export interface NotificationLandingLookups {
  /** The candidacy's job id (= the engagement-room key); `null` when unresolvable. */
  candidacyJobId(candidacyId: string): Promise<string | null>;
  /**
   * The chat of the agreed terms the candidacy hangs off (ADR-0229) — the
   * employer's stance home on that seat (D-069); `null` on a job seat or
   * when unresolvable.
   */
  candidacyAgreementThreadId(candidacyId: string): Promise<string | null>;
  /**
   * persons.subject_token → persons.id — the staff candidate-detail key
   * (`/candidates/:personId`); `null` when unresolvable (erased/unknown).
   */
  personIdByToken(subjectToken: string): Promise<string | null>;
  /**
   * Whether the organization's proposal of terms independent of any job
   * posting stands open for the delivery's recipient — the proposal seat's
   * own predicate (`proposal_received` only).
   */
  hasOpenProposalTerms(organizationId: string): Promise<boolean>;
}

export interface NotificationLandingInput {
  kind: NotificationKind;
  /** The resolved recipient realm — selects the landing face. */
  realm: NotificationRecipientRealm;
  subjectKind: NotificationSubjectKind;
  subjectRef: string;
  /**
   * The digest's single target thread, when the send-time re-tally saw
   * exactly one (`message_received` only): the digest then lands on the
   * thread room instead of the queue.
   */
  digestThreadRef?: string | null;
}

/**
 * Resolve one delivery's landing path. Pure over its inputs plus the
 * injected lookups; total — every branch returns a valid app path on the
 * recipient realm's own shell.
 */
export async function resolveNotificationLanding(
  input: NotificationLandingInput,
  lookups: NotificationLandingLookups,
): Promise<string> {
  return input.realm === "staff"
    ? await resolveStaffLanding(input, lookups)
    : await resolveCandidateLanding(input, lookups);
}

async function resolveCandidateLanding(
  input: NotificationLandingInput,
  lookups: NotificationLandingLookups,
): Promise<string> {
  const kind = input.kind;
  // Structurally unreachable (the realm resolver only answers candidate for
  // candidate-catalog kinds) — fail to a valid path rather than throw.
  if (!isCandidateNotificationMailKind(kind)) return CANDIDATE_HOME_LANDING;
  const fallback = NOTIFICATION_LANDING_FALLBACKS[kind];
  const ref = UUID_PATTERN.test(input.subjectRef) ? input.subjectRef : null;
  switch (kind) {
    // The delivery row cannot name the pair's thread — the home board is
    // where the newly opened conversation surfaces.
    case "mutual_interest":
    // A job or agreement can have several requests. Neither identifies one request.
    case "material_request_received":
      return fallback;
    // The proposal's seat is one item per company, and it holds only terms
    // independent of any job posting: the subject IS the seat key while such
    // terms stand open for the recipient. A proposal of jobs alone stands as
    // the person's match cards, so the link opens that tab — never a seat
    // that would read as not found.
    case "proposal_received":
      if (input.subjectKind !== "organization" || ref === null) return fallback;
      return (await lookups.hasOpenProposalTerms(ref))
        ? `/decisions/proposal/${ref}`
        : CANDIDATE_MATCH_TAB_LANDING;
    // The agreement's seat is one item per record: the subject IS the seat key.
    case "agreement_recorded":
      return input.subjectKind === "agreement" && ref !== null
        ? `/decisions/agreement/${ref}`
        : fallback;
    case "message_received": {
      const thread = input.digestThreadRef ?? null;
      return thread !== null && UUID_PATTERN.test(thread) ? `/conversations/${thread}` : fallback;
    }
    // The completion ping doubles as the continue-decision arrival, and the
    // debrief re-ask re-pins the same seat: both land on the decision card
    // itself.
    case "interview_completed":
    case "interview_debrief_reminder":
      return input.subjectKind === "candidacy" && ref !== null
        ? `/decisions/continue/${ref}`
        : fallback;
    // The nudge re-pins a decision seat whose unit is the candidacy.
    case "interview_slot_response_nudge":
      return input.subjectKind === "candidacy" && ref !== null
        ? `/decisions/slot/${ref}`
        : fallback;
    // The engagement room is the schedule's / stage's home: candidacy
    // subjects resolve their job's room key. A cancelled interview lands
    // where its card stood — the room says what happened and that the next
    // slots come from the company.
    case "interview_schedule_updated":
    case "interview_cancelled":
    case "candidacy_stage_changed":
    case "interview_reminder": {
      if (input.subjectKind === "candidacy" && ref !== null) {
        const jobId = await lookups.candidacyJobId(ref);
        if (jobId !== null && UUID_PATTERN.test(jobId)) return `/engagements/${jobId}`;
      }
      return fallback;
    }
  }
}

/**
 * The staff landing switch, keyed by the preference ROW (a folded slot kind
 * lands where its carrying schedule row does). Direct seats follow the
 * `/org/decisions/:kind/:ref` decision-detail contract (ref = candidacy id for
 * schedule/advance) and the staff list faces; unverifiable seats stay on
 * their fallback (spec R3 / OQ4).
 */
async function resolveStaffLanding(
  input: NotificationLandingInput,
  lookups: NotificationLandingLookups,
): Promise<string> {
  const row = notificationPreferenceKindFor(input.kind);
  // A kind a loaded module added has no row here: it names the one page it
  // opens, which the fallback answers. No other kind outside the rows gets
  // this far, and the fallback is a valid path for it as well.
  if (!isNotificationPreferenceKind(row) || !isStaffNotificationPreferenceKind(row)) {
    return notificationLandingFallbackFor(input.kind, "staff");
  }
  const fallback = STAFF_NOTIFICATION_LANDING_FALLBACKS[row];
  const ref = UUID_PATTERN.test(input.subjectRef) ? input.subjectRef : null;
  switch (row) {
    // The delivery row cannot name the pair's thread (the candidate-side
    // reasoning holds unchanged): the home board it is.
    case "mutual_interest":
      return fallback;
    // The reminder's home is the job room (owners and interviewers alike can
    // open it): the candidacy subject resolves the key.
    case "interview_reminder": {
      if (input.subjectKind === "candidacy" && ref !== null) {
        const jobId = await lookups.candidacyJobId(ref);
        if (jobId !== null && UUID_PATTERN.test(jobId)) return `/jobs/${jobId}`;
      }
      return fallback;
    }
    // Staff handle agreed terms in the chat. Only jobs have decision cards.
    case "interview_schedule_updated":
    case "interview_completed":
    case "candidacy_advance_pending": {
      if (input.subjectKind !== "candidacy" || ref === null) return fallback;
      const threadId = await lookups.candidacyAgreementThreadId(ref);
      if (threadId !== null && UUID_PATTERN.test(threadId)) return `/messages/${threadId}`;
      const decision = row === "interview_schedule_updated" ? "schedule" : "advance";
      return `${STAFF_DECISIONS_LANDING}/${decision}/${ref}`;
    }
    // The request id rides outside the subject (the job) — v1 lands on the
    // list face.
    case "evaluation_requested":
      return fallback;
    case "message_received": {
      const thread = input.digestThreadRef ?? null;
      return thread !== null && UUID_PATTERN.test(thread) ? `/messages/${thread}` : fallback;
    }
    // The answer's subject is the pair's chat — the one subject that names
    // the thread room directly (the `message_received` posture).
    // The proposal request is the same move on the same subject: the company
    // answers it (or not) inside the pair's chat.
    case "agreement_answered":
    case "proposal_requested":
      return input.subjectKind === "thread" && ref !== null ? `/messages/${ref}` : fallback;
  }
}
