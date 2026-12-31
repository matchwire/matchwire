import { DisplayNames } from "@formatjs/intl-displaynames";
import {
  COUNTRY_CODES,
  CURRENCY_OF_COUNTRY,
  LANGUAGE_CODES,
  LANGUAGE_NAMES,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from "@matchwire/schema";
import { beforeAll, describe, expect, it } from "vitest";
import enLocations from "../locales/en/locations.json";
import enSalary from "../locales/en/salary.json";
import jaLocations from "../locales/ja/locations.json";
import jaSalary from "../locales/ja/salary.json";
import zhHansLocations from "../locales/zh-Hans/locations.json";
import zhHansSalary from "../locales/zh-Hans/salary.json";
import zhHantLocations from "../locales/zh-Hant/locations.json";
import zhHantSalary from "../locales/zh-Hant/salary.json";

type GeneratedNames = Readonly<Record<string, string>>;
type LocationCatalog = { readonly countryName: GeneratedNames };
type SalaryCatalog = { readonly currencyName: GeneratedNames };

const locationsByLocale = {
  en: enLocations,
  ja: jaLocations,
  "zh-Hans": zhHansLocations,
  "zh-Hant": zhHantLocations,
} as const satisfies Record<SupportedLocale, LocationCatalog>;

const salaryByLocale = {
  en: enSalary,
  ja: jaSalary,
  "zh-Hans": zhHansSalary,
  "zh-Hant": zhHantSalary,
} as const satisfies Record<SupportedLocale, SalaryCatalog>;

const LANGUAGE_NAME_OVERRIDES: Partial<Record<SupportedLocale, Readonly<Record<string, string>>>> =
  {
    en: { tl: "Tagalog" },
    ja: { nan: "台湾語(閩南語)", tl: "タガログ語" },
    "zh-Hans": { tl: "他加禄语" },
    "zh-Hant": { nan: "台語（閩南語）", tl: "他加祿文" },
  };

const countryCodes = [...COUNTRY_CODES].sort();
const currencyCodes = [...new Set(Object.values(CURRENCY_OF_COUNTRY))].sort();
const languageCodes = [...LANGUAGE_CODES].sort();

beforeAll(async () => {
  // Locale-data modules register themselves on the active constructor. Use the
  // package's own implementation as the independent oracle, then restore the
  // native constructor before any assertion or product code runs.
  const descriptor = Object.getOwnPropertyDescriptor(Intl, "DisplayNames");
  Object.defineProperty(Intl, "DisplayNames", {
    configurable: true,
    writable: true,
    value: DisplayNames,
  });
  try {
    await Promise.all([
      import("@formatjs/intl-displaynames/locale-data/en.js"),
      import("@formatjs/intl-displaynames/locale-data/ja.js"),
      import("@formatjs/intl-displaynames/locale-data/zh-Hans.js"),
      import("@formatjs/intl-displaynames/locale-data/zh-Hant.js"),
    ]);
  } finally {
    if (descriptor !== undefined) Object.defineProperty(Intl, "DisplayNames", descriptor);
  }
});

describe("generated Intl name catalogs", () => {
  it.each(SUPPORTED_LOCALES)("%s has every pinned country name and no extra keys", (locale) => {
    const actual: GeneratedNames = locationsByLocale[locale].countryName;
    expect(Object.keys(actual).sort()).toEqual(countryCodes);

    const expected = new DisplayNames(locale, {
      type: "region",
      style: "long",
      fallback: "none",
    });
    for (const code of countryCodes) {
      expect(actual[code], `${locale} country ${code}`).toBe(expected.of(code));
    }
  });

  it.each(SUPPORTED_LOCALES)("%s has every pinned currency name and no extra keys", (locale) => {
    const actual: GeneratedNames = salaryByLocale[locale].currencyName;
    expect(Object.keys(actual).sort()).toEqual(currencyCodes);

    const expected = new DisplayNames(locale, {
      type: "currency",
      style: "long",
      fallback: "none",
    });
    for (const code of currencyCodes) {
      expect(actual[code], `${locale} currency ${code}`).toBe(expected.of(code));
    }
  });

  it.each(SUPPORTED_LOCALES)(
    "%s has every pinned language name and no extra keys (dialect names + the ADR-0174 overrides)",
    (locale) => {
      const actual: GeneratedNames = LANGUAGE_NAMES[locale];
      expect(Object.keys(actual).sort()).toEqual(languageCodes);

      const expected = new DisplayNames(locale, {
        type: "language",
        style: "long",
        fallback: "none",
      });
      const overrides = LANGUAGE_NAME_OVERRIDES[locale] ?? {};
      for (const code of languageCodes) {
        expect(actual[code], `${locale} language ${code}`).toBe(
          overrides[code] ?? expected.of(code),
        );
      }
    },
  );
});
