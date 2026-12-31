import {
  type CandidatePostingAssessment,
  type CandidateProfile,
  candidateProfileSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
  type JobPosting,
  jobPostingSchema,
} from "@matchwire/schema";

/**
 * The posting → candidate-facet alignment's one table, read by the integration
 * lane's SQL walk and the unit lane's per-polarity rows alike.
 */

export const posting = (overrides: Partial<JobPosting> = {}): JobPosting =>
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Alignment Fixture",
    description: "Mapping consistency fixture posting.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });

export const profile = (
  name: string,
  overrides: Partial<CandidateProfile> = {},
): CandidateProfile =>
  candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name },
    ...overrides,
  });

/**
 * The correspondence table: per axis, which display verdicts mean
 * "the SQL predicate EXCLUDES this candidate". `"outside"` excludes on every
 * axis (a real declared mismatch); `"not_declared"` excludes ONLY on the two
 * fail-closed predicate axes (occupation, location — the count keeps its
 * polarity, the display stops calling the unknown a mismatch); the lenient
 * arms (`"no_condition"`, `"no_row_for_currency"`, and salary/workstyle
 * `"not_declared"`) admit. Employment is a lenient axis whose roles are
 * REVERSED: its `"not_declared"` is the POSTING's silence (facet key absent —
 * vacuously admitted), so only `"outside"` excludes there too. Restated
 * independently of the fold so a fold change must re-argue this table, not
 * silently ride it.
 */
export const SQL_EXCLUDING_VERDICTS: {
  [Axis in keyof CandidatePostingAssessment]: readonly CandidatePostingAssessment[Axis][];
} = {
  occupation: ["outside", "not_declared"],
  location: ["outside", "not_declared"],
  salary: ["outside"],
  workstyle: ["outside"],
  employment: ["outside"],
};

export const sqlAdmitsByTable = (assessment: CandidatePostingAssessment): boolean =>
  !(
    SQL_EXCLUDING_VERDICTS.occupation.includes(assessment.occupation) ||
    SQL_EXCLUDING_VERDICTS.location.includes(assessment.location) ||
    SQL_EXCLUDING_VERDICTS.salary.includes(assessment.salary) ||
    SQL_EXCLUDING_VERDICTS.workstyle.includes(assessment.workstyle) ||
    SQL_EXCLUDING_VERDICTS.employment.includes(assessment.employment)
  );
