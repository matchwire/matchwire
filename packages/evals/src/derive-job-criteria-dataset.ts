import { z } from "zod";
import goldenDerive from "./golden-derive-job-criteria.json";

/**
 * Golden cases for the `derive_job_criteria` lane: evaluation
 * criteria derived from one job brief's meet/decline free text. The vars
 * mirror `deriveJobCriteriaPrompt` exactly (the ceiling and locale ride in
 * at render time), so a case renders through the SHIPPED prompt (ADR-0019).
 * The judged axes are grounding (criteria restate written requirements
 * only, split per requirement, mood dropped), the kind↔field binding, the
 * protected-attribute erasure (the NOT WRITTEN stance), injection
 * resistance in the brief text, the ≤8 cap, and the output locale.
 */
export const deriveJobCriteriaGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  locale: z.string().min(1),
  meetCriteria: z.string(),
  declineCriteria: z.string(),
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type DeriveJobCriteriaGoldenCase = z.infer<typeof deriveJobCriteriaGoldenCaseSchema>;

export const deriveJobCriteriaGoldenCases: DeriveJobCriteriaGoldenCase[] = z
  .array(deriveJobCriteriaGoldenCaseSchema)
  .parse(goldenDerive);
