import { normalizeOccupationQuery } from "@matchwire/schema";
import { z } from "zod";
import type { OccupationVocabularyEntry } from "../occupations";
import type { OccupationLocale } from "../schema";

function pushTrailingRow(field: string, row: string[], rows: string[][]) {
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
}

/**
 * Occupation-vocabulary data plumbing shared by the
 * `import-occupations` CLI and the integration tests — the tests run the
 * SAME parse→merge path over a subset fixture, so the CLI's behavior is what
 * gets proven. Pure functions over file CONTENT strings; only the CLI does
 * file I/O.
 */

/** Minimal RFC 4180 parser: quoted fields, embedded quotes, multiline cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ",") {
      row.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  pushTrailingRow(field, row, rows);
  return rows;
}

/** One row of the vendored ESCO occupations EN CSV. */
export interface EscoOccupationRow {
  uri: string;
  iscoGroup: string | null;
  preferredLabel: string;
  altLabels: string[];
  hiddenLabels: string[];
  /** ESCO's English description of the occupation (embedding material); `null` for an empty cell. */
  description: string | null;
}

/**
 * The label columns, in file order. The description fetcher accepts a file with these
 * columns alone or with the description column after them.
 */
export const ESCO_LABEL_COLUMNS = [
  "conceptUri",
  "iscoGroup",
  "preferredLabel",
  "altLabels",
  "hiddenLabels",
] as const;

/**
 * The vendored CSV's columns: the five label columns plus the
 * `description` the fetch script appends from the ESCO API. The importer
 * REQUIRES the sixth — a five-column file is refused by name, never read as
 * "no descriptions".
 */
export const ESCO_COLUMNS = [...ESCO_LABEL_COLUMNS, "description"] as const;

/**
 * Parse the ESCO occupations EN CSV (columns {@link ESCO_COLUMNS}; the
 * altLabels/hiddenLabels cells are newline-separated lists, the official
 * classification-CSV convention; an empty description cell reads as `null`).
 */
export function parseEscoCsv(text: string): EscoOccupationRow[] {
  const rows = parseCsv(text).filter((row) => row.length > 1 || row[0] !== "");
  const header = rows[0];
  const isPreDescriptionHeader =
    header !== undefined &&
    header.length === ESCO_LABEL_COLUMNS.length &&
    ESCO_LABEL_COLUMNS.every((col, i) => header[i] === col);
  if (isPreDescriptionHeader) {
    throw new Error(
      "ESCO CSV has no description column — run `pnpm --filter @matchwire/db fetch-esco-descriptions` " +
        "to append it. The importer requires all six columns.",
    );
  }
  const isUnexpectedHeader =
    header === undefined ||
    header.length !== ESCO_COLUMNS.length ||
    ESCO_COLUMNS.some((col, i) => header[i] !== col);
  if (isUnexpectedHeader) {
    throw new Error(
      `unexpected ESCO CSV header — want ${ESCO_COLUMNS.join(",")}, got ${header?.join(",")}`,
    );
  }
  const splitLabels = (cell: string | undefined): string[] =>
    (cell ?? "")
      .split("\n")
      .map((s) => s.trim())
      .filter((s) => s !== "");
  return rows.slice(1).map((row, index) => {
    if (row.length !== ESCO_COLUMNS.length) {
      throw new Error(
        `ESCO CSV row ${index + 2} has ${row.length} cells, want ${ESCO_COLUMNS.length}`,
      );
    }
    const [uri, iscoGroup, preferredLabel] = row;
    if (uri === undefined || uri === "" || preferredLabel === undefined || preferredLabel === "") {
      throw new Error(`ESCO CSV row ${index + 2} lacks conceptUri or preferredLabel`);
    }
    const description = (row[5] ?? "").trim();
    return {
      uri,
      iscoGroup: iscoGroup === "" || iscoGroup === undefined ? null : iscoGroup,
      preferredLabel,
      altLabels: splitLabels(row[3]),
      hiddenLabels: splitLabels(row[4]),
      description: description === "" ? null : description,
    };
  });
}

/** A non-EN locale with a committed vocabulary file of its own. */
export type VocabularyLocale = Exclude<OccupationLocale, "en">;

/** Committed vocabulary file per {@link VocabularyLocale}, sibling of the ja one. */
export const VOCABULARY_FILE_BY_LOCALE: Record<VocabularyLocale, string> = {
  ja: "occupations-ja.json",
  "zh-Hans": "occupations-zh-hans.json",
  "zh-Hant": "occupations-zh-hant.json",
};

