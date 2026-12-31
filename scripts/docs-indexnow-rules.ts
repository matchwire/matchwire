// The rules of the docs host's IndexNow notification, with no I/O: which page
// list is believed, what changed since the last accepted notification, which
// observed response confirms a change, and what an answer from IndexNow asks
// for next. Node built-ins only.
import type { IndexNowAnswer } from "../packages/schema/src/boundary/indexnow.ts";

export type Pages = Record<string, string>;

/** A page's version as the host names it: a SHA-256 in hex. */
export const isPageVersion = (value: unknown): value is string =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
// `/docs` or `/<language>/docs`, then segments of lowercase letters, digits,
// `_` and `-`. A language segment is two letters and optional subtags, so no
// other top-level path (`/api`, `/schema`) can stand in for one.
const DOCS_PATH = /^(?:\/[a-z]{2}(?:-[A-Za-z0-9]{2,8})*)?\/docs(?:\/[a-z0-9_-]+)*$/;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A bare https origin as its own canonical spelling (`https://host`), or `null`. */
export function bareHttpsOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value ? value : null;
  } catch {
    return null;
  }
}

/** True for a docs page URL of `origin`, spelled exactly as the host serves it. */
export function isDocsPageUrl(value: string, origin: string): boolean {
  try {
    const url = new URL(value);
    return url.href === value && url.origin === origin && value === `${origin}${url.pathname}`
      ? DOCS_PATH.test(url.pathname)
      : false;
  } catch {
    return false;
  }
}

/**
 * The host's page list (`/api/page-versions`), or `null` when any part of it
 * is not what this host may announce: another origin, one URL that is not a
 * docs page of it, one version that is not a digest, or no page at all. One
 * stray entry refuses the whole list — nothing is sent from a list that is
 * partly believed.
 */
export function readPageList(body: unknown, origin: string): Pages | null {
  if (!isObject(body) || body.origin !== origin || !isObject(body.pages)) return null;
  const entries = Object.entries(body.pages);
  if (entries.length === 0) return null;
  for (const [url, version] of entries)
    if (!isDocsPageUrl(url, origin) || !isPageVersion(version)) return null;
  return Object.fromEntries(entries) as Pages;
}

/**
 * What changed between the versions last accepted and the versions served
 * now: `updated` (new, or another version) and `removed` (recorded, no longer
 * listed), each URL once, sorted. A URL that was never accepted is still in
 * the difference the next time, at whatever version is current then.
 */
export function diffPages(recorded: Pages, current: Pages): { updated: Pages; removed: string[] } {
  const updated: Pages = {};
  for (const url of Object.keys(current).sort())
    if (recorded[url] !== current[url]) updated[url] = current[url] as string;
  const removed = Object.keys(recorded)
    .filter((url) => !Object.hasOwn(current, url))
    .sort();
  return { updated, removed };
}

function hasNoindex(robots: string | null): boolean {
  return (robots ?? "")
    .toLowerCase()
    .split(",")
    .some((directive) => ["noindex", "none"].includes(directive.split(":").at(-1)?.trim() ?? ""));
}

/**
 * Whether one anonymous GET (redirects not followed) shows the page in the
 * state about to be announced. `status` is `null` when no response came.
 * An update is a 200 that does not ask to stay out of the index — for any
 * crawler; a removal is the page gone (404, 410) or moved for good (301, 308).
 */
export function confirms(
  change: "updated" | "removed",
  seen: { status: number | null; robots: string | null },
): boolean {
  if (change === "updated") return seen.status === 200 && !hasNoindex(seen.robots);
  return seen.status !== null && [404, 410, 301, 308].includes(seen.status);
}

/** The waits between the tries of one submission that IndexNow could not take. */
export const SERVER_ERROR_WAITS_MS = [5_000, 20_000];
export const DEFAULT_PAUSE_MS = 10 * 60_000;
export const MAX_PAUSE_MS = 24 * 60 * 60_000;

export const isAccepted = (answer: IndexNowAnswer) =>
  answer === "accepted" || answer === "accepted_key_pending";
/** Only an answer that may differ next time is tried again within a run. */
export const isRetried = (answer: IndexNowAnswer) => answer === "server_error";
/** An answer about the sender's own configuration: trying again changes nothing. */
export const isMisconfigured = (answer: IndexNowAnswer) =>
  answer === "rejected" || answer === "unauthorized";

// The one date form HTTP sends (`Sun, 06 Nov 1994 08:49:37 GMT`): `Date.parse`
// alone would read `-5` or `1.5` as a date.
const HTTP_DATE = /^[A-Z][a-z]{2}, \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Until when a 429 asks the sender to stay away: its `Retry-After` (seconds,
 * or an HTTP date), ten minutes when it names none that can be read, and never
 * more than a day from `now`.
 */
export function pauseUntil(retryAfter: string | null, now: Date): Date {
  const value = retryAfter?.trim() ?? "";
  let wait = DEFAULT_PAUSE_MS;
  if (/^\d+$/.test(value)) wait = Number(value) * 1000;
  else if (HTTP_DATE.test(value) && !Number.isNaN(Date.parse(value)))
    wait = Date.parse(value) - now.getTime();
  return new Date(now.getTime() + Math.min(Math.max(wait, 0), MAX_PAUSE_MS));
}
