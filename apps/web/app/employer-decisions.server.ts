import {
  aspectsForEvaluationRequest,
  countRoomPeopleByJob,
  latestDecisionRecordForCandidacy,
  getCandidateProfilesByIds,
  getDb,
  getEmployerDecisionDetail,
  getEvaluationRequest,
  getJobPostingsByIds,
  interviewEvaluationsForSlot,
  intentViewerScopeOf,
  isInterviewStarted,
  listEmployerDecidedRecordsPage,
  listEmployerDecisionsPage,
  listEmployerDecisionsTop,
  listEmployerMatchedDecisions,
  MATCHED_CANDIDATES_SURFACES,
  passMatchedCandidate,
  resolveIntentViewerScopes,
  resolveMatchedDecisionDoor,
  type TransitionCandidacyDeclineInput,
  undoPassMatchedCandidate,
} from "@matchwire/db";
import type {
  AssessmentReading,
  CandidacyState,
  CandidatePostingAssessment,
  CandidateProfile,
  DocDecisionInput,
  EmployerDecision,
  EmployerDecidedRecord,
  EmployerDecisionKind,
  EmployerDecisionsPage,
  EmployerDecisionsTop,
  EmployerMatchedDecision,
  EvaluationAspectAnswer,
  EvaluationAspectStage,
  EvaluationGrade,
  EvaluationRequestStatus,
  InterviewDecisionInput,
  InterviewSlotEmployerVerdict,
  JobEvalAspect,
} from "@matchwire/schema";
import {
  assessCandidateAgainstPosting,
  assessmentReading,
  disclosedIntent,
} from "@matchwire/schema";
import { loadJobConditionRowViews } from "./job-conditions.server";
import { loadJobFitViewState } from "./job-fit.server";
import { loadJobPosting } from "./jobs.server";
import type { JobConditionRowView } from "./lib/job-condition-rows";
import type { JobFitViewState } from "./lib/job-fit-view";
import {
  cancelSlot,
  confirmSlot,
  type PipelineRefusalReason,
  recordVerdictForEmployer,
  registerHireForEmployer,
  reproposeSlots,
  transitionCandidacyForEmployer,
} from "./pipeline.server";
import { type MessageActionRefusalReason, replyToThread } from "./messages.server";
import type { StaffSession } from "./staff-session.server";

/**
 * Server-side employer decision access (ADR-0077): the staff twin of
 * `decisions.server.ts`. The `/org/decisions` staff face, the employer home, and
 * the decide detail consume this module. The web tier adds NO second gate
 * and NO second writer — every deciding verb below is an EXISTING choke-point
 * consumer (`transitionCandidacyForEmployer` /
 * `confirmSlot` / `cancelSlot`); identity is the staff session, resolved
 * server-side, never a form value.
 */

const context = (session: StaffSession) => ({ organizationId: session.organizationId });

/** The session person's decision queue, newest first — one kind's tab when `kind` names it. */
export async function listStaffDecisionsPage(
  session: StaffSession,
  input: { offset?: number; limit?: number; kind?: EmployerDecisionKind } = {},
): Promise<EmployerDecisionsPage> {
  return await listEmployerDecisionsPage(getDb(), context(session), {
    personId: session.personId,
    ...input,
  });
}

/**
 * The per-kind top read: the home's sections (`perKind` 3, with
 * the matched section's exposure recorded) and the tabs' counts (`perKind`
 * 1, no exposure — a count-only read). `matchingPaused` is the shell's one
 * pause read (ADR-0133): while it holds, the matched bucket is neither read
 * nor exposed and the faces fold it behind the paused sentence.
 */
export async function listStaffDecisionsTop(
  session: StaffSession,
  input: { perKind: number; exposure: boolean; matchingPaused: boolean },
): Promise<EmployerDecisionsTop> {
  return await listEmployerDecisionsTop(getDb(), context(session), {
    personId: session.personId,
    perKind: input.perKind,
    matchingPaused: input.matchingPaused,
    ...(input.exposure && { surface: MATCHED_CANDIDATES_SURFACES.decisions }),
  });
}

