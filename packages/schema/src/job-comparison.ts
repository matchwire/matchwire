import type { CandidateProfile } from "./candidate";
import { jobLocationsOf, type JobPosting } from "./job";
import { onSiteWithinLocations, salaryWithinFacet } from "./job-search";
import { officeFrequencyMatchesRemote } from "./office-frequency";
import { resolveDesiredSalaryRows } from "./salary-rows";

/**
 * Compute evidence once so screens and connected agents show the same verdict for a pair.
 * SQL still determines which pairs match.
 */

/** The verdict vocabulary: four match states and two disclosure gaps. Disclosure gaps never masquerade as a match. */
export const JOB_COMPARISON_VERDICTS = [
  "inside",
  "match",
  "outside",
  "confirm",
  "undisclosed",
  "unknown",
] as const;
export type JobComparisonVerdict = (typeof JOB_COMPARISON_VERDICTS)[number];

/** The four compared axes, in the table's fixed order. */
export const JOB_COMPARISON_AXES = ["salary", "workstyle", "occupation", "location"] as const;
export type JobComparisonAxis = (typeof JOB_COMPARISON_AXES)[number];

/** The person's side: the four desire fields of the profile. */
export type JobComparisonPrefs = Pick<
  CandidateProfile,
  "desiredSalaries" | "desiredOfficeFrequency" | "desiredLocations" | "desiredOccupations"
>;

/** The posting's side: the facts the four axes read. */
export type JobComparisonPosting = Pick<
  JobPosting,
  "title" | "baseSalary" | "remote" | "jobLocation" | "jobLocations" | "occupations"
>;

export type JobComparison = Record<JobComparisonAxis, JobComparisonVerdict>;

const occupationIds = (entries: readonly { id: string }[]): Set<string> =>
  new Set(entries.map((entry) => entry.id));

/**
 * Salary mirrors SQL's `jobWithinDesiredSalaries` normalization (upper bound
 * first, MONTH×12, HOUR incomparable, strict currency): the posting's band
 * reaching the desire's floor is inside, short of it outside; an undisclosed
 * band is `undisclosed`, an incomparable one `unknown`.
 */
function salaryVerdict(
  prefs: JobComparisonPrefs,
  posting: JobComparisonPosting,
): JobComparisonVerdict {
  const rows = resolveDesiredSalaryRows(prefs);
  const base = posting.baseSalary;
  const unit = base?.unit ?? "YEAR";
  const isUndisclosedBand =
    base === undefined || (base.min === undefined && base.max === undefined);
  if (isUndisclosedBand) return "undisclosed";
  if (rows.length === 0 || unit === "HOUR") return "unknown";
  const row = rows.find((entry) => entry.currency === base.currency);
  if (row === undefined) return "unknown";
  return salaryWithinFacet(base, row) ? "inside" : "outside";
}

/** Work arrangement reuses the canonical office-frequency predicate; `confirm_point` is a point to confirm. */
function workstyleVerdict(
  prefs: JobComparisonPrefs,
  posting: JobComparisonPosting,
): JobComparisonVerdict {
  if (posting.remote === undefined) return "undisclosed";
  const match = officeFrequencyMatchesRemote(prefs.desiredOfficeFrequency, posting.remote);
  return match === "match" ? "match" : match === "confirm_point" ? "confirm" : "outside";
}

/**
 * Occupation: a shared occupation number is a match; two sets that do not
 * intersect are outside. A posting without occupations offers nothing to
 * compare; an empty desire matches.
 */
function occupationVerdict(
  prefs: JobComparisonPrefs,
  posting: JobComparisonPosting,
): JobComparisonVerdict {
  const desired = prefs.desiredOccupations ?? [];
  const jobEntries = posting.occupations ?? [];
  if (jobEntries.length === 0) return "unknown";
  if (desired.length === 0) return "match";
  const theirs = occupationIds(jobEntries);
  return [...occupationIds(desired)].some((id) => theirs.has(id)) ? "match" : "outside";
}

/** Location: the shared on-site containment mirror (`onSiteWithinLocations`) decides; no desire matches. */
function locationVerdict(
  prefs: JobComparisonPrefs,
  posting: JobComparisonPosting,
): JobComparisonVerdict {
  const desired = prefs.desiredLocations ?? [];
  const locations = jobLocationsOf(posting);
  if (locations.length === 0) return "undisclosed";
  if (desired.length === 0) return "match";
  return onSiteWithinLocations(locations, desired) ? "match" : "outside";
}

/** The four verdicts of one posting against one person's desires. */
export function compareJobToDesires(
  prefs: JobComparisonPrefs,
  posting: JobComparisonPosting,
): JobComparison {
  return {
    salary: salaryVerdict(prefs, posting),
    workstyle: workstyleVerdict(prefs, posting),
    occupation: occupationVerdict(prefs, posting),
    location: locationVerdict(prefs, posting),
  };
}

/**
 * The match card's fit vocabulary (ADR-0235 §2, D-087): the six verdicts
 * map to `fit` (inside or match), `near` (a point to confirm),
 * `out` (outside), and `none` for an axis the posting leaves
 * undisclosed or incomparable, which shows no chip at all.
 */
export const MATCH_FIT_VALUES = ["fit", "near", "out", "none"] as const;
export type MatchFit = (typeof MATCH_FIT_VALUES)[number];

export function matchFitOf(verdict: JobComparisonVerdict): MatchFit {
  switch (verdict) {
    case "inside":
    case "match":
      return "fit";
    case "confirm":
      return "near";
    case "outside":
      return "out";
    case "undisclosed":
    case "unknown":
      return "none";
  }
}

/** Per-axis fit of one posting against one person's desires — the match card's four chips. */
export type MatchFitByAxis = Record<JobComparisonAxis, MatchFit>;

export function judgeMatchFit(
  prefs: JobComparisonPrefs,
  posting: JobComparisonPosting,
): MatchFitByAxis {
  const comparison = compareJobToDesires(prefs, posting);
  return {
    salary: matchFitOf(comparison.salary),
    workstyle: matchFitOf(comparison.workstyle),
    occupation: matchFitOf(comparison.occupation),
    location: matchFitOf(comparison.location),
  };
}
