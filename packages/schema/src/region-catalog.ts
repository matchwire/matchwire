/**
 * Store codes only. The web app supplies localized country and region names. Group IDs
 * let the picker organize the supported regions without embedding labels here.
 */

/** One curated region: an ISO 3166-2 code plus an optional stable group id. */
export interface RegionCatalogEntry {
  /** ISO 3166-2 subdivision code, e.g. `"JP-13"`. */
  readonly code: string;
  /**
   * Stable group id for `<optgroup>` rendering (e.g. `"kanto"`), resolved to
   * a display label via the `locations:group.<id>` i18n key. Optional — a
   * country's regions may be flat.
   */
  readonly group?: string;
}

const range = (from: number, to: number, group: string): readonly RegionCatalogEntry[] =>
  Array.from({ length: to - from + 1 }, (_, i) => ({
    code: `JP-${String(from + i).padStart(2, "0")}`,
    group,
  }));

const flat = (country: string, codes: readonly string[]): readonly RegionCatalogEntry[] =>
  codes.map((code) => ({ code: `${country}-${code}` }));

/**
 * Region catalog for every selectable market, in ISO 3166-2 code order.
 * `JP` keeps the 47 prefectures (JP-01..JP-47) grouped into the 7
 * traditional regions used by the selector. The remaining markets are flat (no `group`):
 *
 * - `CN`: the 31 mainland province-level divisions (22 provinces, 5
 *   autonomous regions, 4 municipalities), in the CURRENT alphabetic
 *   ISO 3166-2:CN codes — the 2017-11-23 ISO update replaced the legacy
 *   numeric codes (`CN-BJ`, not `CN-11`). `CN-TW` / `CN-HK` / `CN-MO` are
 *   deliberately absent — TW is presented as its own market and HK/MO are
 *   distinct ISO countries outside the market list.
 * - `TW`: all 22 ISO 3166-2:TW divisions (6 special municipalities, 3
 *   cities, 13 counties).
 * - `US`: the 50 states plus `US-DC`; the 6 outlying territories (AS, GU,
 *   MP, PR, UM, VI) are deliberately absent.
 */
export const REGION_CATALOG: Record<string, readonly RegionCatalogEntry[]> = {
  CN: flat("CN", [
    "AH",
    "BJ",
    "CQ",
    "FJ",
    "GD",
    "GS",
    "GX",
    "GZ",
    "HA",
    "HB",
    "HE",
    "HI",
    "HL",
    "HN",
    "JL",
    "JS",
    "JX",
    "LN",
    "NM",
    "NX",
    "QH",
    "SC",
    "SD",
    "SH",
    "SN",
    "SX",
    "TJ",
    "XJ",
    "XZ",
    "YN",
    "ZJ",
  ]),
  JP: [
    ...range(1, 7, "hokkaido-tohoku"),
    ...range(8, 14, "kanto"),
    ...range(15, 23, "chubu"),
    ...range(24, 30, "kinki"),
    ...range(31, 35, "chugoku"),
    ...range(36, 39, "shikoku"),
    ...range(40, 47, "kyushu-okinawa"),
  ],
  TW: flat("TW", [
    "CHA",
    "CYI",
    "CYQ",
    "HSQ",
    "HSZ",
    "HUA",
    "ILA",
    "KEE",
    "KHH",
    "KIN",
    "LIE",
    "MIA",
    "NAN",
    "NWT",
    "PEN",
    "PIF",
    "TAO",
    "TNN",
    "TPE",
    "TTT",
    "TXG",
    "YUN",
  ]),
  US: flat("US", [
    "AK",
    "AL",
    "AR",
    "AZ",
    "CA",
    "CO",
    "CT",
    "DC",
    "DE",
    "FL",
    "GA",
    "HI",
    "IA",
    "ID",
    "IL",
    "IN",
    "KS",
    "KY",
    "LA",
    "MA",
    "MD",
    "ME",
    "MI",
    "MN",
    "MO",
    "MS",
    "MT",
    "NC",
    "ND",
    "NE",
    "NH",
    "NJ",
    "NM",
    "NV",
    "NY",
    "OH",
    "OK",
    "OR",
    "PA",
    "RI",
    "SC",
    "SD",
    "TN",
    "TX",
    "UT",
    "VA",
    "VT",
    "WA",
    "WI",
    "WV",
    "WY",
  ]),
};

/**
 * The selectable target markets: ISO 3166-1 alpha-2 codes in code
 * order. This is the vocabulary of the location selects and the generated
 * display-name catalogs, NOT a contract restriction — `location.ts` keeps
 * accepting any ISO-shaped code, and stored out-of-market codes stay
 * displayable through their raw-code fallbacks.
 */
export const COUNTRY_CODES: readonly string[] = ["CN", "JP", "TW", "US"];

// There is deliberately NO locale→country table here: browsing-state defaults
// come only from the person's own signals (saved value, saved residence), and
// the UI locale's role is limited to display names and option ordering.