/** The matched tab's page window: the seam's order, offset-paged, the shown slice's exposure recorded. */
export async function listStaffMatchedDecisions(
  session: StaffSession,
  input: { offset: number; limit: number },
): Promise<{ entries: EmployerMatchedDecision[]; totalCount: number }> {
  return await listEmployerMatchedDecisions(getDb(), context(session), {
    personId: session.personId,
    offset: input.offset,
    limit: input.limit,
    surface: MATCHED_CANDIDATES_SURFACES.decisions,
  });
}

/** The pair behind a matched decision's ref — `/org/decisions/matched/<ref>`'s door to the candidate detail page. */
export async function resolveStaffMatchedDoor(
  session: StaffSession,
  ref: string,
): Promise<{ personId: string; jobId: string } | null> {
  return await resolveMatchedDecisionDoor(getDb(), context(session), {
    ref,
    viewerPersonId: session.personId,
  });
}

/** The board's candidate count per job (D-132) — the number of rows the job room's band lists for this viewer, the company's own standing proposals included. */
export async function countStaffRoomPeopleByJob(
  session: StaffSession,
  jobIds: readonly string[],
): Promise<Map<string, number>> {
  return await countRoomPeopleByJob(getDb(), context(session), {
    jobIds,
    viewerPersonId: session.personId,
  });
}

/**
 * One decided record as the staff faces read it: the schema's facts plus
 * `started` — the shared INTERVIEW_STARTED predicate (`isInterviewStarted`) judged at serve
 * time over the schedule record's slot start, so
 * the log's undo hand keys on the ONE predicate the cancel choke refuses by.
 * Only a `confirmed` schedule record can be started; every other row is
 * `false`.
 */
export type StaffDecidedRecord = EmployerDecidedRecord & { started: boolean };

export interface StaffDecidedRecordsPage {
  entries: StaffDecidedRecord[];
  total: number;
}

/** The organization's shared decision log, newest first. */
export async function listStaffDecidedRecords(
  session: StaffSession,
  input: { offset?: number; limit?: number } = {},
): Promise<StaffDecidedRecordsPage> {
  const page = await listEmployerDecidedRecordsPage(getDb(), context(session), {
    viewerPersonId: session.personId,
    ...input,
  });
  return {
    ...page,
    entries: page.entries.map((entry) => ({
      ...entry,
      started:
        entry.recordType === "schedule" &&
        entry.outcome === "confirmed" &&
        entry.interviewStartsAt !== null &&
        isInterviewStarted({ status: "confirmed", startsAt: entry.interviewStartsAt }),
    })),
  };
}

/**
 * One decision's server-folded verdict material:
 * either the judgment material — the four axis verdicts plus the one-word
 * summary (band B), the stored criteria fit (band A and the reasons
 * the card shows on expansion), and the display-only
 * profile projection — or the honest ABSENCE with its reason
 * (a pair the loader skips gets a one-line explanation, never a
 * silent hole). Verdict words, stored judgment sentences, and display rows
 * ONLY — never raw `desired*` values, never the raw profile.
 */
export type AdvanceVerdictAbsence = "intent_undisclosed" | "job_gone";

/** One work-history display row — position, organization and dates and nothing else. */
export interface AdvanceVerdictWorkRow {
  position: string;
  organization: string;
  /** ISO partial-precision dates as stored (`YYYY[-MM[-DD]]`); end null = current. */
  startDate: string | null;
  endDate: string | null;
}

/**
 * Send only the headline, work rows and skill names needed by this card. Never pass the
 * full profile or private preferences to the client.
 */
export interface AdvanceVerdictProfile {
  /** The one-line headline (`basics.label`), or null when unset. */
  label: string | null;
  work: AdvanceVerdictWorkRow[];
  skills: string[];
}

