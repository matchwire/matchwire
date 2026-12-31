import {
  currenciesOfLocations,
  deriveOpenToSideJob,
  deriveOpenToWork,
  type OccupationRefNamed,
  type DesiredOfficeFrequency,
  type DesiredSalaryRow,
  type EmploymentType,
  MOBILITY_LEVELS,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { sideJobDesireLabel } from "../intent-labels";
import { locationPreferenceLabel } from "../location-labels";
import { profileEmploymentTypeLabels } from "../profile-labels";
import { salaryAmountLabel } from "../salary-labels";
import { cn, STANDALONE_LINK_CLASSES } from "../ui/cn";
import { officeFrequencyRangeLabel } from "../ui/office-frequency-range";
import { CONDITIONS_EMPLOYMENT_TYPE_ORDER } from "./conditions-module";

/**
 * Right rail explaining how the agent will act with the current settings. Every
 * state is derived from draft values. It shows mobility-derived behavior plus
 * disclosure and condition rows, and closes with a link into Search. A state
 * row stays a row: the label keeps its floor and takes up to half the row,
 * folding inside its own box past that; the value takes the rest.
 */

/**
 * Four-state derivation, private to this rail: out-of-vocabulary values (empty
 * string = unset, legacy deviations) get their own explanation instead of
 * borrowing `not_looking`'s "rests" copy — the agent is equally idle either
 * way (`deriveOpenToWork` is unchanged), but "you chose to pause" and "you
 * have not chosen yet" are different truths.
 */
function derivedLevel(mobility: string): (typeof MOBILITY_LEVELS)[number] | "unset" {
  return (MOBILITY_LEVELS as readonly string[]).includes(mobility)
    ? (mobility as (typeof MOBILITY_LEVELS)[number])
    : "unset";
}

/** Static enumeration keeps every key visible to the i18n extractor. */
function derivedTitle(t: TFunction, mobility: string, sideJobOnly: boolean): string {
  // The agent still runs for side jobs, so this state takes precedence over resting
  // and unset (PRD, state rules).
  if (sideJobOnly) return t("conditions:derived.side_job_only.title");
  switch (derivedLevel(mobility)) {
    case "unset":
      return t("conditions:derived.unset.title");
    case "not_looking":
      return t("conditions:derived.not_looking.title");
    case "open_to_move":
      return t("conditions:derived.open_to_move.title");
    case "actively_looking":
      return t("conditions:derived.actively_looking.title");
  }
}

function derivedBody(t: TFunction, mobility: string, sideJobOnly: boolean): string {
  if (sideJobOnly) return t("conditions:derived.side_job_only.body");
  switch (derivedLevel(mobility)) {
    case "unset":
      return t("conditions:derived.unset.body");
    case "not_looking":
      return t("conditions:derived.not_looking.body");
    case "open_to_move":
      return t("conditions:derived.open_to_move.body");
    case "actively_looking":
      return t("conditions:derived.actively_looking.body");
  }
}

export interface ConditionsRailProps {
  /** Client-side mobility value being edited; an empty string means unset. */
  mobility: string;
  /**
   * Mirror edits in chip order. When the candidate selects `not_looking`, only the
   * editor explains why the choices are unused.
   */
  desiredEmploymentTypes: EmploymentType[];
  /** Client-side side-job desire being edited; undefined means unset. */
  sideJobDesire: string | undefined;
  /** The desired occupations with their viewer's-language names (the loader's fill, D-119). */
  occupations: OccupationRefNamed[];
  locations: string[];
  salaryRows: DesiredSalaryRow[];
  officeFrequency: DesiredOfficeFrequency | undefined;
  /**
   * Whether the candidate finished onboarding (`shell.onboarded`). While false,
   * the first-run gate bounces `/search`, so the search link is omitted. Hosts
   * outside the candidate shell omit it.
   */
  onboarded?: boolean;
}

function RailRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline gap-2">
      <span className="min-w-rail-label max-w-1/2 shrink-0 wrap-break-word text-fg-faint text-sub">
        {label}
      </span>
      <span className="min-w-0 wrap-anywhere text-fg text-meta">{children}</span>
    </div>
  );
}

function isDisclosureOn(outward: boolean, sideJobOpen: boolean) {
  return outward || sideJobOpen;
}

function desiredEmploymentText(
  t: TFunction<"conditions", undefined>,
  desiredEmploymentTypes: ("FULL_TIME" | "PART_TIME" | "CONTRACTOR" | "TEMPORARY" | "INTERN")[],
) {
  const employmentLabels = profileEmploymentTypeLabels(t);
  const employmentText = CONDITIONS_EMPLOYMENT_TYPE_ORDER.filter((type) =>
    desiredEmploymentTypes.includes(type),
  )
    .map((type) => employmentLabels[type])
    .join(t("rail.join"));
  return employmentText;
}

