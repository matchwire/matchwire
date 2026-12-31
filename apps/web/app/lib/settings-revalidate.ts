import type { ShouldRevalidateFunction } from "react-router";
import { SETTINGS_PARAM } from "../components/settings-params";

/**
 * Changing only the settings overlay leaves the page underneath unchanged. Avoid
 * reloading it or showing the navigation scrim. Settings fetchers read their own
 * resources. Keep normal revalidation for submissions and other URL changes.
 */

/** True when the two URLs differ ONLY in `?settings=` (or not at all). */
export function isSettingsOnlyChange(currentUrl: URL, nextUrl: URL): boolean {
  if (currentUrl.pathname !== nextUrl.pathname) return false;
  const withoutSettings = (url: URL) => {
    const params = new URLSearchParams(url.searchParams);
    params.delete(SETTINGS_PARAM);
    return params.toString();
  };
  return withoutSettings(currentUrl) === withoutSettings(nextUrl);
}

/**
 * The shared route predicate: skip revalidation for settings-only moves,
 * default for everything else. Every rendering route the modal can open
 * over exports this — the candidate-shell layout and its leaves, home, and
 * the realm-branching decision routes (which compose it with their own
 * predicates, `isSettingsOnlyChange` piecewise). An IDENTICAL-URL consult
 * is never a settings move — it is a `useRevalidator` pass (the selection
 * layer's ack-refresh latch runs on exactly that shape) — so it defers to
 * the router default instead of being vetoed.
 */
export const shouldRevalidateIgnoringSettings: ShouldRevalidateFunction = (args) => {
  if (args.formMethod !== undefined) return args.defaultShouldRevalidate;
  if (args.currentUrl.href === args.nextUrl.href) return args.defaultShouldRevalidate;
  if (isSettingsOnlyChange(args.currentUrl, args.nextUrl)) return false;
  return args.defaultShouldRevalidate;
};
