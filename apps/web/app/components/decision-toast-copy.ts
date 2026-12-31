import type { DecisionUndoRequest } from "./decision-undo";

/**
 * The one home of what a decision's completion toast may say about history
 * (docs/decisions/0138 rule 7): the note "this stays in your history" rides
 * only an answer that puts a line on the decider's own history tab, and the
 * report after an undo says what happened to the thing undone. Each boolean
 * below is a reading of the history reads — `listDecidedRecordsPage` for the
 * person, `listEmployerDecidedRecordsPage` for staff — not a preference: an
 * answer joins `true` when a history arm starts emitting its row.
 * Dependency-free on purpose (the cards and the resident sender both import
 * it; it imports only the undo channel's types).
 */

/** Every answer a person sends through the candidate decide path. */
export type CandidateToastAnswer =
  | "slotChoose"
  | "slotDeclineAll"
  | "matchInterested"
  | "matchPass"
  | "termsInterested"
  | "termsPass"
  | "agreementProceed"
  | "agreementDecline"
  | "continueAccept"
  | "continueWithdraw"
  | "materialShare"
  | "materialDecline";

export const CANDIDATE_ANSWER_ENTERS_LOG = {
  // The slot-response arm reads every responded slot, accepted or declined.
  slotChoose: true,
  slotDeclineAll: true,
  // The interest arm reads `interested` / `withdrawn`; a pass writes no
  // interest row the arm reads, with or without a proposal on the card.
  matchInterested: true,
  matchPass: false,
  // The agreement arm reads `proceed` only — for a proposal's terms and for
  // a recorded agreement alike.
  termsInterested: true,
  termsPass: false,
  agreementProceed: true,
  agreementDecline: false,
  // History reads the candidate's `withdrawn` transition. Continuing after an
  // interview writes no transition.
  continueAccept: false,
  continueWithdraw: true,
  // No history arm reads a material answer (documents, name, contact).
  materialShare: false,
  materialDecline: false,
} as const satisfies Record<CandidateToastAnswer, boolean>;

/** Every answer a staff member sends through the employer decide path. */
export type EmployerToastAnswer =
  | "advance"
  | "decline"
  | "hire"
  | "verdictPassed"
  | "scheduleConfirm"
  | "scheduleRepropose"
  | "matchedPass"
  | "reply";

export const EMPLOYER_ANSWER_ENTERS_LOG = {
  // The transition arm: every candidacy state change, a decline recorded as
  // an interview's result included (it composes the declined transition).
  advance: true,
  decline: true,
  hire: true,
  // An interview's pass leaves the candidacy state untouched — no transition.
  verdictPassed: false,
  // The confirmed-slot arm (while the confirmation stands) and the
  // re-proposal arm.
  scheduleConfirm: true,
  scheduleRepropose: true,
  // A pass on a matched candidate and a sent reply are no decided record.
  matchedPass: false,
  reply: false,
} as const satisfies Record<EmployerToastAnswer, boolean>;

/**
 * Which report follows a delivered undo, chosen from the request itself — the
 * askers are many (a card's toast, the pipeline room's toast, a history
 * row's hand) and a per-asker copy would fall back to a false sentence the
 * day one asker forgets it.
 *
 * - `staffScheduleCancelled`: undoing a confirmed slot cancels the slot. The
 *   schedule card does not return; the confirmed line stays in history and
 *   the cancellation is its own line beside it (D-139).
 * - `staffInterviewCancelled`: the history row's confirmed cancellation —
 *   the title alone, terminal (D-139).
 * - `candidateInterviewCancelled`: the person's own cancel of a confirmed
 *   interview (the room's rail, the history row) — the title alone,
 *   terminal (D-139).
 * - `staffReturned`: the judgment is back on the staff member's turn.
 * - `candidateTitleOnly`: undoing a pass on a match card returns the card
 *   and adds nothing to history.
 * - `candidateRecorded`: the undo is itself a new line in history.
 */
export type DecisionUndoneCopy =
  | "staffScheduleCancelled"
  | "staffInterviewCancelled"
  | "staffReturned"
  | "candidateInterviewCancelled"
  | "candidateTitleOnly"
  | "candidateRecorded";

export function decisionUndoneCopy(request: DecisionUndoRequest): DecisionUndoneCopy {
  const { realm, fields } = request;
  // The confirmed cancellation of an interview (D-139), on either side: a
  // terminal hand, so the report is the fact alone — no "we let the other
  // side know" note and no undo of it.
  if (request.report === "terminal") {
    return realm === "candidate" ? "candidateInterviewCancelled" : "staffInterviewCancelled";
  }
  if (realm === "staff") {
    return fields.kind === "schedule" && fields.scheduleOp === "cancel"
      ? "staffScheduleCancelled"
      : "staffReturned";
  }
  return fields.kind === "match" && fields.undone === "passed"
    ? "candidateTitleOnly"
    : "candidateRecorded";
}
