import {
  type DesiredOfficeFrequency,
  FULL_OFFICE_FREQUENCY,
  OFFICE_FREQUENCY_LEVELS,
  type OfficeFrequencyLevel,
  officeFrequencyIndex,
} from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { cn, FOCUS_RING } from "./cn";

/**
 * Controlled range picker over six ordered office-frequency levels. Users
 * select endpoints and intervening steps fill automatically, making a
 * non-contiguous range structurally impossible. The value this emits is
 * ALWAYS a range: the whole scale is "no condition", and the six pressed
 * steps say so without a reset hand. `value` may still be `undefined` on
 * the one face whose axis can be unstated — the posting editor, where a
 * posting without a range keeps its legacy remote value — and renders
 * there as nothing pressed. The consuming surface owns explanatory notes.
 */

/**
 * Pure transition for a click on `level`. Every click flows through this
 * function, so the contiguous-range invariant is testable without a
 * browser:
 * - unset → the single step `{min: level, max: level}`
 * - below the range → extend down; above → extend up
 * - the selected single step again → the whole scale (no condition)
 * - inside a multi-step range → restart at the single step clicked
 */
export function toggleOfficeFrequencyStep(
  value: DesiredOfficeFrequency | undefined,
  level: OfficeFrequencyLevel,
): DesiredOfficeFrequency {
  if (value === undefined) return { min: level, max: level };
  const clicked = officeFrequencyIndex(level);
  const min = officeFrequencyIndex(value.min);
  const max = officeFrequencyIndex(value.max);
  if (clicked < min) return { min: level, max: value.max };
  if (clicked > max) return { min: value.min, max: level };
  if (min === max) return FULL_OFFICE_FREQUENCY;
  return { min: level, max: level };
}

/**
 * The `workstyle:level.<key>` full labels (button copy), statically
 * enumerated so the i18next-cli extractor keeps the keys (the
 * location-picker `regionGroupLabel` posture).
 */
function levelLabel(t: TFunction, level: OfficeFrequencyLevel): string {
  switch (level) {
    case "remote_only":
      return t("workstyle:level.remote_only");
    case "office_monthly":
      return t("workstyle:level.office_monthly");
    case "office_1_2_days":
      return t("workstyle:level.office_1_2_days");
    case "office_3_4_days":
      return t("workstyle:level.office_3_4_days");
    case "office_daily_remote_ok":
      return t("workstyle:level.office_daily_remote_ok");
    case "office_daily":
      return t("workstyle:level.office_daily");
  }
}

/** The `workstyle:short.<key>` short labels (state-line copy). */
function levelShortLabel(t: TFunction, level: OfficeFrequencyLevel): string {
  switch (level) {
    case "remote_only":
      return t("workstyle:short.remote_only");
    case "office_monthly":
      return t("workstyle:short.office_monthly");
    case "office_1_2_days":
      return t("workstyle:short.office_1_2_days");
    case "office_3_4_days":
      return t("workstyle:short.office_3_4_days");
    case "office_daily_remote_ok":
      return t("workstyle:short.office_daily_remote_ok");
    case "office_daily":
      return t("workstyle:short.office_daily");
  }
}

/**
 * Formats unset, a single level, or a min-to-max range. Exported so the
 * conditions rail and this component derive identical copy. The unset arm
 * is the READING faces' word for "no saved value" (No preference); a control
 * never holds unset on the candidate faces.
 */
export function officeFrequencyRangeLabel(
  t: TFunction,
  value: DesiredOfficeFrequency | undefined,
): string {
  if (value === undefined) return t("workstyle:any");
  if (value.min === value.max) return levelShortLabel(t, value.min);
  return t("workstyle:rangeLabel", {
    min: levelShortLabel(t, value.min),
    max: levelShortLabel(t, value.max),
  });
}

export type OfficeFrequencyRangeProps = {
  /** Accepted range. `undefined` only where the axis can be unstated (the posting editor). */
  value: DesiredOfficeFrequency | undefined;
  onChange: (next: DesiredOfficeFrequency) => void;
  id?: string;
  "aria-describedby"?: string;
  "data-testid"?: string;
};

export function OfficeFrequencyRange({
  value,
  onChange,
  id,
  "aria-describedby": describedBy,
  "data-testid": testId = "office-frequency-range",
}: OfficeFrequencyRangeProps) {
  const { t } = useTranslation("workstyle");
  const min = value === undefined ? undefined : officeFrequencyIndex(value.min);
  const max = value === undefined ? undefined : officeFrequencyIndex(value.max);
  return (
    <div id={id} className="flex flex-col gap-2" data-testid={testId}>
      {/* Native buttons + aria-pressed inside a fieldset (the implicit group
          role): a discrete toggle row, deliberately not a faked slider role.
          Tab + Enter/Space work for free; the pressed set
          reads out as the range. */}
      <fieldset
        aria-describedby={describedBy}
        aria-label={t("groupLabel")}
        className="m-0 flex flex-wrap gap-1 border-0 p-0"
      >
        {OFFICE_FREQUENCY_LEVELS.map((level, index) => {
          const inRange = min !== undefined && max !== undefined && index >= min && index <= max;
          return (
            <button
              key={level}
              type="button"
              aria-pressed={inRange}
              onClick={() => onChange(toggleOfficeFrequencyStep(value, level))}
              className={cn(
                "coarse-hit-target flex-auto cursor-pointer rounded-tile border px-2.5 py-control-y text-sub transition motion-reduce:transition-none",
                inRange
                  ? "border-wire bg-wire-tint font-semibold text-wire-text"
                  : "border-border bg-surface text-fg-muted hover:bg-ink-tint",
                FOCUS_RING,
              )}
              data-testid={`${testId}-step-${level}`}
            >
              {levelLabel(t, level)}
            </button>
          );
        })}
      </fieldset>
      <p
        className="m-0 flex flex-wrap items-center gap-2 text-fg-muted text-meta"
        data-testid={`${testId}-state`}
      >
        {t("stateLabel")}
        <strong className="text-fg">{officeFrequencyRangeLabel(t, value)}</strong>
      </p>
    </div>
  );
}
