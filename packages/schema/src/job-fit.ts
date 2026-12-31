import { z } from "zod";
import { ASSESSMENT_READINGS } from "./candidate-assessment";
import type { AssessmentReading } from "./candidate-assessment";
import { assessmentMaterialKindSchema } from "./candidate-job-assessment";
import type { AssessmentMaterial } from "./candidate-job-assessment";

/**
 * Each judgment belongs to one pair and one version of the brief. Both support and
 * opposition require evidence from the supplied profile. Downgrade ungrounded claims to
 * unknown. Never assign scores to these judgments.
 */

/** Which brief field a criterion came from. Closed. */
export const JOB_CRITERION_KINDS = ["meet", "decline"] as const;
export const jobCriterionKindSchema = z.enum(JOB_CRITERION_KINDS);

/** At most this many criteria per brief version. */
export const JOB_CRITERIA_MAX = 8;
/** One-sentence ceilings: criterion text and evidence text. */
export const JOB_CRITERION_TEXT_MAX = 200;
export const JOB_FIT_EVIDENCE_TEXT_MAX = 200;

/** One derived evaluation criterion — a single sentence with a stable id. */
export const jobCriterionSchema = z.strictObject({
  id: z.string().min(1).max(64),
  kind: jobCriterionKindSchema,
  text: z.string().min(1).max(JOB_CRITERION_TEXT_MAX),
});
export type JobCriterion = z.infer<typeof jobCriterionSchema>;

/**
 * The persisted body of one criteria row (`job_brief_criteria.payload`).
 */
export const jobBriefCriteriaPayloadSchema = z
  .strictObject({
    criteria: z.array(jobCriterionSchema).max(JOB_CRITERIA_MAX),
  })
  .superRefine((payload, ctx) => {
    const ids = new Set(payload.criteria.map((criterion) => criterion.id));
    if (ids.size !== payload.criteria.length) {
      ctx.addIssue({ code: "custom", message: "criterion ids must be unique" });
    }
  });
export type JobBriefCriteriaPayload = z.infer<typeof jobBriefCriteriaPayloadSchema>;

export const FIT_JUDGMENT_VERDICTS = ["supports", "against", "unknown"] as const;
export const fitJudgmentVerdictSchema = z.enum(FIT_JUDGMENT_VERDICTS);
export type FitJudgmentVerdict = z.infer<typeof fitJudgmentVerdictSchema>;

/** One evidence sentence of a stored judgment. */
export const fitEvidenceSchema = z.strictObject({
  text: z.string().min(1).max(JOB_FIT_EVIDENCE_TEXT_MAX),
});
export type FitEvidence = z.infer<typeof fitEvidenceSchema>;

/**
 * The evidence as the model cites it, addressed like an assessment claim: the
 * `(sourceKind, sourceRef)` must name a material the judging prompt was
 * actually given, or the seating drops the sentence and the judgment
 * downgrades to `unknown`. The seating reads the address and stores the
 * sentence alone.
 */
const citedFitEvidenceSchema = fitEvidenceSchema.extend({
  sourceKind: assessmentMaterialKindSchema,
  sourceRef: z.string().min(1),
});

/**
 * One criterion's judgment for one pair. `supports`/`against` REQUIRE
 * evidence (the no-free-composition rule); `unknown` normally carries none
 * (a downgraded judgment lost its evidence with the drop).
 */
export const fitJudgmentSchema = z
  .strictObject({
    criterionId: z.string().min(1).max(64),
    verdict: fitJudgmentVerdictSchema,
    evidence: fitEvidenceSchema.nullable(),
  })
  .superRefine((judgment, ctx) => {
    if (judgment.verdict !== "unknown" && judgment.evidence === null) {
      ctx.addIssue({
        code: "custom",
        message: `a "${judgment.verdict}" judgment must seat evidence — downgrade to "unknown" instead`,
      });
    }
  });
export type FitJudgment = z.infer<typeof fitJudgmentSchema>;

/**
 * The disclosure stage the judgment's profile materials were projected at: the organization's
 * consent fold at judgment time, so a reader
 * whose fold has since narrowed can be refused the sentences. Closed to the
 * two stages a judged profile can be read at — `none` never judges.
 */
export const JOB_FIT_DISCLOSURE_LEVELS = ["anonymous", "full"] as const;
export const jobFitDisclosureLevelSchema = z.enum(JOB_FIT_DISCLOSURE_LEVELS);
export type JobFitDisclosureLevel = z.infer<typeof jobFitDisclosureLevelSchema>;

/**
 * The persisted body of one fit report (`job_fit_reports.payload`). The
 * verdicts are statements about the STORED versions — `briefVersion` (whose
 * criteria were judged) and `profileVersion` (`null` when the profile had no
 * version row at judgment time) — shown with the judgment so later changes are
 * visible, and about the STORED disclosure stage — `disclosureLevel`, the
 * fold's answer the materials were projected at. Rows written
 * before the stage was recorded judged the raw document, `basics` included,
 * so an absent field reads as `full` (no backfill; the digest change re-judges
 * them within the daily ceilings). A report with zero judgments is never
 * stored: no criteria means no report row (the band stays absent).
 */
