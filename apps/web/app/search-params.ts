import {
  type DesiredOfficeFrequency,
  type DesiredSalaryRow,
  type EmploymentType,
  employmentTypeSchema,
  employmentTypesCondition,
  FULL_OFFICE_FREQUENCY,
  type InterpretedSearchQuery,
  type JobFrame,
  type JobSearchFacets,
  jobSkillsFacetSchema,
  locationPreferenceSchema,
  normalizeSkillTerm,
  OFFICE_FREQUENCY_LEVELS,
  officeFrequencyIndex,
  type OfficeFrequencyLevel,
  officeFrequencyRemoteModes,
  type RemoteWork,
  salaryRowsAfterLocationChange,
} from "@matchwire/schema";
import { z } from "zod";
import { clampPage } from "./lib/page-param";

/**
 * URL-parameter layer for search. Pure functions only. The URL is the ONE override layer over saved conditions
 * (the frame): a family's presence in the URL replaces that family WHOLLY; `<name>=`
 * (one empty value) is the explicit "no condition" override — for `office`, whose "no condition" IS a value
 * (the whole scale), it is only another spelling of that value; no parameters = the default view (the saved
 * frame verbatim). Nothing here ever writes to the profile.
 *
 * Vocabulary: `occ` (repeat, occupation number — an `occupations.id` uuid); `loc` (repeat, ISO 3166-1 country or 3166-2 region); `sal` (repeat,
 * `<ISO4217>:<min>`); `office` (`<min>..<max>` over OFFICE_FREQUENCY_LEVELS); `emp` (repeat, EmploymentType);
 * `skl` (repeat, a skill word as a published posting spells it — the band's own condition, ADR-0242: no saved
 * baseline, so presence IS the condition and `skl=` reads as absence; an Enter-confirmed interpretation writes
 * the vocabulary's own `display` spelling here)
 * + `q` + `tab` + `page` (the numbered pager's 1-based page; absent = page 1, the canonical spelling).
 * Malformed condition values are a caller bug, so the loader answers 400; a malformed `page` is read as
 * page 1 (the one `clampPage` rule of every numbered pager), never a 400.
 */

/** Client-safe page size for browse mode. */
export const BROWSE_PAGE_SIZE = 10;

/** The condition-layer families (chips, band, ×-revert all speak these). */
export const OVERLAY_FAMILIES = ["occ", "loc", "sal", "office", "emp", "skl"] as const;
export type OverlayFamily = (typeof OVERLAY_FAMILIES)[number];

const SAL_TOKEN_PATTERN = /^([A-Z]{3}):(0|[1-9]\d*)$/;
const OFFICE_TOKEN_PATTERN = /^([a-z0-9_]+)\.\.([a-z0-9_]+)$/;

const occSchema = z.uuid();
/** One `skl` token: the facet's own element rule (trimmed, 1..SHORT), so the URL and the agent's facet agree. */
const sklTokenSchema = jobSkillsFacetSchema.element;

/** The parsed override layer — `undefined` = family absent (baseline applies). */
export interface ParsedOverlay {
  /** Occupation numbers; `[]` = explicit "no occupation condition". */
  occ: string[] | undefined;
  /** Country/region entries; `[]` = explicit "no location condition". */
  loc: string[] | undefined;
  /** Salary rows (min-only, YEAR); `[]` = explicit "no salary condition". */
  sal: DesiredSalaryRow[] | undefined;
  /**
   * Accepted range; `undefined` = absent. Always a range once present: `office=` reads as the whole scale
   * (`FULL_OFFICE_FREQUENCY`), the band's own spelling of "no condition" (the conditions page's rule).
   */
  office: DesiredOfficeFrequency | undefined;
  /**
   * Employment types — facet-only axis. `[]` = absent = the baseline (the saved desired employment types);
   * a non-empty list replaces the family wholly. There is no explicit-clear spelling: the band never
   * writes an empty set (it keeps at least one chip), and "no condition" is spelled as every type.
   */
  emp: EmploymentType[];
  /**
   * Skill words (ALL-OF) — the band-only axis (ADR-0242). `[]` = absent = no condition; there is no saved
   * baseline, so `skl=` is read as absence too (nothing to clear back to). Spellings ride verbatim; two
   * tokens that fold to one `normalizeSkillTerm` key keep the first spelling only (one condition, not two).
   */
  skl: string[];
  q: string;
  /**
   * `interests` selects the saved-interest lens; anything unknown or missing normalizes to `browse`.
   */
  tab: "browse" | "interests";
  /**
   * The numbered pager's 1-based page: a non-number or anything below 1 reads as 1 here; the upper
   * bound (the last page) is the loader's, which knows the total. An old `?cursor=` is not read at all.
   */
  page: number;
}

