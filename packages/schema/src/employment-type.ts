import { z } from "zod";

/**
 * schema.org employment types — https://schema.org/JobPosting
 *
 * Shared vocabulary used by `JobPosting.employmentType`, the candidate's
 * `desiredEmploymentTypes`, and the employment-types facet. A LEAF module on
 * purpose: `candidate.ts` and `candidate-facets.ts` both need the value while
 * sitting on opposite sides of the education/language-catalog import cycle,
 * so the vocabulary lives below them (`candidate.ts` re-exports it — every
 * existing import path keeps working).
 */
export const employmentTypeSchema = z
  .enum(["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"])
  .describe(
    "Employment type according to the posting. Choose FULL_TIME, PART_TIME, CONTRACTOR, TEMPORARY or INTERN.",
  );
export type EmploymentType = z.infer<typeof employmentTypeSchema>;
