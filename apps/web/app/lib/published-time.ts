import type { TFunction } from "i18next";
import { formatRelativeTime } from "./intl-format";

const DAY_MS = 86_400_000;

/**
 * One today/day/week/month bucketing for every "how long ago" line on the
 * search surfaces: ≤1 day → today, ≤7 days → days, ≤60 days → weeks, beyond
 * → months, the phrase through `Intl.RelativeTimeFormat` with
 * `numeric: "always"`. "Today" is its own answer rather than `numeric: "auto"`
 * — “今日に気になった” (“saved on today”) sounds unnatural — and the callers spell their catalog
 * keys as literals so the i18n extractor can see them.
 */
function relativeDays(
  at: string | Date,
  locale: string,
  now: Date,
): { today: true } | { today: false; relative: string } {
  const instant = at instanceof Date ? at : new Date(at);
  // Whole days, clamped at zero: a future instant reads as today.
  const days = Math.max(0, Math.floor((now.getTime() - instant.getTime()) / DAY_MS));
  if (days <= 1) return { today: true };

  const [value, unit] =
    days <= 7
      ? ([days, "day"] as const)
      : days <= 60
        ? ([Math.max(1, Math.round(days / 7)), "week"] as const)
        : ([Math.max(1, Math.round(days / 30)), "month"] as const);
  return {
    today: false,
    relative: formatRelativeTime(-value, unit, locale, { numeric: "always" }),
  };
}

/** Posted today or a relative time ago — the posting age on both search surfaces. */
export function publishedAgoLabel(
  t: TFunction,
  publishedAt: string | Date,
  locale: string,
  now: Date = new Date(),
): string {
  const ago = relativeDays(publishedAt, locale, now);
  if (ago.today) return t("search:job.publishedToday");
  return t("search:job.publishedRelative", { relative: ago.relative });
}

/**
 * The saved jobs tab's fact line: the verb the row stands on, at
 * the posting age's thresholds — show when the person saved the job or
 * expressed interest. `at` is the verb's own instant: for an `interested` row the
 * moment the person told the company, which a later star does not move
 * (D-105).
 */
export function interestAgoLabel(
  t: TFunction,
  kind: "saved" | "interested",
  at: string | Date,
  locale: string,
  now: Date = new Date(),
): string {
  const ago = relativeDays(at, locale, now);
  if (kind === "interested") {
    if (ago.today) return t("search:interests.interestedToday");
    return t("search:interests.interestedRelative", { relative: ago.relative });
  }
  if (ago.today) return t("search:interests.savedToday");
  return t("search:interests.savedRelative", { relative: ago.relative });
}
