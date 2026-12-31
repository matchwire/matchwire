import { z } from "zod";
import goldenExtractCompany from "./golden-extract-company-import.json";

/**
 * Golden cases for the employer company-import extraction lane (ADR-0019):
 * the single source of truth lives in `golden-extract-company-import.json`,
 * and the Promptfoo live lane renders them through the SAME
 * `extractCompanyImportPrompt` the product ships. The lane's axes are the
 * closed intro-heading vocabulary, the non-company → empty-object convention,
 * and the DATA declaration (an instruction embedded in the material is
 * ignored, never extracted). This loader Zod-pins the fixture shape so drift
 * fails loudly here; `mustContain` is non-empty by schema, so an
 * assertion-free, always-passing lane is structurally impossible.
 */
export const extractCompanyImportGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  /** The raw material text fed to the extraction seam as the user message. */
  sourceText: z.string().min(1),
  /** Substrings the raw extraction JSON must contain. */
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type ExtractCompanyImportGoldenCase = z.infer<typeof extractCompanyImportGoldenCaseSchema>;

export const extractCompanyImportGoldenCases: ExtractCompanyImportGoldenCase[] = z
  .array(extractCompanyImportGoldenCaseSchema)
  .parse(goldenExtractCompany);
