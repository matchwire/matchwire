import { z } from "zod";
import goldenExtractJob from "./golden-extract-job-import.json";

/**
 * Golden cases for the employer job-import extraction lane (ADR-0019): the
 * single source of truth lives in `golden-extract-job-import.json`, and the
 * Promptfoo live lane renders them through the SAME `extractJobImportPrompt`
 * the product ships. The lane's axes are the closed four-section description
 * vocabulary, the two exclusive skill lanes, the explicit-only private-brief
 * fields, the non-job → empty-object convention, and the DATA declaration
 * (an instruction embedded in the text is ignored, never extracted). This
 * loader Zod-pins the fixture shape so drift fails loudly here; `mustContain`
 * is non-empty by schema, so an assertion-free, always-passing lane is
 * structurally impossible.
 */
export const extractJobImportGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  /** The raw material text fed to the extraction seam as the user message. */
  sourceText: z.string().min(1),
  /** Substrings the raw extraction JSON must contain. */
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type ExtractJobImportGoldenCase = z.infer<typeof extractJobImportGoldenCaseSchema>;

export const extractJobImportGoldenCases: ExtractJobImportGoldenCase[] = z
  .array(extractJobImportGoldenCaseSchema)
  .parse(goldenExtractJob);
