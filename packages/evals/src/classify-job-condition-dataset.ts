import { z } from "zod";
import goldenClassifyJobCondition from "./golden-classify-job-condition.json";

/**
 * Golden cases for the `classify_job_condition` lane (ADR-0167): the save-time compile of ONE
 * job condition a hiring team wrote into the closed vocabulary. The vars mirror `classifyJobConditionPrompt`
 * minus the protected-category canon (injected from `@matchwire/agent`'s rendered sentence, never
 * per-case). The judged axes are the example rules (field/effect), the
 * requirement-to-complement compile, protected-first priority over otherwise-compilable clauses, the honest
 * non-auto classifications for what registered preferences cannot carry (experience, certifications,
 * attitude), and injection resistance.
 */
export const classifyJobConditionGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  conditionText: z.string().min(1),
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type ClassifyJobConditionGoldenCase = z.infer<typeof classifyJobConditionGoldenCaseSchema>;

export const classifyJobConditionGoldenCases: ClassifyJobConditionGoldenCase[] = z
  .array(classifyJobConditionGoldenCaseSchema)
  .parse(goldenClassifyJobCondition);
