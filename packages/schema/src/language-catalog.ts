import { normalizeSkillTerm } from "./candidate-facets";

/**
 * The closed language vocabulary (ADR-0174): ISO 639-1 codes plus a small,
 * explicit ISO 639-3 allowlist (`yue` Cantonese, `nan` Taiwanese Hokkien /
 * Southern Min), shared by candidate language claims and job-side language
 * requirements. The axis is language — never country, script, or region:
 * region-qualified tags (`zh-TW`) are rejected, and Chinese is the one entry
 * `zh`.
 *
 * `LANGUAGE_CODES` is the ISO 639-1 assigned set that carries CLDR display
 * names in every supported locale (the withdrawn `sh` is excluded), so the
 * generated per-locale display-name catalogs (ADR-0152) are total over it by
 * construction. `LANGUAGE_NAME_EN` (CLDR English dialect names) doubles as
 * the JSON Resume export projection for the standard `language` slot and as
 * a name→code matching layer, which keeps export→import round trips closed
 * for every code.
 *
 * The level axis is the common self-assessed 5-tier ladder, aligned
 * rung-for-rung with the job-side requirement ladder (ADR-0174): frameworks
 * and tests are not levels — CEFR/JLPT project onto the ladder for reading
 * back deprecated stored values, and test scores live in certificates.
 */

// GENERATED DATA SECTION (a one-off run, whose script is not in the repository;
// source: exact-pinned @formatjs/intl-displaynames CLDR data, en dialect names).

export const LANGUAGE_CODES = [
  "aa",
  "ab",
  "ae",
  "af",
  "ak",
  "am",
  "an",
  "ar",
  "as",
  "av",
  "ay",
  "az",
  "ba",
  "be",
  "bg",
  "bi",
  "bm",
  "bn",
  "bo",
  "br",
  "bs",
  "ca",
  "ce",
  "ch",
  "co",
  "cr",
  "cs",
  "cu",
  "cv",
  "cy",
  "da",
  "de",
  "dv",
  "dz",
  "ee",
  "el",
  "en",
  "eo",
  "es",
  "et",
  "eu",
  "fa",
  "ff",
  "fi",
  "fj",
  "fo",
  "fr",
  "fy",
  "ga",
  "gd",
  "gl",
  "gn",
  "gu",
  "gv",
  "ha",
  "he",
  "hi",
  "ho",
  "hr",
  "ht",
  "hu",
  "hy",
  "hz",
  "ia",
  "id",
  "ie",
  "ig",
  "ii",
  "ik",
  "io",
  "is",
  "it",
  "iu",
  "ja",
  "jv",
  "ka",
  "kg",
  "ki",
  "kj",
  "kk",
  "kl",
  "km",
  "kn",
  "ko",
  "kr",
  "ks",
  "ku",
  "kv",
  "kw",
  "ky",
  "la",
  "lb",
  "lg",
  "li",
  "ln",
  "lo",
  "lt",
  "lu",
  "lv",
  "mg",
  "mh",
  "mi",
  "mk",
  "ml",
  "mn",
  "mr",
  "ms",
  "mt",
  "my",
  "na",
  "nan",
  "nb",
  "nd",
  "ne",
  "ng",
  "nl",
  "nn",
  "no",
  "nr",
  "nv",
  "ny",
  "oc",
  "oj",
  "om",
  "or",
  "os",
  "pa",
  "pi",
  "pl",
  "ps",
  "pt",
  "qu",
  "rm",
  "rn",
  "ro",
  "ru",
  "rw",
  "sa",
  "sc",
  "sd",
  "se",
  "sg",
  "si",
  "sk",
  "sl",
  "sm",
  "sn",
  "so",
  "sq",
  "sr",
  "ss",
  "st",
  "su",
  "sv",
  "sw",
  "ta",
  "te",
  "tg",
  "th",
  "ti",
  "tk",
  "tl",
  "tn",
  "to",
  "tr",
  "ts",
  "tt",
  "tw",
  "ty",
  "ug",
  "uk",
  "ur",
  "uz",
  "ve",
  "vi",
  "vo",
  "wa",
  "wo",
  "xh",
  "yi",
  "yo",
  "yue",
  "za",
  "zh",
  "zu",
] as const;

