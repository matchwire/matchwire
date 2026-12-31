import type {
  AssessmentReading,
  CandidatePostingAssessment,
  FitJudgmentVerdict,
  JobBriefCriteriaPayload,
  JobFitReportPayload,
} from "@matchwire/schema";

/**
 * Pure builders for the criteria inspection views: join a stored
 * fit report's judgments with the criteria text they judged, fold the band
 * counts, and order rows supporting evidence first, then points to check. Display-shaping only —
 * verdicts and readings arrive stored; nothing here judges.
 */

/** One criterion row of the inspection table: sentence + verdict + evidence. */
export interface CriteriaJudgmentView {
  id: string;
  kind: "meet" | "decline";
  text: string;
  verdict: FitJudgmentVerdict;
  /** The seated profile-sourced evidence sentence, or null (unknown). */
  evidence: string | null;
}

/** The fit report joined to its criteria — everything the table and band A render. */
export interface JobFitView {
  reading: AssessmentReading;
  /** Supporting evidence count. */
  supports: number;
  /** Points to check (against + unknown). */
  unknown: number;
  /** The STORED pins the baseline row renders — may lag the live versions by design. */
  briefVersion: number;
  profileVersion: number | null;
  /** ISO timestamp of the stored generation. */
  generatedAt: string;
  /** Rows in display order: supports first, then against+unknown, stable within groups. */
  judgments: CriteriaJudgmentView[];
}

/** The three faces of the inspection surface. */
export type JobFitViewState =
  | { kind: "ready"; fit: JobFitView }
  /** In the scan universe but not yet judged (or its criteria row is not readable yet). */
  | { kind: "pending" }
  /** The job's brief has no meet/decline text — nothing to derive from. */
  | { kind: "no_brief" };

/**
 * Join one stored report with the criteria payload of the SAME brief
 * version. A judgment whose criterion text is missing from the payload is
 * dropped from display (the stored digest makes this unreachable in
 * practice; display never invents a sentence). Returns `null` when nothing
 * remains — the caller falls back to the pending face.
 */
export function buildJobFitView(
  report: JobFitReportPayload,
  criteria: JobBriefCriteriaPayload,
  generatedAt: Date,
): JobFitView | null {
  const criterionById = new Map(criteria.criteria.map((criterion) => [criterion.id, criterion]));
  const rows: CriteriaJudgmentView[] = [];
  for (const judgment of report.judgments) {
    const criterion = criterionById.get(judgment.criterionId);
    if (criterion === undefined) continue;
    rows.push({
      id: criterion.id,
      kind: criterion.kind,
      text: criterion.text,
      verdict: judgment.verdict,
      evidence: judgment.evidence?.text ?? null,
    });
  }
  if (rows.length === 0) return null;
  const supports = rows.filter((row) => row.verdict === "supports");
  const toConfirm = rows.filter((row) => row.verdict !== "supports");
  return {
    reading: report.reading,
    supports: supports.length,
    unknown: toConfirm.length,
    briefVersion: report.briefVersion,
    profileVersion: report.profileVersion,
    generatedAt: generatedAt.toISOString(),
    judgments: [...supports, ...toConfirm],
  };
}

/** The band-A one-liner's data (decision cards, panel band). */
export interface FitLineView {
  reading: AssessmentReading;
  supports: number;
  unknown: number;
}

/** Project a full view to the card line's three numbers-and-a-word. */
export function fitLineOf(state: JobFitViewState | null): FitLineView | null {
  if (state === null || state.kind !== "ready") return null;
  return {
    reading: state.fit.reading,
    supports: state.fit.supports,
    unknown: state.fit.unknown,
  };
}

/**
 * Band B's count of items to check: the axes whose verdict is an unknown —
 * `not_declared` (one side's silence made the comparison impossible: the
 * person on four axes, the POSTING on the role-reversed employment axis) or
 * `no_row_for_currency` (comparison impossible). Pure counting over stored
 * verdict words; the judgment itself happened in the loader's fold.
 */
export function unconfirmedConditionsCount(assessment: CandidatePostingAssessment): number {
  return [
    assessment.occupation,
    assessment.location,
    assessment.salary,
    assessment.workstyle,
    assessment.employment,
  ].filter((verdict) => verdict === "not_declared" || verdict === "no_row_for_currency").length;
}
