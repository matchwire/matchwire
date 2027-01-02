// ADR-0099 catalog guard, run after `i18next-cli extract --ci --dry-run`. The extractor catches catalog drift;
// this stage enforces complete values in all canonical locales, valid ICU syntax and argument parity, tab
// titles that are not the English value copied into another locale, no half-width space between Japanese and
// ASCII or an interpolated value in ja (docs/design/README.md §11), no hard-coded Japanese copy in source, and the shared Intl boundary.
//
// The source sweep runs against a LIVE tree (sibling tests in the node --test
// lane create and remove on-tree fixtures), so a file that vanishes between
// enumeration and read is a skip, never a crash — see scripts/sweep-fs.mjs.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { parse as parseIcu, TYPE as ICU_TYPE } from "@formatjs/icu-messageformat-parser";
import ts from "typescript";
import { readdirRecursive, readFileIfPresent, statIfPresent } from "./sweep-fs.mjs";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Paths are repo-root-relative with posix separators.
export const LOCALES_DIR = "apps/web/app/locales";
export const SCAN_DIR = "apps/web/app";

/** Canonical locales: each one has a catalog dir, and every namespace, key, and value in it is required. */
export const CATALOG_LOCALES = ["en", "ja", "zh-Hans", "zh-Hant"];

/** The configured fallback chain terminates at English, which must therefore be complete. */
export const FALLBACK_TERMINAL_LOCALE = "en";

/**
 * Shrink-only exception for an existing localized salary signature. The salary helper supplies both arguments;
 * do not add new exceptions while this mismatch is removed.
 */
export const ICU_ARGUMENT_PARITY_BASELINE = {
  "ja:salary:amountManYen": "yen=>amount",
};

// ---------------------------------------------------------------------------
// Catalog loading
// ---------------------------------------------------------------------------

/** Flatten nested JSON into a map from dot-separated keys to string leaves. */
export function flattenCatalog(node, prefix = "") {
  const entries = new Map();
  for (const [key, value] of Object.entries(node)) {
    const path = prefix === "" ? key : `${prefix}.${key}`;
    if (typeof value === "string") entries.set(path, value);
    else if (value !== null && typeof value === "object") {
      for (const [childKey, childValue] of flattenCatalog(value, path)) {
        entries.set(childKey, childValue);
      }
    }
  }
  return entries;
}

/** Read all catalogs under root: Map<locale, Map<namespace, Map<key, value>>>. */
export function loadCatalogs(root) {
  const base = join(root, LOCALES_DIR);
  const catalogs = new Map();
  if (!existsSync(base)) return catalogs;
  for (const locale of readdirSync(base).sort()) {
    const localeDir = join(base, locale);
    if (!statSync(localeDir).isDirectory()) continue;
    const namespaces = new Map();
    for (const file of readdirSync(localeDir).sort()) {
      if (!file.endsWith(".json")) continue;
      const parsed = JSON.parse(readFileSync(join(localeDir, file), "utf8"));
      namespaces.set(file.replace(/\.json$/, ""), flattenCatalog(parsed));
    }
    catalogs.set(locale, namespaces);
  }
  return catalogs;
}

/** Key set across all locales: Map<namespace, Set<key>>. */
function unionKeySets(catalogs) {
  const union = new Map();
  for (const namespaces of catalogs.values()) {
    for (const [namespace, entries] of namespaces) {
      const keys = union.get(namespace) ?? new Set();
      for (const key of entries.keys()) keys.add(key);
      union.set(namespace, keys);
    }
  }
  return union;
}

