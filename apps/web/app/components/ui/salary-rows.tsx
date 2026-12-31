import {
  currenciesOfLocations,
  CURRENCY_OF_COUNTRY,
  type DesiredSalaryRow,
  type SalaryCurrencyBreakdown,
  salaryStepOf,
} from "@matchwire/schema";
import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { countryDisplayName } from "../location-labels";
import { salaryAmountLabel } from "../salary-labels";
import { Button } from "./button";
import { Input } from "./input";

/**
 * Controlled desired-salary rows, one lower bound per currency. Visible rows
 * derive from desired locations, and a stored row exists only after its lower
 * bound is confirmed. Currency conversion never occurs. The consuming surface
 * owns headings and notes. After a location edit, the parent prunes rows with
 * `salaryRowsAfterLocationChange`; this component only renders derived
 * currencies plus stored values. When the single visible currency is
 * location-derived, the per-currency rule and header collapse — the inputs
 * and their testids/aria-labels stay identical across both modes.
 */

/**
 * One lower-bound change, as a pure function (the `toggleOfficeFrequencyStep`
 * posture — every min edit goes through here): `min` undefined removes the
 * row (an unset row is UI state, never a stored value); otherwise the row is
 * created/updated. The candidate-facing contract is a lower bound only, so a
 * legacy upper bound is dropped on the first edit.
 */
export function salaryRowsAfterMinChange(
  value: readonly DesiredSalaryRow[],
  currency: string,
  min: number | undefined,
): DesiredSalaryRow[] {
  const rest = value.filter((row) => row.currency !== currency);
  if (min === undefined) return rest;
  const index = value.findIndex((row) => row.currency === currency);
  const next: DesiredSalaryRow = {
    currency,
    min,
    unit: "YEAR",
  };
  if (index === -1) return [...rest, next];
  return value.map((row) => (row.currency === currency ? next : row));
}

/** The dedicated country components of `locations` whose currency is `currency`. */
function sourceCountries(locations: readonly string[], currency: string): string[] {
  const countries: string[] = [];
  for (const entry of locations) {
    const country = entry.slice(0, 2);
    if (CURRENCY_OF_COUNTRY[country] === currency && !countries.includes(country)) {
      countries.push(country);
    }
  }
  return countries;
}

export type SalaryRowsProps = {
  /** The stored rows (rows with a confirmed lower bound). */
  value: readonly DesiredSalaryRow[];
  onChange: (next: DesiredSalaryRow[]) => void;
  /** Desired locations from which visible currencies are derived. */
  locations: readonly string[];
  /**
   * On-demand suggestions, already filtered by the caller through
   * `suggestOnDemandCurrencies` (absent/empty = no suggestions).
   */
  suggestions?: SalaryCurrencyBreakdown;
  id?: string;
  "data-testid"?: string;
};

