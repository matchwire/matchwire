import {
  type CurrentSalary,
  deriveOpenToWork,
  DESIRED_OCCUPATIONS_CEILING,
  type DesiredOfficeFrequency,
  type DesiredSalaryRow,
  type EmploymentType,
  type JobFrameAxis,
  MOBILITY_LEVELS,
  type MobilityLevel,
  type SalaryCurrencyBreakdown,
  salaryStepOf,
  type SideJobDesire,
} from "@matchwire/schema";
import { useId, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { ClaimTrustBadge } from "../../verification.server";
import { mobilityLabels, sideJobDesireLabel } from "../intent-labels";
import { profileEmploymentTypeLabels } from "../profile-labels";
import { currencyOptions, legacyCurrencyLabel } from "../salary-labels";
import { cn, FOCUS_RING } from "../ui/cn";
import { Input } from "../ui/input";
import { LocationPicker } from "../ui/location-picker";
import { OccupationCombobox, type OccupationSelection } from "../ui/occupation-combobox";
import { OfficeFrequencyRange } from "../ui/office-frequency-range";
import { SalaryRows } from "../ui/salary-rows";
import { SECTION_HEADING_CLASSES } from "../ui/section-heading";
import { Select } from "../ui/select";
import { VerificationBadge } from "../ui/verification-badge";
import { useHydrated } from "../ui/use-hydrated";

/**
 * Preferred-conditions module with four sections: intent (mobility, the
 * employment types that depend on it, and the side-job preference as an
 * independent group), desired occupations, location and desired salary
 * (one card — the location choice grows and prunes the salary rows, so the
 * causality reads as a top-to-bottom relationship), and work arrangement. It
 * deliberately has no umbrella heading. The shipped primitives remain
 * unchanged; this module owns section headings, notes, and state-dependent
 * copy.
 *
 * The host owns persistence. Every value is controlled, and each `onChange`
 * triggers the host's save path.
 */

/**
 * Chip order of the desired-employment-types group — the APPROVED MOCK's
 * order (full-time, fixed-term, contractor, part-time, intern), which reads
 * from the primary employment form outward. Deliberately different from
 * `EMPLOYMENT_TYPE_ORDER` (the work-history select): that one orders past
 * facts, this one orders a forward-looking preference; do not unify them.
 */
export const CONDITIONS_EMPLOYMENT_TYPE_ORDER = [
  "FULL_TIME",
  "TEMPORARY",
  "CONTRACTOR",
  "PART_TIME",
  "INTERN",
] as const satisfies readonly EmploymentType[];

export interface ConditionsModuleProps {
  /** Client-side intent being edited; an empty string means unset. */
  selectedMobility: string;
  onMobilityChange: (level: MobilityLevel) => void;
  /**
   * Side-job preference being edited. Always a concrete value: the
   * host maps an unset stored value to `"not_open"`.
   */
  sideJobDesire: SideJobDesire;
  onSideJobDesireChange: (next: SideJobDesire) => void;
  /**
   * Desired employment types being edited, always in display order and
   * non-empty (the min(1) contract — the host seeds `["FULL_TIME"]` for an
   * unset profile, and the last chip cannot be toggled off).
   */
  desiredEmploymentTypes: EmploymentType[];
  /** Receives the toggled set normalized to display order. */
  onDesiredEmploymentTypesChange: (next: EmploymentType[]) => void;
  occupations: OccupationSelection[];
  onOccupationsChange: (next: OccupationSelection[]) => void;
  /**
   * A frame-consultation deep link's blocking axis: the section
   * owning that axis renders visually emphasized so the reader lands on the
   * condition the card named. Display-only — no behavior changes.
   */
  focusAxis?: JobFrameAxis;
  locations: string[];
  onLocationsChange: (next: string[]) => void;
  salaryRows: DesiredSalaryRow[];
  onSalaryRowsChange: (next: DesiredSalaryRow[]) => void;
  /** On-demand row suggestions produced by `suggestOnDemandCurrencies`. */
  salarySuggestions?: SalaryCurrencyBreakdown;
  /** Current salary; `null` means unset, and clearing the amount restores that state. */
  currentSalary: CurrentSalary | null;
  onCurrentSalaryChange: (next: CurrentSalary | null) => void;
  /** Badge derived from a `/currentSalary` verification annotation, when present. */
  currentSalaryBadge?: ClaimTrustBadge;
  officeFrequency: DesiredOfficeFrequency;
  onOfficeFrequencyChange: (next: DesiredOfficeFrequency) => void;
}

const SECTION_CLASSES = "rounded-card border border-border-soft bg-surface p-5 shadow-card";
const SECTION_NOTE_CLASSES = "m-0 text-fg-faint text-sub";
// Group headings inside the merged location-and-salary card reuse the
// search band's group-heading tokens (`font-bold text-body`) — no new scale
// step; the surrounding flex gap owns the spacing.
const GROUP_HEADING_CLASSES = "m-0 font-bold text-body text-fg";

export function ConditionsModule(props: ConditionsModuleProps) {
  const {
    selectedMobility,
    onMobilityChange,
    sideJobDesire,
    onSideJobDesireChange,
    desiredEmploymentTypes,
    onDesiredEmploymentTypesChange,
    occupations,
    onOccupationsChange,
    locations,
    onLocationsChange,
    salaryRows,
    onSalaryRowsChange,
    salarySuggestions,
    currentSalary,
    onCurrentSalaryChange,
    currentSalaryBadge,
    officeFrequency,
    onOfficeFrequencyChange,
    focusAxis,
  } = props;
  // The one axis→section mapping: location and salary share a card, so
  // either axis emphasizes the merged section.
  const focusSection = (...axes: JobFrameAxis[]) =>
    focusAxis !== undefined && axes.includes(focusAxis)
      ? cn(SECTION_CLASSES, "border-wire-solid ring-1 ring-wire-solid")
      : SECTION_CLASSES;
  const { t } = useTranslation("conditions");
  const ready = useHydrated();
  const mobilityLevelLabels = mobilityLabels(t);
  const employmentTypeLabels = profileEmploymentTypeLabels(t);
  // The employment group is mobility-DEPENDENT and gates on the value being
  // EDITED, not on the saved one: with `not_looking`, the chips disable, edits
  // are not saved, and the stored selection is retained — never cleared, never
  // hidden.
  const employmentOff = selectedMobility === "not_looking";
  // Explain why the last employment type must stay selected. The write schema rejects an
  // empty list.
  const [employmentMinRefused, setEmploymentMinRefused] = useState(false);
  // Once the person chooses a location, removing the final chip would produce an invalid
  // empty list.
  const [locationMinRefused, setLocationMinRefused] = useState(false);
  const handleLocationsChange = (next: string[]) => {
    if (locations.length > 0 && next.length === 0) {
      setLocationMinRefused(true);
      return;
    }
    setLocationMinRefused(false);
    onLocationsChange(next);
  };
  const toggleEmploymentType = (type: EmploymentType) => {
    const next = desiredEmploymentTypes.includes(type)
      ? desiredEmploymentTypes.filter((value) => value !== type)
      : [...desiredEmploymentTypes, type];
    if (next.length === 0) {
      setEmploymentMinRefused(true);
      return;
    }
    setEmploymentMinRefused(false);
    // Normalize the SET to display order so the saved array is order-stable.
    onDesiredEmploymentTypesChange(
      CONDITIONS_EMPLOYMENT_TYPE_ORDER.filter((value) => next.includes(value)),
    );
  };
  // Every block renders: the conditions are the person's own, and no
  // employer setting shapes this surface.
  const heading = (label: string) => (
    <div className="mb-2.5 flex flex-wrap items-center gap-2">
      <h2 className={cn(SECTION_HEADING_CLASSES, "mb-0")}>{label}</h2>
    </div>
  );
  return (
    <div className="space-y-3" data-testid="conditions-module">
      {/*
       * Section 1: the intent card holds three h3 groups — mobility, the
       * employment types that depend on it, and the side-job preference. The
       * side-job group is independent, so the layout does not read side work
       * as a follow-up question of mobility.
       */}
      <section className={SECTION_CLASSES} data-testid="conditions-section-intent">
        <h2 className={SECTION_HEADING_CLASSES}>{t("intent.heading")}</h2>
        <div className="flex flex-col gap-4">
          <div className="flex flex-col gap-3">
            <h3 className={GROUP_HEADING_CLASSES}>{t("intent.mobilityHeading")}</h3>
            <fieldset
              aria-label={t("intent.mobilityHeading")}
              className="m-0 flex flex-col gap-1 border-0 p-0"
              data-testid="conditions-mobility"
            >
              {MOBILITY_LEVELS.map((level) => {
                const selected = selectedMobility === level;
                return (
                  <div key={level} className="flex flex-col gap-0.5">
                    <label
                      className={cn(
                        "coarse-hit-target flex items-start gap-2.5 rounded-slot border px-3.5 py-option-y text-body transition motion-reduce:transition-none",
                        ready ? "cursor-pointer" : "cursor-not-allowed",
                        ready && !selected && "hover:bg-ink-tint",
                        selected
                          ? "border-wire bg-wire-tint text-fg"
                          : "border-border-soft bg-surface text-fg",
                      )}
                    >
                      <input
                        type="radio"
                        name="mobility"
                        disabled={!ready}
                        autoComplete="off"
                        value={level}
                        checked={selected}
                        onChange={() => onMobilityChange(level)}
                        className={cn("mt-radio-align accent-current", FOCUS_RING)}
                        data-testid={`conditions-mobility-${level}`}
                      />
                      <span className="block">
                        <span className="block">{mobilityLevelLabels[level]}</span>
                        {/*
                         * The disclosure block belongs inside the selected
                         * option, and it is the card's ONLY
                         * disclosure-and-audience copy: the guard sentence
                         * stacks under the disclosure sentence instead of a
                         * permanent footnote. It names the Privacy page in
                         * prose — an anchor cannot nest inside this radio
                         * label, and the shell nav carries the permanent
                         * entry point.
                         */}
                        {selected && deriveOpenToWork(level) ? (
                          <span
                            className="mt-0.5 block text-fg-muted text-sub"
                            data-testid="conditions-disclosure-note"
                          >
                            <span className="block">{t("intent.disclosure")}</span>
                          </span>
                        ) : null}
                      </span>
                    </label>
                  </div>
                );
              })}
            </fieldset>
          </div>
          {/*
           * Desired employment types sit BETWEEN the mobility group and the
           * side-job group: the axis qualifies a
           * MOVE, so it reads as mobility's dependent detail, while the
           * side-job axis stays binary and never asks for a form. Chips are
           * real checkboxes (multi-select). With `not_looking`, the whole group
           * greys out with a dependency note instead of hiding.
           */}
          <div
            className={cn("flex flex-col gap-3", employmentOff && "opacity-60")}
            data-testid="conditions-employment"
          >
            <h3 className={GROUP_HEADING_CLASSES}>{t("employment.heading")}</h3>
            <div className="flex flex-wrap gap-2">
              {CONDITIONS_EMPLOYMENT_TYPE_ORDER.map((type) => {
                const selected = desiredEmploymentTypes.includes(type);
                return (
                  <label
                    key={type}
                    className={cn(
                      "coarse-hit-target inline-flex items-center gap-2 rounded-full border px-3 py-1 text-body transition motion-reduce:transition-none",
                      selected
                        ? "border-wire bg-wire-tint text-fg"
                        : "border-border bg-surface text-fg-muted",
                      !ready || employmentOff
                        ? "cursor-not-allowed"
                        : selected
                          ? "cursor-pointer"
                          : "cursor-pointer hover:bg-ink-tint",
                    )}
                  >
                    <input
                      type="checkbox"
                      checked={selected}
                      disabled={!ready || employmentOff}
                      autoComplete="off"
                      onChange={() => toggleEmploymentType(type)}
                      className={cn("accent-current", FOCUS_RING)}
                      data-testid={`conditions-employment-${type}`}
                    />
                    {employmentTypeLabels[type]}
                  </label>
                );
              })}
            </div>
            {employmentMinRefused ? (
              <p
                className="m-0 text-error-text text-sub"
                data-testid="conditions-employment-min-note"
              >
                {t("employment.minRequired")}
              </p>
            ) : null}
            {employmentOff ? (
              <p className={SECTION_NOTE_CLASSES} data-testid="conditions-employment-unused-note">
                {t("employment.unusedNote")}
              </p>
            ) : null}
          </div>
          {/* An omitted preference means `not_open` in matching. Keep the same default here. */}
          <div className="flex flex-col gap-3">
            <h3 className={GROUP_HEADING_CLASSES}>{t("intent.sideJobLabel")}</h3>
            <div className="w-56 max-w-full">
              <Select
                variant="compact"
                id="conditions-side-job"
                autoComplete="off"
                aria-label={t("intent.sideJobLabel")}
                value={sideJobDesire}
                onChange={(event) => {
                  if (event.target.value === "not_open" || event.target.value === "open") {
                    onSideJobDesireChange(event.target.value);
                  }
                }}
                data-testid="conditions-side-job"
              >
                <option value="not_open">{sideJobDesireLabel(t, "not_open")}</option>
                <option value="open">{sideJobDesireLabel(t, "open")}</option>
              </Select>
            </div>
            {/*
             * The side-job axis starts disclosure on its own, so its
             * selection carries the same state-dependent disclosure block as
             * the mobility levels — one disclosure sentence plus the
             * own-employer guard, never a standing footnote.
             */}
            {sideJobDesire === "open" ? (
              <p
                className="m-0 text-fg-muted text-sub"
                data-testid="conditions-side-job-disclosure-note"
              >
                <span className="block">{t("intent.sideJobDisclosure")}</span>
              </p>
            ) : null}
          </div>
        </div>
      </section>

      {/*
       * Section 2: desired occupations. The primitive owns its empty chip.
       * Pass the same cap enforced by persistence and opt in to the cap
       * explanation only when that limit is reached.
       */}
      <section
        className={focusSection("occupation")}
        data-focused={focusAxis === "occupation" || undefined}
        data-testid="conditions-section-occupations"
      >
        {heading(t("occupations.heading"))}
        <div>
          <OccupationCombobox
            value={occupations}
            onChange={onOccupationsChange}
            maxSelected={DESIRED_OCCUPATIONS_CEILING}
            ceilingNote={t("occupations.ceilingNote")}
            data-testid="conditions-occupations"
          />
        </div>
      </section>

      {/*
       * Section 3: location and desired salary in ONE card — the location
       * choice grows and prunes the salary rows, so the two read as a
       * top-to-bottom causality instead of two independent sections. H3
       * group headings keep the blocks legible; the frame (inner border)
       * appears only around per-currency desired inputs, never around the
       * current-salary row.
       */}
      <section
        className={focusSection("location", "salary")}
        data-focused={focusAxis === "location" || focusAxis === "salary" || undefined}
        data-testid="conditions-section-location-salary"
      >
        {heading(t("locationSalary.heading"))}
        <div className="flex flex-col gap-4">
          {/*
           * Locations. This module supplies the note because LocationPicker
           * has no explanatory copy. The still-unset state is told by zero
           * chips alone — no prompting sentence (D-072).
           */}
          <div className="flex flex-col gap-3">
            <h3 className={GROUP_HEADING_CLASSES}>{t("locations.heading")}</h3>
            <p className={SECTION_NOTE_CLASSES}>{t("locations.note")}</p>
            {locationMinRefused ? (
              <p
                className="m-0 text-error-text text-sub"
                data-testid="conditions-locations-min-note"
              >
                {t("locations.minRequired")}
              </p>
            ) : null}
            {/*
             * The country select starts unselected and the market options
             * sit in collator order: neither residence nor locale seeds an
             * initial selection or a first row.
             */}
            <LocationPicker
              value={locations}
              onChange={handleLocationsChange}
              data-testid="conditions-locations"
            />
          </div>
          {/*
           * Desired salary. Currencies derive from the desired locations, so
           * while no location is set the subsection (heading, note, rows) is
           * absent rather than a heading over nothing (D-072). Stored rows
           * are kept, not dropped — they reappear with the first location.
           * The primitive's own empty state (`salary:emptyState`) stays for
           * the /search override band, which reaches `locations: []`.
           */}
          {locations.length > 0 ? (
            <div className="flex flex-col gap-3">
              <h3 className={GROUP_HEADING_CLASSES}>{t("salary.heading")}</h3>
              <p className={SECTION_NOTE_CLASSES}>{t("salary.note")}</p>
              <SalaryRows
                value={salaryRows}
                onChange={onSalaryRowsChange}
                locations={locations}
                {...(salarySuggestions === undefined ? {} : { suggestions: salarySuggestions })}
                data-testid="conditions-salary"
              />
            </div>
          ) : null}
          {/*
           * Current salary is one `{currency, amount}` row, never a range.
           * Clearing the amount returns `null`, which removes the key. It
           * renders frameless at the bottom — the frame hierarchy means
           * "per-currency desired input", and the current salary is not one.
           */}
          <CurrentSalaryRow
            value={currentSalary}
            onChange={onCurrentSalaryChange}
            {...(currentSalaryBadge === undefined ? {} : { badge: currentSalaryBadge })}
          />
        </div>
      </section>

      {/*
       * Section 4: work arrangement. The primitive owns the accepted-range
       * status line; this module adds only the capped-range note.
       */}
      <section
        className={focusSection("workstyle")}
        data-focused={focusAxis === "workstyle" || undefined}
        data-testid="conditions-section-workstyle"
      >
        {heading(t("workstyle.heading"))}
        <div className="flex flex-col gap-3">
          <OfficeFrequencyRange
            value={officeFrequency}
            onChange={onOfficeFrequencyChange}
            data-testid="conditions-workstyle"
          />
          {officeFrequency.max === "office_daily_remote_ok" ? (
            <p className={SECTION_NOTE_CLASSES} data-testid="conditions-workstyle-cap-note">
              {t("workstyle.capNote")}
            </p>
          ) : null}
        </div>
      </section>
    </div>
  );
}

/**
 * One current-salary row using the same currency-and-amount pattern as desired
 * salary. Saved values use `provenance: "provided"`; a blank amount returns
 * `null` so the key is removed. The currency seed is the saved value alone;
 * without one the select starts unselected and an amount saves only after a
 * currency is chosen (the UI never fabricates or guesses one). A
 * verification badge appears only when an annotation exists, and editing here
 * does not change the badge's freshness. A stored currency outside the market
 * options renders as one prepended display-compat option so the
 * saved value never blanks.
 */
export function CurrentSalaryRow({
  value,
  onChange,
  badge,
}: {
  value: CurrentSalary | null;
  onChange: (next: CurrentSalary | null) => void;
  badge?: ClaimTrustBadge;
}) {
  const { t, i18n } = useTranslation("conditions");
  // Preserve partial amount input. The currency can be selected before an
  // amount is complete. The seed derives purely from props, so SSR and
  // hydration agree; an empty seed renders the unselected placeholder.
  const [currency, setCurrency] = useState(value?.currency ?? "");
  const [amountText, setAmountText] = useState(value?.amount?.toString() ?? "");
  const currencyErrorId = useId();
  const currencySelect = useRef<HTMLSelectElement>(null);
  const options = currencyOptions(t, i18n.language);
  // The display-compat option exists only for a SELECTED out-of-market
  // currency — the unselected state is the placeholder's, never the compat
  // option's (an empty legacy label would collide with it on value="").
  const isCurrencyUnselected = currency === "";
  const legacyLabel = isCurrencyUnselected
    ? undefined
    : legacyCurrencyLabel(t, i18n.language, options, currency);
  // The unmet requirement surfaces only while it blocks a save: an amount is
  // typed but no currency is chosen yet.
  const currencyMissing = isCurrencyUnselected && amountText !== "";

  const emit = (nextCurrency: string, nextAmountText: string) => {
    // The empty-amount branch stays FIRST so clearing the amount keeps
    // deleting the key even while no currency is selected.
    if (nextAmountText === "") {
      // Avoid emitting a no-op `null` save when the value is already unset.
      if (value !== null) onChange(null);
      return;
    }
    // Never fabricate a currency: with none selected the amount stays local
    // and the inline error explains why nothing saved.
    if (nextCurrency === "") return;
    // Match SalaryRows by using Number(); parseInt would incorrectly turn
    // "1e7" into 1. Invalid partial input is a silent no-op.
    const amount = Number(nextAmountText);
    if (Number.isInteger(amount) && amount >= 0) {
      onChange({ currency: nextCurrency, amount, provenance: "provided" });
    }
  };

  return (
    <div className="flex flex-col gap-1" data-testid="conditions-current-salary">
      <p className="m-0 flex flex-wrap items-baseline gap-2">
        <strong className="text-body text-fg">{t("salary.currentLabel")}</strong>
        {badge !== undefined ? (
          <VerificationBadge badge={badge} testId="current-salary-trust" />
        ) : null}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="w-48">
          {/* Default variant: this select shares a row with the field-size
              amount input, so it must carry the field height. */}
          <Select
            ref={currencySelect}
            autoComplete="off"
            aria-label={t("salary.currentCurrencyLabel")}
            value={currency}
            invalid={currencyMissing}
            aria-describedby={currencyMissing ? currencyErrorId : undefined}
            onChange={(event) => {
              setCurrency(event.target.value);
              emit(event.target.value, amountText);
            }}
            data-testid="conditions-current-salary-currency"
          >
            {/* Rendered only while unselected: choosing a currency removes it from the DOM. */}
            {isCurrencyUnselected ? (
              <option value="" disabled>
                {t("salary.currentCurrencyPlaceholder")}
              </option>
            ) : null}
            {legacyLabel === undefined ? null : <option value={currency}>{legacyLabel}</option>}
            {options.map(([code, label]) => (
              <option key={code} value={code}>
                {label}
              </option>
            ))}
          </Select>
        </div>
        <Input
          type="number"
          min={0}
          // The desired-salary rows' increment, shared as a spinner step
          // only: the current salary is a fact, so its write contract stays
          // a free non-negative integer with no grid.
          step={salaryStepOf(currency)?.step ?? 1}
          inputMode="numeric"
          // Every change saves at once, so the browser must not put an old
          // amount back (`useTypedBeforeReady`).
          autoComplete="off"
          className="max-w-40"
          aria-label={t("salary.currentAmountLabel")}
          value={amountText}
          onChange={(event) => {
            // A currency picked before the page's code has loaded is on the
            // screen but not in `currency` yet. The amount goes with the one
            // the person sees, never with the older one.
            const shown = currencySelect.current?.value ?? currency;
            setCurrency(shown);
            setAmountText(event.target.value);
            emit(shown, event.target.value);
          }}
          data-testid="conditions-current-salary-amount"
        />
      </div>
      {currencyMissing ? (
        <p
          id={currencyErrorId}
          className="m-0 text-error-text text-sub"
          data-testid="conditions-current-salary-currency-required"
        >
          {t("salary.currentCurrencyRequired")}
        </p>
      ) : null}
    </div>
  );
}