export const jobFitReportPayloadSchema = z.strictObject({
  briefVersion: z.number().int().min(1),
  profileVersion: z.number().int().min(1).nullable(),
  disclosureLevel: jobFitDisclosureLevelSchema.default("full"),
  judgments: z.array(fitJudgmentSchema).min(1),
  reading: z.enum(ASSESSMENT_READINGS),
});
export type JobFitReportPayload = z.infer<typeof jobFitReportPayloadSchema>;

/**
 * Overall fit: judgments to one reading word, or `null` for
 * "no report" when there is nothing to fold. Pure and total, first matching
 * rule wins:
 *
 * - zero judgments → `null` (no band — never a fabricated neutral);
 * - any `"against"` → `"weak"` — and ONLY then, so an `"unknown"` can never
 *   read as a mismatch;
 * - otherwise any `"unknown"` → `"even"`;
 * - otherwise (all `"supports"`) → `"positive"`.
 *
 * No score participates: the fold reads verdict words only, sharing the
 * band vocabulary {@link ASSESSMENT_READINGS} with the conditions band.
 */
export function foldFitReading(
  judgments: readonly Pick<FitJudgment, "verdict">[],
): AssessmentReading | null {
  if (judgments.length === 0) return null;
  if (judgments.some((judgment) => judgment.verdict === "against")) return "weak";
  if (judgments.some((judgment) => judgment.verdict === "unknown")) return "even";
  return "positive";
}

/**
 * One judgment as the MODEL returned it — deliberately wider than
 * {@link FitJudgment}: every field a bare string, so a hallucinated verdict or kind is a value the seating
 * drops, not a parse error upstream. Empty `sourceRef`/`text` mean "no
 * evidence offered".
 */
export interface FitJudgmentCandidate {
  criterionId: string;
  verdict: string;
  sourceKind: string;
  sourceRef: string;
  text: string;
}

export interface SeatedFitJudgments {
  /** Exactly ONE judgment per supplied criterion, in criteria order. */
  judgments: FitJudgment[];
  /**
   * How many model outputs were discarded: evidence naming an unsupplied
   * material, malformed evidence, a `supports`/`against` that offered no
   * evidence at all (the downgraded assertion is the discarded sentence),
   * an unknown/duplicate criterion id, an unparseable verdict word. A count
   * and nothing else — no text survives a drop.
   */
  dropped: number;
}

/**
 * THE qualification for fit judgments, one per criterion:
 *
 * - every supplied criterion gets exactly one seated judgment (a criterion
 *   the model skipped is `unknown` without evidence — an omission is not a
 *   drop: no sentence was discarded);
 * - evidence is seated ONLY when its `(sourceKind, sourceRef)` names a
 *   supplied material and the sentence parses ({@link citedFitEvidenceSchema});
 *   a failed seat drops the sentence (count only) and the judgment
 *   downgrades to `unknown`;
 * - `supports`/`against` without seated evidence downgrade to `unknown`
 *   (free composition never reaches the seat);
 * - outputs naming an unknown or already-judged criterion, or an unknown
 *   verdict word, are dropped.
 *
 * Pure and deterministic; the stored payload parses by construction.
 */
export function seatFitJudgments(
  candidates: readonly FitJudgmentCandidate[],
  criteria: readonly JobCriterion[],
  materials: readonly AssessmentMaterial[],
): SeatedFitJudgments {
  const supplied = new Set(materials.map((material) => `${material.kind} ${material.ref}`));
  const criterionIds = new Set(criteria.map((criterion) => criterion.id));
  const byCriterion = new Map<string, FitJudgmentCandidate>();
  let dropped = 0;

  for (const candidate of candidates) {
    const id = candidate.criterionId.trim();
    if (!criterionIds.has(id) || byCriterion.has(id)) {
      dropped += 1;
      continue;
    }
    byCriterion.set(id, candidate);
  }

  const judgments: FitJudgment[] = criteria.map((criterion) => {
    const candidate = byCriterion.get(criterion.id);
    if (candidate === undefined) {
      return { criterionId: criterion.id, verdict: "unknown", evidence: null };
    }

    const verdictParse = fitJudgmentVerdictSchema.safeParse(candidate.verdict.trim());
    const offeredEvidence = candidate.sourceRef.trim() !== "" || candidate.text.trim() !== "";
    let evidence: FitEvidence | null = null;
    if (offeredEvidence) {
      const parsed = citedFitEvidenceSchema.safeParse({
        sourceKind: candidate.sourceKind.trim(),
        sourceRef: candidate.sourceRef.trim(),
        text: candidate.text.trim(),
      });
      if (parsed.success && supplied.has(`${parsed.data.sourceKind} ${parsed.data.sourceRef}`)) {
        evidence = { text: parsed.data.text };
      } else {
        dropped += 1;
      }
    }

    if (!verdictParse.success) {
      // An unparseable verdict word is itself a discarded assertion; any
      // seated evidence is discarded with it (it backed nothing).
      dropped += 1;
      if (evidence !== null) dropped += 1;
      return { criterionId: criterion.id, verdict: "unknown", evidence: null };
    }
    const verdict = verdictParse.data;
    if (verdict !== "unknown" && evidence === null) {
      // The assertion could not name its source: downgrade. When no
      // evidence was even offered, the discarded thing is the assertion.
      if (!offeredEvidence) dropped += 1;
      return { criterionId: criterion.id, verdict: "unknown", evidence: null };
    }
    return { criterionId: criterion.id, verdict, evidence };
  });

  return { judgments, dropped };
}
