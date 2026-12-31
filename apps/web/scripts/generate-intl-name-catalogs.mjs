import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";

/**
 * Generates the country and currency display-name subtrees of every supported
 * locale's web catalog, and the per-locale language-name columns of
 * `@matchwire/schema`'s `language-names.ts`, from the exact-pinned FormatJS
 * locale data (ADR-0152). Other catalog keys are preserved.
 *
 * Language names use the CLDR `language` type's DIALECT long names, with a
 * small hand-written override layer for the allowlist framings ADR-0174
 * fixes (`nan` must keep the 閩南語 parenthetical and never read as "the
 * Chinese spoken in Taiwan"). They live in the schema package rather than the
 * web catalogs because the fit-report and assessment materials read them too: the `en` column
 * is `LANGUAGE_NAME_EN` itself, so this generator
 * writes only the other locales' columns, between the file's markers.
 *
 * The schema package must be built because workspace package exports point at
 * dist. Run `pnpm --filter @matchwire/schema build` before this command.
 */

const require = createRequire(import.meta.url);
const webRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const checkOnly = process.argv.includes("--check");

const schema = await import("@matchwire/schema").catch((error) => {
  console.error(
    "Could not import @matchwire/schema. Run `pnpm --filter @matchwire/schema build` first.",
  );
  throw error;
});
const { COUNTRY_CODES, CURRENCY_OF_COUNTRY, DEFAULT_LOCALE, LANGUAGE_CODES, SUPPORTED_LOCALES } =
  schema;

const countryCodes = [...COUNTRY_CODES].sort();
const currencyCodes = [...new Set(Object.values(CURRENCY_OF_COUNTRY))].sort();
const languageCodes = [...LANGUAGE_CODES].sort();

/**
 * Hand-written framing overrides on top of the CLDR names (ADR-0174): the
 * zh-Hant and ja names for `nan` must carry the 閩南語 parenthetical so the
 * entry reads as the distinct language, never a regional variant of Chinese.
 * Keys absent here fall through to the CLDR name.
 */
const LANGUAGE_NAME_OVERRIDES = {
  ja: { nan: "台湾語(閩南語)" },
  "zh-Hant": { nan: "台語（閩南語）" },
};

/** The schema file whose generated section holds the non-default locales' language names. */
const LANGUAGE_NAMES_FILE = join(
  webRoot,
  "..",
  "..",
  "packages",
  "schema",
  "src",
  "language-names.ts",
);
const GENERATED_START = "// GENERATED DATA SECTION";
const GENERATED_END = "// END GENERATED DATA SECTION";

/** The TypeScript constant name of one locale's column (`zh-Hans` → `LANGUAGE_NAME_ZH_HANS`). */
const columnConstant = (locale) => `LANGUAGE_NAME_${locale.replace(/-/g, "_").toUpperCase()}`;

/** Read one generated locale-data module without mutating the host Intl. */
function loadLocaleTypes(locale) {
  const file = require.resolve(`@formatjs/intl-displaynames/locale-data/${locale}.js`);
  let captured;
  runInNewContext(readFileSync(file, "utf8"), {
    Intl: {
      DisplayNames: {
        __addLocaleData(payload) {
          captured = payload;
        },
      },
    },
  });
  if (captured?.locale !== locale) {
    throw new Error(`locale data for ${locale} did not register itself`);
  }
  return captured.data.types;
}

/** Extract long names for a closed code set and fail on every data gap. */
function namesFor(locale, types, kind, codes) {
  // The FormatJS `language` type nests style variants one level deeper than
  // region/currency; product naming uses the dialect style (the plain
  // Intl.DisplayNames default).
  const source = kind === "language" ? types[kind]?.dialect?.long : types[kind]?.long;
  if (source === undefined) throw new Error(`locale data for ${locale} has no ${kind}.long map`);
  const missing = codes.filter((code) => source[code] === undefined);
  if (missing.length > 0) {
    throw new Error(
      `pinned locale data has no ${kind} name for ${missing.join(", ")} in ${locale}`,
    );
  }
  const overrides = kind === "language" ? (LANGUAGE_NAME_OVERRIDES[locale] ?? {}) : {};
  return Object.fromEntries(codes.map((code) => [code, overrides[code] ?? source[code]]));
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortDeep(value[key])]),
  );
}

