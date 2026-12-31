import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeOccupationQuery,
  OCCUPATION_NAME_PATTERN_CJK,
  STRING_SHORT_MAX_LENGTH,
  SUPPORTED_LOCALES,
  type SupportedLocale,
  tidyOccupationNameCjk,
} from "@matchwire/schema";
import fc from "fast-check";
import { describe, expect, expectTypeOf, it } from "vitest";
import {
  buildDiffReport,
  buildVocabularyEntries,
  canonicalZhLocale,
  ESCO_OCCUPATION_URI_PREFIX,
  escoOccupationUri,
  formatImportSummary,
  mergeWikidataLabels,
  parseCsv,
  parseEscoCsv,
  parseVocabularyFile,
  parseWikidataSnapshot,
  parseWikidataSparqlJson,
  resolveZhLabels,
  type VocabularyFile,
  VOCABULARY_FILE_BY_LOCALE,
  vocabularyImportSource,
  WDQS_ALIAS_SEPARATOR,
  WDQS_PAIR_SEPARATOR,
  type WikidataOccupationItem,
  type WikidataOccupationSnapshot,
} from "./scripts/occupation-data";
import {
  buildOccupationDocument,
  OCCUPATION_REPOINT_LOCK_TIMEOUT_MS,
  OCCUPATION_SEMANTIC_LIMIT_MAX,
  OccupationRepointContendedError,
  OccupationRepointRefusedError,
  type OccupationSemanticRow,
  occupationNameFor,
  OccupationTextInvalidError,
  occupationTextInvalidReason,
  type OccupationVocabularyEntry,
  rankOccupationSemanticHits,
  searchOccupationsSemantic,
} from "./occupations";
import { parseLabelCells, renderEscoCsv } from "./scripts/fetch-esco-descriptions";
import type { OccupationLocale } from "./schema";
import type { AnyDb } from "./transaction";

/**
 * DB-free gates verify that committed vocabulary data contains the full ESCO
 * set with complete ja and zh-Hans/zh-Hant preferred coverage, and the CLI's
 * parsers handle the ESCO CSV shape. The coverage sweeps (choke-write,
 * erasure) assert the table registrations in their own suites.
 */

const DATA_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../data");
const escoCsv = readFileSync(resolve(DATA_DIR, "esco/occupations_en.csv"), "utf8");
const jaJson = readFileSync(resolve(DATA_DIR, "occupations-ja.json"), "utf8");
const zhHansJson = readFileSync(resolve(DATA_DIR, "occupations-zh-hans.json"), "utf8");
const zhHantJson = readFileSync(resolve(DATA_DIR, "occupations-zh-hant.json"), "utf8");
const wikidataJson = readFileSync(resolve(DATA_DIR, "wikidata/occupations.json"), "utf8");

function normalizedTerms(vocabulary: VocabularyFile, uri: string): Set<string> {
  const entry = vocabulary.occupations[uri];
  return new Set(
    [...(entry?.preferred === undefined ? [] : [entry.preferred]), ...(entry?.synonyms ?? [])].map(
      normalizeOccupationQuery,
    ),
  );
}

describe("occupation locale vocabulary", () => {
  it("derives OccupationLocale from the SUPPORTED_LOCALES canon", () => {
    // Green today whether the alias is derived or inlined as the same four
    // literals; red the day either side gains or loses a locale on its own.
    // `expectTypeOf` is a runtime no-op: the assertion is enforced by
    // `tsc --noEmit` (`pnpm typecheck`), not by this vitest lane.
    expectTypeOf<OccupationLocale>().toEqualTypeOf<SupportedLocale>();
  });

  it("keeps one committed vocabulary file per non-EN supported locale", () => {
    const expected = SUPPORTED_LOCALES.filter((locale) => locale !== "en");
    expect(new Set(Object.keys(VOCABULARY_FILE_BY_LOCALE))).toEqual(new Set(expected));
  });
});