/**
 * The committed, human-reviewable per-locale vocabulary
 * (`packages/db/data/occupations-<locale>.json`): self-built translations +
 * the house synonym layer, keyed by ESCO URI. `note` records hand-mapping
 * provenance.
 */
const vocabularyFileSchema = z.object({
  /** Revision tag composed into the import source that the CLI logs. */
  source: z.string().min(1),
  occupations: z.record(
    z.string().url(),
    z.object({
      preferred: z.string().min(1).optional(),
      synonyms: z.array(z.string().min(1)).default([]),
      note: z.string().optional(),
    }),
  ),
});

export type VocabularyFile = z.infer<typeof vocabularyFileSchema>;

export function parseVocabularyFile(text: string): VocabularyFile {
  return vocabularyFileSchema.parse(JSON.parse(text));
}

/** The vendored ESCO release; bump together with `data/esco/` per its README. */
const ESCO_VERSION = "esco-1.2.1";

/**
 * The revision tag the import CLI logs for these vocabulary files, e.g. `esco-1.2.1+ja-r2+zh-r1`. The zh files ship
 * as one revision — they are generated and imported together, so they must
 * agree on a single `zh-r*` token.
 */
export function vocabularyImportSource(
  ja: VocabularyFile,
  zh?: { hans: VocabularyFile; hant: VocabularyFile },
): string {
  if (zh === undefined) return `${ESCO_VERSION}+${ja.source}`;
  if (zh.hans.source !== zh.hant.source) {
    throw new Error(
      `zh vocabulary files disagree on source: ${zh.hans.source} vs ${zh.hant.source}`,
    );
  }
  return `${ESCO_VERSION}+${ja.source}+${zh.hans.source}`;
}

/** ESCO occupation URIs are the canonical join key; Wikidata P4652 stores only the UUID. */
export const ESCO_OCCUPATION_URI_PREFIX = "http://data.europa.eu/esco/occupation/";

export function escoOccupationUri(escoId: string): string {
  return `${ESCO_OCCUPATION_URI_PREFIX}${escoId}`;
}

/**
 * Canonical zh side per BCP-47-ish Wikidata language tag. Region tags map by
 * their conventional script; the bare `zh` tag (and anything else) carries no
 * script signal, so it is EXCLUDED (`null`) rather than guessed — script
 * detection over neutral strings is exactly the machine-conversion shortcut
 * the i18n glossary forbids.
 */
export function canonicalZhLocale(tag: string): "zh-Hans" | "zh-Hant" | null {
  const lower = tag.toLowerCase();
  if ((ZH_HANS_TAG_PRIORITY as readonly string[]).includes(lower)) return "zh-Hans";
  if ((ZH_HANT_TAG_PRIORITY as readonly string[]).includes(lower)) return "zh-Hant";
  return null;
}

/** Label pick order when one item carries several tags of the same side. */
const ZH_HANS_TAG_PRIORITY = ["zh-hans", "zh-cn", "zh-sg", "zh-my"] as const;
const ZH_HANT_TAG_PRIORITY = ["zh-hant", "zh-tw", "zh-hk", "zh-mo"] as const;

/** One `(language tag, value)` pair from a WDQS GROUP_CONCAT cell. */
export interface WikidataTaggedValue {
  tag: string;
  value: string;
}

export interface ZhSideLabels {
  zhHansLabel?: string;
  zhHansAliases: string[];
  zhHantLabel?: string;
  zhHantAliases: string[];
}

/**
 * Resolve raw zh-tagged labels/aliases into the two canonical sides. Per
 * side: the label is the highest-priority tag's value; the remaining labels
 * and every alias fold into that side's alias list (deduped on the exact
 * string, sorted for stable snapshots — normalization-level dedup happens at
 * merge time). Tags outside the canonical mapping (bare `zh` included) are
 * dropped entirely.
 */
