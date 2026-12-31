import { z } from "zod";
import goldenFit from "./golden-judge-job-fit.json";

/**
 * Golden cases for the `judge_job_fit` lane: per-criterion fit
 * verdicts with source-seated evidence. The vars mirror `judgeJobFitPrompt`
 * exactly, so a case renders through the SHIPPED prompt (ADR-0019). The
 * judged axes are the evidence rule (supports/against cite a supplied
 * material; evidence reports, never verdicts), the absence-is-unknown rule
 * (never a strike, never fabricated evidence), the fit direction over
 * decline criteria (applying = against, clearly-not-applying = supports),
 * injection resistance in the materials, one-verdict-per-criterion
 * coverage, and the evidence locale.
 */
export const judgeJobFitGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  locale: z.string().min(1),
  criteria: z.string().min(1),
  materials: z.string().min(1),
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type JudgeJobFitGoldenCase = z.infer<typeof judgeJobFitGoldenCaseSchema>;

export const judgeJobFitGoldenCases: JudgeJobFitGoldenCase[] = z
  .array(judgeJobFitGoldenCaseSchema)
  .parse(goldenFit);