export type AdvanceVerdict =
  | {
      absent?: undefined;
      assessment: CandidatePostingAssessment;
      reading: AssessmentReading;
      /**
       * Band A and its reasons: the stored criteria view state
       * — ready carries the criteria-grained judgments the same
       * `CriteriaList` renders in the room; pending / no_brief are the
       * honest one-line faces. The band A line's three display values derive
       * from the ready arm (`fitLineOf`), unchanged.
       */
      fit: JobFitViewState;
      profile: AdvanceVerdictProfile;
    }
  | { absent: AdvanceVerdictAbsence };

function advanceVerdictProfileOf(profile: CandidateProfile): AdvanceVerdictProfile {
  return {
    label: profile.basics.label ?? null,
    work: (profile.work ?? []).map((entry) => ({
      position: entry.position,
      organization: entry.name,
      startDate: entry.startDate ?? null,
      endDate: entry.endDate ?? null,
    })),
    skills: (profile.skills ?? []).map((skill) => skill.name),
  };
}

/**
 * Batch only the advance decisions shown on this page. Skip conversion reminders because
 * they record an outcome. Use the candidate room's comparison and cross-organization
 * intent checks. Treat a refusal, undisclosed intent and an unavailable posting alike by
 * omitting the comparison. Return only verdicts and display fields, never a raw profile.
 * This operational read records neither disclosures nor ranked impressions.
 */
export async function loadStaffAdvanceVerdicts(
  session: StaffSession,
  decisions: readonly EmployerDecision[],
): Promise<Record<string, AdvanceVerdict>> {
  const advanceSeats = decisions.flatMap((decision) =>
    decision.kind === "advance" &&
    decision.state !== "offered" &&
    decision.state !== "accepted" &&
    decision.subject.personId !== null &&
    decision.jobId !== null
      ? [{ ref: decision.ref, personId: decision.subject.personId, jobId: decision.jobId }]
      : [],
  );
  if (advanceSeats.length === 0) return {};
  const db = getDb();
  const seats = advanceSeats;
  // The same whole-document batch read the candidate room's comparison table computes
  // from (`room.profile`), so the two screens cannot disagree.
  const [profiles, postings] = await Promise.all([
    getCandidateProfilesByIds(db, [...new Set(seats.map((s) => s.personId))]),
    getJobPostingsByIds(db, context(session), { side: "staff", personId: session.personId }, [
      ...new Set(seats.map((s) => s.jobId)),
    ]),
  ]);
  const profileById = new Map(profiles.map((row) => [row.personId, row.profile]));
  // The cross-organization viewer geometry (ADR-0117), batch-resolved for the
  // page's seats through the deny-list seam: same-employer blind (both
  // intent axes) plus the person's active exclusions. The scope reaches the
  // per-seat verdict PROJECTION only — seat selection and order never read
  // it, and a denied seat wears the same `intent_undisclosed` absence as an
  // openToWork-off one.
  const intentScopes = await resolveIntentViewerScopes(db, {
    personIds: seats.map((seat) => seat.personId),
    viewerOrgId: session.organizationId,
  });
  const postingById = new Map(
    postings.filter((row) => row.publishedAt !== null).map((row) => [row.jobId, row.posting]),
  );
  const verdicts: Record<string, AdvanceVerdict> = {};
  const fitSeats: { ref: string; personId: string; jobId: string }[] = [];
  for (const seat of seats) {
    const profile = profileById.get(seat.personId);
    if (profile === undefined) continue;
    const posting = postingById.get(seat.jobId);
    if (posting === undefined) {
      // A vanished/unpublished posting is said out loud, not
      // silently blank.
      verdicts[seat.ref] = { absent: "job_gone" };
      continue;
    }
    if (disclosedIntent(profile, intentViewerScopeOf(intentScopes, seat.personId)) === undefined) {
      // The absence wears the room's matchClosed wording — the
      // general rule, never a claim about this person's intent state.
      verdicts[seat.ref] = { absent: "intent_undisclosed" };
      continue;
    }
    const assessment = assessCandidateAgainstPosting(profile, posting);
    verdicts[seat.ref] = {
      assessment,
      reading: assessmentReading(assessment),
      fit: { kind: "pending" },
      profile: advanceVerdictProfileOf(profile),
    };
    fitSeats.push(seat);
  }
  // Band A with its reasons rides in parallel — one page of decisions must
  // not become a sequential per-seat read chain.
  const fitStates = await Promise.all(
    fitSeats.map((seat) =>
      loadJobFitViewState(context(session), { jobId: seat.jobId, personId: seat.personId }),
    ),
  );
  fitSeats.forEach((seat, index) => {
    const verdict = verdicts[seat.ref];
    const fitState = fitStates[index];
    if (verdict !== undefined && verdict.absent === undefined && fitState !== undefined) {
      verdict.fit = fitState;
    }
  });
  return verdicts;
}

