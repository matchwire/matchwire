import { createHash } from "node:crypto";
import type {
  AssessmentMaterial,
  JobCriterion,
  JobFitDisclosureLevel,
  JobFrameAssessment,
  UnansweredRequirementFact,
} from "@matchwire/schema";

/** Share the digest between assessment and execution so both agree when a draft is stale. */

/**
 * The row's `input_digest`: sha256 over the exact material tuples, the gaps, the locale AND the four-axis
 * verdicts.
 *
 * Deterministic because `buildAssessmentMaterials` is: identical inputs ⇒ identical digest ⇒ the row is not
 * rebuilt. The locale rides along because the materials are projected in it.
 *
 * Include verdicts because they can change independently of the materials. `assessJobAgainstFrame` reads
 * inputs the material projection does not carry — `posting.occupations`, `posting.applicantLocation`, and the
 * office-mode frame behind `desiredOfficeFrequency`.
 * Keeping the comparison in the digest preserves the rebuild schedule even though
 * the row no longer stores a separate copy.
 *
 * The unanswered requirement records ride along for the same reason: `detectUnansweredRequirements`
 * reads the posting's structured requirement axes and the raw profile entries — inputs the material
 * projection does not carry — so answering a requirement (or a posting requirement edit) must change the
 * digest for the record to settle.
 */
export function assessmentInputDigest(
  materials: readonly AssessmentMaterial[],
  gaps: readonly string[],
  locale: string,
  verdicts: JobFrameAssessment,
  unansweredRequirements: readonly UnansweredRequirementFact[],
  conditionsDigest: string,
): string {
  const canonical = JSON.stringify({
    locale,
    gaps,
    verdicts,
    unansweredRequirements: unansweredRequirements.map((fact) => [
      fact.axis,
      fact.name,
      fact.sectionId,
    ]),
    materials: materials.map((material) => [material.kind, material.ref, material.text]),
    conditionsDigest,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The private-conditions component of the freshness contract: sha256 over the person's condition
 * rows AND which rules are live — text, classification, enabled flag, and the compiled rule per row, in
 * display order. Rides INSIDE {@link assessmentInputDigest} (the rules now steer the apply decision, so a
 * conditions edit or a switch flip must raise `stale_digest` on every persisted pair). Shared by the
 * assessing writer and the delegated execution arm's freshness re-derivation, same as the other components.
 */
export function privateConditionsDigest(
  rows: readonly {
    text: string;
    classification: string;
    enabled: boolean;
    rule: unknown;
  }[],
): string {
  const canonical = JSON.stringify({
    rows: rows.map((row) => [row.text, row.classification, row.enabled, row.rule ?? null]),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The seeker's locale for a background run — part of the digest input, so the assessing run and the
 * freshness re-derivation MUST agree on it. Stage1 is single-country (ADR-0093); the seat re-reads its own.
 */
export const ASSESSMENT_RUN_LOCALE = "ja";

/**
 * The criteria row's `input_digest`: sha256 over the two brief
 * fields the derivation reads and the locale. The brief VERSION is the row
 * key, not digest input — the digest exists so a same-version re-scan (or a
 * locale change) can decide whether the stored derivation still stands on
 * exactly this text.
 */
export function jobCriteriaInputDigest(
  brief: { meetCriteria: string | null; declineCriteria: string | null },
  locale: string,
): string {
  const canonical = JSON.stringify({
    locale,
    meetCriteria: brief.meetCriteria,
    declineCriteria: brief.declineCriteria,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The fit report's `input_digest`: sha256 over the exact
 * criteria tuples, the exact profile material tuples, BOTH version pins, the
 * disclosure stage and the locale — everything the judgment reads (the
 * {@link assessmentInputDigest} lesson: anything read but not hashed can go
 * stale silently and the short-circuit would serve it forever) PLUS the two
 * versions the stored statement pins. The versions ride along even though
 * the texts usually move with them, because the report shows the pins: a
 * version bump with byte-identical derived text must still refresh the
 * stored statement, or the surface would show a stale pin forever. The
 * stage rides along for the same reason: a profile with no
 * `basics` text projects byte-identical materials at both stages, and the
 * reader refuses a `full`-stamped report to an anonymous fold — without the
 * stage in the digest such a row would never be re-stamped and would stay
 * pending forever.
 */
export function jobFitInputDigest(
  criteria: readonly JobCriterion[],
  materials: readonly AssessmentMaterial[],
  pins: {
    briefVersion: number;
    profileVersion: number | null;
    disclosureLevel: JobFitDisclosureLevel;
  },
  locale: string,
): string {
  const canonical = JSON.stringify({
    locale,
    briefVersion: pins.briefVersion,
    profileVersion: pins.profileVersion,
    disclosureLevel: pins.disclosureLevel,
    criteria: criteria.map((criterion) => [criterion.id, criterion.kind, criterion.text]),
    materials: materials.map((material) => [material.kind, material.ref, material.text]),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/**
 * The brief-revision proposal's `input_digest`: sha256 over the
 * brief version the proposal edits, the evidence `(id, time)` series the
 * prompt was given (ids newest first, exactly as supplied), and the locale.
 * The same grounds never yield a second proposal: creation no-ops on a
 * matching pending digest, and the scan skips a job whose latest decided
 * proposal already answered this digest. Note TEXT is deliberately not
 * hashed — an edited note gets a new `updated_at`, which IS hashed.
 */
export function briefRevisionInputDigest(
  briefVersion: number,
  evidence: readonly { id: string; occurredAt: Date }[],
  locale: string,
): string {
  const canonical = JSON.stringify({
    locale,
    briefVersion,
    evidence: evidence.map((entry) => [entry.id, entry.occurredAt.toISOString()]),
  });
  return createHash("sha256").update(canonical).digest("hex");
}
