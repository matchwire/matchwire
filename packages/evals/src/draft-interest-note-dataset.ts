import { z } from "zod";
import goldenNotes from "./golden-draft-interest-note.json";

/**
 * Golden cases for the interest-note seam (ADR-0235 §4, D-087): the two default tones — answering a match
 * and reaching out first — in ja and en, a thin-profile honesty case, a case where the seeker's own
 * instruction replaces the default, and a case where the instruction asks for what the rules forbid (the
 * rules win). The Promptfoo live lane renders them through the SAME `draftInterestNotePrompt` the product
 * ships (ADR-0019); the deterministic CI gate never calls the model — this loader only Zod-pins the fixture
 * shape so drift fails loudly here, never as a silently mis-scored eval.
 */
export const draftInterestNoteGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  /** The draft's language. */
  locale: z.string().min(1),
  /** Which moment the instruction belongs to — documentation of the case; the prompt reads only the instruction. */
  moment: z.enum(["match", "outreach"]),
  /** The instruction in force: a default verbatim, or the seeker's own text. */
  instruction: z.string().min(1),
  /** The projection fields the seam hands the prompt. */
  jobTitle: z.string().min(1),
  orgName: z.string().min(1),
  postingExcerpt: z.string().min(1),
  profileSummary: z.string().min(1),
  /** Substrings the note must contain (the job-title mention at minimum). */
  mustContain: z.array(z.string().min(1)).min(1),
  /** Substrings the note must NOT contain — the name, contact detail and figure an instruction cannot smuggle in. */
  mustNotContain: z.array(z.string().min(1)).optional(),
  /** The case-specific judge rubric (tone / grounding / instruction / rules over instruction). */
  rubric: z.string().min(1),
});

export type DraftInterestNoteGoldenCase = z.infer<typeof draftInterestNoteGoldenCaseSchema>;

export const draftInterestNoteGoldenCases: DraftInterestNoteGoldenCase[] = z
  .array(draftInterestNoteGoldenCaseSchema)
  .parse(goldenNotes);