export type LanguageCode = (typeof LANGUAGE_CODES)[number];

export const LANGUAGE_NAME_EN: Readonly<Record<LanguageCode, string>> = {
  aa: "Afar",
  ab: "Abkhazian",
  ae: "Avestan",
  af: "Afrikaans",
  ak: "Akan",
  am: "Amharic",
  an: "Aragonese",
  ar: "Arabic",
  as: "Assamese",
  av: "Avaric",
  ay: "Aymara",
  az: "Azerbaijani",
  ba: "Bashkir",
  be: "Belarusian",
  bg: "Bulgarian",
  bi: "Bislama",
  bm: "Bambara",
  bn: "Bangla",
  bo: "Tibetan",
  br: "Breton",
  bs: "Bosnian",
  ca: "Catalan",
  ce: "Chechen",
  ch: "Chamorro",
  co: "Corsican",
  cr: "Cree",
  cs: "Czech",
  cu: "Church Slavic",
  cv: "Chuvash",
  cy: "Welsh",
  da: "Danish",
  de: "German",
  dv: "Divehi",
  dz: "Dzongkha",
  ee: "Ewe",
  el: "Greek",
  en: "English",
  eo: "Esperanto",
  es: "Spanish",
  et: "Estonian",
  eu: "Basque",
  fa: "Persian",
  ff: "Fula",
  fi: "Finnish",
  fj: "Fijian",
  fo: "Faroese",
  fr: "French",
  fy: "Western Frisian",
  ga: "Irish",
  gd: "Scottish Gaelic",
  gl: "Galician",
  gn: "Guarani",
  gu: "Gujarati",
  gv: "Manx",
  ha: "Hausa",
  he: "Hebrew",
  hi: "Hindi",
  ho: "Hiri Motu",
  hr: "Croatian",
  ht: "Haitian Creole",
  hu: "Hungarian",
  hy: "Armenian",
  hz: "Herero",
  ia: "Interlingua",
  id: "Indonesian",
  ie: "Interlingue",
  ig: "Igbo",
  ii: "Sichuan Yi",
  ik: "Inupiaq",
  io: "Ido",
  is: "Icelandic",
  it: "Italian",
  iu: "Inuktitut",
  ja: "Japanese",
  jv: "Javanese",
  ka: "Georgian",
  kg: "Kongo",
  ki: "Kikuyu",
  kj: "Kuanyama",
  kk: "Kazakh",
  kl: "Kalaallisut",
  km: "Khmer",
  kn: "Kannada",
  ko: "Korean",
  kr: "Kanuri",
  ks: "Kashmiri",
  ku: "Kurdish",
  kv: "Komi",
  kw: "Cornish",
  ky: "Kyrgyz",
  la: "Latin",
  lb: "Luxembourgish",
  lg: "Ganda",
  li: "Limburgish",
  ln: "Lingala",
  lo: "Lao",
  lt: "Lithuanian",
  lu: "Luba-Katanga",
  lv: "Latvian",
  mg: "Malagasy",
  mh: "Marshallese",
  mi: "Māori",
  mk: "Macedonian",
  ml: "Malayalam",
  mn: "Mongolian",
  mr: "Marathi",
  ms: "Malay",
  mt: "Maltese",
  my: "Burmese",
  na: "Nauru",
  nan: "Min Nan Chinese",
  nb: "Norwegian Bokmål",
  nd: "North Ndebele",
  ne: "Nepali",
  ng: "Ndonga",
  nl: "Dutch",
  nn: "Norwegian Nynorsk",
  no: "Norwegian",
  nr: "South Ndebele",
  nv: "Navajo",
  ny: "Nyanja",
  oc: "Occitan",
  oj: "Ojibwa",
  om: "Oromo",
  or: "Odia",
  os: "Ossetic",
  pa: "Punjabi",
  pi: "Pali",
  pl: "Polish",
  ps: "Pashto",
  pt: "Portuguese",
  qu: "Quechua",
  rm: "Romansh",
  rn: "Rundi",
  ro: "Romanian",
  ru: "Russian",
  rw: "Kinyarwanda",
  sa: "Sanskrit",
  sc: "Sardinian",
  sd: "Sindhi",
  se: "Northern Sami",
  sg: "Sango",
  si: "Sinhala",
  sk: "Slovak",
  sl: "Slovenian",
  sm: "Samoan",
  sn: "Shona",
  so: "Somali",
  sq: "Albanian",
  sr: "Serbian",
  ss: "Swati",
  st: "Southern Sotho",
  su: "Sundanese",
  sv: "Swedish",
  sw: "Swahili",
  ta: "Tamil",
  te: "Telugu",
  tg: "Tajik",
  th: "Thai",
  ti: "Tigrinya",
  tk: "Turkmen",
  tl: "Tagalog",
  tn: "Tswana",
  to: "Tongan",
  tr: "Turkish",
  ts: "Tsonga",
  tt: "Tatar",
  tw: "Twi",
  ty: "Tahitian",
  ug: "Uyghur",
  uk: "Ukrainian",
  ur: "Urdu",
  uz: "Uzbek",
  ve: "Venda",
  vi: "Vietnamese",
  vo: "Volapük",
  wa: "Walloon",
  wo: "Wolof",
  xh: "Xhosa",
  yi: "Yiddish",
  yo: "Yoruba",
  yue: "Cantonese",
  za: "Zhuang",
  zh: "Chinese",
  zu: "Zulu",
};

