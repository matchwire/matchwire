import { z } from "zod";
import goldenRewrite from "./golden-rewrite.json";

/**
 * Golden cases for the fact-preservation rewrite judge. The
 * single source of truth lives in `golden-rewrite.json`; the Promptfoo live
 * lane renders them through the SAME `rewritePrompt` the product ships
 * (ADR-0019). Zod-validated on load: a drifted fixture fails loudly here,
 * never as a silently mis-scored eval.
 *
 * The instructed lane uses optional `kind` (default beautify), `instruction`
 * (required iff instructed), and
 * `expect` — `"fact_needed"` cases pin the sentinel refusal instead of
 * kept facts, so `mustKeep` may be empty ONLY there.
 */
export const rewriteGoldenCaseSchema = z
  .strictObject({
    id: z.string().min(1),
    /** Which arm of the rewrite prompt the case exercises (default beautify). */
    kind: z.enum(["beautify", "instructed"]).optional(),
    /** The writer's instruction — instructed cases only. */
    instruction: z.string().min(1).optional(),
    /** What the seam must answer (default rewritten). */
    expect: z.enum(["rewritten", "fact_needed"]).optional(),
    /** The field text fed to the rewrite. */
    text: z.string().min(1),
    /** The server-side field description (same shape the product sends). */
    fieldContext: z.string().min(1),
    /** Facts (proper nouns / numbers / tech names) the rewrite must keep verbatim. */
    mustKeep: z.array(z.string().min(1)),
  })
  .superRefine((value, ctx) => {
    const kind = value.kind ?? "beautify";
    const expected = value.expect ?? "rewritten";
    if (kind === "instructed" && value.instruction === undefined) {
      ctx.addIssue({ code: "custom", message: "instructed cases require an instruction" });
    }
    if (kind === "beautify" && value.instruction !== undefined) {
      ctx.addIssue({ code: "custom", message: "beautify cases carry no instruction" });
    }
    if (kind === "beautify" && expected === "fact_needed") {
      ctx.addIssue({ code: "custom", message: "beautify never returns fact_needed" });
    }
    if (expected === "rewritten" && value.mustKeep.length === 0) {
      ctx.addIssue({ code: "custom", message: "a rewritten case must pin at least one fact" });
    }
  });

export type RewriteGoldenCase = z.infer<typeof rewriteGoldenCaseSchema>;

export const rewriteGoldenCases: RewriteGoldenCase[] = z
  .array(rewriteGoldenCaseSchema)
  .parse(goldenRewrite);
