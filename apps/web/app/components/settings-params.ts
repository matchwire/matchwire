/**
 * Check tab names against the current realm. Only staff can use edition tabs registered
 * by the build. Leave the modal closed for unknown or unsupported tabs, but keep old
 * bookmarks working by mapping `general` to account and `drafting` to the candidate
 * coordinator. Preserve unrelated parameters, including `panel`. Opening pushes a
 * history entry. Switching and closing replace it.
 */

import { CANDIDATE_HOME_HREF, SCRATCH_ORIGIN } from "../lib/candidate-home";
import { STAFF_HOME_HREF } from "../lib/staff-home";

export const SETTINGS_PARAM = "settings";

/** Keep a shared order for common tabs and place the candidate coordinator after AI. */
export const SETTINGS_TABS = [
  "account",
  "notifications",
  "connections",
  "ai",
  "coordinator",
  "security",
  "data",
] as const;

export type SettingsTab = (typeof SETTINGS_TABS)[number];

/**
 * The id of an open tab: one of the core vocabulary, or the id of a tab an
 * EE module added to the staff rail — a string the build checked,
 * which the core cannot name at compile time.
 */
export type SettingsTabId = SettingsTab | (string & { readonly __moduleTab?: never });

export type CandidateSettingsTab = (typeof CANDIDATE_SETTINGS_TABS)[number];

export type StaffSettingsTab = (typeof STAFF_SETTINGS_TABS)[number];

export type SettingsRealm = "candidate" | "staff";

/**
 * The candidate modal's seven tabs (the fifth seat,
 * `coordinator`): the whole union, `coordinator` right after
 * `ai`.
 */
export const CANDIDATE_SETTINGS_TABS = [
  "account",
  "notifications",
  "connections",
  "ai",
  "coordinator",
  "security",
  "data",
] as const satisfies readonly SettingsTab[];

/**
 * Keep this order in the staff settings rail. Companies have no coordinator settings.
 * Append edition tabs after the divider.
 */
export const STAFF_SETTINGS_TABS = [
  "account",
  "notifications",
  "connections",
  "ai",
  "security",
  "data",
] as const satisfies readonly SettingsTab[];

/** The realm→tab-set table both the parser and the modal rails read. */
export const SETTINGS_TAB_SETS: Record<SettingsRealm, readonly SettingsTab[]> = {
  candidate: CANDIDATE_SETTINGS_TABS,
  staff: STAFF_SETTINGS_TABS,
};

/**
 * Retired `?settings=` values and the live tab each one aliases. An alias is
 * resolved BEFORE the realm check, so a retired candidate-only value stays
 * null on the staff realm exactly as its live tab does. The URL is not
 * rewritten: the modal opens, and the next tab switch writes the live value.
 */
const SETTINGS_TAB_ALIASES: Readonly<Record<string, SettingsTab>> = {
  general: "account",
  drafting: "coordinator",
};

/**
 * Every `?settings=` value the app answers itself: its tab ids and the retired
 * ids that alias one of them. A module's tab may take none of these
 * — an alias resolves to the app's own tab before a module tab is looked at,
 * so a module tab under an alias could never be opened.
 */
export const SETTINGS_TAB_RESERVED_IDS: readonly string[] = [
  ...SETTINGS_TABS,
  ...Object.keys(SETTINGS_TAB_ALIASES),
];

/**
 * Parse one `?settings=` value against the realm's vocabulary; retired values
 * alias a live tab, malformed input is null. `moduleTabs` are the ids of the
 * tabs an EE module added to the staff rail: accepted on the staff
 * realm only, and never aliased.
 */
export function parseSettingsTab(
  value: string | null,
  realm: SettingsRealm,
  moduleTabs: readonly string[] = [],
): SettingsTabId | null {
  const resolved = value === null ? null : (SETTINGS_TAB_ALIASES[value] ?? value);
  if ((SETTINGS_TAB_SETS[realm] as readonly string[]).includes(resolved ?? "")) {
    return resolved as SettingsTab;
  }
  // A retired id is the app's (it aliases one of its tabs) even when the
  // alias lands outside this realm: never a module's tab.
  if (
    realm === "staff" &&
    value !== null &&
    !Object.hasOwn(SETTINGS_TAB_ALIASES, value) &&
    moduleTabs.includes(value)
  ) {
    return value;
  }
  return null;
}

/** The search params with `settings` set (open/switch) or removed (close); all else kept. */
export function searchWithSettings(
  searchParams: URLSearchParams,
  tab: SettingsTabId | null,
): URLSearchParams {
  const params = new URLSearchParams(searchParams);
  if (tab === null) {
    params.delete(SETTINGS_PARAM);
  } else {
    params.set(SETTINGS_PARAM, tab);
  }
  return params;
}

/**
 * A candidate-OWNED deep link into the modal, from anywhere: `/` is the
 * candidate home whenever a candidate session exists (ADR-0240), so
 * `/?settings=<tab>` opens the candidate modal even for a person who also
 * holds a seat. The staff twin is `staffSettingsHref` under `/org`.
 */
export function candidateSettingsHref(tab: CandidateSettingsTab): string {
  const url = new URL(CANDIDATE_HOME_HREF, SCRATCH_ORIGIN);
  url.searchParams.set(SETTINGS_PARAM, tab);
  return `${url.pathname}${url.search}`;
}

/**
 * A staff-OWNED deep link into the modal, from anywhere — the staff
 * twin of `candidateSettingsHref`, rooted at the staff home, so it reads
 * `/org?settings=<tab>`. A caller that carries an outcome parameter
 * appends it to this href itself.
 */
export function staffSettingsHref(tab: StaffSettingsTab): string {
  const url = new URL(STAFF_HOME_HREF, SCRATCH_ORIGIN);
  url.searchParams.set(SETTINGS_PARAM, tab);
  return `${url.pathname}${url.search}`;
}

/**
 * The modal href over the CURRENT location: the full existing search string
 * plus (or minus, on close) the `settings` parameter.
 */
export function settingsHref(
  pathname: string,
  searchParams: URLSearchParams,
  tab: SettingsTabId | null,
): string {
  const search = searchWithSettings(searchParams, tab).toString();
  return search === "" ? pathname : `${pathname}?${search}`;
}
