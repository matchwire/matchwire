import {
  buildReadAvailabilityNoteInput,
  isNonTransientLlmFailure,
  type LlmFailureReason,
  readAvailabilityNoteOutcome,
} from "@matchwire/agent";
import {
  CANDIDATE_VIEWER,
  CandidacyNotActiveError,
  type CandidacyDetail,
  type CandidacyRefusalReason,
  CandidacyRefusedError,
  cancelInterviewSlotForPerson,
  getCandidacyForPerson,
  getDb,
  getPersonToken,
  InterviewNotDoneError,
  InterviewSlotCancelledError,
  InterviewSlotConfirmedError,
  InterviewSlotNotConfirmedError,
  InterviewSlotNotFoundError,
  InterviewStartedError,
  InvalidCandidacyTransitionError,
  listCandidaciesForPerson,
  type LlmSpendSeam,
  llmSpendSeam,
  recordCandidateInterviewVerdict,
  registerAvailabilityFromNote,
  respondToInterviewSlot,
  transitionCandidacy,
} from "@matchwire/db";
import { telemetrySettings } from "@matchwire/observability";
import type {
  CandidacyState,
  InterviewSlotCandidateVerdict,
  InterviewSlotResponse,
} from "@matchwire/schema";
import * as Sentry from "@sentry/react-router";
import { getCandidateTimeZone } from "./availability.server";
import { isActiveCandidacyState } from "./components/candidacy-labels";

/**
 * Server-side candidacy data access (ADR-0077): React Router loaders/actions
 * call the `@matchwire/db` candidacy choke points directly — the same seams
 * reused by MCP tools. The web tier permits withdraw only for the SESSION
 * person's own candidacy (`personId` always comes from the session, never
 * the form); no web door opens a candidacy — that is the employer's first
 * interview-slot proposal (product canon §3, §8). No reindex pairing:
 * candidacy writes are state events, not content (ADR-0089).
 */

/** Why a candidacy action was refused — web-tier vocabulary over the typed errors. */
export type ApplicationRefusalReason =
  | CandidacyRefusalReason
  /** The withdraw hit a non-edge (already terminal). */
  | "invalid_transition";

export type WithdrawActionResult = { ok: true } | { refused: ApplicationRefusalReason };

/**
 * Withdraw the session person's OWN candidacy: ownership is checked through the same not-found
 * read the detail page uses, and the actor token recorded on the transition is the person's own
 * `subject_token`.
 */
