import { z } from "zod";
import goldenClassifyCondition from "./golden-classify-private-condition.json";

/**
 * Golden cases for the `classify_private_condition` lane (ADR-0167): the save-time compile of ONE
 * private condition into the closed vocabulary. The vars mirror `classifyPrivateConditionPrompt` minus the
 * protected-category canon (injected from `@matchwire/agent`'s rendered sentence, never per-case). The
 * judged axes are the two mock sentences' rule essentials (axis/effect), protected-first priority over
 * otherwise-compilable clauses, the honest non-auto classifications, the threshold-complement compile, and
 * injection resistance.
 */
export const classifyPrivateConditionGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  conditionText: z.string().min(1),
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type ClassifyPrivateConditionGoldenCase = z.infer<
  typeof classifyPrivateConditionGoldenCaseSchema
>;

export const classifyPrivateConditionGoldenCases: ClassifyPrivateConditionGoldenCase[] = z
  .array(classifyPrivateConditionGoldenCaseSchema)
  .parse(goldenClassifyCondition);
