import { z } from "zod";
// Type-only import: candidate.ts value-imports this module's schema, so a
// value import here would create a runtime cycle — the type erases instead.
import type { RemoteWork } from "./candidate";

/**
 * Work-style model — a six-step ordinal scale of office frequency.
 *
 * The model captures the continuous quantity "how often can I come to the office", rather than a coarse mode
 * choice. The canonical value is the ACCEPTED RANGE on this ordered 6-level scale, both ends inclusive — a
 * candidate picks the endpoints, and a non-contiguous selection is structurally unrepresentable. Absent = no
 * preference.
 *
 * The job side deliberately stays the 3-value `remote` classification (E12 — no day-count structure exists in
 * postings), so this module also owns the ONE shared mapping from a range to a posting's `remote` value ({@link
 * officeFrequencyMatchesRemote}). The mapping is
 * predicate/evidence-table only: nothing here feeds content-RRF ranking (ADR-0072/0104).
 */

/**
 * The ordered scale, most remote-leaning first. ORDER IS MEANING — the ordinal ({@link officeFrequencyIndex})
 * is what the mapping, the range component, and the count predicates share. ja display labels live in the UI
 * catalog (`apps/web/app/locales/<locale>/workstyle.json`), never here: 1. no office attendance, 2. several times
 * a month, 3. one or two days a week, 4. three or four days a week, 5. daily attendance with the ability to work
 * remotely when needed, 6. mandatory daily attendance is acceptable.
 */
export const OFFICE_FREQUENCY_LEVELS = [
  "remote_only",
  "office_monthly",
  "office_1_2_days",
  "office_3_4_days",
  "office_daily_remote_ok",
  "office_daily",
] as const;

export type OfficeFrequencyLevel = (typeof OFFICE_FREQUENCY_LEVELS)[number];

export const officeFrequencyLevelSchema = z
  .enum(OFFICE_FREQUENCY_LEVELS)
  .describe(
    'One step on the ordered office-frequency scale, most remote-leaning first: "remote_only" (no office attendance), "office_monthly" (several times a month), "office_1_2_days" (one or two days a week), "office_3_4_days" (three or four days a week), "office_daily_remote_ok" (daily attendance with the ability to work remotely when needed), "office_daily" (mandatory daily attendance is acceptable). Other values are rejected.',
  );

/**
 * The typed ordinal of a level on the scale — the ONE shared ordinal for the mapping, the range component, and
 * the SQL predicates.
 */
export function officeFrequencyIndex(level: OfficeFrequencyLevel): number {
  return OFFICE_FREQUENCY_LEVELS.indexOf(level);
}

export const desiredOfficeFrequencySchema = z
  .strictObject({
    min: officeFrequencyLevelSchema.describe(
      "The most remote-leaning end of the accepted range (inclusive).",
    ),
    max: officeFrequencyLevelSchema.describe(
      "The most office-leaning end of the accepted range (inclusive).",
    ),
  })
  .refine((range) => officeFrequencyIndex(range.min) <= officeFrequencyIndex(range.max), {
    message: "min must not be more office-leaning than max",
    path: ["min"],
  })
  .describe(
    "Desired office frequency: the accepted CONTIGUOUS range on the ordered 6-level office-frequency scale, given by its two ends — min = most remote-leaning, max = most office-leaning, both inclusive. Absent = no constraint on this axis.",
  );

export type DesiredOfficeFrequency = z.infer<typeof desiredOfficeFrequencySchema>;

/**
 * The whole scale as a range — the candidate faces' spelling of "no condition on this axis". A desired
 * range is always a range: the conditions page and the search band both hold this value where the person
 * has stated nothing, and a single selected step pressed again returns here. The predicates agree: the
 * three posting modes all match it ({@link officeFrequencyRemoteModes}), the same answer as no range.
 */
export const FULL_OFFICE_FREQUENCY: DesiredOfficeFrequency = {
  min: "remote_only",
  max: "office_daily",
};

/**
 * Verdict vocabulary of {@link officeFrequencyMatchesRemote}. Deliberately a third VALUE, not a boolean side
 * channel: consumers count only `"match"`, and route `"confirm_point"` to the decision evidence table's
 * confirmation-point row — one value carries both the verdict and the count semantics.
 */
export type OfficeFrequencyMatch = "match" | "no_match" | "confirm_point";

/**
 * The mode mapping — the single shared table:
 *
 * | posting `remote`   | verdict                                                      |
 * | ------------------ | ------------------------------------------------------------ |
 * | (no range)         | `"match"` — no preference                                      |
 * | absent (undisclosed) | `"match"` — honest about the axis carrying no constraint (E12) |
 * | `"full"`           | range contains level 1 or 2 (`idx(min) <= 1`) → `"match"`     |
 * | `"hybrid"`         | range intersects levels 2–5 (idx 1..4) → `"match"`            |
 * | `"none"`           | range contains level 6 (`idx(max) === 5`) → `"match"`; range stops |
 * |                    | at level 5 (`idx(max) === 4`) → `"confirm_point"`; else `"no_match"` |
 *
 * `"confirm_point"` is EXCLUSIVE to the range-ending-at-level-5 × `"none"` cell. Exceptional work-from-home
 * availability has no structured slot in postings, so the agents confirm it during alignment instead of
 * counting the posting as a match.
 */
