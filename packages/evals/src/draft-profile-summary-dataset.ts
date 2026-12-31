import { z } from "zod";
import goldenSummary from "./golden-draft-profile-summary.json";

/**
 * Golden cases for the profile-summary draft seam with ja/en representatives across the lane's
 * three modes: REWORK (a raw CV self-introduction is polished), SYNTHESIZE (no raw summary — the work/skills
 * facts alone), and thin-CV honesty (a bare skills list licenses naming, never invention). The Promptfoo
 * live lane renders them through the SAME `draftProfileSummaryPrompt` the worker ships (ADR-0019); the
 * deterministic CI gate never calls the model — this loader only Zod-pins the fixture shape so drift fails
 * loudly here, never as a silently mis-scored eval. Judged axes: rework vs synthesize honoring the material,
 * no invented facts, and the output language following the input material.
 */
export const draftProfileSummaryGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  /** The language of the CV material — the expected output language. */
  locale: z.string().min(1),
  /** The CV's raw self-introduction, or the "(none)" sentinel for synthesize/thin cases. */
  rawSummary: z.string().min(1),
  /** The work/skills projection the seam hands the prompt. */
  profileFacts: z.string().min(1),
  /** Substrings the draft must contain (a surviving fact at minimum). */
  mustContain: z.array(z.string().min(1)).min(1),
  /** The case-specific judge rubric (rework-vs-synthesize / honesty / language). */
  rubric: z.string().min(1),
});

export type DraftProfileSummaryGoldenCase = z.infer<typeof draftProfileSummaryGoldenCaseSchema>;

export const draftProfileSummaryGoldenCases: DraftProfileSummaryGoldenCase[] = z
  .array(draftProfileSummaryGoldenCaseSchema)
  .parse(goldenSummary);