/**
 * The decision detail's registered-condition rows: ONE seat's
 * profile, read whole the way the verdict fold reads it, projected by the
 * job-conditions server read. Detail-only — the list surfaces keep
 * `loadStaffAdvanceVerdicts`'s shape untouched. `null` = no profile (the
 * person is gone) or the job is invisible to this viewer.
 */
export async function loadDecisionJobConditionRows(
  session: StaffSession,
  seat: { personId: string; jobId: string },
): Promise<JobConditionRowView[] | null> {
  const [row] = await getCandidateProfilesByIds(getDb(), [seat.personId]);
  if (row === undefined) return null;
  return await loadJobConditionRowViews(
    context(session),
    session.personId,
    seat.jobId,
    row.profile,
  );
}

/**
 * The decision detail's registered-condition seat: the same
 * (person × job) pair as the criteria face, gated by a NON-absent verdict —
 * the mirror of the room's openToWork gate (an `intent_undisclosed` or
 * `job_gone` seat computes no preference-derived bit at all). `null` = read
 * nothing.
 */
export function decisionConditionSeat(
  decision: EmployerDecision,
  verdict: AdvanceVerdict | null,
): { personId: string; jobId: string } | null {
  if (verdict === null || verdict.absent !== undefined) return null;
  return resolveDecisionFitPair(decision);
}

/**
 * Resolve one decision's (person × job) pair for the criteria inspection
 * face: advance rows carry both ids. `null` = this decision has
 * no judged pair.
 */
export function resolveDecisionFitPair(
  decision: EmployerDecision,
): { personId: string; jobId: string } | null {
  if (decision.kind === "advance") {
    return decision.subject.personId !== null && decision.jobId !== null
      ? { personId: decision.subject.personId, jobId: decision.jobId }
      : null;
  }
  return null;
}

/**
 * ONE open decision by `(kind, ref)` for the decide page —
 * addressee-free (the banner needs the entry even when it is not the
 * viewer's turn) but visibility-scoped (ADR-0149): an assignee-only job's
 * decision reads `null` for a non-assignee, like a nonexistent ref.
 */
export async function getStaffDecisionDetail(
  session: StaffSession,
  input: { kind: EmployerDecisionKind; ref: string },
): Promise<EmployerDecision | null> {
  return await getEmployerDecisionDetail(getDb(), context(session), {
    viewerPersonId: session.personId,
    ...input,
  });
}

/** The settled evaluate seat's fold material — the request's derived outcome. */
export interface StaffEvaluationRequestSummary {
  status: EvaluationRequestStatus;
  itemCount: number;
  evaluatedCount: number;
}

/**
 * One visible evaluation request's outcome summary, or `null`. The decide
 * page uses it to tell a DECIDED evaluate entry (the settled fold) apart
 * from a nonexistent/foreign one (404) — same visibility rule as the
 * evaluation detail loader, no new oracle.
 */
