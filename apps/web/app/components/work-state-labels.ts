import {
  type ProgressWorkState,
  WORK_STATE_FILTER_VALUES,
  type WorkState,
  type WorkStateFilter,
} from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Work-state display names — the label module is the vocabulary's single
 * source (§11); every surface renders these, never an inline spelling. Copy
 * lives in the `candidates` catalog; lookups are t-taking builders.
 *
 * §5 tone mapping: every progress chip renders NEUTRAL (the Tier-2 ink-tint
 * chip) — considering/in_contact/decision_pending are in-progress states, and amber is
 * reserved for §9's two human-decision contexts (pending counts and in-progress
 * chips are explicitly forbidden), so no work-state chip or count ever takes
 * amber; the states are told apart by TEXT, never color alone.
 *
 * `considering` here is the derived progress state, distinct from an
 * evaluation grade. Grades stay S/A/B, and the evaluation fact renders as the
 * separate Grade: {grade} chip on the same rows.
 */
function workStateLabels(t: TFunction): Record<WorkState, string> {
  return {
    unevaluated: t("candidates:workState.unevaluated"),
    evaluated: t("candidates:workState.evaluated"),
    considering: t("candidates:workState.considering"),
    in_contact: t("candidates:workState.in_contact"),
    decision_pending: t("candidates:workState.decision_pending"),
  };
}

/** One progress chip's text. */
export function progressWorkStateLabel(t: TFunction, state: ProgressWorkState): string {
  return workStateLabels(t)[state];
}

/**
 * The pool member-list filter options, in registry order — `all` plus the
 * five states. Labels reuse {@link workStateLabels} so the filter, the chips,
 * and the counts always spell a state the same way.
 */
export function workStateFilters(
  t: TFunction,
): ReadonlyArray<{ value: WorkStateFilter; label: string }> {
  const labels = workStateLabels(t);
  return WORK_STATE_FILTER_VALUES.map((value) => ({
    value,
    label: value === "all" ? t("candidates:workStateFilter.all") : labels[value],
  }));
}

/** Fold a raw `?filter=` value into the registry — anything unknown is `all` (old URLs keep working). */
export function workStateFilterOf(raw: string | null): WorkStateFilter {
  const found = WORK_STATE_FILTER_VALUES.find((value) => value === raw);
  return found ?? "all";
}