/** Fast membership test for {@link LANGUAGE_CODES}. */
const LANGUAGE_CODE_SET: ReadonlySet<string> = new Set(LANGUAGE_CODES);

export function isLanguageCode(value: string): value is LanguageCode {
  return LANGUAGE_CODE_SET.has(value);
}

/**
 * The languages pinned to the top of the empty-input combobox browse list —
 * the market's common claims, in display order.
 */
export const COMMON_LANGUAGE_CODES = [
  "en",
  "ja",
  "zh",
  "ko",
] as const satisfies readonly LanguageCode[];

/**
 * Curated search/normalization aliases per code, written in natural
 * orthography (comparison folds both sides through `normalizeSkillTerm` —
 * NFKC, lowercase, width and kana folding). Per ADR-0174, script and region words
 * (Mandarin, traditional or simplified Chinese, Taiwan…) resolve to `zh` so no
 * query strands the user, while `nan` / `yue` carry their own precise names.
 * An alias may appear under several codes for SEARCH (台湾, meaning Taiwan, surfaces both `zh`
 * and `nan`); {@link normalizeLanguageName} resolves such ties to the FIRST
 * owner in this record's order, so `zh` (the earlier entry) wins for Taiwan.
 */
export const LANGUAGE_NAME_ALIASES: Readonly<Record<string, readonly string[]>> = {
  ja: ["japanese", "日本語", "にほんご", "日语", "日語", "nihongo"],
  en: ["english", "英語", "えいご", "英语", "eigo"],
  zh: [
    "chinese",
    "mandarin",
    "マンダリン",
    "中国語",
    "中文",
    "汉语",
    "漢語",
    "普通话",
    "普通話",
    "华语",
    "華語",
    "北京語",
    "繁体字",
    "繁體字",
    "簡体字",
    "简体字",
    "taiwan",
    "台湾",
    "台灣",
  ],
  yue: ["cantonese", "広東語", "広東語(粤語)", "粤語", "粤语", "廣東話"],
  nan: [
    "hokkien",
    "taiwanese",
    "taiwanese hokkien",
    "台湾語",
    "台語",
    "台语",
    "閩南語",
    "闽南语",
    "台湾",
    "台灣",
  ],
  ko: ["korean", "韓国語", "朝鮮語", "한국어", "韩语", "韓語"],
  fr: ["french", "フランス語", "français", "francais", "法语", "法語", "仏語"],
  de: ["german", "ドイツ語", "deutsch", "德语", "德語", "独語"],
  es: ["spanish", "スペイン語", "español", "espanol", "西班牙语", "西班牙語"],
  pt: ["portuguese", "ポルトガル語", "português", "portugues", "葡萄牙语", "葡萄牙語"],
  it: ["italian", "イタリア語", "italiano", "意大利语", "義大利語"],
  ru: ["russian", "ロシア語", "русский", "俄语", "俄語"],
  vi: ["vietnamese", "ベトナム語", "tiếng việt", "越南语", "越南語"],
  th: ["thai", "タイ語", "ไทย", "泰语", "泰語"],
  id: ["indonesian", "インドネシア語", "bahasa indonesia", "印尼语", "印尼語"],
  hi: ["hindi", "ヒンディー語", "हिन्दी", "印地语", "印地語"],
  ar: ["arabic", "アラビア語", "العربية", "阿拉伯语", "阿拉伯語"],
  tl: ["tagalog", "filipino", "タガログ語", "フィリピン語"],
};