/** Require every canonical locale to match the English namespace and key sets exactly. */
export function checkCatalogShape(catalogs) {
  const violations = [];
  const fail = (file, message) =>
    violations.push({ file, line: 1, rule: "catalog-shape", message });
  const actualLocales = [...catalogs.keys()].sort();
  const expectedLocales = [...CATALOG_LOCALES].sort();
  if (JSON.stringify(actualLocales) !== JSON.stringify(expectedLocales)) {
    fail(
      LOCALES_DIR,
      `catalog locale dirs must be exactly ${CATALOG_LOCALES.join("/")} — actual=${actualLocales.join("/")}`,
    );
  }
  const reference = catalogs.get("en");
  if (reference === undefined) return violations;
  const expectedNamespaces = [...reference.keys()].sort();
  for (const locale of CATALOG_LOCALES) {
    const namespaces = catalogs.get(locale);
    if (namespaces === undefined) continue;
    const actualNamespaces = [...namespaces.keys()].sort();
    if (JSON.stringify(actualNamespaces) !== JSON.stringify(expectedNamespaces)) {
      fail(`${LOCALES_DIR}/${locale}`, `${locale} has a different set of namespaces from en`);
      continue;
    }
    for (const namespace of expectedNamespaces) {
      const expectedKeys = [...(reference.get(namespace)?.keys() ?? [])].sort();
      const actualKeys = [...(namespaces.get(namespace)?.keys() ?? [])].sort();
      if (JSON.stringify(actualKeys) !== JSON.stringify(expectedKeys)) {
        fail(
          `${LOCALES_DIR}/${locale}/${namespace}.json`,
          `${locale}/${namespace} has a different set of keys from en`,
        );
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// a. Canonical-locale completeness
// ---------------------------------------------------------------------------

export function checkTerminalCompleteness(catalogs) {
  const violations = [];
  const fail = (file, message) =>
    violations.push({ file, line: 1, rule: "terminal-completeness", message });
  for (const locale of CATALOG_LOCALES) {
    const target = catalogs.get(locale);
    if (target === undefined) {
      fail(LOCALES_DIR, `canonical locale ${locale} has no catalog dir`);
      continue;
    }
    for (const [namespace, keys] of unionKeySets(catalogs)) {
      const file = `${LOCALES_DIR}/${locale}/${namespace}.json`;
      const entries = target.get(namespace);
      if (entries === undefined) {
        fail(file, `canonical locale ${locale} has no ${namespace}.json`);
        continue;
      }
      for (const key of keys) {
        const value = entries.get(key);
        if (value === undefined) {
          fail(
            file,
            `${locale} catalog is missing key ${namespace}:${key} — new copy needs a real value in ${CATALOG_LOCALES.join("/")} (docs/i18n.md)`,
          );
        } else if (value === "") {
          fail(
            file,
            `${locale} catalog has an empty value at ${namespace}:${key} — write a real value in ${CATALOG_LOCALES.join("/")} before this can merge`,
          );
        }
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b. ICU syntax validation
// ---------------------------------------------------------------------------

export function checkIcuSyntax(catalogs) {
  const violations = [];
  for (const [locale, namespaces] of catalogs) {
    for (const [namespace, entries] of namespaces) {
      for (const [key, value] of entries) {
        if (value === "") continue; // untranslated placeholder
        try {
          parseIcu(value);
        } catch (error) {
          violations.push({
            file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
            line: 1,
            rule: "icu-syntax",
            message: `ICU syntax error at ${namespace}:${key} — ${error.message} (docs/i18n.md says how to write a literal { } ')`,
          });
        }
      }
    }
  }
  return violations;
}

function icuArgumentNames(message) {
  const names = new Set();
  const visit = (elements) => {
    for (const element of elements) {
      if (
        element.type === ICU_TYPE.argument ||
        element.type === ICU_TYPE.number ||
        element.type === ICU_TYPE.date ||
        element.type === ICU_TYPE.time ||
        element.type === ICU_TYPE.select ||
        element.type === ICU_TYPE.plural
      ) {
        names.add(element.value);
      }
      if (element.type === ICU_TYPE.select || element.type === ICU_TYPE.plural) {
        for (const option of Object.values(element.options)) visit(option.value);
      } else if (element.type === ICU_TYPE.tag) {
        visit(element.children);
      }
    }
  };
  visit(parseIcu(message));
  return [...names].sort();
}

/** Require translations to use the same ICU argument names as English; categories may differ by locale. */
export function checkIcuArgumentParity(catalogs, exceptions = {}) {
  const violations = [];
  const reference = catalogs.get("en");
  if (reference === undefined) return violations;
  for (const [namespace, entries] of reference) {
    for (const [key, referenceValue] of entries) {
      let expected;
      try {
        expected = icuArgumentNames(referenceValue);
      } catch {
        continue; // checkIcuSyntax reports the malformed reference value.
      }
      for (const locale of CATALOG_LOCALES) {
        if (locale === "en") continue;
        const value = catalogs.get(locale)?.get(namespace)?.get(key);
        if (value === undefined || value === "") continue;
        let actual;
        try {
          actual = icuArgumentNames(value);
        } catch {
          continue;
        }
        if (JSON.stringify(actual) === JSON.stringify(expected)) continue;
        const signature = `${expected.join(",")}=>${actual.join(",")}`;
        if (exceptions[`${locale}:${namespace}:${key}`] === signature) continue;
        violations.push({
          file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
          line: 1,
          rule: "icu-argument-parity",
          message: `ICU arguments differ from en at ${namespace}:${key} — expected={${expected.join(",")}} actual={${actual.join(",")}}`,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b2. Retired scout vocabulary (ADR-0172 §6)
// ---------------------------------------------------------------------------

/**
 * The namespaces where the retired scout sense lived. `engagements` is
 * HARD-EXCLUDED (ADR-0172 §6-2): this list must never grow to include it.
 */
export const RETIRED_SCOUT_VOCAB_NAMESPACES = [
  "interestRoom",
  "decisions",
  "messages",
  "org",
  "reports",
];

/**
 * Retired tokens per locale, banned only INSIDE the scoped namespaces: the
 * glossary permits Chinese `招募` and `招聘` (recruiting and hiring) elsewhere.
 * Match `接洽` (contact) separately because
 * `主動接洽` (proactive contact) lacks `招` (recruit). Check absence
 * only. A label may describe an action without naming the chat (ADR-0172 §6).
 */
export const RETIRED_SCOUT_VOCAB_TOKENS = {
  en: ["scout"],
  ja: ["スカウト"],
  "zh-Hans": ["招募", "招聘", "接洽"],
  "zh-Hant": ["招募", "招聘", "接洽"],
};

/**
 * `${locale}:${namespace}:${key}` → the general-sense token that key
 * legitimately carries (recruiter / recruiting operations / job posting —
 * never the scout sense). Shrinks toward empty: a stale entry is itself a
 * violation, and `interestRoom` admits no entry at all (the wholesale-swept
 * namespace, ADR-0172 §6-3). The one growth that is not a regression: a key
 * that splits into successors carrying the same general-sense sentence takes
 * one entry per successor key.
 */
export const RETIRED_SCOUT_VOCAB_ALLOWLIST = {
  "zh-Hans:org:members.roleHelpMember": "招聘",
  "zh-Hant:org:members.roleHelpMember": "招募",
};

function checkSweptNamespaceEntries(allowlist, violations) {
  for (const id of Object.keys(allowlist)) {
    const namespace = id.split(":")[1];
    if (namespace === "interestRoom") {
      violations.push({
        file: "scripts/check-i18n-catalogs.mjs",
        line: 1,
        rule: "retired-scout-vocab",
        message: `an allowlist entry points into a namespace that is swept whole: ${id} — interestRoom takes no exception`,
      });
    }
  }
}

function checkStaleAllowlistEntries(allowlist, used, catalogs, violations) {
  for (const id of Object.keys(allowlist)) {
    if (used.has(id) || id.split(":")[1] === "interestRoom") continue;
    // Staleness is judged only against a catalog that actually carries the
    // entry's locale+namespace — fixture trees stay judgeable by the rules
    // they exercise, while the real tree (always complete) still fails on a
    // dead entry, so the list can only shrink.
    const [locale, namespace] = id.split(":");
    if (catalogs.get(locale)?.get(namespace) === undefined) continue;
    violations.push({
      file: "scripts/check-i18n-catalogs.mjs",
      line: 1,
      rule: "retired-scout-vocab",
      message: `dead allowlist entry: ${id} — the key or the general word is gone. Delete the entry to lock in the shrink`,
    });
  }
}

/**
 * Hold the retired scout vocabulary absent from the five scoped namespaces
 * (rule id `retired-scout-vocab`). Token-in-scope only, per-key allowlist for
 * the general recruiting sense, and the allowlist itself is verified live:
 * an entry whose key no longer exists or no longer carries its token fails,
 * so the list can only shrink.
 */
export function checkRetiredScoutVocab(catalogs, allowlist = RETIRED_SCOUT_VOCAB_ALLOWLIST) {
  const violations = [];
  const used = new Set();
  checkSweptNamespaceEntries(allowlist, violations);
  for (const locale of CATALOG_LOCALES) {
    const tokens = RETIRED_SCOUT_VOCAB_TOKENS[locale] ?? [];
    if (tokens.length === 0) continue;
    const namespaces = catalogs.get(locale);
    if (namespaces === undefined) continue;
    for (const namespace of RETIRED_SCOUT_VOCAB_NAMESPACES) {
      const entries = namespaces.get(namespace);
      if (entries === undefined) continue;
      for (const [key, value] of entries) {
        if (typeof value !== "string") continue;
        const haystack = locale === "en" ? value.toLowerCase() : value;
        const hit = tokens.find((token) => haystack.includes(token));
        if (hit === undefined) continue;
        const id = `${locale}:${namespace}:${key}`;
        if (allowlist[id] === hit) {
          used.add(id);
          continue;
        }
        violations.push({
          file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
          line: 1,
          rule: "retired-scout-vocab",
          message: `retired word "${hit}" is still in ${namespace}:${key} — its successor is chat/チャット/聊天`,
        });
      }
    }
  }
  checkStaleAllowlistEntries(allowlist, used, catalogs, violations);
  return violations;
}

// ---------------------------------------------------------------------------
// b3. Tab titles left in English
// ---------------------------------------------------------------------------

/** The product name stays as written in every locale, so it is not evidence of a translation. */
const TAB_TITLE_PRODUCT_NAME = "matchwire";

/**
 * A browser-tab title is spelled `metaTitle`, `<something>MetaTitle` or `meta.title` in the catalogs.
 * A title a route spells another way is outside this rule.
 */
export function isTabTitleKey(key) {
  return /(?:^|\.)(?:metaTitle|[A-Za-z0-9]+MetaTitle|meta\.title)$/.test(key);
}

function icuLiteralText(elements) {
  let text = "";
  for (const element of elements) {
    if (element.type === ICU_TYPE.literal) text += element.value;
    else if (element.type === ICU_TYPE.select || element.type === ICU_TYPE.plural) {
      for (const option of Object.values(element.options)) text += icuLiteralText(option.value);
    } else if (element.type === ICU_TYPE.tag) text += icuLiteralText(element.children);
  }
  return text;
}

/**
 * Fail a tab title whose translation is the English value copied verbatim (rule id
 * `tab-title-untranslated`). A title made only of interpolated values and the product name —
 * `{title} — matchwire` — is the same in every locale and passes.
 */
export function checkTabTitlesTranslated(catalogs) {
  const violations = [];
  const reference = catalogs.get(FALLBACK_TERMINAL_LOCALE);
  if (reference === undefined) return violations;
  for (const [namespace, entries] of reference) {
    for (const [key, referenceValue] of entries) {
      if (!isTabTitleKey(key)) continue;
      let words;
      try {
        words = icuLiteralText(parseIcu(referenceValue)).replaceAll(TAB_TITLE_PRODUCT_NAME, "");
      } catch {
        continue; // checkIcuSyntax reports the malformed reference value.
      }
      if (!/\p{L}/u.test(words)) continue;
      for (const locale of CATALOG_LOCALES) {
        if (locale === FALLBACK_TERMINAL_LOCALE) continue;
        if (catalogs.get(locale)?.get(namespace)?.get(key) !== referenceValue) continue;
        violations.push({
          file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
          line: 1,
          rule: "tab-title-untranslated",
          message: `tab title is still in English at ${namespace}:${key} — translate "${referenceValue}" into ${locale}`,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b4. Half-width spaces between Japanese and ASCII or an interpolated value
// ---------------------------------------------------------------------------

// Kanji, hiragana and katakana by script, plus the CJK symbols-and-punctuation, hiragana and katakana
// blocks (「」 quotes, 、。 punctuation, ・ middle dot and ー vowel mark). Exclude fullwidth forms
// such as ＋（）： (plus, parentheses and colon). A ＋ before a
// label is a symbol, the same as the — and ○ that this rule leaves alone.
const JA_SPACING_JAPANESE = /[\p{sc=Han}\p{sc=Hira}\p{sc=Kana}　-ヿ]/u;
const JA_SPACING_ASCII = /[A-Za-z0-9]/;

/**
 * Read an ICU message as a flat run of characters and value slots. A plural or select is one slot from
 * outside; each of its options is a run of its own, collected into `runs`. A tag's children read inline.
 */
function jaSpacingRuns(elements, runs = []) {
  const run = [];
  const visit = (nodes) => {
    for (const node of nodes) {
      if (node.type === ICU_TYPE.literal) {
        for (const ch of node.value) run.push({ ch });
      } else if (node.type === ICU_TYPE.tag) {
        visit(node.children);
      } else if (node.type === ICU_TYPE.pound) {
        run.push({ slot: "#" });
      } else {
        run.push({ slot: `{${node.value}}` });
        if (node.type === ICU_TYPE.select || node.type === ICU_TYPE.plural) {
          for (const option of Object.values(node.options)) jaSpacingRuns(option.value, runs);
        }
      }
    }
  };
  visit(elements);
  runs.push(run);
  return runs;
}

const jaSpacingSide = (item) => {
  if (item === undefined) return "none";
  if (item.slot !== undefined) return "value";
  if (JA_SPACING_JAPANESE.test(item.ch)) return "japanese";
  if (JA_SPACING_ASCII.test(item.ch)) return "value";
  return "other";
};

const jaSpacingText = (items) => items.map((item) => item.slot ?? item.ch).join("");

/**
 * Fail a Japanese catalog value with a run of half-width spaces between a Japanese character and an ASCII
 * letter, digit or interpolated value, on either side (rule id `ja-spacing`, docs/design/README.md §11).
 * Spaces between two Japanese characters, two values or around a symbol are outside the rule.
 */
export function checkJaSpacing(catalogs) {
  const locale = "ja"; // docs/design/README.md §11 speaks only about Japanese copy.
  const violations = [];
  for (const [namespace, entries] of catalogs.get(locale) ?? []) {
    for (const [key, value] of entries) {
      let runs;
      try {
        runs = jaSpacingRuns(parseIcu(value));
      } catch {
        continue; // checkIcuSyntax reports the malformed value.
      }
      for (const run of runs) {
        for (let start = 0; start < run.length; start += 1) {
          if (run[start].ch !== " " || run[start - 1]?.ch === " ") continue;
          let end = start;
          while (run[end]?.ch === " ") end += 1;
          const sides = [jaSpacingSide(run[start - 1]), jaSpacingSide(run[end])].sort().join("+");
          if (sides !== "japanese+value") continue;
          const snippet = jaSpacingText(run.slice(Math.max(0, start - 4), end + 4));
          violations.push({
            file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
            line: 1,
            rule: "ja-spacing",
            message: `${namespace}:${key} — "${snippet}" (docs/design/README.md §11: no half-width space between Japanese and an ASCII letter, digit or interpolated value)`,
          });
        }
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b5. A dash that attaches a sentence in Japanese copy
// ---------------------------------------------------------------------------

const JA_DASH = /[—―–]/u;
const JA_POLITE_SENTENCE_END = /(?:ます|です|ました|ません|ください|でした|ましょう)$/u;
// A closing bracket, quote or exclamation after the ending does not hide it.
const JA_CLOSING_MARKS = /[）)」』！？!?\s]+$/u;
// The share card's title is the product name and its tagline, the same form as a tab title.
const JA_SHARE_CARD_TITLE_KEY = /(?:^|\.)og\.title$/;

/**
 * Fail a Japanese catalog value in which a dash (— ― –) has a sentence on one of its sides: the part
 * holds 。 or ends in a polite sentence ending (rule id `ja-dash-explanation`, docs/design/README.md
 * §11). A tab title and the share card's title are outside the rule. A plural or select is one value
 * from outside and each of its options is judged on its own. Closing brackets, quotes and exclamation
 * marks after the ending are dropped before it is read. A plain-form clause, a noun phrase after the
 * dash, and a polite ending followed by a particle, a colon or an interpolated value pass: the rule's
 * reach is these endings at the end of a side and nothing more.
 */
export function checkJaDashExplanation(catalogs) {
  const locale = "ja"; // docs/design/README.md §11 speaks only about Japanese copy.
  const violations = [];
  for (const [namespace, entries] of catalogs.get(locale) ?? []) {
    for (const [key, value] of entries) {
      if (isTabTitleKey(key) || JA_SHARE_CARD_TITLE_KEY.test(key)) continue;
      let runs;
      try {
        runs = jaSpacingRuns(parseIcu(value));
      } catch {
        continue; // checkIcuSyntax reports the malformed value.
      }
      const sentenceBesideDash = runs.some((run) => {
        if (!run.some((item) => item.ch !== undefined && JA_DASH.test(item.ch))) return false;
        return jaSpacingText(run)
          .split(JA_DASH)
          .map((part) => part.replace(JA_CLOSING_MARKS, ""))
          .some((part) => part.includes("。") || JA_POLITE_SENTENCE_END.test(part));
      });
      if (!sentenceBesideDash) continue;
      violations.push({
        file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
        line: 1,
        rule: "ja-dash-explanation",
        message: `${namespace}:${key} — "${value}" (docs/design/README.md §11: a dash separates two names or values and never attaches a sentence — write two sentences, or move the description to its own element)`,
      });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b6. A parenthesis or a colon that attaches an explanation in Japanese copy
// ---------------------------------------------------------------------------

const JA_WHOLE_PARENTHESIS = /^\s*[（(][^（()）]*[）)]\s*$/u;

const jaEndsSentence = (text) => {
  const bare = text.replace(JA_CLOSING_MARKS, "");
  return bare.endsWith("。") || JA_POLITE_SENTENCE_END.test(bare);
};

/**
 * Whether a parenthesis or a colon stands after a sentence, or a parenthesis holds one, in `text`.
 * `endsSentence` says whether a stretch of text finishes with the language's sentence end.
 */
function jaInsertsExplanation(text, endsSentence = jaEndsSentence) {
  if (JA_WHOLE_PARENTHESIS.test(text)) return false;
  const opened = [];
  for (const { 0: ch, index: at } of text.matchAll(/[（(）)：:]/gu)) {
    if (ch === "）" || ch === ")") {
      const start = opened.pop();
      if (start !== undefined && endsSentence(text.slice(start + 1, at))) return true;
      continue;
    }
    if (endsSentence(text.slice(0, at))) return true;
    if (ch === "（" || ch === "(") opened.push(at);
  }
  // A parenthesis that the code closes with another key still holds what follows it.
  return opened.some((start) => endsSentence(text.slice(start + 1)));
}

/**
 * Fail a Japanese catalog value in which a parenthesis opens right after a sentence end, a parenthesis
 * holds text that finishes with one, or a colon follows one (rule id `ja-inserted-explanation`,
 * docs/design/README.md §11). A sentence end is 。 or the dash rule's polite endings, read after closing
 * brackets, quotes and exclamation marks are dropped. A value that is wholly one parenthesis is outside
 * the rule. A plural or select is one value from outside and each of its options is judged on its own.
 * What the rule cannot see is listed in docs/i18n.md.
 */
export function checkJaInsertedExplanation(catalogs) {
  const locale = "ja"; // docs/design/README.md §11 speaks only about Japanese copy.
  const violations = [];
  for (const [namespace, entries] of catalogs.get(locale) ?? []) {
    for (const [key, value] of entries) {
      let runs;
      try {
        runs = jaSpacingRuns(parseIcu(value));
      } catch {
        continue; // checkIcuSyntax reports the malformed value.
      }
      if (!runs.some((run) => jaInsertsExplanation(jaSpacingText(run)))) continue;
      violations.push({
        file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
        line: 1,
        rule: "ja-inserted-explanation",
        message: `${namespace}:${key} — "${value}" (docs/design/README.md §11: a parenthesis or a colon separates names and values and never attaches a sentence — put the fact in the sentence, or write two sentences)`,
      });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b7. A dash that attaches a sentence in English copy
// ---------------------------------------------------------------------------

// An en dash with no white space on either side joins the two ends of a range and is part of the value.
const EN_DASH = /[—―]|(?<=\s)–|–(?=\s)/u;
const EN_DASH_ALL = new RegExp(EN_DASH.source, "gu");
// A closing quote or bracket after the full stop does not hide it.
const EN_CLOSING_MARKS = /["'”’)\]\s]+$/u;
const EN_SENTENCE_END = /[.!?]$/u;
const EN_SENTENCE_END_INSIDE = /[.!?]\s/u;

/**
 * Fail an English catalog value in which one run of text holds two or more dashes, or a dash has a
 * sentence end on one of its sides (rule id `en-dash-explanation`, docs/i18n-glossary.md). A dash is
 * — or ―, or – with white space on a side. A sentence end is `.`, `!` or `?` at the end of a side once
 * closing quotes, brackets and white space are dropped, or one of the three followed by white space
 * inside a side. A tab title and the share card's title are outside the rule. A plural or select is
 * one value from outside and each of its options is judged on its own. What the rule cannot see is
 * listed in docs/i18n.md.
 */
export function checkEnDashExplanation(catalogs) {
  const locale = "en"; // docs/i18n-glossary.md writes this line for English copy.
  const violations = [];
  for (const [namespace, entries] of catalogs.get(locale) ?? []) {
    for (const [key, value] of entries) {
      if (isTabTitleKey(key) || JA_SHARE_CARD_TITLE_KEY.test(key)) continue;
      let runs;
      try {
        runs = jaSpacingRuns(parseIcu(value));
      } catch {
        continue; // checkIcuSyntax reports the malformed value.
      }
      const insertsExplanation = runs.some((run) => {
        const text = jaSpacingText(run);
        const dashes = text.match(EN_DASH_ALL)?.length ?? 0;
        if (dashes === 0) return false;
        if (dashes > 1) return true;
        return text
          .split(EN_DASH)
          .some(
            (side) =>
              EN_SENTENCE_END.test(side.replace(EN_CLOSING_MARKS, "")) ||
              EN_SENTENCE_END_INSIDE.test(side),
          );
      });
      if (!insertsExplanation) continue;
      violations.push({
        file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
        line: 1,
        rule: "en-dash-explanation",
        message: `${namespace}:${key} — "${value}" (docs/i18n-glossary.md: an English dash separates two names or values and never joins a sentence or sets a phrase apart — write two sentences, or put the fact inside the sentence)`,
      });
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b8. A dash that attaches an explanation in Chinese copy
// ---------------------------------------------------------------------------

// docs/i18n-glossary.md writes these three lines for the two Chinese catalogs.
const ZH_LOCALES = ["zh-Hans", "zh-Hant"];
const ZH_SENTENCE_MARK = /[。！？!?]/u;

/** Every dash in a run, by position. An en dash with no white space on either side is a range. */
function zhDashPositions(run) {
  const positions = [];
  run.forEach((item, at) => {
    if (item.ch === "—" || item.ch === "―") positions.push(at);
    else if (
      item.ch === "–" &&
      [run[at - 1], run[at + 1]].some((side) => /^\s$/u.test(side?.ch ?? ""))
    ) {
      positions.push(at);
    }
  });
  return positions;
}

/** Whether a run holds a half-width or full-width colon that is not between two digits (`HH:MM`, `10:30`). */
const zhHoldsColon = (run) =>
  run.some(
    (item, at) =>
      (item.ch === "：" || item.ch === ":") &&
      !(/^\d$/u.test(run[at - 1]?.ch ?? "") && /^\d$/u.test(run[at + 1]?.ch ?? "")),
  );

/** Whether one run of a Chinese value has one of the four dash shapes that the rule fails. */
function zhDashInsertsExplanation(run) {
  const dashes = zhDashPositions(run);
  if (dashes.length === 0) return false;
  if (run.length === 1) return false; // A value that is nothing but one dash stands for "no value".
  if (dashes.length > 1) return true;
  const [at] = dashes;
  if (run[at - 1]?.ch !== " " || run[at + 1]?.ch !== " ") return true;
  if (run.some((item) => item.ch !== undefined && ZH_SENTENCE_MARK.test(item.ch))) return true;
  return zhHoldsColon(run);
}

/**
 * Fail a Simplified or Traditional Chinese catalog value in which one run of text holds a dash and one
 * of four shapes (rule id `zh-dash-explanation`, docs/i18n-glossary.md): two or more dashes, `——`
 * counting as two; a 。 ！ ？ ! or ? on a side of the dash; a character before or after the dash that
 * is not a half-width space, the start and the end of the run included; or a colon (： or :) in the same
 * run, a colon between two digits excepted. A dash is — or ―, or – with white space on a side. A tab
 * title, the share card's title and a run that is nothing but one dash are outside the rule. A plural
 * or select is one value from outside and each of its options is judged on its own. What the rule
 * cannot see is listed in docs/i18n.md.
 */
export function checkZhDashExplanation(catalogs) {
  const violations = [];
  for (const locale of ZH_LOCALES) {
    for (const [namespace, entries] of catalogs.get(locale) ?? []) {
      for (const [key, value] of entries) {
        if (isTabTitleKey(key) || JA_SHARE_CARD_TITLE_KEY.test(key)) continue;
        let runs;
        try {
          runs = jaSpacingRuns(parseIcu(value));
        } catch {
          continue; // checkIcuSyntax reports the malformed value.
        }
        if (!runs.some(zhDashInsertsExplanation)) continue;
        violations.push({
          file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
          line: 1,
          rule: "zh-dash-explanation",
          message: `${namespace}:${key} — "${value}" (docs/i18n-glossary.md: a Chinese dash is one — with a half-width space on each side between two names or values, never —— and never beside a sentence or a colon — write two sentences, or put the fact inside the sentence)`,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b9. A parenthesis or a colon that attaches an explanation in Chinese copy
// ---------------------------------------------------------------------------

// A closing bracket or quotation mark after the sentence end does not hide it.
const ZH_CLOSING_MARKS = /[）)」』”’\s]+$/u;
const zhEndsSentence = (text) => /[。！？]$/u.test(text.replace(ZH_CLOSING_MARKS, ""));

/**
 * Fail a Simplified or Traditional Chinese catalog value in which a parenthesis opens right after a
 * sentence end, a parenthesis holds text that finishes with one, or a colon follows one (rule id
 * `zh-inserted-explanation`, docs/i18n-glossary.md). A sentence end is 。 ！ or ？, read after closing
 * brackets, quotation marks and white space are dropped. Full-width and half-width parentheses and
 * colons are read alike. A value that is wholly one parenthesis is outside the rule. A plural or
 * select is one value from outside and each of its options is judged on its own. What the rule cannot
 * see is listed in docs/i18n.md.
 */
export function checkZhInsertedExplanation(catalogs) {
  const violations = [];
  for (const locale of ZH_LOCALES) {
    for (const [namespace, entries] of catalogs.get(locale) ?? []) {
      for (const [key, value] of entries) {
        let runs;
        try {
          runs = jaSpacingRuns(parseIcu(value));
        } catch {
          continue; // checkIcuSyntax reports the malformed value.
        }
        if (!runs.some((run) => jaInsertsExplanation(jaSpacingText(run), zhEndsSentence))) continue;
        violations.push({
          file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
          line: 1,
          rule: "zh-inserted-explanation",
          message: `${namespace}:${key} — "${value}" (docs/i18n-glossary.md: a Chinese parenthesis or colon separates names and values and never attaches a sentence — put the fact in the sentence, or write two sentences)`,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// b10. Half-width punctuation beside a Chinese character
// ---------------------------------------------------------------------------

const ZH_HALFWIDTH_MARK = /^[(),:;?!]$/u;
// A Chinese character, CJK symbols and punctuation, full-width forms, and the curly quotation marks.
const ZH_WIDE_NEIGHBOUR = /^[\p{sc=Han}\u3000-\u303F\uFF00-\uFFEF“”‘’]$/u;

/** The nearest item on one side of `at`, half-width spaces skipped. */
function zhNeighbour(run, at, step) {
  let next = at + step;
  while (run[next]?.ch === " ") next += step;
  return run[next];
}

/**
 * Fail a Simplified or Traditional Chinese catalog value that holds a half-width ( ) : , ; ? or ! whose
 * neighbour on either side, half-width spaces skipped, is a Chinese character (script Han), a character
 * in U+3000–U+303F or U+FF00–U+FFEF, or one of “ ” ‘ ’ (rule id `zh-halfwidth-punctuation`,
 * docs/i18n-glossary.md). An interpolated value is not a character, so a mark between two values or
 * beside Latin text passes (`HH:MM`, `(+{n})`, a URL). A plural or select is one value from outside and
 * each of its options is judged on its own. What the rule cannot see is listed in docs/i18n.md.
 */
export function checkZhHalfwidthPunctuation(catalogs) {
  const violations = [];
  for (const locale of ZH_LOCALES) {
    for (const [namespace, entries] of catalogs.get(locale) ?? []) {
      for (const [key, value] of entries) {
        let runs;
        try {
          runs = jaSpacingRuns(parseIcu(value));
        } catch {
          continue; // checkIcuSyntax reports the malformed value.
        }
        const besideChinese = runs.some((run) =>
          run.some(
            (item, at) =>
              item.ch !== undefined &&
              ZH_HALFWIDTH_MARK.test(item.ch) &&
              [zhNeighbour(run, at, -1), zhNeighbour(run, at, 1)].some(
                (side) => side?.ch !== undefined && ZH_WIDE_NEIGHBOUR.test(side.ch),
              ),
          ),
        );
        if (!besideChinese) continue;
        violations.push({
          file: `${LOCALES_DIR}/${locale}/${namespace}.json`,
          line: 1,
          rule: "zh-halfwidth-punctuation",
          message: `${namespace}:${key} — "${value}" (docs/i18n-glossary.md: beside a Chinese character write the full-width （ ） ： ， ； ？ ！, and keep the half-width mark only inside Latin letters and digits)`,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// c. Hard-coded Japanese copy
// ---------------------------------------------------------------------------

// Detect Hiragana, Katakana, the iteration mark, CJK Extension A, and CJK unified ideographs. This check does
// not detect hard-coded English copy; extraction and review cover that limitation under ADR-0099.
const JAPANESE = /[々぀-ヿ㐀-䶿一-鿿]/;

function isQuote(ch) {
  return ch === '"' || ch === "'" || ch === "`";
}

/**
 * Remove comments with a lightweight scanner that respects strings and template literals. Comments are not
 * user-facing copy, and preserving their line breaks keeps the reported line counts stable.
 */
export function stripComments(text) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    if (quote !== null) {
      out += ch;
      if (ch === "\\") {
        const escapedCharacter = text[i + 1] ?? "";
        out += escapedCharacter;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (isQuote(ch)) {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      const afterComment = end === -1 ? text.length : end + 2;
      const skipped = text.slice(i, afterComment);
      for (const c of skipped) if (c === "\n") out += "\n";
      i = end === -1 ? text.length : end + 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

export function countJapaneseCopyLines(text) {
  return stripComments(text)
    .split("\n")
    .filter((line) => JAPANESE.test(line)).length;
}

function isNotUserFacingSourceFile(rel) {
  return (
    !/\.(ts|tsx)$/.test(rel) ||
    rel.startsWith("locales/") ||
    /\.test\./.test(rel) ||
    rel.endsWith("styleguide.tsx")
  );
}

/** List user-facing source files, excluding catalogs, tests, and the styleguide. */
export function listScanFiles(root) {
  const base = join(root, SCAN_DIR);
  if (!existsSync(base)) return [];
  const files = [];
  for (const entry of readdirRecursive(base)) {
    const rel = String(entry).split("\\").join("/");
    if (isNotUserFacingSourceFile(rel)) continue;
    const stats = statIfPresent(join(base, rel));
    if (stats === null || stats.isDirectory()) continue;
    files.push(`${SCAN_DIR}/${rel}`);
  }
  return files.sort();
}

/**
 * Reject every user-facing source file that carries a line of Japanese copy: new copy goes through the
 * catalogs only, so one line is already a violation.
 */
export function checkHardcodedJapanese(root) {
  const counts = new Map();
  for (const file of listScanFiles(root)) {
    const source = readFileIfPresent(join(root, file));
    if (source === null) continue;
    const lineCount = countJapaneseCopyLines(source);
    if (lineCount > 0) counts.set(file, lineCount);
  }

  const violations = [];
  for (const [file, count] of counts) {
    violations.push({
      file,
      line: 1,
      rule: "hardcoded-ja",
      message: `${count} lines of Japanese copy — UI copy goes through the catalogs only (docs/i18n.md)`,
    });
  }
  return { violations, counts };
}

// ---------------------------------------------------------------------------
// d. Intl display boundary
// ---------------------------------------------------------------------------

const INTL_BOUNDARY_MODULES = new Set([
  "apps/web/app/lib/intl-format.ts",
  "apps/web/app/lib/zoned-time.ts",
]);
const MACHINE_DATE_CALLS = new Map([
  ["apps/web/app/routes/pipeline-candidacy.tsx", 'new Date().toLocaleDateString("sv-SE")'],
  ["apps/web/app/lib/use-device-time-zone.ts", "Intl.DateTimeFormat().resolvedOptions().timeZone"],
]);

/**
 * User-facing Intl construction belongs to intl-format.ts. zoned-time.ts is
 * the existing zone interpretation boundary; the sv-SE input date and the
 * device-zone probe are closed machine seams. Zone-less `toLocaleString` has
 * no allowlist: a call in any scanned file but intl-format.ts and
 * zoned-time.ts fails.
 */
export function checkIntlFormatting(root) {
  const violations = [];
  const directCall = /\.toLocale(?:String|DateString)\s*\(/g;
  const formatterConstruction =
    /(?:new\s+)?Intl\.(?:DateTimeFormat|NumberFormat|RelativeTimeFormat)\s*\(/g;
  const displayNameConstruction = /(?:new\s+)?Intl\.DisplayNames\s*\(/g;
  for (const file of listScanFiles(root)) {
    const isBoundaryModule = INTL_BOUNDARY_MODULES.has(file);
    let source = readFileIfPresent(join(root, file));
    if (source === null) continue;
    const allowed = isBoundaryModule ? undefined : MACHINE_DATE_CALLS.get(file);
    if (allowed !== undefined) {
      const count = source.split(allowed).length - 1;
      if (count > 1) {
        violations.push({
          file,
          line: 1,
          rule: "intl-format-boundary",
          message: "a closed Intl exception gained a call — move it to the shared formatter",
        });
      }
      source = source.replace(allowed, "");
    }
    const patterns = [
      {
        pattern: displayNameConstruction,
        message:
          "do not call Intl.DisplayNames directly — use locations:countryName.<CC> or salary:currencyName.<CODE>. Leave the generated catalogs unchanged and rerun pnpm i18n:check",
      },
    ];
    if (!isBoundaryModule) {
      patterns.unshift(
        {
          pattern: directCall,
          message:
            "do not call Intl directly for user-facing text — use apps/web/app/lib/intl-format.ts",
        },
        {
          pattern: formatterConstruction,
          message:
            "do not call Intl directly for user-facing text — use apps/web/app/lib/intl-format.ts",
        },
      );
    }
    for (const { pattern, message } of patterns) {
      pattern.lastIndex = 0;
      for (const match of source.matchAll(pattern)) {
        violations.push({
          file,
          line: source.slice(0, match.index).split("\n").length,
          rule: "intl-format-boundary",
          message,
        });
      }
    }
  }
  return violations;
}

// ---------------------------------------------------------------------------
// e. e2e copy agreement
// ---------------------------------------------------------------------------

// The browser suite has no dependency on the app. Check whether a literal occurs in
// the selected catalog (ADR-0099). A match cannot establish the right key or selector.
// Helpers, variable references, complex regexes and ICU rendering are outside this scan.
// Entries in the Japanese baseline get no drift detection until they are removed.
export const E2E_COPY_SCAN_DIR = "apps/web-e2e/tests";
export const E2E_COPY_BASELINE_FILE = "scripts/i18n-e2e-copy-baseline.json";

/** The app whose presence makes this guard applicable; fixture roots without it are out of scope. */
export const E2E_COPY_APP_DIR = "apps/web-e2e";

/** Suite default in playwright.config.ts. */
export const E2E_COPY_LOCALE = "en";

/** Assertion and locator names, including the two text filter properties. */
export const E2E_ASSERTION_CALLS = [
  "getByAltText",
  "getByLabel",
  "getByPlaceholder",
  "getByRole",
  "getByText",
  "getByTitle",
  "hasNotText",
  "hasText",
  "toBe",
  "toContain",
  "toContainText",
  "toEqual",
  "toHaveAccessibleDescription",
  "toHaveAccessibleName",
  "toHaveAttribute",
  "toHaveText",
  "toHaveTitle",
  "toHaveValue",
  "toMatch",
];

const E2E_REGEX_METACHARACTER = /[|()[\]{}*+?^$.\\]/;

export function listE2eCopyFiles(root) {
  const base = join(root, E2E_COPY_SCAN_DIR);
  if (!existsSync(base)) return [];
  const files = [];
  for (const entry of readdirRecursive(base)) {
    const rel = String(entry).split("\\").join("/");
    if (!rel.endsWith(".spec.ts")) continue;
    const stats = statIfPresent(join(base, rel));
    if (stats === null || stats.isDirectory()) continue;
    files.push(`${E2E_COPY_SCAN_DIR}/${rel}`);
  }
  return files.sort();
}

/** Every non-empty value of one locale's catalogs, flattened across namespaces. */
export function catalogCopyValues(catalogs, locale = E2E_COPY_LOCALE) {
  const values = new Set();
  for (const entries of catalogs.get(locale)?.values() ?? []) {
    for (const value of entries.values()) if (value !== "") values.add(value);
  }
  return values;
}

/**
 * Agreement is one-directional ON PURPOSE: the literal must be a catalog value or a substring OF
 * one. The reverse (a catalog value contained IN the literal) is NOT accepted — many ja values are
 * two characters or shorter (and others wrap an ICU argument in =<2 characters of literal text),
 * so accepting that direction would "explain" almost any Japanese string and turn the whole guard
 * green over nothing. Placeholders are never wildcard-expanded, for the same reason.
 */
export function matchesCatalogCopy(literal, values) {
  for (const value of values) if (value === literal || value.includes(literal)) return true;
  return false;
}

// Select the same Chinese script as the app for a static browser locale.
function browserCatalog(tag) {
  try {
    const { language, script, region } = new Intl.Locale(tag);
    if (language === "en" || language === "ja") return language;
    if (language === "zh") {
      if (script === "Hans") return "zh-Hans";
      return script === "Hant" || ["TW", "HK", "MO"].includes(region) ? "zh-Hant" : "zh-Hans";
    }
  } catch {
    // The caller reports invalid and unsupported tags at the declaration.
  }
  return null;
}

function propertyValue(object, name) {
  if (!object || !ts.isObjectLiteralExpression(object)) return;
  return object.properties.find((p) => ts.isPropertyAssignment(p) && p.name.text === name)
    ?.initializer;
}

// Playwright applies test.use to the whole file or describe block, including earlier tests.
function suiteCatalog(statements, inherited, report) {
  let locale = inherited;
  for (const statement of statements) {
    if (!ts.isExpressionStatement(statement)) continue;
    const call = statement.expression;
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) continue;
    const { expression, name } = call.expression;
    if (!ts.isIdentifier(expression) || expression.text !== "test" || name.text !== "use") continue;
    const tag = propertyValue(call.arguments[0], "locale");
    if (!tag || !ts.isStringLiteralLike(tag)) continue;
    const selected = browserCatalog(tag.text);
    if (selected) locale = selected;
    else report(tag.getStart(), `invalid test.use locale "${tag.text}"`);
  }
  return locale;
}

const JAPANESE_ONLY = new Set(["toBe", "toContain", "toEqual", "toHaveValue", "toMatch"]);
const COPY_ATTRIBUTES = new Set(["alt", "aria-label", "aria-description", "placeholder", "title"]);

function copyArguments(call, locale) {
  const callee = call.expression;
  const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : callee.text;
  const [first, second] = call.arguments;
  if (name === "filter" || name === "locator") {
    const options = name === "filter" ? first : second;
    return ["hasText", "hasNotText"].map((key) => propertyValue(options, key));
  }
  if (!E2E_ASSERTION_CALLS.includes(name)) return [];
  if (name === "getByRole") return [propertyValue(second, "name")];
  if (locale !== "ja") {
    if (JAPANESE_ONLY.has(name)) return [];
    if (
      name === "toHaveAttribute" &&
      !(first && ts.isStringLiteralLike(first) && COPY_ATTRIBUTES.has(first.text))
    )
      return [];
  }
  return [name === "toHaveAttribute" ? second : first];
}

function copyText(node, locale) {
  if (ts.isStringLiteralLike(node)) return node.text;
  // A Japanese template is read as its raw source text.
  if (locale === "ja" && ts.isTemplateExpression(node)) return node.getText().slice(1, -1);
  if (!ts.isRegularExpressionLiteral(node)) return;
  const body = node.text.slice(1, node.text.lastIndexOf("/"));
  if (!E2E_REGEX_METACHARACTER.test(body)) return body;
}

/** Only direct arguments count. Nested calls are visited on their own merits. */
export function extractE2eCopyLiterals(source, initialLocale = E2E_COPY_LOCALE, fail = () => {}) {
  const file = ts.createSourceFile("test.spec.ts", source, ts.ScriptTarget.Latest, true);
  const lineOf = (pos) => file.getLineAndCharacterOfPosition(pos).line + 1;
  const report = (pos, message) => fail(lineOf(pos), message);
  const found = [];
  const reported = new Set();
  const hasAnnotations = source.includes("copy-");

  // A trailing comment belongs to this statement only. A standalone comment needs to
  // be on the preceding line. Read actual trivia so a string cannot grant an exemption.
  function annotations(node, inherited) {
    if (!hasAnnotations) return inherited;
    let { locale, annotated } = inherited;
    const trailing = source[node.end] === "," ? node.end + 1 : node.end;
    // A chain can carry the comment immediately before the method's dot.
    const method =
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        ? node.expression
        : null;
    const ranges = [
      ...(ts.getLeadingCommentRanges(source, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(source, trailing) ?? []),
    ];
    if (method) ranges.push(...(ts.getLeadingCommentRanges(source, method.expression.end) ?? []));
    for (const { pos, end } of ranges) {
      const start = method && pos >= method.expression.end ? method.name : node;
      if (lineOf(pos) < lineOf(start.getStart()) - 1) continue;
      const comment = source.slice(pos, end);
      if (/^\/\/\s*copy-free:\s*\S/.test(comment)) annotated = true;
      const declaration = /^\/\/\s*copy-locale\b(.*)/.exec(comment);
      if (!declaration) continue;
      const tag = /^:\s*(\S+)\s*$/.exec(declaration[1])?.[1];
      if (CATALOG_LOCALES.includes(tag)) locale = tag;
      else if (!reported.has(pos)) {
        reported.add(pos);
        report(pos, `invalid copy-locale declaration "${comment}"`);
      }
    }
    return { locale, annotated };
  }

  function read(node, context) {
    if (!node) return;
    if (ts.isPropertyAssignment(node.parent)) context = annotations(node.parent, context);
    context = annotations(node, context);
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node))
      return read(node.expression, context);
    if (context.locale === "ja" && ts.isObjectLiteralExpression(node)) {
      for (const property of node.properties)
        if (ts.isPropertyAssignment(property)) read(property.initializer, context);
      return;
    }
    if (ts.isArrayLiteralExpression(node)) {
      for (const element of node.elements) read(element, context);
      return;
    }
    const { locale, annotated } = context;
    const literal = copyText(node, locale);
    if (!literal || (locale === "ja" && !JAPANESE.test(literal))) return;
    found.push({ literal, line: lineOf(node.getStart()), annotated, locale });
  }

  function visit(node, context) {
    if (ts.isSourceFile(node) || ts.isBlock(node)) {
      context = { locale: suiteCatalog(node.statements, context.locale, report), annotated: false };
    } else if (
      ts.isExpressionStatement(node) ||
      ts.isVariableStatement(node) ||
      ts.isCallExpression(node)
    ) {
      context = annotations(node, context);
    }
    if (ts.isCallExpression(node)) {
      for (const argument of copyArguments(node, context.locale)) read(argument, context);
    }
    ts.forEachChild(node, (child) => visit(child, context));
  }
  visit(file, { locale: initialLocale, annotated: false });
  return found;
}

function loadE2eCopyBaseline(root) {
  const path = join(root, E2E_COPY_BASELINE_FILE);
  if (!existsSync(path)) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

function checkAntiVacuity(files, fail, catalogCopy) {
  if (files.length === 0) {
    fail(
      E2E_COPY_SCAN_DIR,
      1,
      "the scan found 0 files — the specs are gone or moved, so the guard would pass without reading anything",
    );
  }
  for (const [locale, values] of catalogCopy) {
    if (values.size === 0)
      fail(
        `${LOCALES_DIR}/${locale}`,
        1,
        `the match corpus is empty — the ${locale} catalog was not read`,
      );
  }
}

function checkStaleBaselineLiterals(baseline, unexplained, fail) {
  for (const [file, literals] of Object.entries(baseline)) {
    const current = new Set(unexplained.get(file) ?? []);
    for (const literal of literals) {
      if (current.has(literal)) continue;
      fail(
        file,
        1,
        `the baseline lists "${literal}" but it is gone — run --update-baseline to lock in the shrink and commit it`,
      );
    }
  }
}

function shrinkE2eCopyBaselineEntries(source, unexplained, baseline, next) {
  for (const file of source) {
    const current = unexplained.get(file) ?? [];
    const budget = new Set(baseline[file] ?? current);
    const kept = current.filter((literal) => budget.has(literal)).sort();
    if (kept.length > 0) next[file] = kept;
  }
}

/**
 * Require each literal to match its selected catalog, sit in the Japanese baseline, or
 * carry `// copy-free: <reason>`. Baseline updates may only remove entries; a missing baseline may
 * be bootstrapped once.
 */
export function checkE2eCopyAgreement(root, { updateBaseline = false } = {}) {
  const scanned = new Map();
  const unexplained = new Map();
  const violations = [];
  const fail = (file, line, message) =>
    violations.push({ file, line, rule: "e2e-copy-agreement", message });

  // Fixture roots carry no e2e app; the real tree always does. Keyed on the APP dir, not the scan
  // dir, so renaming `tests/` away is a loud zero-file failure rather than a silent skip.
  if (!existsSync(join(root, E2E_COPY_APP_DIR))) {
    return { violations, scanned, files: [], catalogValues: 0, baselineUpdated: false };
  }

  const catalogs = loadCatalogs(root);
  const catalogCopy = new Map(
    CATALOG_LOCALES.map((locale) => [locale, catalogCopyValues(catalogs, locale)]),
  );
  const files = listE2eCopyFiles(root);
  // Anti-vacuity: an empty scan set or an empty corpus makes every later verdict meaningless, so
  // each is a violation in its own right rather than a quiet pass.
  checkAntiVacuity(files, fail, catalogCopy);

  const loaded = loadE2eCopyBaseline(root);
  const bootstrapping = updateBaseline && loaded === null;
  const baseline = loaded ?? {};

  for (const file of files) {
    const source = readFileIfPresent(join(root, file));
    if (source === null) continue;
    const literals = extractE2eCopyLiterals(source, E2E_COPY_LOCALE, (line, message) =>
      fail(file, line, message),
    );
    if (literals.length > 0) scanned.set(file, literals.length);
    const registered = new Set(baseline[file] ?? []);
    const orphans = new Set();
    for (const { literal, line, annotated, locale } of literals) {
      if (annotated) continue;
      if (matchesCatalogCopy(literal, catalogCopy.get(locale))) continue;
      if (locale === "ja") {
        orphans.add(literal);
        if (bootstrapping || registered.has(literal)) continue;
      }
      fail(
        file,
        line,
        `asserted copy "${literal}" matches no value in the ${locale} catalog — match it to the catalog, or if it is not copy, add // copy-free: <reason>`,
      );
    }
    if (orphans.size > 0) unexplained.set(file, [...orphans].sort());
  }

  checkStaleBaselineLiterals(baseline, unexplained, fail);

  let baselineUpdated = false;
  if (updateBaseline) {
    // Shrink existing entries and drop emptied files. Outside bootstrap, never register a new literal.
    const next = {};
    const source = bootstrapping ? [...unexplained.keys()].sort() : Object.keys(baseline).sort();
    shrinkE2eCopyBaselineEntries(source, unexplained, baseline, next);
    writeFileSync(join(root, E2E_COPY_BASELINE_FILE), `${JSON.stringify(next, null, 2)}\n`);
    baselineUpdated = true;
  }

  return {
    violations,
    scanned,
    files,
    catalogValues: catalogCopy.get(E2E_COPY_LOCALE).size,
    baselineUpdated,
  };
}

// ---------------------------------------------------------------------------
// runner
// ---------------------------------------------------------------------------

export function checkI18nCatalogs(root, { updateBaseline = false } = {}) {
  const catalogs = loadCatalogs(root);
  const violations = [
    ...checkCatalogShape(catalogs),
    ...checkTerminalCompleteness(catalogs),
    ...checkIcuSyntax(catalogs),
    ...checkIcuArgumentParity(catalogs, ICU_ARGUMENT_PARITY_BASELINE),
    ...checkRetiredScoutVocab(catalogs),
    ...checkTabTitlesTranslated(catalogs),
    ...checkJaSpacing(catalogs),
    ...checkJaDashExplanation(catalogs),
    ...checkJaInsertedExplanation(catalogs),
    ...checkEnDashExplanation(catalogs),
    ...checkZhDashExplanation(catalogs),
    ...checkZhInsertedExplanation(catalogs),
    ...checkZhHalfwidthPunctuation(catalogs),
    ...checkIntlFormatting(root),
  ];
  violations.push(...checkHardcodedJapanese(root).violations);
  const e2eCopy = checkE2eCopyAgreement(root, { updateBaseline });
  // Re-run after updating so the returned result describes the newly committed baseline state.
  const e2eCopyViolations = e2eCopy.baselineUpdated
    ? checkE2eCopyAgreement(root).violations
    : e2eCopy.violations;
  violations.push(...e2eCopyViolations);
  return { violations, baselineUpdated: e2eCopy.baselineUpdated };
}

function main() {
  const updateBaseline = process.argv.includes("--update-baseline");
  const { violations, baselineUpdated } = checkI18nCatalogs(REPO_ROOT, {
    updateBaseline,
  });
  if (baselineUpdated) {
    console.log(`i18n:check — shrank ${E2E_COPY_BASELINE_FILE} to the current literals`);
  }
  if (violations.length === 0) {
    console.log(
      `i18n:check ok — ${CATALOG_LOCALES.join("+")} complete, ICU syntax valid, no hard-coded Japanese copy, e2e copy matches`,
    );
    return;
  }
  for (const v of violations.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line)) {
    console.error(`${v.file}:${v.line} [${v.rule}] ${v.message}`);
  }
  console.error(`i18n:check — ${violations.length} violation(s)`);
  process.exitCode = 1;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
