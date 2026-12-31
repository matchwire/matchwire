import { z } from "zod";
import goldenNormalize from "./golden-normalize-occupations.json";

/**
 * Golden lane for the nightly occupation tidy's prompt (ADR-0237
 * Decision 4): one case is ONE batch, exactly as the worker sends it —
 * `{ id, text }` items — and `expect` is the only verdict the lane pins per
 * item, the "not an occupation" boolean. The display names are asserted by
 * the ESCO-style regexes (`OCCUPATION_NAME_PATTERN_EN` / `_CJK` from
 * `@matchwire/schema`, the same literals the deterministic tail's unit
 * tests read) and never by string equality: the audit measured the names
 * to change across batches (5/20 English, 2/20 Japanese), so an exact
 * golden would be red on a correct prompt. No `llm-rubric` either — the
 * lane is deterministic end to end.
 *
 * `typedIn` is the fixture's own axis — the market the author typed the
 * word for — so the dataset test can count coverage per language; it is
 * never sent to the model (whose `lang` verdict flips on acronyms) and
 * never asserted.
 */

export const normalizeOccupationsGoldenItemSchema = z.strictObject({
  /** Stable id within the case; echoed verbatim by the model. */
  id: z.string().min(1),
  /** The word as a person typed it. */
  text: z.string().min(1),
  /** The fixture author's language axis (coverage only). */
  typedIn: z.enum(["ja", "en", "zh-Hans", "zh-Hant", "other"]),
});

export const normalizeOccupationsGoldenCaseSchema = z
  .strictObject({
    id: z.string().min(1),
    /** One batch, 1..40 items — the seam's own ceiling. */
    items: z.array(normalizeOccupationsGoldenItemSchema).min(1).max(40),
    /** item id → the expected `notAnOccupation` verdict, for every item of the batch. */
    expect: z.record(z.string().min(1), z.boolean()),
  })
  .refine(
    (goldenCase) => {
      const ids = goldenCase.items.map((item) => item.id);
      const expected = Object.keys(goldenCase.expect);
      return (
        new Set(ids).size === ids.length &&
        expected.length === ids.length &&
        ids.every((id) => id in goldenCase.expect)
      );
    },
    { message: "expect must name every item id of the batch exactly once" },
  );

export type NormalizeOccupationsGoldenCase = z.infer<typeof normalizeOccupationsGoldenCaseSchema>;

export const normalizeOccupationsGoldenCases: NormalizeOccupationsGoldenCase[] = z
  .array(normalizeOccupationsGoldenCaseSchema)
  .parse(goldenNormalize);
