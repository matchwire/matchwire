import { COUNTRY_CODES, REGION_CATALOG } from "@matchwire/schema";
import type { TFunction } from "i18next";
import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { countryDisplayName, locationPreferenceLabel, regionLabel } from "../location-labels";
import { Button } from "./button";
import { Chip } from "./chip";
import { CHIP_SEAT_CLASS, CHIP_SEAT_PROPS } from "./chip-remove-focus";
import { Select } from "./select";

/**
 * Controlled two-stage location picker: country, then optional region. Entries
 * can be a whole country (`US`) or region (`JP-13`) in one insertion-ordered
 * list. Countries come from schema `COUNTRY_CODES` and the generated display
 * name catalog (ADR-0152); only countries curated in `REGION_CATALOG` support
 * drill-down. The consuming surface owns explanatory copy to avoid duplicated
 * guidance. A chip removed by its × hands the focus the × held to the chip
 * beside it, and the last one to the country select (`chip-remove-focus.ts`).
 */

/**
 * Add one entry, resolving the gesture's intent so the touched country never
 * keeps a contained pair (pure, exported for tests): adding a whole country
 * absorbs that country's region entries (broadening); adding a region while
 * its whole country is selected REPLACES the country in place (narrowing, the chip changes
 * where it stands so the resolution is visible);
 * duplicates are no-ops; insertion order is preserved.
 */
export function withLocationPreference(current: readonly string[], entry: string): string[] {
  const country = entry.slice(0, 2);
  if (entry === country) {
    if (current.includes(country)) {
      // Re-adding a selected country still absorbs its regions (a degenerate
      // stored cohabitation), keeping the country where it stands.
      return current.filter((kept) => kept === country || kept.slice(0, 2) !== country);
    }
    return [...current.filter((kept) => kept.slice(0, 2) !== country), country];
  }
  if (current.includes(entry)) {
    // A duplicate region still resolves a degenerate cohabiting country.
    return current.filter((kept) => kept !== country);
  }
  if (current.includes(country)) return current.map((kept) => (kept === country ? entry : kept));
  return [...current, entry];
}

function countrySelectOptions(
  t: TFunction,
  locale: string,
  preferredCountry?: string,
): ReadonlyArray<readonly [string, string]> {
  const named = COUNTRY_CODES.map((code) => [code, countryDisplayName(t, locale, code)] as const);
  const collator = new Intl.Collator(locale);
  const sorted = named
    .filter(([code]) => code !== preferredCountry)
    .sort((a, b) => collator.compare(a[1], b[1]));
  const preferred = named.find(([code]) => code === preferredCountry);
  return preferred !== undefined ? [preferred, ...sorted] : sorted;
}

/**
 * The `locations:group.<id>` optgroup labels, statically enumerated so the
 * i18next-cli extractor keeps the keys (the `preservePatterns` posture).
 */
function regionGroupLabel(t: TFunction, group: string): string {
  switch (group) {
    case "hokkaido-tohoku":
      return t("locations:group.hokkaido-tohoku");
    case "kanto":
      return t("locations:group.kanto");
    case "chubu":
      return t("locations:group.chubu");
    case "kinki":
      return t("locations:group.kinki");
    case "chugoku":
      return t("locations:group.chugoku");
    case "shikoku":
      return t("locations:group.shikoku");
    case "kyushu-okinawa":
      return t("locations:group.kyushu-okinawa");
    default:
      return group;
  }
}

/**
 * Regions of one curated country, grouped in catalog order for `<optgroup>`.
 */
function groupedRegions(
  regions: readonly { code: string; group?: string }[],
): ReadonlyArray<{ group: string | undefined; codes: string[] }> {
  const grouped: Array<{ group: string | undefined; codes: string[] }> = [];
  for (const { code, group } of regions) {
    const last = grouped[grouped.length - 1];
    if (last !== undefined && last.group === group) last.codes.push(code);
    else grouped.push({ group, codes: [code] });
  }
  return grouped;
}