describe("committed occupation vocabulary data", () => {
  const esco = parseEscoCsv(escoCsv);
  const ja = parseVocabularyFile(jaJson);
  const zhHans = parseVocabularyFile(zhHansJson);
  const zhHant = parseVocabularyFile(zhHantJson);

  it("carries the full ESCO v1.2.1 occupations set", () => {
    expect(esco).toHaveLength(3039);
    const uris = new Set(esco.map((row) => row.uri));
    expect(uris.size).toBe(3039);
    for (const row of esco.slice(0, 50)) {
      expect(row.uri).toMatch(/^http:\/\/data\.europa\.eu\/esco\/occupation\//);
    }
  });

  it("every occupation carries ESCO's English description, in the six-column file", () => {
    expect(escoCsv.split("\n")[0]).toBe(
      "conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels,description",
    );
    const undescribed = esco.filter((row) => row.description === null);
    expect(undescribed.map((row) => row.uri)).toEqual([]);
    // The fetch script's renderer reproduces the file from its own parse:
    // the committed bytes are exactly what a re-run with the same
    // descriptions would write, so a diff after a re-run is only data.
    const cells = parseLabelCells(escoCsv);
    const descriptions = new Map(esco.map((row) => [row.uri, row.description as string]));
    expect(renderEscoCsv(cells, descriptions)).toBe(escoCsv);
  });

  it("includes over 100 Japanese terms covering engineering and major nonengineering occupations", () => {
    const iscoByUri = new Map(esco.map((row) => [row.uri, row.iscoGroup ?? ""]));
    let terms = 0;
    let engineering = 0;
    let nonEngineering = 0;
    for (const [uri, entry] of Object.entries(ja.occupations)) {
      const preferredTermCount = entry.preferred === undefined ? 0 : 1;
      const count = preferredTermCount + entry.synonyms.length;
      terms += count;
      // Engineering/ICT: ICT managers (133x), ICT professionals (25xx),
      // ICT technicians (35xx), designers (2166).
      const isco = iscoByUri.get(uri) ?? "";
      if (/^(133|25|35|2166)/.test(isco)) engineering += count;
      else nonEngineering += count;
    }
    expect(terms).toBeGreaterThanOrEqual(100);
    expect(engineering).toBeGreaterThanOrEqual(30);
    expect(nonEngineering).toBeGreaterThanOrEqual(20);
  });

  it("every vocabulary entry maps to a real ESCO URI (buildVocabularyEntries accepts the set)", () => {
    const entries = buildVocabularyEntries(esco, [
      { locale: "ja", vocabulary: ja },
      { locale: "zh-Hans", vocabulary: zhHans },
      { locale: "zh-Hant", vocabulary: zhHant },
    ]);
    expect(entries).toHaveLength(3039);
  });

  it("the internal synonym set includes practitioner language from the v6 mock", () => {
    const synonyms = new Set(Object.values(ja.occupations).flatMap((entry) => entry.synonyms));
    for (const term of ["SRE", "情シス", "PdM", "QA"]) {
      expect(synonyms.has(term), `house synonym ${term}`).toBe(true);
    }
  });

  it("ja-r2: every ESCO occupation carries a ja preferred label", () => {
    expect(ja.source).toBe("ja-r2");
    const missing = esco.filter((row) => ja.occupations[row.uri]?.preferred === undefined);
    expect(missing.map((row) => row.uri)).toEqual([]);
    expect(Object.keys(ja.occupations)).toHaveLength(3039);
  });

  it("zh-r1: every ESCO occupation carries a zh-Hans and a zh-Hant preferred label", () => {
    for (const [name, vocabulary] of [
      ["zh-Hans", zhHans],
      ["zh-Hant", zhHant],
    ] as const) {
      expect(vocabulary.source, `${name} source`).toBe("zh-r1");
      const missing = esco.filter(
        (row) => vocabulary.occupations[row.uri]?.preferred === undefined,
      );
      expect(
        missing.map((row) => row.uri),
        `${name} preferred gaps`,
      ).toEqual([]);
      expect(Object.keys(vocabulary.occupations), `${name} entry count`).toHaveLength(3039);
    }
  });

  it("every committed ja / zh-Hans / zh-Hant preferred label is a fixed point of the nightly CJK tidy", () => {
    // The seed is the default dictionary, seeded already tidied: the same
    // rule the nightly tidy applies to a typed word (`tidyOccupationNameCjk`,
    // ADR-0237 Decision 4) must leave every preferred label unchanged, so a
    // re-import never differs from what the tidy would have written.
    // Synonyms are not held to it: the ja layer carries English multi-word
    // house synonyms ("platform engineer") that the CJK rule would destroy.
    const violations: [OccupationLocale, string, string][] = [];
    for (const [locale, vocabulary] of [
      ["ja", ja],
      ["zh-Hans", zhHans],
      ["zh-Hant", zhHant],
    ] as const) {
      for (const [uri, entry] of Object.entries(vocabulary.occupations)) {
        const preferred = entry.preferred;
        if (preferred === undefined) continue;
        if (
          !OCCUPATION_NAME_PATTERN_CJK.test(preferred) ||
          tidyOccupationNameCjk(preferred) !== preferred
        ) {
          violations.push([locale, uri, preferred]);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("the import records source esco-1.2.1+ja-r2+zh-r1", () => {
    expect(vocabularyImportSource(ja)).toBe("esco-1.2.1+ja-r2");
    expect(vocabularyImportSource(ja, { hans: zhHans, hant: zhHant })).toBe(
      "esco-1.2.1+ja-r2+zh-r1",
    );
  });
});

describe("committed Wikidata snapshot (data/wikidata/occupations.json)", () => {
  const esco = parseEscoCsv(escoCsv);
  const ja = parseVocabularyFile(jaJson);
  const zhHans = parseVocabularyFile(zhHansJson);
  const zhHant = parseVocabularyFile(zhHantJson);
  const snapshot = parseWikidataSnapshot(wikidataJson);
  const escoUris = new Set(esco.map((row) => row.uri));
  const idCounts = new Map<string, number>();
  for (const item of snapshot.items) {
    idCounts.set(item.escoId, (idCounts.get(item.escoId) ?? 0) + 1);
  }
  // The merge skips duplicate-escoId items, so reverse-verify the rest.
  const mergeable = (item: WikidataOccupationItem): boolean =>
    idCounts.get(item.escoId) === 1 && escoUris.has(escoOccupationUri(item.escoId));

  it("parses against the snapshot schema with provenance fields", () => {
    expect(snapshot.license).toBe("CC0-1.0");
    expect(snapshot.fetchedAt).not.toBe("");
    expect(snapshot.query).toContain("P4652");
    expect(snapshot.endpoint).toContain("query.wikidata.org");
    expect(snapshot.items.length).toBeGreaterThan(0);
  });

  it("500+ ja-labeled items join the ESCO set and are merged into the ja vocabulary", () => {
    const joined = snapshot.items.filter((item) => item.jaLabel !== undefined && mergeable(item));
    expect(joined.length).toBeGreaterThanOrEqual(500);
    for (const item of joined) {
      expect(
        normalizedTerms(ja, escoOccupationUri(item.escoId)).has(
          normalizeOccupationQuery(item.jaLabel ?? ""),
        ),
        `${item.escoId}: ${item.jaLabel}`,
      ).toBe(true);
    }
  });

  it("200+ zh-Hans / 300+ zh-Hant labeled items join the ESCO set and are merged per side", () => {
    for (const [vocabulary, labelOf, floor, name] of [
      [zhHans, (i: WikidataOccupationItem) => i.zhHansLabel, 200, "zh-Hans"],
      [zhHant, (i: WikidataOccupationItem) => i.zhHantLabel, 300, "zh-Hant"],
    ] as const) {
      const joined = snapshot.items.filter(
        (item) => labelOf(item) !== undefined && mergeable(item),
      );
      expect(joined.length, `${name} joined items`).toBeGreaterThanOrEqual(floor);
      for (const item of joined) {
        expect(
          normalizedTerms(vocabulary, escoOccupationUri(item.escoId)).has(
            normalizeOccupationQuery(labelOf(item) ?? ""),
          ),
          `${name} ${item.escoId}: ${labelOf(item)}`,
        ).toBe(true);
      }
    }
  });

  it("no cross-side carry-over: a one-side-only Wikidata label never lands in the other side's synonyms", () => {
    const sideTerms = (labelsOf: (i: WikidataOccupationItem) => string[]): Set<string> =>
      new Set(snapshot.items.flatMap(labelsOf).map(normalizeOccupationQuery));
    const hansTerms = sideTerms((i) => [
      ...(i.zhHansLabel === undefined ? [] : [i.zhHansLabel]),
      ...i.zhHansAliases,
    ]);
    const hantTerms = sideTerms((i) => [
      ...(i.zhHantLabel === undefined ? [] : [i.zhHantLabel]),
      ...i.zhHantAliases,
    ]);
    const synonymTerms = (vocabulary: VocabularyFile): Set<string> =>
      new Set(
        Object.values(vocabulary.occupations)
          .flatMap((entry) => entry.synonyms)
          .map(normalizeOccupationQuery),
      );
    const hantSynonyms = synonymTerms(zhHant);
    for (const term of hansTerms) {
      if (hantTerms.has(term)) continue;
      expect(hantSynonyms.has(term), `Hans-only term in zh-Hant synonyms: ${term}`).toBe(false);
    }
    const hansSynonyms = synonymTerms(zhHans);
    for (const term of hantTerms) {
      if (hansTerms.has(term)) continue;
      expect(hansSynonyms.has(term), `Hant-only term in zh-Hans synonyms: ${term}`).toBe(false);
    }
  });
});

describe("canonicalZhLocale", () => {
  it("maps region tags to their conventional script side", () => {
    for (const tag of ["zh-hans", "zh-cn", "zh-sg", "zh-my", "zh-Hans", "ZH-CN"]) {
      expect(canonicalZhLocale(tag), tag).toBe("zh-Hans");
    }
    for (const tag of ["zh-hant", "zh-tw", "zh-hk", "zh-mo", "zh-Hant", "ZH-TW"]) {
      expect(canonicalZhLocale(tag), tag).toBe("zh-Hant");
    }
  });

  it("excludes the bare zh tag and anything unknown (no script guessing)", () => {
    for (const tag of ["zh", "zh-classical", "zh-min-nan", "yue", "ja", ""]) {
      expect(canonicalZhLocale(tag), tag).toBeNull();
    }
  });
});

describe("resolveZhLabels", () => {
  it("picks the highest-priority tag per side and folds the rest into aliases", () => {
    const resolved = resolveZhLabels(
      [
        { tag: "zh-cn", value: "软件工程师（大陆）" },
        { tag: "zh-hans", value: "软件工程师" },
        { tag: "zh-tw", value: "軟體工程師" },
        { tag: "zh", value: "程序员" },
      ],
      [
        { tag: "zh-sg", value: "软件开发者" },
        { tag: "zh-hk", value: "軟件工程師" },
        { tag: "zh", value: "碼農" },
      ],
    );
    expect(resolved).toEqual({
      zhHansLabel: "软件工程师",
      zhHansAliases: ["软件工程师（大陆）", "软件开发者"],
      zhHantLabel: "軟體工程師",
      zhHantAliases: ["軟件工程師"],
    });
  });

  it("keeps a side empty when only the other side (or bare zh) is present", () => {
    expect(resolveZhLabels([{ tag: "zh-hant", value: "物理治療師" }], [])).toEqual({
      zhHantLabel: "物理治療師",
      zhHansAliases: [],
      zhHantAliases: [],
    });
    expect(resolveZhLabels([{ tag: "zh", value: "理疗师" }], [])).toEqual({
      zhHansAliases: [],
      zhHantAliases: [],
    });
  });
});

describe("parseWikidataSparqlJson", () => {
  it("splits aliases and zh pairs, applies the zh mapping, lowercases escoId, sorts stably", () => {
    const pair = (tag: string, value: string) => `${tag}${WDQS_PAIR_SEPARATOR}${value}`;
    const payload = JSON.stringify({
      results: {
        bindings: [
          {
            item: { value: "http://www.wikidata.org/entity/Q2" },
            escoId: { value: "BBB" },
            jaLabel: { value: "薬剤師" },
            jaAliases: { value: ["やくざいし", "薬屋"].join(WDQS_ALIAS_SEPARATOR) },
          },
          {
            item: { value: "http://www.wikidata.org/entity/Q1" },
            escoId: { value: "aaa" },
            jaAliases: { value: "" },
            zhLabels: {
              value: [pair("zh-cn", "药剂师"), pair("zh-tw", "藥師"), pair("zh", "藥劑師")].join(
                WDQS_ALIAS_SEPARATOR,
              ),
            },
            zhAliases: { value: pair("zh-hant", "藥劑師") },
          },
        ],
      },
    });
    expect(parseWikidataSparqlJson(payload)).toEqual([
      {
        wikidataId: "Q1",
        escoId: "aaa",
        jaLabel: undefined,
        jaAliases: [],
        zhHansLabel: "药剂师",
        zhHansAliases: [],
        zhHantLabel: "藥師",
        zhHantAliases: ["藥劑師"],
      },
      {
        wikidataId: "Q2",
        escoId: "bbb",
        jaLabel: "薬剤師",
        jaAliases: ["やくざいし", "薬屋"],
        zhHansAliases: [],
        zhHantAliases: [],
      },
    ]);
  });
});

describe("mergeWikidataLabels", () => {
  const escoRow = (id: string, label: string) => ({
    uri: `${ESCO_OCCUPATION_URI_PREFIX}${id}`,
    iscoGroup: null,
    preferredLabel: label,
    altLabels: [],
    hiddenLabels: [],
    description: null,
  });
  const snapshot = (items: WikidataOccupationSnapshot["items"]): WikidataOccupationSnapshot => ({
    fetchedAt: "2026-07-25T00:00:00Z",
    endpoint: "https://query.wikidata.org/sparql",
    query: "q",
    license: "CC0-1.0",
    items,
  });
  const item = (
    escoId: string,
    jaLabel: string | undefined,
    jaAliases: string[] = [],
    zh: Partial<
      Pick<
        WikidataOccupationItem,
        "zhHansLabel" | "zhHansAliases" | "zhHantLabel" | "zhHantAliases"
      >
    > = {},
  ): WikidataOccupationSnapshot["items"][number] => ({
    wikidataId: `Q-${escoId}`,
    escoId,
    jaLabel,
    jaAliases,
    zhHansAliases: [],
    zhHantAliases: [],
    ...zh,
  });

  it("adds normalization-distinct labels as synonyms and bumps the source", () => {
    const result = mergeWikidataLabels(
      [escoRow("aaa", "pharmacist")],
      { source: "ja-r1", occupations: { [escoOccupationUri("aaa")]: { synonyms: [] } } },
      snapshot([item("aaa", "薬剤師", ["やくざいし"])]),
      "ja-r2",
      "ja",
    );
    expect(result.vocabulary.source).toBe("ja-r2");
    expect(result.vocabulary.occupations[escoOccupationUri("aaa")]?.synonyms).toEqual([
      "薬剤師",
      "やくざいし",
    ]);
    expect(result.addedSynonyms).toBe(2);
    expect(result.matchedItems).toBe(1);
  });

  it("drops candidates whose normalization matches the preferred or an existing synonym", () => {
    const result = mergeWikidataLabels(
      [escoRow("aaa", "pharmacist")],
      {
        source: "ja-r1",
        occupations: {
          [escoOccupationUri("aaa")]: { preferred: "薬剤師", synonyms: ["ファーマシスト"] },
        },
      },
      // Full-width and kana variants normalize to existing labels. The phonetic reading remains distinct.
      snapshot([item("aaa", "薬　剤　師", ["ふぁーましすと", "やくざいし"])]),
      "ja-r2",
      "ja",
    );
    const entry = result.vocabulary.occupations[escoOccupationUri("aaa")];
    expect(entry?.preferred).toBe("薬剤師");
    expect(entry?.synonyms).toEqual(["ファーマシスト", "やくざいし"]);
    expect(result.addedSynonyms).toBe(1);
  });

  it("merges ONLY the requested locale's side — a zh-Hans-only item adds nothing to zh-Hant", () => {
    const wikidataSnapshot = snapshot([
      item("aaa", undefined, [], { zhHansLabel: "药剂师", zhHansAliases: ["药师"] }),
    ]);
    const hans = mergeWikidataLabels(
      [escoRow("aaa", "pharmacist")],
      {
        source: "zh-r1",
        occupations: { [escoOccupationUri("aaa")]: { preferred: "药剂师", synonyms: [] } },
      },
      wikidataSnapshot,
      "zh-r1",
      "zh-Hans",
    );
    // The label normalizes onto the MT preferred; only the alias lands.
    expect(hans.vocabulary.occupations[escoOccupationUri("aaa")]?.synonyms).toEqual(["药师"]);
    expect(hans.matchedItems).toBe(1);

    const hant = mergeWikidataLabels(
      [escoRow("aaa", "pharmacist")],
      {
        source: "zh-r1",
        occupations: { [escoOccupationUri("aaa")]: { preferred: "藥劑師", synonyms: [] } },
      },
      wikidataSnapshot,
      "zh-r1",
      "zh-Hant",
    );
    expect(hant.vocabulary.occupations[escoOccupationUri("aaa")]?.synonyms ?? []).toEqual([]);
    expect(hant.matchedItems).toBe(0);
    expect(hant.addedSynonyms).toBe(0);
  });

  it("never touches preferred; a normalization-mismatched label lands in the diff report", () => {
    const result = mergeWikidataLabels(
      [escoRow("aaa", "pharmacist")],
      {
        source: "ja-r1",
        occupations: { [escoOccupationUri("aaa")]: { preferred: "調剤師", synonyms: [] } },
      },
      snapshot([item("aaa", "薬剤師")]),
      "ja-r2",
      "ja",
    );
    expect(result.vocabulary.occupations[escoOccupationUri("aaa")]?.preferred).toBe("調剤師");
    expect(result.preferredDiffs).toEqual([
      { escoId: "aaa", en: "pharmacist", preferred: "調剤師", wikidataLabel: "薬剤師" },
    ]);
    const report = buildDiffReport("ja", result.preferredDiffs, {
      fetchedAt: "2026-07-25T00:00:00Z",
    });
    expect(report).toContain("| aaa | pharmacist | 調剤師 | 薬剤師 |");
    expect(report).toContain("2026-07-25T00:00:00Z");
    expect(report).toContain("occupations-ja.json");
    const zhReport = buildDiffReport("zh-Hant", result.preferredDiffs, {
      fetchedAt: "2026-07-25T00:00:00Z",
    });
    expect(zhReport).toContain("Wikidata and preferred occupation labels (zh-Hant)");
    expect(zhReport).toContain("occupations-zh-hant.json");
  });

  it("skips and counts unknown and duplicate escoIds", () => {
    const result = mergeWikidataLabels(
      [escoRow("aaa", "pharmacist")],
      { source: "ja-r1", occupations: {} },
      snapshot([
        item("nope", "Unknown"),
        item("dup", "First duplicate"),
        item("dup", "Second duplicate"),
        item("aaa", "薬剤師"),
      ]),
      "ja-r2",
      "ja",
    );
    expect(result.skippedUnknownEsco).toBe(1);
    expect(result.skippedDuplicateEsco).toBe(2);
    expect(result.matchedItems).toBe(1);
    expect(Object.keys(result.vocabulary.occupations)).toEqual([escoOccupationUri("aaa")]);
  });

  it("does not create an entry for an item with no content on the locale", () => {
    const result = mergeWikidataLabels(
      [escoRow("aaa", "pharmacist")],
      { source: "ja-r1", occupations: {} },
      snapshot([item("aaa", undefined)]),
      "ja-r2",
      "ja",
    );
    expect(result.vocabulary.occupations).toEqual({});
    expect(result.matchedItems).toBe(0);
  });
});

describe("vocabularyImportSource", () => {
  const file = (source: string): VocabularyFile => ({ source, occupations: {} });

  it("composes ja-only and ja+zh sources", () => {
    expect(vocabularyImportSource(file("ja-test"))).toBe("esco-1.2.1+ja-test");
    expect(
      vocabularyImportSource(file("ja-test"), { hans: file("zh-test"), hant: file("zh-test") }),
    ).toBe("esco-1.2.1+ja-test+zh-test");
  });

  it("rejects zh files that disagree on the revision token", () => {
    expect(() =>
      vocabularyImportSource(file("ja-test"), { hans: file("zh-r1"), hant: file("zh-r2") }),
    ).toThrow(/disagree on source/);
  });
});

describe("parseCsv (RFC 4180 subset)", () => {
  it("handles quoted multiline cells and embedded quotes", () => {
    const rows = parseCsv('a,b\n"x\ny",z\n"say ""hi""",w\n');
    expect(rows).toEqual([
      ["a", "b"],
      ["x\ny", "z"],
      ['say "hi"', "w"],
    ]);
  });

  it("handles CRLF and empty trailing fields", () => {
    expect(parseCsv("a,b\r\nc,\r\n")).toEqual([
      ["a", "b"],
      ["c", ""],
    ]);
  });

  it("keeps a last row that ends without a newline", () => {
    expect(parseCsv("a,b\nc,d")).toEqual([
      ["a", "b"],
      ["c", "d"],
    ]);
    expect(parseCsv("a,b\nc,")).toEqual([
      ["a", "b"],
      ["c", ""],
    ]);
  });
});

describe("parseEscoCsv", () => {
  it("rejects a foreign header, and a header with columns beyond the six", () => {
    expect(() => parseEscoCsv("foo,bar\n1,2\n")).toThrow(/unexpected ESCO CSV header/);
    expect(() =>
      parseEscoCsv(
        "conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels,description,extra\nhttp://x,,dev,,,d,e\n",
      ),
    ).toThrow(/unexpected ESCO CSV header/);
  });

  it("refuses the pre-description five-column file by name", () => {
    expect(() =>
      parseEscoCsv(
        "conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels\nhttp://x,2511,dev,,\n",
      ),
    ).toThrow(/no description column — run `pnpm --filter @matchwire\/db fetch-esco-descriptions`/);
  });

  it("refuses a data row with fewer or more cells than the six columns, naming the row", () => {
    const header = "conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels,description\n";
    expect(() => parseEscoCsv(`${header}http://x,2511,dev,,\n`)).toThrow(
      /row 2 has 5 cells, want 6/,
    );
    expect(() => parseEscoCsv(`${header}http://x,2511,dev,,,d,extra\n`)).toThrow(
      /row 2 has 7 cells, want 6/,
    );
  });

  it("splits newline-separated label lists and reads the description (empty → null)", () => {
    const rows = parseEscoCsv(
      'conceptUri,iscoGroup,preferredLabel,altLabels,hiddenLabels,description\nhttp://x,2511,dev,"alt one\nalt two",hidden one,"Builds things.\nShips them."\nhttp://y,,ops,,,\n',
    );
    expect(rows).toEqual([
      {
        uri: "http://x",
        iscoGroup: "2511",
        preferredLabel: "dev",
        altLabels: ["alt one", "alt two"],
        hiddenLabels: ["hidden one"],
        description: "Builds things.\nShips them.",
      },
      {
        uri: "http://y",
        iscoGroup: null,
        preferredLabel: "ops",
        altLabels: [],
        hiddenLabels: [],
        description: null,
      },
    ]);
  });
});

describe("buildVocabularyEntries", () => {
  it("fails loudly on a URI missing from the ESCO set, naming the locale", () => {
    expect(() =>
      buildVocabularyEntries(
        [],
        [
          {
            locale: "zh-Hant",
            vocabulary: parseVocabularyFile(
              JSON.stringify({
                source: "zh-test",
                occupations: { "http://example.org/nope": { preferred: "x", synonyms: [] } },
              }),
            ),
          },
        ],
      ),
    ).toThrow(/zh-Hant vocabulary references unknown ESCO URIs/);
  });

  it("names the row in the four locales from each locale's preferred label, and carries no label rows", () => {
    const esco = [
      {
        uri: "http://x",
        iscoGroup: "2511",
        preferredLabel: "software developer",
        altLabels: [],
        hiddenLabels: [],
        description: null,
      },
    ];
    const entries = buildVocabularyEntries(esco, [
      {
        locale: "ja",
        vocabulary: {
          source: "ja-test",
          occupations: { "http://x": { preferred: "ソフトウェアエンジニア", synonyms: [] } },
        },
      },
      {
        locale: "zh-Hans",
        vocabulary: {
          source: "zh-test",
          occupations: { "http://x": { preferred: "软件工程师", synonyms: ["程序员"] } },
        },
      },
      {
        locale: "zh-Hant",
        vocabulary: {
          source: "zh-test",
          occupations: { "http://x": { preferred: "軟體工程師", synonyms: [] } },
        },
      },
    ]);
    // The row's own four display names ride the entry, keyed on the
    // ESCO URI; a locale's synonym (程序员) is neither a name nor a row of its own.
    expect(entries).toHaveLength(1);
    expect(Object.keys(entries[0] ?? {}).sort()).toEqual([
      "altLabels",
      "description",
      "escoUri",
      "names",
    ]);
    expect(entries[0]?.escoUri).toBe("http://x");
    expect(entries[0]?.description).toBeNull();
    expect(entries[0]?.altLabels).toEqual([]);
    expect(entries[0]?.names).toEqual({
      en: "software developer",
      ja: "ソフトウェアエンジニア",
      zhHans: "软件工程师",
      zhHant: "軟體工程師",
    });
  });

  it("a locale without a committed preferred label is named in English", () => {
    const esco = [
      {
        uri: "http://y",
        iscoGroup: null,
        preferredLabel: "florist",
        altLabels: [],
        hiddenLabels: [],
        description: null,
      },
    ];
    const entries = buildVocabularyEntries(esco, [
      { locale: "ja", vocabulary: { source: "ja-test", occupations: {} } },
    ]);
    expect(entries[0]?.names).toEqual({
      en: "florist",
      ja: "florist",
      zhHans: "florist",
      zhHant: "florist",
    });
  });
});

describe("buildVocabularyEntries carries the embedding material", () => {
  it("passes the description and folds the hidden labels into the alternate labels", () => {
    const entries = buildVocabularyEntries(
      [
        {
          uri: "http://x",
          iscoGroup: "2511",
          preferredLabel: "software developer",
          altLabels: ["programmer", "coder"],
          hiddenLabels: ["hacker"],
          description: "Writes software.",
        },
      ],
      [],
    );
    expect(entries[0]?.description).toBe("Writes software.");
    expect(entries[0]?.altLabels).toEqual(["programmer", "coder", "hacker"]);
  });
});

describe("buildOccupationDocument", () => {
  it("an ESCO row → the six headed lines in a fixed order", () => {
    expect(
      buildOccupationDocument({
        nameEn: "site reliability engineer",
        description: "Keeps services reliable.",
        altLabels: ["SRE", "reliability engineer"],
        nameJa: "サイト信頼性エンジニア",
        nameZhHans: "网站可靠性工程师",
        nameZhHant: "網站可靠性工程師",
      }),
    ).toBe(
      [
        "occupation: site reliability engineer",
        "description: Keeps services reliable.",
        "also known as: SRE, reliability engineer",
        "ja: サイト信頼性エンジニア",
        "zh-Hans: 网站可靠性工程师",
        "zh-Hant: 網站可靠性工程師",
      ].join("\n"),
    );
  });

  it("a user-added row (no description, no alternates) → four lines, no empty headings", () => {
    const row = {
      nameEn: "情シス",
      description: null,
      altLabels: [],
      nameJa: "情シス",
      nameZhHans: "情シス",
      nameZhHant: "情シス",
    };
    expect(buildOccupationDocument(row)).toBe(
      "occupation: 情シス\nja: 情シス\nzh-Hans: 情シス\nzh-Hant: 情シス",
    );
    // Blank material counts as absent; the same input is the same output.
    expect(buildOccupationDocument({ ...row, description: "   ", altLabels: [" ", ""] })).toBe(
      buildOccupationDocument(row),
    );
    expect(buildOccupationDocument(row)).toBe(buildOccupationDocument({ ...row }));
  });
});

describe("OccupationVocabularyEntry — the import's input after the alias table left", () => {
  it("carries the four names itself and no label rows", () => {
    const entry: OccupationVocabularyEntry = {
      escoUri: "http://x",
      names: { en: "florist", ja: "花屋", zhHans: "花商", zhHant: "花商" },
    };
    expectTypeOf(entry).not.toHaveProperty("labels");
    // @ts-expect-error — the alias rows left with the alias table; an entry cannot carry them.
    const withLabels: OccupationVocabularyEntry = { ...entry, labels: [] };
    // @ts-expect-error — the four names are the import's own material, never derived from labels.
    const unnamed: OccupationVocabularyEntry = { escoUri: "http://x" };
    expect([withLabels, unnamed]).toHaveLength(2);
  });
});

describe("formatImportSummary", () => {
  it("names the next step while occupations await an embedding, and says so when none do", () => {
    expect(
      formatImportSummary(
        { occupations: 3039, embeddingsInvalidated: 2, pendingEmbeddings: 3039 },
        "esco-1.2.1+ja-r2+zh-r1",
      ),
    ).toBe(
      "imported 3039 occupations (source esco-1.2.1+ja-r2+zh-r1); 2 embeddings invalidated; " +
        "3039 occupations await an embedding — next: pnpm --filter @matchwire/rag embed-occupations",
    );
    expect(
      formatImportSummary(
        { occupations: 3039, embeddingsInvalidated: 0, pendingEmbeddings: 0 },
        "esco-1.2.1+ja-r2+zh-r1",
      ),
    ).toBe(
      "imported 3039 occupations (source esco-1.2.1+ja-r2+zh-r1); 0 embeddings invalidated; every occupation is embedded",
    );
  });
});

describe("searchOccupationsSemantic — the DB-free half", () => {
  /** A database handle that fails the test the moment anything reads it. */
  const untouchableDb = new Proxy({} as Record<string, unknown>, {
    get(_target, property) {
      throw new Error(`the database was touched: ${String(property)}`);
    },
  }) as unknown as AnyDb;
  const untouchableEmbed = async (texts: string[]): Promise<number[][]> => {
    throw new Error(`embed was called with ${JSON.stringify(texts)}`);
  };

  it("AC1 — a text that folds to nothing answers [] without the seam or the database", async () => {
    for (const query of ["", "   ", "　", "・", " ・ ･ "]) {
      await expect(
        searchOccupationsSemantic(untouchableDb, {
          query,
          locale: "ja",
          embed: untouchableEmbed,
          model: "fake-model",
        }),
      ).resolves.toEqual({ mode: "semantic", hits: [] });
    }
  });

  it("AC9 — a limit outside 1..40, or not an integer, is a RangeError before the seam or the database", async () => {
    expect(OCCUPATION_SEMANTIC_LIMIT_MAX).toBe(40);
    for (const limit of [0, -1, 41, 2.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        searchOccupationsSemantic(untouchableDb, {
          query: "Accounting",
          locale: "ja",
          embed: untouchableEmbed,
          model: "fake-model",
          limit,
        }),
      ).rejects.toThrow(RangeError);
    }
  });

  const locales: OccupationLocale[] = ["en", "ja", "zh-Hans", "zh-Hant"];
  const row = (id: string, distance: number | null = null): OccupationSemanticRow => ({
    id,
    nameEn: `${id} en`,
    nameJa: `${id} ja`,
    nameZhHans: `${id} zh-Hans`,
    nameZhHant: `${id} zh-Hant`,
    distance,
  });

  it("AC10 — occupationNameFor picks the locale's own column, nothing else", () => {
    const r = row("x");
    expect(locales.map((locale) => occupationNameFor(r, locale))).toEqual([
      "x en",
      "x ja",
      "x zh-Hans",
      "x zh-Hant",
    ]);
  });

  describe("AC10 — rankOccupationSemanticHits invariants (fast-check)", () => {
    const distance = fc.option(fc.double({ min: 0, max: 2, noNaN: true }), { nil: null });
    const rows = fc
      .array(
        fc.record({
          id: fc.integer({ min: 0, max: 30 }).map((n) => `id-${String(n).padStart(2, "0")}`),
          distance,
        }),
        { maxLength: 40 },
      )
      .map((list) => list.map(({ id, distance }) => row(id, distance)));
    const input = fc.record({
      neighbours: rows,
      exact: rows,
      locale: fc.constantFrom(...locales),
      limit: fc.integer({ min: 1, max: OCCUPATION_SEMANTIC_LIMIT_MAX }),
      maxDistance: fc.double({ min: 0, max: 2, noNaN: true }),
    });

    it("exact rows come first; every non-exact row is within maxDistance; length ≤ limit; ids unique; deterministic; every exact row is present within the limit", () => {
      fc.assert(
        fc.property(input, (args) => {
          const { hits } = rankOccupationSemanticHits({ mode: "semantic", ...args });
          const firstNonExact = hits.findIndex((hit) => !hit.exact);
          if (firstNonExact !== -1) {
            expect(hits.slice(firstNonExact).every((hit) => !hit.exact)).toBe(true);
          }
          for (const hit of hits.filter((h) => !h.exact)) {
            expect(hit.distance).not.toBeNull();
            expect(hit.distance as number).toBeLessThanOrEqual(args.maxDistance);
          }
          expect(hits.length).toBeLessThanOrEqual(args.limit);
          expect(new Set(hits.map((hit) => hit.id)).size).toBe(hits.length);
          expect(rankOccupationSemanticHits({ mode: "semantic", ...args })).toEqual({
            mode: "semantic",
            hits,
          });
          const exactIds = [...new Set(args.exact.map((r) => r.id))];
          const shown = hits.filter((hit) => hit.exact).map((hit) => hit.id);
          expect(shown).toHaveLength(Math.min(exactIds.length, args.limit));
          for (const id of shown) expect(exactIds).toContain(id);
          for (const hit of hits) expect(hit.name).toBe(`${hit.id} ${args.locale}`);
        }),
      );
    });

    it("the order is total: exact by distance (null last) then id; neighbours by distance then id; a neighbour that is also exact is shown once, as exact", () => {
      fc.assert(
        fc.property(input, (args) => {
          const { hits } = rankOccupationSemanticHits({ mode: "semantic", ...args });
          const key = (hit: { distance: number | null; id: string }) =>
            [hit.distance === null ? 1 : 0, hit.distance ?? 0, hit.id] as const;
          const sorted = (list: typeof hits) =>
            list.every((hit, i) => {
              const prev = list[i - 1];
              if (prev === undefined) return true;
              const [a, b] = [key(prev), key(hit)];
              const prevNullLast = a[0];
              const hitNullLast = b[0];
              return (
                prevNullLast < hitNullLast ||
                (prevNullLast === hitNullLast && (a[1] < b[1] || (a[1] === b[1] && a[2] <= b[2])))
              );
            });
          expect(sorted(hits.filter((hit) => hit.exact))).toBe(true);
          expect(sorted(hits.filter((hit) => !hit.exact))).toBe(true);
          const exactIds = new Set(args.exact.map((r) => r.id));
          for (const hit of hits) expect(hit.exact).toBe(exactIds.has(hit.id));
        }),
      );
    });

    it("exact_only: the exact rows alone, every distance null, ordered by the viewer's name then id, cut at limit", () => {
      fc.assert(
        fc.property(input, (args) => {
          const { mode, hits } = rankOccupationSemanticHits({ mode: "exact_only", ...args });
          expect(mode).toBe("exact_only");
          expect(hits.every((hit) => hit.exact && hit.distance === null)).toBe(true);
          expect(hits.length).toBe(Math.min(new Set(args.exact.map((r) => r.id)).size, args.limit));
          for (let i = 1; i < hits.length; i++) {
            const [a, b] = [hits[i - 1], hits[i]];
            if (a === undefined || b === undefined) throw new Error("unreachable");
            expect(a.name < b.name || (a.name === b.name && a.id < b.id)).toBe(true);
          }
        }),
      );
    });
  });

  it("AC11 — the choke imports no LLM seam and its body never writes", () => {
    const source = readFileSync(
      resolve(fileURLToPath(new URL(".", import.meta.url)), "occupations.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/["'](@matchwire\/agent|@matchwire\/prompts|@ai-sdk|ai)(\/|["'])/);
    const start = source.indexOf("export async function searchOccupationsSemantic(");
    expect(start).toBeGreaterThan(0);
    const end = source.indexOf("\nexport ", start + 1);
    const body = source.slice(start, end === -1 ? undefined : end);
    expect(body).not.toMatch(/\.insert\(|\.update\(/);
  });
});

describe("occupationTextInvalidReason — the DB-free half of createOccupationFromText", () => {
  it("names the reason: empty / whitespace-only → empty, over the short-string ceiling → too_long, a word whose key folds to nothing → no_key", () => {
    expect(occupationTextInvalidReason("")).toBe("empty");
    expect(occupationTextInvalidReason("   \n\t")).toBe("empty");
    const tooLongLength = STRING_SHORT_MAX_LENGTH + 1;
    expect(occupationTextInvalidReason("a".repeat(tooLongLength))).toBe("too_long");
    expect(occupationTextInvalidReason(` ${"€".repeat(tooLongLength)} `)).toBe("too_long");
    expect(occupationTextInvalidReason("・")).toBe("no_key");
    expect(occupationTextInvalidReason("・ ･　・")).toBe("no_key");
  });

  it("passes a word that may become a row, the ceiling included, and the error carries the reason", () => {
    expect(occupationTextInvalidReason("Banquet manager")).toBeNull();
    expect(occupationTextInvalidReason("  SRE  ")).toBeNull();
    expect(occupationTextInvalidReason("a".repeat(STRING_SHORT_MAX_LENGTH))).toBeNull();
    const error = new OccupationTextInvalidError("no_key");
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("OccupationTextInvalidError");
    expect(error.reason).toBe("no_key");
    expect(error.message).toContain("no_key");
  });
});

describe("repointOccupationReferences — the DB-free half", () => {
  it("the choke's body writes through raw SQL and one delete only — no drizzle insert/update, no LLM seam anywhere in the module", () => {
    const source = readFileSync(
      resolve(fileURLToPath(new URL(".", import.meta.url)), "occupations.ts"),
      "utf8",
    );
    expect(source).not.toMatch(
      /["'](@matchwire\/agent|@matchwire\/prompts|@matchwire\/rag|@ai-sdk|ai)(\/|["'])/,
    );
    const start = source.indexOf("export async function repointOccupationReferences(");
    expect(start).toBeGreaterThan(0);
    const end = source.indexOf("\nexport ", start + 1);
    const body = source.slice(start, end === -1 ? undefined : end);
    expect(body).not.toMatch(/\.insert\(|\.update\(/);
    // The choke-write sweep stopped seeing this module's persons/jobs writes
    // once occupations.ts became an audited owner of both tables; the raw-SQL
    // UPDATE pair is the only write the module may hold, so the drizzle verbs
    // over those tables are banned module-wide here, not just in the body.
    expect(source).not.toMatch(/\.(insert|update|delete)\((persons|jobs)\)/);
    expect(body).toContain(".delete(occupations)");
    expect(body).toContain("SET LOCAL lock_timeout");
    expect(body).toContain('.for("update")');
  });

  it("the lock timeout is shorter than Postgres's default deadlock_timeout (one second), so the repoint is always the side that yields", () => {
    expect(OCCUPATION_REPOINT_LOCK_TIMEOUT_MS).toBeGreaterThan(0);
    expect(OCCUPATION_REPOINT_LOCK_TIMEOUT_MS).toBeLessThan(1000);
  });

  it("the two errors carry the reason and the numbers only — never a display name — and the contended one keeps its cause", () => {
    const input = {
      from: "11111111-1111-4111-8111-111111111111",
      into: "22222222-2222-4222-8222-222222222222",
    };
    const refused = new OccupationRepointRefusedError("from_is_esco", input);
    expect(refused.name).toBe("OccupationRepointRefusedError");
    expect(refused.reason).toBe("from_is_esco");
    expect(refused.from).toBe(input.from);
    expect(refused.into).toBe(input.into);
    expect(refused.message).toBe(
      `occupation repoint refused (from_is_esco): from ${input.from} into ${input.into}`,
    );
    const cause = Object.assign(new Error("canceling statement due to lock timeout"), {
      code: "55P03",
    });
    const contended = new OccupationRepointContendedError(input, { cause });
    expect(contended.name).toBe("OccupationRepointContendedError");
    expect(contended.message).toBe(
      `occupation repoint contended: from ${input.from} into ${input.into}`,
    );
    expect(contended.cause).toBe(cause);
    expect(contended.from).toBe(input.from);
    expect(contended.into).toBe(input.into);
  });
});

describe("the near-duplicate merge's judgement — the DB-free half", () => {
  const source = readFileSync(
    resolve(fileURLToPath(new URL(".", import.meta.url)), "occupations.ts"),
    "utf8",
  );
  const bodyOf = (signature: string) => {
    const start = source.indexOf(signature);
    expect(start, signature).toBeGreaterThan(0);
    const end = source.indexOf("\nexport ", start + 1);
    return source.slice(start, end === -1 ? undefined : end);
  };

  it("the threshold is one constant, 0.975, and the statement compares distance at most 1 − threshold (similarity at least the threshold)", () => {
    const query = bodyOf("export function occupationMergeCandidateQuery(");
    expect(query).toMatch(/n\.distance <= 1 - \$\{OCCUPATION_MERGE_THRESHOLD\}::float8/);
    // Ties fall to the oldest row, never to the planner.
    expect(query).toContain("ORDER BY o.embedding <=> f.embedding, o.created_at, o.id");
    // Exact by construction: the mergeable set is materialized once.
    expect(query).toContain("WITH mergeable AS MATERIALIZED");
    expect(query).not.toContain("hnsw");
  });

  it("the read writes nothing and calls no seam; the fold's only write is the ledger's INSERT in this owner file, and the module still imports no LLM or embedding SDK", () => {
    expect(source).not.toMatch(
      /["'](@matchwire\/agent|@matchwire\/prompts|@matchwire\/rag|@ai-sdk|ai)(\/|["'])/,
    );
    const read = bodyOf("export async function findOccupationMergeCandidates(");
    expect(read).not.toMatch(/\.insert\(|\.update\(|\.delete\(/);
    const fold = bodyOf("export async function mergeOccupationPair(");
    expect(fold).toContain(".insert(occupationMerges)");
    expect(fold).not.toMatch(/\.update\(|\.delete\(/);
    expect(fold).toContain("repointOccupationReferences(tx,");
    expect(source.match(/\.insert\(occupationMerges\)/g)).toHaveLength(1);
  });
});