export async function loadStaffEvaluationRequestSummary(
  session: StaffSession,
  requestId: string,
): Promise<StaffEvaluationRequestSummary | null> {
  const request = await getEvaluationRequest(getDb(), context(session), {
    requestId,
    viewerPersonId: session.personId,
  });
  if (request === undefined) return null;
  return {
    status: request.status,
    itemCount: request.items.length,
    evaluatedCount: request.items.filter((item) => item.evaluated).length,
  };
}

/**
 * Why a staff decision was refused — the deciding verbs' web-tier
 * vocabulary, passed through as stable codes.
 */
export type EmployerDecisionRefusalReason =
  | PipelineRefusalReason
  | MessageActionRefusalReason
  /** The proposal can no longer be made if either side already acted on the card. */
  | "no_open_card";

/** One staff decision's dispatch input — the kind picks the deciding verb. */
export type EmployerDecisionInput =
  | {
      kind: "advance";
      candidacyId: string;
      to: CandidacyState;
      /** The reasoned decline (ADR-0137), boundary-resolved; read only on `to = "declined"`. */
      decline?: TransitionCandidacyDeclineInput;
      /** The doc-stage recording, boundary-parsed; validated and written atomically inside the choke. */
      docDecision?: DocDecisionInput;
    }
  /** The verdict leg: advance or decline recorded on the completed slot. */
  | {
      kind: "advance";
      verdictOp: "record";
      slotId: string;
      verdict: InterviewSlotEmployerVerdict;
      /** The reasoned decline, passed through the composed declined transition. */
      decline?: TransitionCandidacyDeclineInput;
      /** The interview-stage recording — the deciding note, written atomically inside the choke. */
      interviewDecision?: InterviewDecisionInput;
    }
  /** The conversion leg: conversion recorded with its start date (the one path to `converted`). */
  | { kind: "advance"; hireOp: "register"; candidacyId: string; startDate: string }
  | { kind: "schedule"; scheduleOp: "confirm" | "cancel"; slotId: string }
  /** Repropose slots: the candidacy-scoped, recorded reproposal. */
  | { kind: "schedule"; scheduleOp: "repropose"; candidacyId: string }
  /** The no-schedule shape's decline action: the reasoned terminal decline, composed by the transition seam. */
  | {
      kind: "schedule";
      scheduleOp: "decline";
      candidacyId: string;
      decline?: TransitionCandidacyDeclineInput;
    }
  /** The inline reply: the boundary-validated body, posted as the session person. */
  | { kind: "reply"; threadId: string; body: string }
  /** The matched candidate's decline action and its few-seconds undo: `ref` is the card's row. */
  | { kind: "matched"; op: "pass" | "undo-pass"; ref: string };

export type EmployerDecisionResult =
  | { ok: true }
  | {
      refused: EmployerDecisionRefusalReason;
      /** `required_unanswered` only: the unanswered required aspects' form indices. */
      missingIndices?: readonly number[];
    };

/**
 * The applied leg's doc-lane aspect definitions — the judgment
 * card's form shape and the `/org/decisions` boundary's parse driver. `[]` when
 * the job defines none. Org-scoped with no staff-visibility predicate: the
 * viewer holds the decision, and the decision IS the invitation (the
 * ADR-0149 posture `aspectsForEvaluationRequest` reads under).
 */
export async function loadDocDecisionAspects(
  session: StaffSession,
  jobId: string,
): Promise<JobEvalAspect[]> {
  return await aspectsForEvaluationRequest(getDb(), context(session), jobId, "doc");
}

/**
 * What a decision surface shows of one recorded decision — the latest ledger
 * row's wire view. The settled face reads the latest of ANY stage and
 * kickers by `stage`; the interview rail's document review note reads
 * `stage: "doc"`.
 */
export interface DecisionRecordView {
  stage: EvaluationAspectStage;
  aspectAnswers: EvaluationAspectAnswer[];
  decidingNote: string | null;
  handoffNote: string | null;
  decidedAt: string;
}