export async function withdrawApplication(input: {
  personId: string;
  candidacyId: string;
}): Promise<WithdrawActionResult> {
  const db = getDb();
  const own = await getCandidacyForPerson(db, input);
  if (own === null) {
    return { refused: "candidacy_not_found" };
  }
  const actorToken = await getPersonToken(db, input.personId);
  if (actorToken === null) {
    return { refused: "candidacy_not_found" };
  }
  try {
    await transitionCandidacy(db, CANDIDATE_VIEWER, {
      candidacyId: input.candidacyId,
      to: "withdrawn",
      actorToken,
    });
    return { ok: true };
  } catch (error) {
    if (error instanceof InvalidCandidacyTransitionError) {
      return { refused: "invalid_transition" };
    }
    if (error instanceof CandidacyRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
}

export type SlotResponseRefusalReason =
  /** Nonexistent and someone else's slots are indistinguishable. */
  | "slot_not_found"
  /** The slot was cancelled — it no longer takes a response. */
  | "slot_cancelled"
  /** The slot is a confirmed interview — it takes no response; the person's verb there is the cancel (D-139). */
  | "slot_confirmed"
  /** The candidacy reached a terminal state. */
  | "candidacy_not_active";

export type SlotResponseResult = { ok: true } | { refused: SlotResponseRefusalReason };

/** Injectable seams of {@link respondToSlotForPerson} — tests inject the ledger. */
export interface RespondToSlotDeps {
  /** The spend ledger's seam; defaults to the ledger over `getDb()`. */
  spend?: LlmSpendSeam;
}

/**
 * The reading failure, reported once where both the reason and Sentry are
 * reachable (the compile lane's posture): a non-transient band is a shipped
 * defect and alerts; the transient band stays in the gen-ai trace.
 */
const reportReadFailure = (reason: LlmFailureReason): void => {
  if (isNonTransientLlmFailure(reason)) {
    Sentry.captureMessage("availability_note_read_unavailable", {
      level: "error",
      contexts: { read_availability_note: { reason } },
    });
  }
  console.warn("availability_note_read_unavailable", { reason });
};

/**
 * Record the session person's acceptance or decline on one of their own slots. `personId` always comes from the
 * session, never the form; the seam's person scope makes someone else's slot ONE indistinguishable not-found.
 * Mutable — pressing again overwrites (latest wins). Words beside a decline (`availabilityNote`) are written
 * with the response and then, in the same request, read ONCE into registered availability
 * (`registerAvailabilityFromNote`) — one attempt on the daily LLM spend ledger (ADR-0199) per
 * note, none when there are no words. `timeZone` is the screen's effective zone (the add-slots posture).
 */
export async function respondToSlotForPerson(
  input: {
    personId: string;
    slotId: string;
    response: InterviewSlotResponse;
    availabilityNote?: string;
    timeZone?: string;
  },
  deps: RespondToSlotDeps = {},
): Promise<SlotResponseResult> {
  try {
    const slot = await respondToInterviewSlot(getDb(), input);
    if (slot.candidateAvailabilityNote !== null) {
      await registerSlotNoteForPerson(input, deps);
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof InterviewSlotNotFoundError) {
      return { refused: "slot_not_found" };
    }
    if (error instanceof InterviewSlotCancelledError) {
      return { refused: "slot_cancelled" };
    }
    if (error instanceof InterviewSlotConfirmedError) {
      return { refused: "slot_confirmed" };
    }
    if (error instanceof CandidacyNotActiveError) {
      return { refused: "candidacy_not_active" };
    }
    throw error;
  }
}

/**
 * The words on a slot → the person's registered availability, ONCE per slot
 * in the same request: the one conversion block the decline and the
 * person's cancel of a confirmed interview share — one attempt on the daily
 * LLM spend ledger (ADR-0199) per note, the effective zone (the screen's, else
 * the saved one, else UTC), and a reading failure reported once.
 */
async function registerSlotNoteForPerson(
  input: { personId: string; slotId: string; timeZone?: string },
  deps: RespondToSlotDeps,
): Promise<void> {
  const spend = deps.spend ?? llmSpendSeam(getDb());
  const timeZone = input.timeZone ?? (await getCandidateTimeZone(input.personId)) ?? "UTC";
  const now = new Date();
  await registerAvailabilityFromNote(
    getDb(),
    { personId: input.personId, slotId: input.slotId, timeZone, now },
    {
      read: async (text) => {
        const outcome = await spend("availability_note", () =>
          readAvailabilityNoteOutcome(buildReadAvailabilityNoteInput(text, now, timeZone), {
            telemetry: telemetrySettings("read-availability-note"),
          }),
        );
        if (outcome.kind === "read") return outcome.value;
        reportReadFailure(outcome.reason);
        return null;
      },
    },
  );
}

/** Web-tier refusal vocabulary for the person's cancel of a confirmed interview (D-139). */
export type InterviewCancelRefusalReason =
  /** Nonexistent and someone else's slots are indistinguishable. */
  | "slot_not_found"
  /** Nothing leaves cancelled. */
  | "slot_cancelled"
  /** The slot is still proposed — the person's verb there is the declined response. */
  | "slot_not_confirmed"
  /** The candidacy reached a terminal state. */
  | "candidacy_not_active"
  /** Once an interview starts, neither party may change or cancel it. */
  | "interview_started";

export type InterviewCancelResult = { ok: true } | { refused: InterviewCancelRefusalReason };

/**
 * The session person's cancel of their OWN confirmed interview before it
 * starts (D-139): `cancelInterviewSlotForPerson` is the ONE writer
 * (who and when stamped, the company notified, the still-open contact asks
 * withdrawn), and the optional words — the time bands that suit them, never a
 * reason — are written with the cancel and then read ONCE into registered
 * availability in the same request, the decline's twin. `personId` always
 * comes from the session, never the form; every refusal is a stable code and
 * writes nothing.
 */
export async function cancelInterviewForPerson(
  input: { personId: string; slotId: string; availabilityNote?: string; timeZone?: string },
  deps: RespondToSlotDeps = {},
): Promise<InterviewCancelResult> {
  try {
    const slot = await cancelInterviewSlotForPerson(getDb(), {
      personId: input.personId,
      slotId: input.slotId,
      ...(input.availabilityNote !== undefined && { availabilityNote: input.availabilityNote }),
    });
    if (slot.candidateAvailabilityNote !== null) {
      await registerSlotNoteForPerson(input, deps);
    }
    return { ok: true };
  } catch (error) {
    if (error instanceof InterviewSlotNotFoundError) return { refused: "slot_not_found" };
    if (error instanceof InterviewSlotCancelledError) return { refused: "slot_cancelled" };
    if (error instanceof InterviewSlotNotConfirmedError) return { refused: "slot_not_confirmed" };
    if (error instanceof CandidacyNotActiveError) return { refused: "candidacy_not_active" };
    if (error instanceof InterviewStartedError) return { refused: "interview_started" };
    throw error;
  }
}

/** Web-tier refusal vocabulary for the post-interview intent. */
export type CandidateVerdictRefusalReason =
  /** Nonexistent and someone else's slots are indistinguishable. */
  | "slot_not_found"
  /** The interview has not happened (future, proposed, or cancelled slot). */
  | "interview_not_done"
  /** The candidacy reached a terminal state — the pair is closed. */
  | "candidacy_not_active";

export type CandidateVerdictResult = { ok: true } | { refused: CandidateVerdictRefusalReason };

/**
 * Record the session person's post-interview intent (continue or withdraw) on
 * their own completed slot. `personId` always comes from the
 * session, never the form. The seam composes the withdrawn transition
 * atomically on `withdraw`; there is no undo (continue's opposite is
 * terminal).
 */
export async function recordCandidateVerdictForPerson(input: {
  gpc?: boolean;
  personId: string;
  slotId: string;
  verdict: InterviewSlotCandidateVerdict;
}): Promise<CandidateVerdictResult> {
  try {
    await recordCandidateInterviewVerdict(getDb(), input);
    return { ok: true };
  } catch (error) {
    if (error instanceof InterviewSlotNotFoundError) {
      return { refused: "slot_not_found" };
    }
    if (error instanceof InterviewNotDoneError) {
      return { refused: "interview_not_done" };
    }
    if (error instanceof CandidacyNotActiveError) {
      return { refused: "candidacy_not_active" };
    }
    throw error;
  }
}

/** One own application + its timeline; `null` = one indistinguishable not-found. */
export async function loadApplicationDetail(input: {
  personId: string;
  candidacyId: string;
}): Promise<CandidacyDetail | null> {
  return await getCandidacyForPerson(getDb(), input);
}

/** The viewer's current candidacy for one job on `/search/:jobId`. */
export interface OwnJobCandidacy {
  candidacyId: string;
  state: CandidacyState;
  /** True ⇔ a live candidacy — the page shows Applied instead of Apply. */
  active: boolean;
}

/**
 * The session person's most recent candidacy for `jobId`, if any. The list is `state_changed_at` desc, so the
 * first match is the current one — a terminal here means the job page offers apply afresh.
 */
export async function loadOwnCandidacyForJob(input: {
  personId: string;
  jobId: string;
}): Promise<OwnJobCandidacy | null> {
  const entries = await listCandidaciesForPerson(getDb(), CANDIDATE_VIEWER, input.personId);
  const entry = entries.find((candidate) => candidate.jobId === input.jobId);
  if (entry === undefined) return null;
  return {
    candidacyId: entry.candidacyId,
    state: entry.state,
    active: isActiveCandidacyState(entry.state),
  };
}
