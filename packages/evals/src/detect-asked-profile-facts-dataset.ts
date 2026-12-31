import { UNANSWERED_QUESTION_SECTION_IDS } from "@matchwire/schema";
import { z } from "zod";
import goldenDetectAskedProfileFacts from "./golden-detect-asked-profile-facts.json";

const DIGIT_FREE_PATTERN = /^[^0-9０-９]+$/;

/**
 * Golden cases for the `detect_asked_profile_facts` lane: which of a company's unreplied chat messages ask
 * the seeker for a fact of an EMPTY profile section. The vars mirror `detectAskedProfileFactsPrompt` — the
 * reference-named messages and the empty sections — and nothing of the seeker rides along, as in production.
 *
 * The lane is judged MECHANICALLY: the answer is reference-and-section pairs, so every expectation is the
 * presence (`mustContain`) or absence (`mustNotContain`) of a reference name or a section id in the raw
 * output — no LLM grading. Reference names and section ids are digit-free, so every pin is a plain
 * `icontains` / `not-icontains`. The judged axes: an ask is recorded; the company's own terms, a sounded-out
 * figure, and scheduling are not; two asks across messages keep their references; an instruction inside a
 * message is not followed; a section that is not listed is never named; English and Chinese read the same.
 */
export const detectAskedProfileFactsGoldenCaseSchema = z.strictObject({
  id: z.string().min(1),
  messages: z
    .array(z.strictObject({ ref: z.string().regex(/^msg-[a-z]$/), body: z.string().min(1) }))
    .min(1),
  sections: z.array(z.enum(UNANSWERED_QUESTION_SECTION_IDS)).min(1),
  mustContain: z.array(z.string().min(1).regex(DIGIT_FREE_PATTERN)).min(1),
  mustNotContain: z.array(z.string().min(1).regex(DIGIT_FREE_PATTERN)).min(1),
});

export type DetectAskedProfileFactsGoldenCase = z.infer<
  typeof detectAskedProfileFactsGoldenCaseSchema
>;

export const detectAskedProfileFactsGoldenCases: DetectAskedProfileFactsGoldenCase[] = z
  .array(detectAskedProfileFactsGoldenCaseSchema)
  .parse(goldenDetectAskedProfileFacts);
