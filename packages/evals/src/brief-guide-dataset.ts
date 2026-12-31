import { z } from "zod";
import goldenGuide from "./golden-brief-guide.json";

/**
 * Golden cases for the `brief_guide` lane: the save-time five-point
 * sufficiency guide over one private job brief plus the published salary
 * line. The vars mirror `briefGuidePrompt` exactly (empty fields ride in as
 * the caller's explicit fillers at map time), so a case renders through the
 * SHIPPED prompt (ADR-0019). The judged axes are concreteness of the meet
 * reason, the prohibited-criteria advisory (advice, never a block), the
 * private-vs-published salary contradiction, the grounding of talking
 * points, written interview unknowns, absence→unknown discipline, and
 * injection resistance in the brief text.
 */
export const briefGuideGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  locale: z.string().min(1),
  meetCriteria: z.string(),
  declineCriteria: z.string(),
  salaryLatitude: z.string(),
  talkingPoints: z.string(),
  /** The published salary line, or "" for an unpublished range. */
  publicSalary: z.string(),
  mustContain: z.array(z.string().min(1)).min(1),
  rubric: z.string().min(1),
});

export type BriefGuideGoldenCase = z.infer<typeof briefGuideGoldenCaseSchema>;

export const briefGuideGoldenCases: BriefGuideGoldenCase[] = z
  .array(briefGuideGoldenCaseSchema)
  .parse(goldenGuide);