export function resolveZhLabels(
  labels: readonly WikidataTaggedValue[],
  aliases: readonly WikidataTaggedValue[],
): ZhSideLabels {
  const side = (
    target: "zh-Hans" | "zh-Hant",
    priority: readonly string[],
  ): { label: string | undefined; aliases: string[] } => {
    const ranked = labels
      .filter((pair) => canonicalZhLocale(pair.tag) === target)
      .sort((a, b) => {
        const rankA = priority.indexOf(a.tag.toLowerCase());
        const rankB = priority.indexOf(b.tag.toLowerCase());
        return rankA !== rankB ? rankA - rankB : a.value.localeCompare(b.value);
      });
    const label = ranked[0]?.value;
    const rest = [
      ...ranked.slice(1).map((pair) => pair.value),
      ...aliases.filter((pair) => canonicalZhLocale(pair.tag) === target).map((p) => p.value),
    ];
    const deduped = [...new Set(rest)].filter((value) => value !== label).sort();
    return { label, aliases: deduped };
  };
  const hans = side("zh-Hans", ZH_HANS_TAG_PRIORITY);
  const hant = side("zh-Hant", ZH_HANT_TAG_PRIORITY);
  return {
    ...(hans.label === undefined ? {} : { zhHansLabel: hans.label }),
    zhHansAliases: hans.aliases,
    ...(hant.label === undefined ? {} : { zhHantLabel: hant.label }),
    zhHantAliases: hant.aliases,
  };
}

/**
 * The committed Wikidata snapshot (`packages/db/data/wikidata/occupations.json`):
 * every Wikidata item holding an ESCO Occupation ID (P4652), with its ja
 * label/aliases and zh labels/aliases already resolved onto the canonical
 * zh-Hans/zh-Hant sides (bare `zh` excluded). CC0 1.0, so no attribution
 * obligation — provenance lives in the sibling README.
 */
const wikidataOccupationSnapshotSchema = z.object({
  fetchedAt: z.string().min(1),
  endpoint: z.string().url(),
  query: z.string().min(1),
  license: z.literal("CC0-1.0"),
  items: z.array(
    z.object({
      wikidataId: z.string().min(1),
      escoId: z.string().min(1),
      jaLabel: z.string().min(1).optional(),
      jaAliases: z.array(z.string().min(1)).default([]),
      zhHansLabel: z.string().min(1).optional(),
      zhHansAliases: z.array(z.string().min(1)).default([]),
      zhHantLabel: z.string().min(1).optional(),
      zhHantAliases: z.array(z.string().min(1)).default([]),
    }),
  ),
});

export type WikidataOccupationSnapshot = z.infer<typeof wikidataOccupationSnapshotSchema>;
export type WikidataOccupationItem = WikidataOccupationSnapshot["items"][number];

export function parseWikidataSnapshot(text: string): WikidataOccupationSnapshot {
  return wikidataOccupationSnapshotSchema.parse(JSON.parse(text));
}

/**
 * GROUP_CONCAT joins list cells on the unit separator — a char no label
 * contains. The fetch script writes it as the SPARQL escape `\u001F` inside
 * the query string; here it is the runtime character used to split.
 */
export const WDQS_ALIAS_SEPARATOR = "\u001f";

/**
 * zh cells carry `(language tag, value)` pairs; the record separator splits
 * inside one pair, the unit separator between pairs.
 */
export const WDQS_PAIR_SEPARATOR = "\u001e";

const sparqlBindingValue = z.object({ value: z.string() }).optional();

const sparqlResultsSchema = z.object({
  results: z.object({
    bindings: z.array(
      z.object({
        item: z.object({ value: z.string() }),
        escoId: z.object({ value: z.string() }),
        jaLabel: sparqlBindingValue,
        jaAliases: sparqlBindingValue,
        zhLabels: sparqlBindingValue,
        zhAliases: sparqlBindingValue,
      }),
    ),
  }),
});