export type LocationPickerProps = {
  /** The selected entries (LocationPreference codes), insertion-ordered. */
  value: readonly string[];
  onChange: (next: string[]) => void;
  /**
   * The candidate's current country (basics.location.countryCode) — listed
   * FIRST in the country select as a starting point. Never auto-added to
   * `value` (research 16 §5-4: living somewhere is not desiring it).
   */
  defaultCountry?: string;
  /**
   * Uncontrolled initial country, empty by default. This lets static SSR tests
   * exercise the region slot and is never written back to `value`.
   */
  initialCountry?: string;
  /**
   * Entry granularity. `region` uses the two-tier mixed list. `country` edits a
   * plain country set with no region tier or whole-country qualifier; chips use
   * bare country names. Employer applicant-location editing uses this mode.
   */
  granularity?: "region" | "country";
  "data-testid"?: string;
  id?: string;
};

export function LocationPicker({
  value,
  onChange,
  defaultCountry,
  initialCountry = "",
  granularity = "region",
  "data-testid": testId = "location-picker",
  id,
}: LocationPickerProps) {
  const { t, i18n } = useTranslation("locations");
  const locale = i18n.language;
  const [country, setCountry] = useState(initialCountry);
  const countryField = useRef<HTMLSelectElement>(null);

  const countryOptions = useMemo(
    () => countrySelectOptions(t, locale, defaultCountry),
    [t, locale, defaultCountry],
  );

  const regions = country === "" || granularity === "country" ? undefined : REGION_CATALOG[country];
  const countryName = country === "" ? "" : countryDisplayName(t, locale, country);

  const add = (entry: string) => onChange(withLocationPreference(value, entry));

  return (
    <div id={id} className="flex flex-col gap-2.5" data-testid={testId}>
      {value.length > 0 ? (
        <ul
          className="m-0 flex list-none flex-wrap gap-1.5 p-0"
          aria-label={t("chipsLabel")}
          data-testid={`${testId}-chips`}
        >
          {value.map((entry) => {
            const label =
              granularity === "country"
                ? countryDisplayName(t, locale, entry)
                : locationPreferenceLabel(t, locale, entry);
            return (
              <li key={entry} {...CHIP_SEAT_PROPS} className={CHIP_SEAT_CLASS}>
                <Chip
                  tier={1}
                  data-testid={`${testId}-chip-${entry}`}
                  onRemove={() => onChange(value.filter((kept) => kept !== entry))}
                  removeLabel={t("remove", { label })}
                  removeTestId={`${testId}-remove-${entry}`}
                  addField={countryField}
                >
                  <span data-testid={`${testId}-name-${entry}`}>{label}</span>
                </Chip>
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <Select
          ref={countryField}
          variant="compact"
          value={country}
          onChange={(event) => setCountry(event.target.value)}
          aria-label={t("selectCountry")}
          data-testid={`${testId}-country`}
        >
          <option value="">{t("selectCountryPlaceholder")}</option>
          {countryOptions.map(([code, name]) => (
            <option key={code} value={code}>
              {name}
            </option>
          ))}
        </Select>
        {country !== "" && regions !== undefined ? (
          <Select
            variant="compact"
            value=""
            onChange={(event) => {
              if (event.target.value !== "") add(event.target.value);
            }}
            aria-label={t("selectRegion", { name: countryName })}
            data-testid={`${testId}-region`}
          >
            <option value="">{t("selectRegionPlaceholder")}</option>
            {groupedRegions(regions).map(({ group, codes }) =>
              group !== undefined ? (
                <optgroup key={group} label={regionGroupLabel(t, group)}>
                  {codes.map((code) => (
                    <option key={code} value={code} disabled={value.includes(code)}>
                      {regionLabel(t, code)}
                    </option>
                  ))}
                </optgroup>
              ) : (
                codes.map((code) => (
                  <option key={code} value={code} disabled={value.includes(code)}>
                    {regionLabel(t, code)}
                  </option>
                ))
              ),
            )}
          </Select>
        ) : null}
        {country !== "" ? (
          <Button
            size="control-compact"
            variant="outline"
            onClick={() => add(country)}
            data-testid={`${testId}-add-whole`}
          >
            {granularity === "country"
              ? t("addCountry", { name: countryName })
              : t("addWhole", { name: countryName })}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
