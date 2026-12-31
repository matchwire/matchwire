import {
  EvaluationRefusedError,
  type EvaluationRefusalReason,
  evaluationStatesFor,
  getCandidateEvaluation,
  getDb,
  listItemEvaluationsForPerson,
  listJobPostingSelectors,
  listOrgMembers,
  saveCandidateEvaluation,
} from "@matchwire/db";
import type {
  CandidateEvaluation,
  DisclosureContext,
  EvaluationGrade,
  EvaluationRequestItemEvaluation,
  EvaluationRequestOrigin,
} from "@matchwire/schema";
import { presignPersonAvatarUrls } from "./avatar.server";

/**
 * Server-side candidate-evaluation data access (ADR-0077): the evaluation
 * panel and pool quick actions call the choke points
 * directly — this module adds no write path and no candidate-facing surface.
 * Evaluation is invisible working state: no read or write here logs an
 * impression or publishes anything (the seam guarantees it).
 */

/** The per-card badge projection — the grade only (no comment on cards). */
export interface EvaluationBadge {
  grade: EvaluationGrade | null;
}

/** Loader-serializable badge lookup: person id → badge (absent = never evaluated). */
export async function loadEvaluationBadges(
  context: DisclosureContext,
  personIds: string[],
): Promise<Record<string, EvaluationBadge>> {
  const states = await evaluationStatesFor(getDb(), context, personIds);
  return Object.fromEntries(
    [...states].map(([personId, state]) => [personId, { grade: state.grade }]),
  );
}

/**
 * The full evaluation for the detail-page panel, or `null` when never
 * evaluated. A `person_not_found` refusal also returns `null` — the route
 * 404s on the profile load and the surfaced gate first, so the distinction is
 * moot here.
 */
export async function loadEvaluation(
  context: DisclosureContext,
  viewer: { personId: string },
  personId: string,
): Promise<CandidateEvaluation | null> {
  try {
    return (await getCandidateEvaluation(getDb(), context, viewer, personId)) ?? null;
  } catch (error) {
    if (error instanceof EvaluationRefusedError) return null;
    throw error;
  }
}

/**
 * One row of the room's request-path rollup, serialized for loader data. Exactly one of
 * `jobId` / `agreementId` names the request's seat
 * — a job's, or the agreed terms (ADR-0229).
 */
export interface ItemEvaluationEntry {
  requestId: string;
  /** The job the request was against; null on the agreed terms. */
  jobId: string | null;
  /** The agreed terms the interview referred to; null on a job seat. */
  agreementId: string | null;
  /**
   * Resolved through the VIEWER's selector read — null on the agreed terms,
   * and on a job seat only if the job vanished between the two reads.
   */
  jobTitle: string | null;
  /** `persons.name` of the evaluator; null once they left the organization. */
  evaluatorName: string | null;
  /** Presigned display-raster URL for the PersonChip; null = initials. */
  evaluatorAvatarUrl: string | null;
  origin: EvaluationRequestOrigin;
  /** ISO instant of the item's first save — the list order (newest first). */
  evaluatedAt: string;
  evaluation: EvaluationRequestItemEvaluation;
}

/**
 * Evaluations saved through requests and shown in the room: the choke read
 * `listItemEvaluationsForPerson` (room gate ∧ the request's seat existing
 * for the viewer, evaluated + live only, ≤ 50) plus the display facts joined here — evaluator
 * names from the members list, job titles from the viewer's own selector
 * read (the same ADR-0149 viewer as the rows, so a visible job-seat row's job
 * always resolves; a row on the agreed terms has no job to resolve), avatars
 * presigned per evaluator. Read-only: no impression, no write path. Zero rows
 * skip the three joins entirely.
 */
export async function loadItemEvaluations(
  context: DisclosureContext,
  personId: string,
  viewerPersonId: string,
): Promise<ItemEvaluationEntry[]> {
  const db = getDb();
  const rows = await listItemEvaluationsForPerson(db, context, { personId, viewerPersonId });
  if (rows.length === 0) return [];
  const [members, postings, avatars] = await Promise.all([
    listOrgMembers(db, context),
    listJobPostingSelectors(db, context, { side: "staff", personId: viewerPersonId }),
    presignPersonAvatarUrls(rows.map((row) => row.evaluatorPersonId)),
  ]);
  const nameByPerson = new Map(members.map((member) => [member.personId, member.name]));
  const titleByJob = new Map(postings.map((record) => [record.jobId, record.title]));
  return rows.map((row) => ({
    requestId: row.requestId,
    jobId: row.jobId,
    agreementId: row.agreementId,
    jobTitle: row.jobId === null ? null : (titleByJob.get(row.jobId) ?? null),
    evaluatorName: nameByPerson.get(row.evaluatorPersonId) ?? null,
    evaluatorAvatarUrl: avatars.get(row.evaluatorPersonId) ?? null,
    origin: row.origin,
    evaluatedAt: row.evaluatedAt.toISOString(),
    evaluation: row.evaluation,
  }));
}

export type EvaluationActionResult = { ok: true } | { refused: EvaluationRefusalReason };

export interface SaveEvaluationInput {
  personId: string;
  grade?: EvaluationGrade | null;
  /** The seam owns the changed-value 300-character limit (`note_too_long`). */
  note?: string;
}

/** One evaluation write through the single writer (merge semantics seam-owned). */
export async function saveEvaluation(
  context: DisclosureContext,
  viewer: { personId: string },
  input: SaveEvaluationInput,
): Promise<EvaluationActionResult> {
  try {
    await saveCandidateEvaluation(getDb(), context, viewer, {
      personId: input.personId,
      ...(input.grade !== undefined && { grade: input.grade }),
      ...(input.note !== undefined && { note: input.note }),
    });
  } catch (error) {
    if (error instanceof EvaluationRefusedError) return { refused: error.reason };
    throw error;
  }
  return { ok: true };
}
