import { z } from "zod";
import goldenInterpret from "./golden-interpret-search-query.json";

/**
 * Golden cases for natural-language search-query extraction: five preset rows plus representative paraphrases
 * ("I want at least JPY 6M") and the non-firing keyword. The Promptfoo live lane renders them through the SAME
 * `interpretSearchQueryPrompt` the product ships (ADR-0019). The deterministic CI gate never calls the model;
 * this loader only Zod-pins the fixture shape so drift fails loudly here, never as a silently mis-scored eval.
 */
export const interpretSearchQueryGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  /** The Enter-confirmed free-word query, verbatim. */
  query: z.string().min(1),
  /** The viewer's UI locale hint the seam passes. */
  locale: z.string().min(1),
  /** Substrings the raw extraction JSON must contain (canonical codes/values). */
  mustContain: z.array(z.string().min(1)).min(1),
  /** The case-specific judge rubric (expected families are case-specific). */
  rubric: z.string().min(1),
});

export type InterpretSearchQueryGoldenCase = z.infer<typeof interpretSearchQueryGoldenCaseSchema>;

export const interpretSearchQueryGoldenCases: InterpretSearchQueryGoldenCase[] = z
  .array(interpretSearchQueryGoldenCaseSchema)
  .parse(goldenInterpret);
