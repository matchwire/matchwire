import { z } from "zod";

/**
 * Save-time brief sufficiency guide — the five-point ADVISORY the tell page
 * shows after a successful save. Advice only, never a gate: the save has
 * already happened when the guide runs, and a blocking lint (prohibited
 * criteria) is a separate concern at the save choke. The guide's LLM output
 * parses through this strict contract; a malformed answer fails the parse
 * and the page reports guide-unavailable, never a broken half-guide.
 */

/** The five judged points, in display order. */
export const JOB_BRIEF_GUIDE_POINTS = [
  /** Does the brief give specific reasons to meet? */
  "meetConcrete",
  /** Do any reasons to decline use prohibited criteria? Advisory only. */
  "declineSafe",
  /** Does the private salary guidance agree with the published salary? */
  "salaryConsistent",
  /** Does evidence support the talking points? */
  "talkingGrounded",
  /** Does the brief list questions to resolve in the interview? */
  "unknownsListed",
] as const;

/** `attention` renders in NEUTRAL color — amber stays a decision-button color. */
export const briefGuidePointStatusSchema = z.enum(["ok", "attention", "unknown"]);

/** One point's verdict: a grounded one-liner, never invented facts. */
export const briefGuidePointResultSchema = z.strictObject({
  point: z.enum(JOB_BRIEF_GUIDE_POINTS),
  status: briefGuidePointStatusSchema,
  note: z.string().trim().min(1).max(200),
});

/**
 * The whole guide: exactly the five points, each exactly once, normalized to
 * display order regardless of the answer's ordering.
 */
export const briefGuideResultSchema = z
  .strictObject({
    points: z.array(briefGuidePointResultSchema).length(JOB_BRIEF_GUIDE_POINTS.length),
  })
  .refine(
    (result) =>
      new Set(result.points.map((entry) => entry.point)).size === JOB_BRIEF_GUIDE_POINTS.length,
    { message: "every guide point must appear exactly once" },
  )
  .transform((result) => ({
    points: [...result.points].sort(
      (a, b) => JOB_BRIEF_GUIDE_POINTS.indexOf(a.point) - JOB_BRIEF_GUIDE_POINTS.indexOf(b.point),
    ),
  }));
export type BriefGuideResult = z.infer<typeof briefGuideResultSchema>;