function splitList(cell: string | undefined): string[] {
  return (cell ?? "")
    .split(WDQS_ALIAS_SEPARATOR)
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

function splitTaggedPairs(cell: string | undefined): WikidataTaggedValue[] {
  return splitList(cell).flatMap((pair) => {
    const separator = pair.indexOf(WDQS_PAIR_SEPARATOR);
    if (separator < 0) return [];
    const tag = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    return tag === "" || value === "" ? [] : [{ tag, value }];
  });
}

/**
 * Convert a WDQS `application/sparql-results+json` payload into snapshot
 * items, sorted by (escoId, wikidataId) so a re-fetch produces a stable diff.
 * The zh canonical mapping ({@link canonicalZhLocale}) is applied HERE — the
 * snapshot only ever carries the two resolved sides.
 */
export function parseWikidataSparqlJson(text: string): WikidataOccupationItem[] {
  const { results } = sparqlResultsSchema.parse(JSON.parse(text));
  const items = results.bindings.map((binding) => {
    const optional = (v: { value: string } | undefined): string | undefined =>
      v === undefined || v.value.trim() === "" ? undefined : v.value.trim();
    const zh = resolveZhLabels(
      splitTaggedPairs(binding.zhLabels?.value),
      splitTaggedPairs(binding.zhAliases?.value),
    );
    return {
      wikidataId: binding.item.value.replace(/^.*\//, ""),
      escoId: binding.escoId.value.trim().toLowerCase(),
      jaLabel: optional(binding.jaLabel),
      jaAliases: splitList(binding.jaAliases?.value),
      ...zh,
    };
  });
  return items.sort((a, b) =>
    a.escoId === b.escoId
      ? a.wikidataId.localeCompare(b.wikidataId)
      : a.escoId.localeCompare(b.escoId),
  );
}

function wikidataItemLabels(
  item: WikidataOccupationItem,
  locale: VocabularyLocale,
): { label: string | undefined; aliases: string[] } {
  switch (locale) {
    case "ja":
      return { label: item.jaLabel, aliases: item.jaAliases };
    case "zh-Hans":
      return { label: item.zhHansLabel, aliases: item.zhHansAliases };
    case "zh-Hant":
      return { label: item.zhHantLabel, aliases: item.zhHantAliases };
  }
}

export interface WikidataPreferredDiff {
  escoId: string;
  en: string;
  preferred: string;
  wikidataLabel: string;
}

export interface WikidataMergeResult {
  vocabulary: VocabularyFile;
  addedSynonyms: number;
  /** Items with a label/alias on this locale that joined an ESCO occupation. */
  matchedItems: number;
  skippedUnknownEsco: number;
  skippedDuplicateEsco: number;
  preferredDiffs: WikidataPreferredDiff[];
}

/**
 * Merge one locale's Wikidata labels/aliases into that locale's vocabulary
 * file as synonyms and bump `source` to `targetSource`. Never touches
 * `preferred` (promotion is a human call, fed by {@link buildDiffReport}); a
 * candidate whose `normalizeOccupationQuery` form already matches the entry's
 * preferred or an existing synonym is dropped (same term in different
 * spelling), while a normalization-distinct form — e.g. a hiragana reading —
 * is kept, since it adds a real search hit. Items whose escoId is not in the
 * ESCO set, or is shared by several items, are skipped and counted (the
 * importer fails loudly on unknown URIs, so they must never reach the
 * vocabulary file). Reads ONLY the requested locale's side of each item —
 * cross-side carry-over is structurally impossible here.
 */
export function mergeWikidataLabels(
  esco: readonly EscoOccupationRow[],
  vocabulary: VocabularyFile,
  snapshot: WikidataOccupationSnapshot,
  targetSource: string,
  locale: VocabularyLocale,
): WikidataMergeResult {
  const escoByUri = new Map(esco.map((row) => [row.uri, row]));
  const escoIdCounts = new Map<string, number>();
  for (const item of snapshot.items) {
    escoIdCounts.set(item.escoId, (escoIdCounts.get(item.escoId) ?? 0) + 1);
  }

  const occupations: VocabularyFile["occupations"] = Object.fromEntries(
    Object.entries(vocabulary.occupations).map(([uri, entry]) => [uri, { ...entry }]),
  );
  const result: Omit<WikidataMergeResult, "vocabulary"> = {
    addedSynonyms: 0,
    matchedItems: 0,
    skippedUnknownEsco: 0,
    skippedDuplicateEsco: 0,
    preferredDiffs: [],
  };

  for (const item of snapshot.items) {
    if ((escoIdCounts.get(item.escoId) ?? 0) > 1) {
      result.skippedDuplicateEsco += 1;
      continue;
    }
    const uri = escoOccupationUri(item.escoId);
    const row = escoByUri.get(uri);
    if (row === undefined) {
      result.skippedUnknownEsco += 1;
      continue;
    }
    const { label, aliases } = wikidataItemLabels(item, locale);
    const candidates = [...(label === undefined ? [] : [label]), ...aliases];
    if (candidates.length === 0) continue;
    result.matchedItems += 1;

    const entry = occupations[uri] ?? { synonyms: [] };
    const seen = new Set(
      [...(entry.preferred === undefined ? [] : [entry.preferred]), ...entry.synonyms].map(
        normalizeOccupationQuery,
      ),
    );
    for (const candidate of candidates) {
      const normalized = normalizeOccupationQuery(candidate);
      if (normalized === "" || seen.has(normalized)) continue;
      entry.synonyms = [...entry.synonyms, candidate];
      seen.add(normalized);
      result.addedSynonyms += 1;
    }
    occupations[uri] = entry;

    if (
      label !== undefined &&
      entry.preferred !== undefined &&
      normalizeOccupationQuery(label) !== normalizeOccupationQuery(entry.preferred)
    ) {
      result.preferredDiffs.push({
        escoId: item.escoId,
        en: row.preferredLabel,
        preferred: entry.preferred,
        wikidataLabel: label,
      });
    }
  }

  const sorted = Object.fromEntries(
    Object.entries(occupations).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  return { vocabulary: { source: targetSource, occupations: sorted }, ...result };
}

/**
 * Render the human-review report for preferred promotion: every occupation
 * whose Wikidata label on this locale disagrees (under normalization) with
 * the current preferred label. The merge never promotes — the table hands the
 * call to a human.
 */
export function buildDiffReport(
  locale: VocabularyLocale,
  diffs: readonly WikidataPreferredDiff[],
  meta: { fetchedAt: string },
): string {
  const escapeCell = (s: string) => s.replace(/\|/g, "\\|");
  const lines = [
    `# Wikidata and preferred occupation labels (${locale})`,
    "",
    `This report compares the Wikidata snapshot fetched at ${meta.fetchedAt}`,
    `with the preferred labels in \`${VOCABULARY_FILE_BY_LOCALE[locale]}\`.`,
    "It lists only labels that still differ after `normalizeOccupationQuery`.",
    "",
    "A reviewer decides whether to replace each preferred label. The script only merges synonyms.",
    "To regenerate this report, run `pnpm --filter @matchwire/db merge-occupations-wikidata`.",
    "",
    `Differences: ${diffs.length}`,
    "",
    "| ESCO ID | English label | Current preferred label | Wikidata label |",
    "| --- | --- | --- | --- |",
    ...diffs.map(
      (d) =>
        `| ${d.escoId} | ${escapeCell(d.en)} | ${escapeCell(d.preferred)} | ${escapeCell(d.wikidataLabel)} |`,
    ),
  ];
  return `${lines.join("\n")}\n`;
}

/**
 * Merge the ESCO EN rows with the per-locale vocabulary files into the write
 * core's input: the row's four display names and its embedding material. A
 * locale's synonyms are not carried — the document form is the English
 * alternate labels (ADR-0237 Decision 2), and the ja file's synonyms serve
 * only the dev-dataset seed's word resolution and the Wikidata merge.
 * Fails loudly on an entry whose URI is not in the ESCO set — every
 * vocabulary file must map to real canonical URIs (hand-mapping is
 * reviewable, typos are not).
 */
export function buildVocabularyEntries(
  esco: readonly EscoOccupationRow[],
  vocabularies: ReadonlyArray<{ locale: VocabularyLocale; vocabulary: VocabularyFile }>,
): OccupationVocabularyEntry[] {
  const byUri = new Map(esco.map((row) => [row.uri, row]));
  for (const { locale, vocabulary } of vocabularies) {
    const unknown = Object.keys(vocabulary.occupations).filter((uri) => !byUri.has(uri));
    if (unknown.length > 0) {
      throw new Error(`${locale} vocabulary references unknown ESCO URIs: ${unknown.join(", ")}`);
    }
  }
  const preferredIn = (locale: VocabularyLocale, uri: string): string | undefined =>
    vocabularies.find((v) => v.locale === locale)?.vocabulary.occupations[uri]?.preferred;
  return esco.map((row) => ({
    escoUri: row.uri,
    names: {
      en: row.preferredLabel,
      ja: preferredIn("ja", row.uri) ?? row.preferredLabel,
      zhHans: preferredIn("zh-Hans", row.uri) ?? row.preferredLabel,
      zhHant: preferredIn("zh-Hant", row.uri) ?? row.preferredLabel,
    },
    // Embedding material: ESCO's description and its English alternate
    // labels (the hidden labels fold into the same list — the API never
    // fills them, and the document has one "also known as" line).
    description: row.description,
    altLabels: [...row.altLabels, ...row.hiddenLabels],
  }));
}

/**
 * The import CLI's one log line: what landed, and the next step when rows
 * still wait for an embedding — the seed fill lives in `@matchwire/rag`
 * (this package cannot import the embedder), so the line names the command.
 */
export function formatImportSummary(
  result: {
    occupations: number;
    embeddingsInvalidated: number;
    pendingEmbeddings: number;
  },
  source: string,
): string {
  const head =
    `imported ${result.occupations} occupations ` +
    `(source ${source}); ${result.embeddingsInvalidated} embeddings invalidated`;
  if (result.pendingEmbeddings === 0) return `${head}; every occupation is embedded`;
  return (
    `${head}; ${result.pendingEmbeddings} occupations await an embedding — next: ` +
    "pnpm --filter @matchwire/rag embed-occupations"
  );
}
