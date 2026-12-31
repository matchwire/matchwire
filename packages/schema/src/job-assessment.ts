import { z } from "zod";
import { type JobPosting, jobLocationsOf } from "./job";
import type { JobFrame } from "./job-frame";
import {
  occupationsWithinFacet,
  onSiteWithinLocations,
  remoteWithinOfficeModes,
  remoteWithinRegions,
  salaryWithinFacet,
} from "./job-search";

/**
 * Comparison with preferences — the per-axis verdict fold: the job posting read against the candidate's
 * four-axis frame, one verdict per axis, for the job-posting rail's comparison table. The verdicts COMPOSE the
 * audited frame-predicate TS mirrors in `job-search.ts` (`occupationsWithinFacet` / `salaryWithinFacet` /
 * `remoteWithinOfficeModes` / `remoteWithinRegions` / `onSiteWithinLocations`) — never a second matching
 * implementation — so the table and the frame count (`countPublishedJobsInFrame` / `listPublishedJobsInFrame`,
 * `packages/db/src/job-frame.ts`) read the SAME facts.
 *
 * THE invariant, pinned by `predicate-alignment.integration.test.ts` (SQL ≡ TS ≡ verdict, row by row): for
 * every axis, `verdict !== "outside"` ⇔ the axis's SQL frame predicate admits the posting. `"no_condition"` and
 * the within verdicts are both IN the count; only `"outside"` is out.
 *
 * `"no_condition"` deliberately covers every arm where the predicate is lenient WITHOUT a real comparison:
 * the posting is undisclosed, salary is hourly, no row exists for the currency, or the candidate stated no
 * preference. The posting stays in the count, but the table never claims `inside` for a comparison that never
 * happened, keeping the result honest on the low side.
 */

/** Occupation verdict: match/outside. Matching is set intersection, so `inside` would be misleading. */
export const FRAME_OCCUPATION_VERDICTS = ["no_condition", "match", "outside"] as const;
export type FrameOccupationVerdict = (typeof FRAME_OCCUPATION_VERDICTS)[number];

/** Location verdict — `inside_remote` means outside the desired region but reachable by full remote work. */
export const FRAME_LOCATION_VERDICTS = [
  "no_condition",
  "inside",
  "inside_remote",
  "outside",
] as const;
export type FrameLocationVerdict = (typeof FRAME_LOCATION_VERDICTS)[number];

/** Annual-salary verdict. */
export const FRAME_SALARY_VERDICTS = ["no_condition", "inside", "outside"] as const;
export type FrameSalaryVerdict = (typeof FRAME_SALARY_VERDICTS)[number];

/** Work-style (office-frequency) verdict. */
export const FRAME_WORKSTYLE_VERDICTS = ["no_condition", "inside", "outside"] as const;
export type FrameWorkstyleVerdict = (typeof FRAME_WORKSTYLE_VERDICTS)[number];

/**
 * The four-axis verdict row set of the comparison table.
 *
 * The comparison table and {@link assessJobAgainstFrame} share the same vocabulary.
 */
export const jobFrameAssessmentSchema = z.strictObject({
  occupation: z.enum(FRAME_OCCUPATION_VERDICTS),
  location: z.enum(FRAME_LOCATION_VERDICTS),
  salary: z.enum(FRAME_SALARY_VERDICTS),
  workstyle: z.enum(FRAME_WORKSTYLE_VERDICTS),
});

export type JobFrameAssessment = z.infer<typeof jobFrameAssessmentSchema>;

/**
 * The four frame axes in canonical order — the assessment row set's key list
 * as a VALUE, for readers that iterate or name an axis (the frame
 * consultation's tiebreak order reads this array left to right). The type
 * gate below forces this member set to equal `keyof JobFrameAssessment`, so
 * a fifth axis refuses to compile until its token lands here.
 */
export const JOB_FRAME_AXES = ["occupation", "location", "salary", "workstyle"] as const;
export type JobFrameAxis = (typeof JOB_FRAME_AXES)[number];

type AxesAreExhaustive = [keyof JobFrameAssessment] extends [JobFrameAxis]
  ? [JobFrameAxis] extends [keyof JobFrameAssessment]
    ? true
    : never
  : never;
const _axesAreExhaustive: AxesAreExhaustive = true;
void _axesAreExhaustive;

function assessOccupation(
  occupations: JobPosting["occupations"],
  uris: readonly string[],
): FrameOccupationVerdict {
  if (uris.length === 0) return "no_condition";
  // A stated preference × an unclassified posting (no canonical entries) is OUT, remaining conservative when
  // classification is unavailable.
  return occupationsWithinFacet(occupations, uris) ? "match" : "outside";
}

function assessLocation(posting: JobPosting, frame: JobFrame): FrameLocationVerdict {
  if (frame.locations.length === 0) return "no_condition";
  // On-site containment delegates to the ONE exported mirror of
  // `jobWithinDesiredLocations`' arm (a), shared from job-search.ts so the
  // facet fold and this assessment never grow separate location mirrors.
  if (onSiteWithinLocations(jobLocationsOf(posting), frame.locations)) return "inside";
  // Full remote reaches outside the desired region only when `applicantLocation` admits that country.
  // A missing `applicantLocation` fails closed, exactly as the shared mirror does.
  if (remoteWithinRegions(posting, frame.locations)) return "inside_remote";
  return "outside";
}

function assessSalary(
  baseSalary: JobPosting["baseSalary"],
  rows: JobFrame["salaryRows"],
): FrameSalaryVerdict {
  if (rows.length === 0) return "no_condition";
  // The lenient arms of `jobWithinDesiredSalaries` — within the count, but no comparison happened, so the
  // verdict must not claim inside: undisclosed, min+max absent, HOUR (never annualized), and a currency without
  // a row.
  if (
    baseSalary === undefined ||
    (baseSalary.max ?? baseSalary.min) === undefined ||
    baseSalary.unit === "HOUR"
  )
    return "no_condition";
  const row = rows.find((entry) => entry.currency === baseSalary.currency);
  if (row === undefined) return "no_condition";
  // The one real comparison delegates to the ONE audited mirror.
  return salaryWithinFacet(baseSalary, row) ? "inside" : "outside";
}

const REMOTE_MODES = ["none", "hybrid", "full"] as const;

function hasAllRemoteModes(modes: JobFrame["officeModes"]) {
  return modes.none && modes.hybrid && modes.full;
}

function assessWorkstyle(
  remote: JobPosting["remote"],
  modes: JobFrame["officeModes"],
): FrameWorkstyleVerdict {
  if (hasAllRemoteModes(modes)) return "no_condition";
  // ABSENT remote (undisclosed) is always within the frame (E12), but no comparison happened, so the verdict is
  // `no_condition`, never `inside`.
  if (remote === undefined) return "no_condition";
  return remoteWithinOfficeModes(
    remote,
    REMOTE_MODES.filter((mode) => modes[mode]),
  )
    ? "inside"
    : "outside";
}

/**
 * THE comparison-table fold: one posting read against one frame, four verdicts. Pure and total; composes the
 * frame-predicate mirrors only (see the module docblock for the `verdict !== "outside"` ⇔ predicate invariant
 * and the `"no_condition"` honesty rule).
 */
export function assessJobAgainstFrame(posting: JobPosting, frame: JobFrame): JobFrameAssessment {
  return {
    occupation: assessOccupation(posting.occupations, frame.occupations),
    location: assessLocation(posting, frame),
    salary: assessSalary(posting.baseSalary, frame.salaryRows),
    workstyle: assessWorkstyle(posting.remote, frame.officeModes),
  };
}