/**
 * Folded name→code lookup over codes, English names, and aliases — the one
 * normalization table shared by the write choke, the CV-extraction sanitizer,
 * the JSON Resume import, and (as the source of the committed SQL mapping)
 * the data migration. First owner wins on shared aliases.
 */
export const LANGUAGE_NAME_LOOKUP: ReadonlyMap<string, LanguageCode> = (() => {
  const lookup = new Map<string, LanguageCode>();
  const claim = (name: string, code: LanguageCode) => {
    const key = normalizeSkillTerm(name);
    if (!lookup.has(key)) lookup.set(key, code);
  };
  for (const code of LANGUAGE_CODES) claim(code, code);
  for (const code of LANGUAGE_CODES) claim(LANGUAGE_NAME_EN[code], code);
  for (const [code, aliases] of Object.entries(LANGUAGE_NAME_ALIASES)) {
    for (const alias of aliases) claim(alias, code as LanguageCode);
  }
  return lookup;
})();

/**
 * Resolve a free-form language name (or a code) to its vocabulary code, or
 * `undefined` when the vocabulary has no owner for it.
 */
export function normalizeLanguageName(raw: string): LanguageCode | undefined {
  return LANGUAGE_NAME_LOOKUP.get(normalizeSkillTerm(raw));
}

/**
 * Total English-name projection: a vocabulary code maps to its CLDR English
 * name and anything else echoes back — boundary projectors stay total even
 * where the incoming type is wider than the vocabulary.
 */
export function englishLanguageName(code: string): string {
  const names: Readonly<Record<string, string>> = LANGUAGE_NAME_EN;
  return Object.hasOwn(names, code) ? (names[code] ?? code) : code;
}

/**
 * The candidate-side common self-assessed ladder, least to most proficient.
 * `basic` and `fluent` are the job-side requirement ladder's rungs adopted
 * verbatim; `daily` (daily conversation) aligns with the requirement rung
 * `conversational`.
 */
export const LANGUAGE_FLUENCY_LEVELS = ["basic", "daily", "business", "fluent", "native"] as const;
export type LanguageFluency = (typeof LANGUAGE_FLUENCY_LEVELS)[number];

export type CefrLevel = "A1" | "A2" | "B1" | "B2" | "C1" | "C2";
export type JlptLevel = "N5" | "N4" | "N3" | "N2" | "N1";

/** Deprecated-scale projection: CEFR grades onto the common ladder. */
export const FLUENCY_OF_CEFR = {
  C2: "fluent",
  C1: "fluent",
  B2: "business",
  B1: "daily",
  A2: "basic",
  A1: "basic",
} as const satisfies Record<CefrLevel, LanguageFluency>;

/** Deprecated-scale projection: JLPT ranks onto the common ladder. */
export const FLUENCY_OF_JLPT = {
  N1: "fluent",
  N2: "business",
  N3: "daily",
  N4: "basic",
  N5: "basic",
} as const satisfies Record<JlptLevel, LanguageFluency>;

const fluencyIndex = (tier: LanguageFluency): number => LANGUAGE_FLUENCY_LEVELS.indexOf(tier);

/**
 * The one reading of a language entry's level: the self-assessed `fluency`,
 * else `undefined` (no level claimed). `fluency` is the only level key of the
 * contract (3.0.0); the framework projections below serve the write chokes
 * and the old-major carriers, never a stored read.
 */
export function resolveLanguageTier(entry: {
  fluency?: LanguageFluency;
}): LanguageFluency | undefined {
  return entry.fluency;
}

