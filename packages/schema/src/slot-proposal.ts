import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { interviewSlotWithinAvailability } from "./availability-slot";
import { STRING_SHORT_MAX_LENGTH } from "./string-limits";

/**
 * A company and its agent see only times the candidate and all assigned
 * interviewers have registered in common. With no assigned interviewer the
 * viewer supplies the company hours. Confirmed interviews remove time from
 * this intersection. The candidate's own calendar stays private (D-139).
 */

/** How far ahead the overlap looks, from the candidate's lead-time boundary. */
export const SLOT_PROPOSAL_WINDOW_DAYS = 14;
/** How many overlapping intervals the form offers first; the rest stay behind the manual fields. */
export const SLOT_PROPOSAL_MAX = 12;

export const slotProposalBasisSchema = z
  .enum(["interviewer", "viewer"])
  .nullable()
  .describe(
    "Uses all assigned interviewers, or the viewer if none are assigned. With no one to check or missing hours for any required staff member, basis is null and both arrays are empty.",
  );
export type SlotProposalBasis = z.infer<typeof slotProposalBasisSchema>;

/** The WIRE projection: ISO instants, the shape the two MCP reads and the two web loaders carry. */
export const slotProposalSchema = z
  .strictObject({
    basis: slotProposalBasisSchema,
    basisNames: z
      .array(writtenBy("company", z.string().max(STRING_SHORT_MAX_LENGTH)))
      .describe("The interviewers' display names when basis is 'interviewer'; empty otherwise."),
    overlap: z
      .array(
        z.strictObject({
          startsAt: isoDatetimeSchema().describe("Overlap start (ISO 8601, UTC)."),
          endsAt: isoDatetimeSchema().describe("Overlap end (ISO 8601, UTC)."),
        }),
      )
      .max(SLOT_PROPOSAL_MAX)
      .describe(
        `Future times the candidate and everyone in the basis have registered in common, excluding confirmed interviews of the candidate or attending staff. Earliest first over ${SLOT_PROPOSAL_WINDOW_DAYS} days from the candidate's lead-time boundary, at most ${SLOT_PROPOSAL_MAX}. Never the candidate's availability list itself.`,
      ),
  })
  .describe(
    "When a company cannot propose, get_employer_thread omits slotProposal. For an ended selection or an unpublished job, get_pipeline_candidacy returns slotProposal with basis null and empty basisNames and overlap arrays. If only the candidate has no registered hours, basis stays set and overlap is empty.",
  );
export type SlotProposalOutput = z.infer<typeof slotProposalSchema>;

/** Whether one proposed interval sits inside the candidate's registered availability, or nothing is registered. */
export const candidateAvailabilityFitSchema = z
  .enum(["within", "outside", "unknown"])
  .describe(
    "Whether the proposed interval sits inside the candidate's registered availability: 'unknown' when the candidate has none registered (absence is not 'outside'). The proposal stands either way — answering is the candidate's.",
  );
export type CandidateAvailabilityFit = z.infer<typeof candidateAvailabilityFitSchema>;

export interface Interval {
  startsAt: Date;
  endsAt: Date;
}

/** Sort and union one interval set (overlap or touch merge). */
export function unionIntervals(intervals: readonly Interval[]): Interval[] {
  const sorted = [...intervals].sort(
    (a, b) =>
      a.startsAt.getTime() - b.startsAt.getTime() || a.endsAt.getTime() - b.endsAt.getTime(),
  );
  const union: Interval[] = [];
  for (const interval of sorted) {
    const last = union[union.length - 1];
    if (last !== undefined && interval.startsAt.getTime() <= last.endsAt.getTime()) {
      if (interval.endsAt.getTime() > last.endsAt.getTime()) last.endsAt = interval.endsAt;
    } else {
      union.push({ startsAt: interval.startsAt, endsAt: interval.endsAt });
    }
  }
  return union;
}

/**
 * The intersection of two interval sets, cut to `[window.from, window.to)`,
 * starts ascending, the first {@link SLOT_PROPOSAL_MAX}. Pure instant calculus:
 * both sides are unioned first so a split row and a whole row read the same.
 */
export function intersectIntervals(
  left: readonly Interval[],
  right: readonly Interval[],
  window: { from: Date; to: Date },
): Interval[] {
  const result: Interval[] = [];
  const clip = (value: number) =>
    Math.min(Math.max(value, window.from.getTime()), window.to.getTime());
  for (const a of unionIntervals(left)) {
    for (const b of unionIntervals(right)) {
      const startsAt = clip(Math.max(a.startsAt.getTime(), b.startsAt.getTime()));
      const endsAt = clip(Math.min(a.endsAt.getTime(), b.endsAt.getTime()));
      if (endsAt > startsAt)
        result.push({ startsAt: new Date(startsAt), endsAt: new Date(endsAt) });
    }
  }
  return unionIntervals(result).slice(0, SLOT_PROPOSAL_MAX);
}

/** The per-slot word (D-139): inside, outside, or unknown while nothing is registered. */
export function candidateAvailabilityFit(
  interval: { startsAt: Date; endsAt: Date | null },
  candidateSlots: readonly Interval[],
): CandidateAvailabilityFit {
  if (candidateSlots.length === 0) return "unknown";
  return interviewSlotWithinAvailability(interval, candidateSlots) ? "within" : "outside";
}