export function SalaryRows({
  value,
  onChange,
  locations,
  suggestions = [],
  id,
  "data-testid": testId = "salary-rows",
}: SalaryRowsProps) {
  const { t, i18n } = useTranslation("salary");
  const locale = i18n.language;
  // Currencies the candidate added from a suggestion but has not confirmed a
  // lower bound for yet — visible as unset rows, deliberately NOT in `value`
  // (a row is born only on confirmation; nothing is stored for these).
  const [pending, setPending] = useState<readonly string[]>([]);
  // In-flight text per currency that has NOT emitted: only invalid input
  // (off-grid, non-integer, negative) is held here — a valid or empty text
  // emits immediately and the entry clears, so the visible value falls back
  // to the stored row. This is the CurrentSalaryRow posture generalized to
  // one entry per row: the contract never sees a value the grid refuses.
  const [drafts, setDrafts] = useState<Readonly<Record<string, string>>>({});

  // Two bounds typed before the page's code has loaded report one after the
  // other with no render between them, so the second builds on the first.
  const latest = useRef(value);
  useLayoutEffect(() => {
    latest.current = value;
  });

  const derived = currenciesOfLocations(locations);
  const visible = [...derived];
  for (const row of value) if (!visible.includes(row.currency)) visible.push(row.currency);
  for (const currency of pending) if (!visible.includes(currency)) visible.push(currency);
  const visibleSuggestions = suggestions.filter((entry) => !visible.includes(entry.currency));
  // Collapse the currency UI (row rule, code, applies-to note) when the single
  // visible currency is location-derived — the single-country steady state
  // needs no currency mental model. A lone NON-derived row (on-demand or
  // saved-only) keeps the header: collapsing it would leave the target
  // currency unnamed anywhere in the UI.
  const collapsed = visible.length === 1 && derived.length === 1;

  return (
    <div id={id} className="flex flex-col gap-3" data-testid={testId}>
      {visible.length === 0 ? (
        <p className="m-0 text-fg-muted text-meta" data-testid={`${testId}-empty`}>
          {t("emptyState")}
        </p>
      ) : null}
      {/* No rows, no wrapper box: an empty flex item would still take the gap. */}
      <div className="flex flex-col empty:hidden">
        {visible.map((currency) => {
          const row = value.find((entry) => entry.currency === currency);
          const stepUnit = salaryStepOf(currency)?.step ?? 1;
          const countries = sourceCountries(locations, currency);
          const setMin = (min: number | undefined) => {
            const next = salaryRowsAfterMinChange(latest.current, currency, min);
            latest.current = next;
            onChange(next);
          };
          const dropDraft = () =>
            setDrafts((current) => {
              const { [currency]: _dropped, ...rest } = current;
              return rest;
            });
          const handleMinInput = (nextText: string) => {
            // Emptying the field deletes the row (return to unset) — the one path
            // where "no value" is itself the confirmed state.
            if (nextText === "") {
              dropDraft();
              setMin(undefined);
              return;
            }
            // Number(), not parseInt: "1e7" must read as 10,000,000, never 1
            // (the CurrentSalaryRow parse).
            const parsed = Number(nextText);
            if (Number.isInteger(parsed) && parsed >= 0 && parsed % stepUnit === 0) {
              dropDraft();
              setMin(parsed);
              return;
            }
            // Invalid input never reaches onChange: the text stays local and
            // the inline reason names the grid unit (compiled currencies).
            setDrafts((current) => ({ ...current, [currency]: nextText }));
          };
          const draft = drafts[currency];
          // A held draft IS the invalid state (valid or empty text emits and
          // clears the entry), so the reason shows for every currency — an
          // uncompiled one names its step of 1 (the integer requirement).
          const invalidDraft = draft !== undefined;
          const stepNoteId = `${testId}-step-note-${currency}`;
          return (
            <div
              key={currency}
              // The wrapper testid is mode-invariant (e2e visibility waits and
              // the mode-switch tests stay stable); only the row rule and the
              // currency header collapse.
              className={
                collapsed
                  ? "flex flex-col gap-1.5"
                  : "flex flex-col gap-1.5 border-border-soft border-t py-3 first:border-t-0"
              }
              data-testid={`${testId}-row-${currency}`}
            >
              {collapsed ? null : (
                <p className="m-0 flex flex-wrap items-baseline gap-2">
                  <strong className="text-body text-fg">{currency}</strong>
                  <span className="text-fg-muted text-meta">
                    {countries.length > 0
                      ? t("appliesTo", {
                          countries: countries
                            .map((country) => countryDisplayName(t, locale, country))
                            .join(t("countryJoin")),
                        })
                      : t("onDemandNote")}
                  </span>
                </p>
              )}
              <div className="flex flex-wrap items-center gap-2.5">
                <Input
                  type="number"
                  min={0}
                  step={stepUnit}
                  inputMode="numeric"
                  // Every change saves or filters at once, so the browser must
                  // not put an old amount back (`useTypedBeforeReady`).
                  autoComplete="off"
                  className="max-w-40"
                  aria-label={t("minLabel", { currency })}
                  invalid={invalidDraft}
                  aria-describedby={invalidDraft ? stepNoteId : undefined}
                  value={draft ?? row?.min ?? ""}
                  onChange={(event) => handleMinInput(event.target.value)}
                  data-testid={`${testId}-min-${currency}`}
                />
              </div>
              {invalidDraft ? (
                <p
                  id={stepNoteId}
                  className="m-0 text-error-text text-sub"
                  data-testid={`${testId}-step-invalid-${currency}`}
                >
                  {t("stepInvalid", { amount: salaryAmountLabel(t, locale, currency, stepUnit) })}
                </p>
              ) : null}
              {row === undefined ? (
                <p
                  className="m-0 text-fg-muted text-meta"
                  data-testid={`${testId}-note-${currency}`}
                >
                  {collapsed ? t("unsetNoteSingle") : t("unsetNote", { currency })}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
      {visibleSuggestions.map((entry) => (
        <div
          key={entry.currency}
          className="flex flex-wrap items-center gap-2"
          data-testid={`${testId}-suggest-${entry.currency}`}
        >
          <span className="text-fg-muted text-meta">
            {t("suggestion", { currency: entry.currency })}
          </span>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => setPending((current) => [...current, entry.currency])}
            data-testid={`${testId}-add-${entry.currency}`}
          >
            {t("addRow", { currency: entry.currency })}
          </Button>
        </div>
      ))}
    </div>
  );
}