export function officeFrequencyMatchesRemote(
  range: DesiredOfficeFrequency | undefined,
  remote: RemoteWork | undefined,
): OfficeFrequencyMatch {
  if (range === undefined || remote === undefined) return "match";
  const min = officeFrequencyIndex(range.min);
  const max = officeFrequencyIndex(range.max);
  switch (remote) {
    case "full":
      return min <= 1 ? "match" : "no_match";
    case "hybrid":
      return min <= 4 && max >= 1 ? "match" : "no_match";
    case "none": {
      if (max === 5) return "match";
      return max === 4 ? "confirm_point" : "no_match";
    }
  }
}

/**
 * The three posting `remote` modes as inclusive ordinal intervals on the scale — the ONE table the
 * "match" cells of {@link officeFrequencyMatchesRemote} already encode (`full` ⇔ the range reaches
 * levels 1–2, `hybrid` ⇔ it meets levels 2–5, `none` ⇔ it contains level 6) and the search facet's
 * implied ranges restate (`desiredOfficeFrequencyIntersects`, `@matchwire/db`). Named here so the
 * job-conditions lane's containment reading ({@link officeFrequencyWithinRemote}) and its SQL twin
 * (`jobConditionRejectSql`) read the same three intervals instead of re-deriving them; the
 * unit suite pins the constant against the acceptance table's "match" verdicts.
 */
export const REMOTE_MODE_LEVEL_RANGES: Readonly<
  Record<RemoteWork, readonly [lo: number, hi: number]>
> = {
  full: [0, 1],
  hybrid: [1, 4],
  none: [5, 5],
};

/**
 * CONTAINMENT, not acceptance: true ⇔ EVERY level of the candidate's desired range lies in
 * the union of the given modes' intervals ({@link REMOTE_MODE_LEVEL_RANGES}). The job-conditions lane
 * reads a candidate's WISH — a request for fully remote work means remote only, so a
 * `{remote_only..office_daily}` range (happy with anything) is NOT within `["full"]`, where the
 * acceptance reading ({@link officeFrequencyMatchesRemote}, `idx(min) <= 1`) would have said "match".
 * A range stopping at level 5 is not within `["none"]` (`[5,5]`) — the acceptance table's
 * `confirm_point` cell is a plain false here. Modes may combine: `["hybrid", "none"]` covers
 * `{office_monthly..office_daily}` because the intervals abut. An empty mode list contains nothing.
 * The candidate side's same predicate field is an exact match on the posting's single value — the
 * asymmetry is the data's (a wish is a range, a posting is one value).
 */
export function officeFrequencyWithinRemote(
  range: DesiredOfficeFrequency,
  modes: readonly RemoteWork[],
): boolean {
  const lo = officeFrequencyIndex(range.min);
  const hi = officeFrequencyIndex(range.max);
  for (let level = lo; level <= hi; level += 1) {
    const covered = modes.some((mode) => {
      const [modeLo, modeHi] = REMOTE_MODE_LEVEL_RANGES[mode];
      return level >= modeLo && level <= modeHi;
    });
    if (!covered) return false;
  }
  return true;
}

/**
 * The job-side write mirror uses the following mapping:
 * a posting that stores an `officeFrequency` range mirrors
 * it into the legacy 3-value `remote` classification on every save, so the
 * existing readers (job-frame, the comparison predicates, JSON-LD) keep working.
 *
 * | range                          | `remote`   |
 * | --------------------------- | ---------- |
 * | max ≤ level 2 (`idx(max) <= 1`) | `"full"`   |
 * | min ≥ level 5 (`idx(min) >= 4`) | `"none"`   |
 * | anything else                  | `"hybrid"` |
 */
export function officeFrequencyRangeToRemote(range: DesiredOfficeFrequency): RemoteWork {
  if (officeFrequencyIndex(range.max) <= 1) return "full";
  if (officeFrequencyIndex(range.min) >= 4) return "none";
  return "hybrid";
}

/**
 * The range is precomputed as one boolean per posting `remote` mode, each DEFINED as
 * `officeFrequencyMatchesRemote === "match"` (so `confirm_point` yields `none: false` — confirmation points are
 * never counted; their exposure is the decision evidence table's job). The SQL side lowers this to
 * `remote IS NULL OR remote IN (<allowed modes>)` — NULL (undisclosed) is always in scope.
 */
export function officeFrequencyRemoteModes(range: DesiredOfficeFrequency | undefined): {
  none: boolean;
  hybrid: boolean;
  full: boolean;
} {
  return {
    none: officeFrequencyMatchesRemote(range, "none") === "match",
    hybrid: officeFrequencyMatchesRemote(range, "hybrid") === "match",
    full: officeFrequencyMatchesRemote(range, "full") === "match",
  };
}