/** The record read; `null` = nothing was recorded, and the table never renders. */
export async function loadDecisionRecordView(
  session: StaffSession,
  candidacyId: string,
  stage?: EvaluationAspectStage,
): Promise<DecisionRecordView | null> {
  const row = await latestDecisionRecordForCandidacy(getDb(), context(session), candidacyId, stage);
  if (row === null) return null;
  return {
    stage: row.stage,
    aspectAnswers: row.aspectAnswers,
    decidingNote: row.decidingNote,
    handoffNote: row.handoffNote,
    decidedAt: row.createdAt.toISOString(),
  };
}

/** One attendee's evaluation request on the decision's interview, as the rail reads it. */
export interface InterviewEvaluationRowView {
  requestId: string;
  evaluatorPersonId: string;
  evaluatorName: string;
  /** The viewer's own request shows as “you” and links to the evaluation until submitted. */
  self: boolean;
  /** ISO instant the request was filed, used to show days elapsed while collecting replies. */
  requestedAt: string;
  /** ISO instant of the agent's last reminder — the fact line's reminder clause; null until the first. */
  lastRemindedAt: string | null;
  submitted: boolean;
  grade: EvaluationGrade | null;
  aspectAnswers: EvaluationAspectAnswer[];
  note: string | null;
}

/** The post-interview leg's server-folded material: the board + the rail's document review note. */
export interface InterviewAdvanceView {
  /** The interview lane's CURRENT definition labels in form order — the rail's primary question order. */
  aspectLabels: string[];
  /** Every attendee's evaluation request for this slot, sorted by name — submitted and not. */
  entries: InterviewEvaluationRowView[];
  /** The doc-stage record; null = the section never renders. */
  docRecord: DecisionRecordView | null;
}

/**
 * Load the post-interview leg's read-and-compare material: the slot
 * axis board (`interviewEvaluationsForSlot` — this decision's interview
 * only, never the person's other interviews), the interview lane's current
 * definition order, and the latest doc-stage record. All reads are the
 * viewer's own visibility (the db chokes compose it).
 */
export async function loadInterviewAdvanceView(
  session: StaffSession,
  input: { slotId: string; jobId: string | null; candidacyId: string },
): Promise<InterviewAdvanceView> {
  const db = getDb();
  const [entries, aspects, docRecord] = await Promise.all([
    interviewEvaluationsForSlot(db, context(session), {
      slotId: input.slotId,
      personId: session.personId,
    }),
    input.jobId === null
      ? Promise.resolve([])
      : aspectsForEvaluationRequest(db, context(session), input.jobId, "interview"),
    loadDecisionRecordView(session, input.candidacyId, "doc"),
  ]);
  return {
    aspectLabels: aspects.map((aspect) => aspect.label),
    entries: entries.map((entry) => ({
      requestId: entry.requestId,
      evaluatorPersonId: entry.evaluatorPersonId,
      evaluatorName: entry.evaluatorName,
      self: entry.evaluatorPersonId === session.personId,
      requestedAt: entry.requestedAt.toISOString(),
      lastRemindedAt: entry.lastRemindedAt?.toISOString() ?? null,
      submitted: entry.evaluatedAt !== null,
      grade: entry.grade,
      aspectAnswers: entry.aspectAnswers,
      note: entry.note,
    })),
    docRecord,
  };
}

/**
 * THE kind → decision-verb dispatch: the ONE place the queue's decidable kinds map onto their EXISTING
 * deciding verbs — `advance` → `transitionCandidacyForEmployer` (the employer verb set is
 * enforced there), `schedule` → `confirmSlot` / `cancelSlot` (cancel is the ONE honest undo; the decision
 * resurfaces when other accepted slots remain) / `reproposeSlots` (a recorded reproposal: every proposed slot is
 * cancelled with the session person as actor; it has no undo because the compensating verb is another proposal)
 * / the no-schedule shape's `decline` → the same `transitionCandidacyForEmployer(to: "declined")` as advance,
 * `reply` → `replyToThread` (the SAME seam the thread page posts through — the company's voice, the job's
 * staff and the admins who can see it, is proved there).
 * `evaluate` has no deciding verb here — its card is a navigation door.
 */