export function ConditionsRail({
  mobility,
  desiredEmploymentTypes,
  sideJobDesire,
  occupations,
  locations,
  salaryRows,
  officeFrequency,
  onboarded = true,
}: ConditionsRailProps) {
  const { t, i18n } = useTranslation("conditions");
  const locale = i18n.language;
  const outward = deriveOpenToWork(mobility);
  const sideJobOpen = deriveOpenToSideJob(sideJobDesire);
  const sideJobOnly = !outward && sideJobOpen;

  // The module's chip order and the profile catalog's display names — the
  // rail never spells an employment type itself (design README §11).
  const employmentText = desiredEmploymentText(t, desiredEmploymentTypes);

  // The viewer's-language display names (the loader's fill, D-119).
  const occupationLine =
    occupations.length === 0
      ? t("rail.occupationsNone")
      : occupations.map((occupation) => occupation.name).join(t("rail.join"));

  const locationText =
    locations.length === 0
      ? t("rail.locationsNone")
      : locations.map((entry) => locationPreferenceLabel(t, locale, entry)).join(t("rail.join"));

  // Show min–max or unset for every visible currency: the union of currencies
  // implied by locations and explicitly saved rows.
  const visibleCurrencies = [...currenciesOfLocations(locations)];
  for (const row of salaryRows) {
    if (!visibleCurrencies.includes(row.currency)) visibleCurrencies.push(row.currency);
  }
  const salaryText =
    visibleCurrencies.length === 0
      ? t("rail.salaryNone")
      : visibleCurrencies
          .map((currency) => {
            const row = salaryRows.find((entry) => entry.currency === currency);
            if (row === undefined) return t("rail.salaryUnsetRow", { currency });
            return salaryAmountLabel(t, locale, currency, row.min);
          })
          .join(t("rail.join"));

  return (
    <div
      className="rounded-card border border-border-soft bg-surface p-5 shadow-card"
      data-testid="conditions-rail"
    >
      <div
        className="mb-3 border-wire border-l-(length:--border-width-derived) py-1 pr-0 pl-3.5"
        data-testid="conditions-derived"
      >
        <p
          className="m-0 mb-0.5 font-semibold text-body text-fg"
          data-testid="conditions-derived-title"
        >
          {derivedTitle(t, mobility, sideJobOnly)}
        </p>
        <p className="m-0 text-fg-muted text-meta">{derivedBody(t, mobility, sideJobOnly)}</p>
      </div>
      <div className="mt-3 flex flex-col gap-1 text-meta" data-testid="conditions-rail-state">
        <RailRow label={t("rail.disclosureLabel")}>
          <span data-testid="conditions-rail-disclosure">
            {/* The disclosure truth is two-axis (ADR-0165): the side-job
                desire starts disclosure on its own. */}
            {isDisclosureOn(outward, sideJobOpen)
              ? t("rail.disclosureOn")
              : t("rail.disclosureOff")}
          </span>
        </RailRow>
        {/* Module DOM order (mobility → employment → side job → …): the two
            axes follow sharing so the reader tracks the left column's order. */}
        <RailRow label={t("rail.employmentLabel")}>
          <span data-testid="conditions-rail-employment">{employmentText}</span>
        </RailRow>
        <RailRow label={t("rail.sideJobLabel")}>
          <span data-testid="conditions-rail-side-job">
            {/* One derivation with the heading above (`deriveOpenToSideJob`):
                unset reads as not_open. */}
            {sideJobDesireLabel(t, sideJobOpen ? "open" : "not_open")}
          </span>
        </RailRow>
        <RailRow label={t("rail.occupationsLabel")}>{occupationLine}</RailRow>
        <RailRow label={t("rail.locationsLabel")}>{locationText}</RailRow>
        <RailRow label={t("rail.salaryLabel")}>{salaryText}</RailRow>
        <RailRow label={t("rail.workstyleLabel")}>
          {t("rail.workstyleValue", { label: officeFrequencyRangeLabel(t, officeFrequency) })}
        </RailRow>
      </div>
      {/*
       * During onboarding the first-run gate bounces `/search`, so the link
       * is omitted rather than offered dead.
       */}
      {onboarded ? (
        <>
          <hr className="my-4 border-0 border-border-soft border-t" />
          <p className="m-0">
            <Link
              to="/search"
              className={cn(STANDALONE_LINK_CLASSES, "text-meta")}
              data-testid="conditions-rail-open-search"
            >
              {t("rail.openInSearch")}
            </Link>
          </p>
        </>
      ) : null}
    </div>
  );
}
