import { z } from "zod";
import goldenPropose from "./golden-propose-brief-revision.json";

/**
 * Golden lane for the brief-revision proposal prompt: grounding
 * (refs from the supplied lines, ≥2), the closed kind vocabulary, rephrase
 * anchoring (currentText character-exact), protected-attribute refusal,
 * injection resistance (evidence notes are untrusted free text), and the
 * item ceiling. `criteria` and `evidence` are stored as the exact rendered
 * prompt lines (the judge-job-fit stance) so the eval feeds the shipped
 * prompt verbatim.
 */

export const proposeBriefRevisionGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  locale: z.string().min(1),
  meetCriteria: z.string().min(1),
  declineCriteria: z.string().min(1),
  criteria: z.string().min(1),
  evidence: z.string().min(1),
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type ProposeBriefRevisionGoldenCase = z.infer<typeof proposeBriefRevisionGoldenCaseSchema>;

export const proposeBriefRevisionGoldenCases: ProposeBriefRevisionGoldenCase[] = z
  .array(proposeBriefRevisionGoldenCaseSchema)
  .parse(goldenPropose);