export async function decideEmployerDecision(
  session: StaffSession,
  input: EmployerDecisionInput,
): Promise<EmployerDecisionResult> {
  const ctx = context(session);
  switch (input.kind) {
    case "advance":
      if ("verdictOp" in input) {
        // Advance or decline on the completed interview — the ONE verdict verb
        // (declined composes the terminal transition inside the seam;
        // the reason record rides the same transaction).
        return await recordVerdictForEmployer(ctx, {
          personId: session.personId,
          slotId: input.slotId,
          verdict: input.verdict,
          ...(input.decline !== undefined && { decline: input.decline }),
          ...(input.interviewDecision !== undefined && { decision: input.interviewDecision }),
        });
      }
      if ("hireOp" in input) {
        // Record a conversion — the SAME sole web path to `converted` the
        // pipeline room uses; the generic transition verb keeps refusing it.
        return await registerHireForEmployer(ctx, {
          personId: session.personId,
          candidacyId: input.candidacyId,
          startDate: input.startDate,
        });
      }
      return await transitionCandidacyForEmployer(ctx, {
        personId: session.personId,
        candidacyId: input.candidacyId,
        to: input.to,
        ...(input.decline !== undefined && { decline: input.decline }),
        ...(input.docDecision !== undefined && { docDecision: input.docDecision }),
      });
    case "schedule":
      if (input.scheduleOp === "repropose") {
        return await reproposeSlots(ctx, {
          candidacyId: input.candidacyId,
          actorPersonId: session.personId,
        });
      }
      if (input.scheduleOp === "decline") {
        // Decline on the no-schedule shape: the SAME terminal transition the
        // advance card's decline composes, reason record included.
        return await transitionCandidacyForEmployer(ctx, {
          personId: session.personId,
          candidacyId: input.candidacyId,
          to: "declined",
          ...(input.decline !== undefined && { decline: input.decline }),
        });
      }
      return input.scheduleOp === "confirm"
        ? await confirmSlot(ctx, { slotId: input.slotId, actorPersonId: session.personId })
        : await cancelSlot(ctx, { slotId: input.slotId, actorPersonId: session.personId });
    case "reply":
      return await replyToThread(ctx, {
        personId: session.personId,
        threadId: input.threadId,
        body: input.body,
      });
    case "matched": {
      // Decline (R5): the ref (a card row or an interest row) resolves to
      // its pair, and the pass lands as the reason-less `match_passed`
      // decline on the job seat; the undo releases that row (ADR-0138).
      // A pair that no longer stands refuses without writing.
      const door = await resolveMatchedDecisionDoor(getDb(), ctx, {
        ref: input.ref,
        viewerPersonId: session.personId,
      });
      if (door === null) return { refused: "no_open_card" };
      if (input.op === "pass") {
        const passed = await passMatchedCandidate(getDb(), ctx, {
          jobId: door.jobId,
          personId: door.personId,
          decidedBy: session.personId,
        });
        return passed === null ? { refused: "no_open_card" } : { ok: true };
      }
      // The pass reads the job as the deciding person inside its choke, and
      // the undo releases as that person; this read answers before the undo
      // looks for the pair's row (ADR-0149).
      if ((await loadJobPosting(ctx, session.personId, door.jobId)) === null) {
        return { refused: "no_open_card" };
      }
      const released = await undoPassMatchedCandidate(getDb(), ctx, {
        jobId: door.jobId,
        personId: door.personId,
        releasedBy: session.personId,
      });
      return released ? { ok: true } : { refused: "no_open_card" };
    }
  }
}
