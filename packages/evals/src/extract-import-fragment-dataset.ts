import { z } from "zod";
import goldenExtract from "./golden-extract-import-fragment.json";

/**
 * Golden cases for the CV-import extraction lane (ADR-0174): the
 * single source of truth lives in `golden-extract-import-fragment.json`, and
 * the Promptfoo live lane renders them through the SAME
 * `extractImportFragmentPrompt` the product ships (ADR-0019). The lane's
 * axis is the language/certificate split — tests and scores route to
 * certificates while languages stay code + common tier. This loader Zod-pins
 * the fixture shape so drift fails loudly here; `mustContain` is non-empty
 * by schema, so an assertion-free, always-passing lane is structurally
 * impossible.
 */
export const extractImportFragmentGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  /** The raw document text fed to the extraction seam as the user message. */
  resumeText: z.string().min(1),
  /** Substrings the raw extraction JSON must contain. */
  mustContain: z.array(z.string().min(1)).min(1),
  /** The case-specific judge rubric (expected codes/tiers are case-specific). */
  rubric: z.string().min(1),
});

export type ExtractImportFragmentGoldenCase = z.infer<typeof extractImportFragmentGoldenCaseSchema>;

export const extractImportFragmentGoldenCases: ExtractImportFragmentGoldenCase[] = z
  .array(extractImportFragmentGoldenCaseSchema)
  .parse(goldenExtract);
