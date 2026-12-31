import {
  compareJobToDesires,
  type JobComparison,
  type JobComparisonPosting,
  type JobComparisonPrefs,
  jobLocationsOf,
  type OccupationRefNamed,
  resolveDesiredSalaryRows,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import type { ComparisonVerdict } from "../components/candidate-journey-labels";
import { locationPreferenceLabel } from "../components/location-labels";
import { salaryAmountLabel } from "../components/salary-labels";
import { officeFrequencyRangeLabel } from "../components/ui/office-frequency-range";

/**
 * Decision-detail comparison table. This pure function combines candidate preferences × posting facts into
 * rows for item / candidate preference / counterpart / verdict. The VERDICTS come from the schema's one
 * derivation (`compareJobToDesires` — the match card's chips and the patrol digest fold the same
 * verdicts); this module owns only the two text columns. Indeterminate or missing data becomes a
 * clarification point for the agent. SQL remains the sole owner of count/matching semantics; this function
 * only renders evidence.
 */

export interface ComparisonRow {
  key: "salary" | "workstyle" | "occupation" | "location";
  mine: string;
  theirs: string;
  verdict: ComparisonVerdict;
}

/** The person's side, its desired occupations already carrying the viewer's-language names (the loader's fill). */
export type ComparisonPrefs = Omit<JobComparisonPrefs, "desiredOccupations"> & {
  desiredOccupations?: OccupationRefNamed[];
};

/** Project a filled resume document onto the comparison-preference fragment (decision detail + proposal cards). */
export function comparisonPrefsOf(resume: {
  desiredSalaries?: ComparisonPrefs["desiredSalaries"];
  desiredOfficeFrequency?: ComparisonPrefs["desiredOfficeFrequency"];
  desiredLocations?: ComparisonPrefs["desiredLocations"];
  desiredOccupations?: ComparisonPrefs["desiredOccupations"];
}): ComparisonPrefs {
  return {
    desiredSalaries: resume.desiredSalaries,
    desiredOfficeFrequency: resume.desiredOfficeFrequency,
    desiredLocations: resume.desiredLocations,
    desiredOccupations: resume.desiredOccupations,
  };
}

export type ComparisonPosting = JobComparisonPosting;

/** `verdicts` is `compareJobToDesires(prefs, posting)` over the same pair. */
interface DesireComparison {
  prefs: ComparisonPrefs;
  posting: ComparisonPosting;
  verdicts: JobComparison;
}

function salaryRow(
  t: TFunction,
  locale: string,
  { prefs, posting, verdicts }: DesireComparison,
): ComparisonRow {
  const rows = resolveDesiredSalaryRows(prefs);
  const base = posting.baseSalary;
  const unit = base?.unit ?? "YEAR";
  const mine =
    rows.length === 0
      ? t("decisions:comparison.unset")
      : rows
          .map((row) =>
            t("decisions:comparison.salaryFloor", {
              amount: salaryAmountLabel(t, locale, row.currency, row.min),
            }),
          )
          .join(t("decisions:comparison.listSeparator"));
  let theirs = t("decisions:comparison.undisclosed");
  const isSalaryDisclosed =
    base !== undefined && (base.min !== undefined || base.max !== undefined);
  if (isSalaryDisclosed) {
    const currency = base.currency;
    const bound = (value: number) => salaryAmountLabel(t, locale, currency, value);
    const band =
      base.min !== undefined && base.max !== undefined
        ? t("decisions:comparison.salaryRange", { min: bound(base.min), max: bound(base.max) })
        : base.min !== undefined
          ? t("decisions:comparison.salaryFloor", { amount: bound(base.min) })
          : t("decisions:comparison.salaryCeiling", {
              // biome-ignore lint/style/noNonNullAssertion: the branch guarantees max
              amount: bound(base.max!),
            });
    theirs =
      unit === "MONTH"
        ? t("decisions:comparison.salaryMonthly", { band })
        : unit === "HOUR"
          ? t("decisions:comparison.salaryHourly", { band })
          : band;
  }
  return { key: "salary", mine, theirs, verdict: verdicts.salary };
}

function workstyleRow(t: TFunction, { prefs, posting, verdicts }: DesireComparison): ComparisonRow {
  const remoteLabels = {
    none: t("decisions:remote.none"),
    hybrid: t("decisions:remote.hybrid"),
    full: t("decisions:remote.full"),
  } as const;
  return {
    key: "workstyle",
    mine: officeFrequencyRangeLabel(t, prefs.desiredOfficeFrequency),
    theirs:
      posting.remote === undefined
        ? t("decisions:comparison.undisclosed")
        : remoteLabels[posting.remote],
    verdict: verdicts.workstyle,
  };
}

function occupationRow(
  t: TFunction,
  { prefs, posting, verdicts }: DesireComparison,
): ComparisonRow {
  const desired = prefs.desiredOccupations ?? [];
  const jobEntries = posting.occupations ?? [];
  const mine =
    desired.length === 0
      ? t("decisions:comparison.noPreference")
      : desired.map((entry) => entry.name).join(t("decisions:comparison.listSeparator"));
  // The posting side arrives through the decision contract, whose reference
  // keeps the canonical `{ id, name? }`; the loader has filled every name
  // through the one display rule, and the number is that rule's own last
  // stage — never a second spelling.
  const theirs =
    jobEntries.length === 0
      ? posting.title
      : jobEntries
          .map((entry) => entry.name ?? entry.id)
          .join(t("decisions:comparison.listSeparator"));
  return { key: "occupation", mine, theirs, verdict: verdicts.occupation };
}

function locationRow(
  t: TFunction,
  locale: string,
  { prefs, posting, verdicts }: DesireComparison,
): ComparisonRow {
  const desired = prefs.desiredLocations ?? [];
  // The read-through list; the containment judgment is the SHARED on-site
  // mirror (onSiteWithinLocations) — never a local re-spelling, so the table
  // can never split from the frame predicates over overlap semantics.
  const locations = jobLocationsOf(posting);
  const mine =
    desired.length === 0
      ? t("decisions:comparison.noPreference")
      : desired
          .map((entry) => locationPreferenceLabel(t, locale, entry))
          .join(t("decisions:comparison.listSeparator"));
  const theirs =
    locations.length === 0
      ? t("decisions:comparison.undisclosed")
      : locations
          .map((entry) => locationPreferenceLabel(t, locale, entry))
          .join(t("decisions:comparison.listSeparator"));
  return { key: "location", mine, theirs, verdict: verdicts.location };
}

/**
 * Fixed four-row comparison table shared by the decision seats and cards: salary, work arrangement/office frequency,
 * occupation, and location.
 */
export function buildComparisonRows(
  t: TFunction,
  locale: string,
  prefs: ComparisonPrefs,
  posting: ComparisonPosting,
): ComparisonRow[] {
  const verdicts = compareJobToDesires(prefs, posting);
  return [
    salaryRow(t, locale, { prefs, posting, verdicts }),
    workstyleRow(t, { prefs, posting, verdicts }),
    occupationRow(t, { prefs, posting, verdicts }),
    locationRow(t, locale, { prefs, posting, verdicts }),
  ];
}
