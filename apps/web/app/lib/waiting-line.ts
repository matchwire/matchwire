import type { TFunction } from "i18next";
import { waitingDaysOf } from "./waiting-days";

/**
 * The decision card's one meta sentence: how long the decision
 * has waited, in plain words rather than a chip — arrived today, waiting
 * since yesterday or waiting for N days. Same completed-day derivation as
 * every other wait figure (`waitingDaysOf`); no absolute instant leaves here.
 */
export function waitingLine(
  t: TFunction,
  waitingSince: Date | string,
  now: number = Date.now(),
): string {
  const days = waitingDaysOf(waitingSince, now);
  if (days === 0) return t("staffDecisions:card.arrivedToday");
  if (days === 1) return t("staffDecisions:card.waitingSinceYesterday");
  return t("staffDecisions:card.waitingDaysLine", { days: String(days) });
}