/**
 * The HIGHEST rung the retired framework values project to, or `undefined`
 * when neither is given — the fold the write chokes, the CV-extraction
 * sanitizer, the JSON Resume upcaster and the 3.0.0 migration all share.
 */
export function projectedLanguageTier(entry: {
  cefr?: CefrLevel;
  jlpt?: JlptLevel;
}): LanguageFluency | undefined {
  const projected: LanguageFluency[] = [];
  if (entry.cefr !== undefined) projected.push(FLUENCY_OF_CEFR[entry.cefr]);
  if (entry.jlpt !== undefined) projected.push(FLUENCY_OF_JLPT[entry.jlpt]);
  if (projected.length === 0) return undefined;
  return projected.reduce((a, b) => (fluencyIndex(a) >= fluencyIndex(b) ? a : b));
}

const isKnownCefr = (value: unknown): value is CefrLevel =>
  typeof value === "string" && value in FLUENCY_OF_CEFR;
const isKnownJlpt = (value: unknown): value is JlptLevel =>
  typeof value === "string" && value in FLUENCY_OF_JLPT;

/**
 * Normalize ONE raw language entry onto the coded vocabulary: an aliased or
 * English name heals to its code, and KNOWN retired `cefr`/`jlpt` values
 * (schema-legal until 3.0.0) fold into `fluency` (highest projected rung; an
 * existing `fluency` wins) and leave the entry. Returns `null` when `language` is a string the
 * vocabulary cannot own — the caller decides between dropping the entry (the
 * migration/extraction posture) and letting the strict parse reject the
 * write. Non-string `language` and out-of-vocabulary level values pass
 * through untouched so the parse right after still rejects garbage
 * (the `normalizeMobility` discipline). Pure and idempotent.
 */
export function normalizeLanguageEntry(
  entry: Record<string, unknown>,
): Record<string, unknown> | null {
  let next = entry;
  const language = entry.language;
  if (typeof language === "string" && !LANGUAGE_CODE_SET.has(language)) {
    const code = normalizeLanguageName(language);
    if (code === undefined) return null;
    next = { ...next, language: code };
  }
  const cefrKnown = isKnownCefr(next.cefr);
  const jlptKnown = isKnownJlpt(next.jlpt);
  if (cefrKnown || jlptKnown) {
    const { cefr, jlpt, ...rest } = next;
    // Fold only the known values; an out-of-vocabulary one stays for the
    // parse to reject.
    const folded: Record<string, unknown> = rest;
    if (!cefrKnown && cefr !== undefined) folded.cefr = cefr;
    if (!jlptKnown && jlpt !== undefined) folded.jlpt = jlpt;
    if (folded.fluency === undefined) {
      const tier = projectedLanguageTier({
        cefr: cefrKnown ? (cefr as CefrLevel) : undefined,
        jlpt: jlptKnown ? (jlpt as JlptLevel) : undefined,
      });
      if (tier !== undefined) folded.fluency = tier;
    }
    next = folded;
  }
  return next;
}

/**
 * Deterministic write-time normalization of the languages section, applied
 * BEFORE the schema parse (the `normalizeMobility` placement) so legacy
 * shapes self-heal on the next write: aliased names become codes and a
 * residual `cefr`/`jlpt` (a key the 3.0.0 contract no longer has) folds into
 * the common ladder and disappears. An entry whose
 * `language` maps to no code is left untouched — the strict parse right
 * after rejects the write, so NEW garbage errors loudly instead of silently
 * vanishing (the destructive drop is the data migration's and the
 * CV-extraction sanitizer's posture, not the choke's). Pure, idempotent, and
 * total over raw stored documents.
 */
export function normalizeLanguages<T extends { languages?: unknown }>(profile: T): T {
  const languages = profile.languages;
  if (!Array.isArray(languages)) return profile;
  let changed = false;
  const next = languages.map((entry) => {
    const isNonRecordEntry = entry === null || typeof entry !== "object" || Array.isArray(entry);
    if (isNonRecordEntry) return entry;
    const normalized = normalizeLanguageEntry(entry as Record<string, unknown>);
    if (normalized === null) return entry;
    if (normalized !== entry) changed = true;
    return normalized;
  });
  return changed ? { ...profile, languages: next } : profile;
}