function renderedCatalog(locale, namespace, key, subtree) {
  const file = join(webRoot, "app", "locales", locale, `${namespace}.json`);
  // A namespace this generator introduces may not exist yet; start it empty.
  const catalog = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  catalog[key] = subtree;
  return { file, content: `${JSON.stringify(sortDeep(catalog), null, 2)}\n` };
}

/**
 * Splice the non-default locales' columns into the schema file between its
 * markers. The frame around the markers (imports, `LANGUAGE_NAMES`,
 * `languageName`) is hand-written and must already exist. Each column is
 * rendered in the shape biome formats it to, so `pnpm format` is a no-op.
 */
function renderedLanguageNames(columns) {
  if (!existsSync(LANGUAGE_NAMES_FILE)) {
    throw new Error(`${LANGUAGE_NAMES_FILE} is missing — its hand-written frame is not generated`);
  }
  const current = readFileSync(LANGUAGE_NAMES_FILE, "utf8");
  const start = current.indexOf(GENERATED_START);
  const end = current.indexOf(GENERATED_END);
  if (start === -1 || end === -1 || end < start) {
    throw new Error(
      `${LANGUAGE_NAMES_FILE} has no \`${GENERATED_START}\` … \`${GENERATED_END}\` markers`,
    );
  }
  const startLineEnd = current.indexOf("\n", start);
  const rendered = Object.entries(columns)
    .map(
      ([locale, names]) =>
        `const ${columnConstant(locale)}: Readonly<Record<LanguageCode, string>> = {\n` +
        `${languageCodes.map((code) => `  ${code}: ${JSON.stringify(names[code])},`).join("\n")}\n};\n`,
    )
    .join("\n");
  const content = `${current.slice(0, startLineEnd + 1)}\n${rendered}\n${current.slice(end)}`;
  return { file: LANGUAGE_NAMES_FILE, content };
}

const outputs = [];
const languageColumns = {};
for (const locale of SUPPORTED_LOCALES) {
  const types = loadLocaleTypes(locale);
  outputs.push(
    renderedCatalog(
      locale,
      "locations",
      "countryName",
      namesFor(locale, types, "region", countryCodes),
    ),
    renderedCatalog(
      locale,
      "salary",
      "currencyName",
      namesFor(locale, types, "currency", currencyCodes),
    ),
  );
  // The default locale's language column is `LANGUAGE_NAME_EN` (hand-kept in
  // `language-catalog.ts`, also the JSON Resume projection); the oracle test
  // holds it to the same pinned data.
  if (locale !== DEFAULT_LOCALE) {
    languageColumns[locale] = namesFor(locale, types, "language", languageCodes);
  }
}
outputs.push(renderedLanguageNames(languageColumns));

const stale = outputs.filter(
  ({ file, content }) => !existsSync(file) || readFileSync(file, "utf8") !== content,
);
const generatedLocales = Object.keys(languageColumns).join(", ");
if (checkOnly) {
  if (stale.length > 0) {
    console.error(
      `Generated display-name catalogs are stale:\n${stale.map(({ file }) => `- ${file}`).join("\n")}\n` +
        "Run `pnpm i18n:generate` and commit the result.",
    );
    process.exitCode = 1;
  } else {
    console.log(
      `Checked countryName (${countryCodes.length}) and currencyName (${currencyCodes.length}) ` +
        `for ${SUPPORTED_LOCALES.join(", ")}, and language names (${languageCodes.length}) for ${generatedLocales}.`,
    );
  }
} else {
  for (const { file, content } of stale) writeFileSync(file, content);
  console.log(
    `Generated countryName (${countryCodes.length}) and currencyName (${currencyCodes.length}) ` +
      `for ${SUPPORTED_LOCALES.join(", ")}, and language names (${languageCodes.length}) for ${generatedLocales}; updated ${stale.length} files.`,
  );
}
