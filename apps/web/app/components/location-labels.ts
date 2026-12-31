import { type JobPosting, jobLocationsOf } from "@matchwire/schema";
import type { TFunction } from "i18next";

/**
 * Web-layer labels for schema location codes. Country names come from the
 * generated `locations:countryName.<CC>` catalog (ADR-0152), so SSR and client
 * never consult different engine ICU data. Minimal `locations:country.<CC>`
 * overrides handle intentional product wording, such as the shorter Japanese
 * US name. Region names are hand-written catalog copy under
 * `locations:regionName.<code>` (the pinned locale data has no subdivision
 * names), one key per `REGION_CATALOG` entry across all four markets.
 * Labels never enter contracts.
 */

/**
 * No-fallback, no-empty catalog lookup — the override must come from the
 * requested locale itself. A missing or empty value comes back as the bare key
 * (returnEmptyString: false + fallbackLng: false), which means "no override".
 */
const resolved = (value: string, key: string): string | undefined =>
  value === "" || value === key ? undefined : value;

/**
 * The `locations:country.<CC>` vocabulary overrides, statically enumerated
 * so the i18next-cli extractor keeps the keys (the `preservePatterns`
 * posture). `lng` + `fallbackLng: false` scope the lookup to the requested
 * locale: an untranslated override must fall to the generated locale entry,
 * never down the →en fallback chain.
 */
function countryNameOverride(t: TFunction, locale: string, code: string): string | undefined {
  const options = { lng: locale, fallbackLng: false as const };
  switch (code) {
    case "US":
      return resolved(t("locations:country.US", options), "country.US");
    default:
      return undefined;
  }
}

/** Resolves a country through product override, generated catalog, then raw code. */
export function countryDisplayName(t: TFunction, locale: string, code: string): string {
  const override = countryNameOverride(t, locale, code);
  if (override !== undefined) return override;
  const key = `countryName.${code}`;
  const generated = resolved(t(`locations:${key}`, { lng: locale, fallbackLng: false }), key);
  return generated ?? code;
}

/**
 * Resolves one ISO 3166-2 region code through the hand-written
 * `locations:regionName.<code>` catalog, falling back to the raw code for
 * anything outside it (a stored out-of-market region stays displayable and
 * removable). Hand-written copy is complete in all four locales, so the
 * ordinary locale→en chain applies.
 */
export function regionLabel(t: TFunction, code: string): string {
  const key = `regionName.${code}`;
  return resolved(t(`locations:${key}`), key) ?? code;
}

/**
 * Formats one desired location. Region codes use `regionLabel`, with raw
 * fallback outside the market catalog. Country codes receive the
 * whole-country qualifier.
 */
export function locationPreferenceLabel(t: TFunction, locale: string, entry: string): string {
  if (entry.includes("-")) return regionLabel(t, entry);
  return t("locations:countryWhole", { name: countryDisplayName(t, locale, entry) });
}

/**
 * THE work-location display line for a posting fragment: the read-through
 * list (`jobLocationsOf` — never a raw single-field read, so multi-site and
 * whole-country postings render whole and a country entry gets its whole-country
 * qualifier instead of a raw code), each entry through
 * {@link locationPreferenceLabel}, joined with the shared list separator.
 * `null` when the location is undisclosed (both fields absent).
 */
export function jobLocationsLabel(
  t: TFunction,
  locale: string,
  posting: Pick<JobPosting, "jobLocation" | "jobLocations">,
): string | null {
  const entries = jobLocationsOf(posting);
  if (entries.length === 0) return null;
  return entries
    .map((entry) => locationPreferenceLabel(t, locale, entry))
    .join(t("common:separator.list"));
}