/**
 * Parse one family's repeated values. Returns `undefined` when the family is
 * absent, `[]` for the explicit clear (`<name>=` — exactly one empty value),
 * the token list otherwise, or `null` on a malformed mix (empty value among
 * non-empty ones).
 */
function familyValues(params: URLSearchParams, name: string): string[] | undefined | null {
  const raw = params.getAll(name);
  if (raw.length === 0) return undefined;
  if (raw.length === 1 && raw[0] === "") return [];
  if (raw.some((value) => value === "")) return null;
  return raw;
}

/** Parse the URL's override layer; `null` = malformed request (400). */
export function parseSearchOverlay(params: URLSearchParams): ParsedOverlay | null {
  const occRaw = familyValues(params, "occ");
  if (occRaw === null) return null;
  let occ: string[] | undefined;
  if (occRaw !== undefined) {
    if (!occRaw.every((value) => occSchema.safeParse(value).success)) return null;
    occ = [...new Set(occRaw)];
  }

  const locRaw = familyValues(params, "loc");
  if (locRaw === null) return null;
  let loc: string[] | undefined;
  if (locRaw !== undefined) {
    if (!locRaw.every((value) => locationPreferenceSchema.safeParse(value).success)) return null;
    loc = [...new Set(locRaw)];
  }

  const salRaw = familyValues(params, "sal");
  if (salRaw === null) return null;
  let sal: DesiredSalaryRow[] | undefined;
  if (salRaw !== undefined) {
    sal = [];
    const seen = new Set<string>();
    for (const token of salRaw) {
      const match = SAL_TOKEN_PATTERN.exec(token);
      if (match === null) return null;
      const currency = match[1] as string;
      const min = Number(match[2]);
      if (!Number.isSafeInteger(min) || seen.has(currency)) return null;
      seen.add(currency);
      sal.push({ currency, min, unit: "YEAR" });
    }
  }

  const officeRaw = familyValues(params, "office");
  if (officeRaw === null) return null;
  let office: DesiredOfficeFrequency | undefined;
  if (officeRaw !== undefined) {
    if (officeRaw.length === 0) {
      office = FULL_OFFICE_FREQUENCY; // The whole scale, spelled empty (old links only; the band writes the range).
    } else {
      if (officeRaw.length !== 1) return null;
      const token = officeRaw[0] as string;
      const match = OFFICE_TOKEN_PATTERN.exec(token);
      if (match === null) return null;
      const levels: readonly string[] = OFFICE_FREQUENCY_LEVELS;
      const min = match[1] as string;
      const max = match[2] as string;
      if (!levels.includes(min) || !levels.includes(max)) return null;
      const bounds = {
        min: min as OfficeFrequencyLevel,
        max: max as OfficeFrequencyLevel,
      };
      if (officeFrequencyIndex(bounds.min) > officeFrequencyIndex(bounds.max)) return null;
      office = bounds;
    }
  }

  // `emp=` (explicit clear) ≡ absent — both read the baseline (the saved
  // desired employment types). The band never writes the empty set (it keeps
  // at least one chip), so the clear spelling has no meaning of its own.
  const empRaw = familyValues(params, "emp");
  if (empRaw === null) return null;
  let emp: EmploymentType[] = [];
  if (empRaw !== undefined && empRaw.length > 0) {
    const parsed = empRaw.map((value) => employmentTypeSchema.safeParse(value));
    if (!parsed.every((result) => result.success)) return null;
    emp = [...new Set(parsed.flatMap((result) => (result.success ? [result.data] : [])))];
  }

  // `skl=` ≡ absent for the same reason as `emp=`: a family with no saved
  // baseline has nothing to clear back to, and the band never writes it.
  const sklRaw = familyValues(params, "skl");
  if (sklRaw === null) return null;
  const skl: string[] = [];
  if (sklRaw !== undefined && sklRaw.length > 0) {
    const seen = new Set<string>();
    for (const raw of sklRaw) {
      const token = sklTokenSchema.safeParse(raw);
      if (!token.success) return null;
      const key = normalizeSkillTerm(token.data);
      if (seen.has(key)) continue;
      seen.add(key);
      skl.push(token.data);
    }
  }

  return {
    occ,
    loc,
    sal,
    office,
    emp,
    skl,
    q: (params.get("q") ?? "").trim(),
    tab: params.get("tab") === "interests" ? "interests" : "browse",
    page: clampPage(params.get("page"), Number.MAX_SAFE_INTEGER),
  };
}

/** The saved-conditions slice the overlay layers over (from the profile). */
export interface SavedConditions {
  /** Numbers of the saved desired occupations (the frame's occupation axis). */
  occupationIds: string[];
  locations: string[];
  salaryRows: DesiredSalaryRow[];
  officeFrequency: DesiredOfficeFrequency | undefined;
  /**
   * Saved `desiredEmploymentTypes`, normalized to the conditions page's display order; `[]` when the person has
   * not set them (no saved value = no selection, ADR-0232). Every type is the saved spelling of "no limit".
   */
  employmentTypes: EmploymentType[];
}

/** The effective (= saved ⊕ overlay) conditions the whole surface reads. */
export interface EffectiveConditions {
  /** The effective frame — the SQL predicate + facet-projection source. */
  frame: JobFrame;
  /** Effective values in profile shape (the band renders these). */
  occupationIds: string[];
  locations: string[];
  salaryRows: DesiredSalaryRow[];
  officeFrequency: DesiredOfficeFrequency | undefined;
  employmentTypes: EmploymentType[];
  /** The band's skill words (= `overlay.skl`): never saved, never a frame arm (ADR-0242). */
  skills: string[];
  /**
   * The salary BASELINE: the saved rows pruned by the EFFECTIVE locations (`salaryRowsAfterLocationChange`) —
   * `sal`-less views read this, and removing the salary chip reverts to it (no phantom chips — spec §r2 design 2).
   */
  salaryBaseline: DesiredSalaryRow[];
  /** Per-family "override in effect" (= effective ≠ baseline) — the chips. */
  overridden: Record<OverlayFamily, boolean>;
  anyOverride: boolean;
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && [...a].sort().join("\n") === [...b].sort().join("\n");

/** The whole scale and no saved value are the same condition (none), so they compare equal. */
const officeKey = (range: DesiredOfficeFrequency | undefined): string => {
  const value = range ?? FULL_OFFICE_FREQUENCY;
  return `${value.min}..${value.max}`;
};

const salaryKey = (rows: readonly DesiredSalaryRow[]): string =>
  rows
    .map((row) => `${row.currency}:${row.min}:${row.max ?? ""}`)
    .sort()
    .join("\n");

/** Purely layer the parsed overlay over the saved conditions. */
export function effectiveConditions(
  saved: SavedConditions,
  overlay: ParsedOverlay,
): EffectiveConditions {
  const occupationIds = overlay.occ ?? saved.occupationIds;
  const locations = overlay.loc ?? saved.locations;
  // No saved value stays `undefined` for the READING faces (no preference); the band's control and the
  // override comparison read it as the whole scale, the same set (every mode matches either).
  const officeFrequency = overlay.office ?? saved.officeFrequency;
  const salaryBaseline = salaryRowsAfterLocationChange(
    saved.salaryRows,
    saved.locations,
    locations,
  );
  const salaryRows = overlay.sal ?? salaryBaseline;
  const employmentTypes = overlay.emp.length > 0 ? overlay.emp : saved.employmentTypes;
  const skills = overlay.skl;
  const overridden: Record<OverlayFamily, boolean> = {
    occ: !sameSet(occupationIds, saved.occupationIds),
    loc: !sameSet(locations, saved.locations),
    sal: salaryKey(salaryRows) !== salaryKey(salaryBaseline),
    office: officeKey(officeFrequency) !== officeKey(saved.officeFrequency),
    emp: !sameSet(employmentTypes, saved.employmentTypes),
    // No saved baseline: "overridden" and "chosen" are the same fact.
    skl: skills.length > 0,
  };
  return {
    frame: {
      occupations: occupationIds,
      locations,
      salaryRows,
      officeModes: officeFrequencyRemoteModes(officeFrequency),
      // The frame's own arm, in the condition spelling: the saved types (or the
      // band's override) narrow the count and the list alike, and every type
      // — or none — is no condition.
      employmentTypes: employmentTypesCondition(employmentTypes) ?? [],
    },
    occupationIds,
    locations,
    salaryRows,
    officeFrequency,
    employmentTypes,
    skills,
    salaryBaseline,
    overridden,
    anyOverride: OVERLAY_FAMILIES.some((family) => overridden[family]),
  };
}

/** Serialize a family's effective value into its URL tokens. */
export function familyTokens(
  family: OverlayFamily,
  value: {
    occupationIds?: readonly string[];
    locations?: readonly string[];
    salaryRows?: readonly DesiredSalaryRow[];
    officeFrequency?: DesiredOfficeFrequency | undefined;
    employmentTypes?: readonly EmploymentType[];
    skills?: readonly string[];
  },
): string[] {
  switch (family) {
    case "occ":
      return [...(value.occupationIds ?? [])];
    case "loc":
      return [...(value.locations ?? [])];
    case "sal":
      return (value.salaryRows ?? []).map((row) => `${row.currency}:${row.min}`);
    case "office":
      // No saved value spells as the whole scale: the band always holds a range, and a range equal to this
      // baseline drops out of the URL (canonical form, the `emp` "every type = none" posture).
      return [officeKey(value.officeFrequency)];
    case "emp":
      return [...(value.employmentTypes ?? [])];
    case "skl":
      return [...(value.skills ?? [])];
  }
}

const withoutKeys = (params: URLSearchParams, keys: readonly string[]): URLSearchParams => {
  const next = new URLSearchParams(params);
  for (const key of keys) next.delete(key);
  return next;
};

/**
 * Rebuild the URL after a band edit. The family's params are replaced by
 * `nextTokens`; a value identical to the family's BASELINE tokens removes the
 * params instead (canonical form — the chip goes out), and an empty value
 * over a non-empty baseline writes the explicit clear `<name>=`. Every
 * condition change drops the page position (back to page 1). `emp` never
 * writes `emp=`: the band refuses the empty set (at least one chip stays), and
 * the parser reads `emp=` as the baseline anyway, so there is nothing to say.
 * `skl` never writes `skl=` either — its baseline is always empty, so the
 * `sameSet` branch above removes the family whenever the band empties it.
 * `office` never writes `office=` either: the band's value is always a range,
 * and its "no condition" is the whole scale, which the baseline of a person
 * with no saved value already spells.
 */
export function paramsAfterFamilyEdit(
  current: URLSearchParams,
  family: OverlayFamily,
  nextTokens: readonly string[],
  baselineTokens: readonly string[],
): URLSearchParams {
  const next = withoutKeys(current, [family, "page"]);
  if (sameSet(nextTokens, baselineTokens)) return next;
  if (nextTokens.length === 0) {
    if (family !== "emp" && baselineTokens.length > 0) next.append(family, "");
    return next;
  }
  for (const token of nextTokens) next.append(family, token);
  return next;
}

/** Drop one family's override and return it to its baseline. */
export function paramsWithoutFamily(
  current: URLSearchParams,
  family: OverlayFamily,
): URLSearchParams {
  return withoutKeys(current, [family, "page"]);
}

/**
 * Revert to preferred conditions: drop the whole condition layer and the page position; `q` and `tab`
 * deliberately survive (the reset touches conditions only).
 */
export function paramsWithoutOverrides(current: URLSearchParams): URLSearchParams {
  return withoutKeys(current, [...OVERLAY_FAMILIES, "page"]);
}

/**
 * When switching tabs, change `tab` and drop the page position. The overlay (families, `q`) is PRESERVED,
 * so browse's unsaved override layer survives an interests round trip; the page position is dropped because
 * it belongs to the list the person is leaving, and a stale one would land mid-list on return.
 * `browse` is the default lens, represented canonically by the parameter's absence.
 */
export function paramsWithTab(
  current: URLSearchParams,
  tab: "browse" | "interests",
): URLSearchParams {
  const next = withoutKeys(current, ["tab", "page"]);
  if (tab !== "browse") next.append("tab", tab);
  return next;
}

/**
 * Turn to a page of the browse list. Page 1 is spelled by the parameter's
 * absence (canonical form, the `tab=browse` posture), so a link back to the
 * first page and the default view are one URL.
 */
export function paramsWithPage(current: URLSearchParams, page: number): URLSearchParams {
  const next = withoutKeys(current, ["page"]);
  if (page > 1) next.set("page", String(page));
  return next;
}

/**
 * Apply an Enter-confirmed interpretation to the URL. Each
 * INTERPRETED family wholly replaces its params (the override layer's own
 * replacement semantics), families the interpretation did not speak keep
 * their current override, `q` becomes the residual keyword (dropped when
 * empty), the page position resets to page 1, and `tab` survives untouched.
 * Pure — the action serializes this into the 303 target.
 */
export function paramsWithInterpretation(
  current: URLSearchParams,
  interpreted: InterpretedSearchQuery,
): URLSearchParams {
  const next = withoutKeys(current, ["q", "page"]);
  const { families } = interpreted;
  const replace = (family: OverlayFamily, tokens: readonly string[]) => {
    next.delete(family);
    for (const token of tokens) next.append(family, token);
  };
  if (families.occupations !== undefined) replace("occ", families.occupations);
  if (families.skills !== undefined) replace("skl", families.skills);
  if (families.locations !== undefined) replace("loc", families.locations);
  if (families.salaries !== undefined) {
    replace(
      "sal",
      families.salaries.map((row) => `${row.currency}:${row.min}`),
    );
  }
  if (families.officeFrequency !== undefined) {
    replace("office", [`${families.officeFrequency.min}..${families.officeFrequency.max}`]);
  }
  if (families.employment !== undefined) replace("emp", families.employment);
  const residual = interpreted.residual.trim();
  if (residual !== "") next.set("q", residual);
  return next;
}

const REMOTE_MODES = ["none", "hybrid", "full"] as const;

/**
 * Project the effective conditions onto the free-word search facets — ALL axes, without loss: country-code
 * locations and multi-currency salary rows use (`locationPreferenceSchema` elements + `minBaseSalaries`).
 * All-true office modes (no preference) omit the facet; the employment facet carries the frame arm's condition
 * spelling, where every type is the same no-condition spelling as none (`employmentTypesCondition`, the SQL
 * arm's twin). The band's skill words project as the ALL-OF `skills` facet (ADR-0242) — the TS predicate's
 * copy of the SQL arm browse reads.
 */
export function facetsProjection(effective: EffectiveConditions): JobSearchFacets {
  const officeModes: RemoteWork[] = REMOTE_MODES.filter(
    (mode) => effective.frame.officeModes[mode],
  );
  const employmentType = employmentTypesCondition(effective.employmentTypes);
  return {
    ...(effective.frame.occupations.length > 0 && {
      occupations: [...effective.frame.occupations],
    }),
    ...(effective.frame.locations.length > 0 && { jobLocation: [...effective.frame.locations] }),
    ...(effective.salaryRows.length > 0 && {
      minBaseSalaries: effective.salaryRows.map(({ currency, min }) => ({ currency, min })),
    }),
    ...(officeModes.length < REMOTE_MODES.length && { officeModes }),
    ...(employmentType !== undefined && { employmentType }),
    ...(effective.skills.length > 0 && { skills: [...effective.skills] }),
  };
}

/**
 * The legacy facet vocabulary (`employmentType` / `jobLocation` /
 * `minBaseSalary`) maps onto the current layer with a 301: `employmentType`→
 * `emp`, `jobLocation`→`loc`, `minBaseSalary`→`sal=JPY:<min>` (the legacy
 * field was JPY-labeled), `q` and everything else preserved. Returns `null`
 * when the URL carries none of the legacy names (no redirect).
 */
export function legacySearchRedirect(url: URL): string | null {
  const params = url.searchParams;
  const legacy = ["employmentType", "jobLocation", "minBaseSalary"];
  if (!legacy.some((name) => params.has(name))) return null;
  const next = new URLSearchParams();
  for (const [key, value] of params) {
    if (legacy.includes(key)) continue;
    next.append(key, value);
  }
  for (const value of params.getAll("employmentType")) {
    if (value !== "") next.append("emp", value);
  }
  for (const value of params.getAll("jobLocation")) {
    if (value !== "") next.append("loc", value);
  }
  const minBaseSalary = params.get("minBaseSalary");
  const isMappableLegacySalary =
    minBaseSalary !== null && minBaseSalary !== "" && /^\d+$/.test(minBaseSalary);
  if (isMappableLegacySalary) {
    next.append("sal", `JPY:${minBaseSalary}`);
  }
  const query = next.toString();
  return query === "" ? url.pathname : `${url.pathname}?${query}`;
}
