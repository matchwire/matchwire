import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  buildDiffReport,
  mergeWikidataLabels,
  parseEscoCsv,
  parseVocabularyFile,
  parseWikidataSnapshot,
  VOCABULARY_FILE_BY_LOCALE,
  type VocabularyLocale,
} from "./occupation-data";

/**
 * Offline batch: merge the committed Wikidata snapshot's labels/aliases into
 * each locale's `packages/db/data/occupations-<locale>.json` as synonyms,
 * bump its `source` to the locale's target revision, and write the
 * preferred-promotion review table `data/wikidata/<locale>-diff-report.md`.
 * Run AFTER `generate-occupations --all` per locale so the reports compare
 * against the final preferred sets. Never promotes a Wikidata label to
 * `preferred` — that stays a human call on the reports. Each locale merges
 * only its OWN side of the snapshot; nothing ever crosses zh sides.
 */

const DATA_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../data");

const MERGE_TARGETS: ReadonlyArray<{
  locale: VocabularyLocale;
  targetSource: string;
  report: string;
}> = [
  { locale: "ja", targetSource: "ja-r2", report: "wikidata/ja-diff-report.md" },
  { locale: "zh-Hans", targetSource: "zh-r1", report: "wikidata/zh-hans-diff-report.md" },
  { locale: "zh-Hant", targetSource: "zh-r1", report: "wikidata/zh-hant-diff-report.md" },
];

const USAGE =
  "usage: pnpm --filter @matchwire/db merge-occupations-wikidata\n" +
  "Merges data/wikidata/occupations.json labels into the per-locale\n" +
  "data/occupations-<locale>.json files as synonyms (ja -> ja-r2, zh -> zh-r1)\n" +
  "and writes the data/wikidata/<locale>-diff-report.md review tables.";

function main(): void {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  try {
    parseArgs({ args, options: {} });
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const esco = parseEscoCsv(readFileSync(resolve(DATA_DIR, "esco/occupations_en.csv"), "utf8"));
  const snapshot = parseWikidataSnapshot(
    readFileSync(resolve(DATA_DIR, "wikidata/occupations.json"), "utf8"),
  );

  for (const { locale, targetSource, report } of MERGE_TARGETS) {
    const vocabularyPath = resolve(DATA_DIR, VOCABULARY_FILE_BY_LOCALE[locale]);
    const vocabulary = parseVocabularyFile(readFileSync(vocabularyPath, "utf8"));
    const result = mergeWikidataLabels(esco, vocabulary, snapshot, targetSource, locale);
    writeFileSync(vocabularyPath, `${JSON.stringify(result.vocabulary, null, 2)}\n`);
    const reportPath = resolve(DATA_DIR, report);
    writeFileSync(
      reportPath,
      buildDiffReport(locale, result.preferredDiffs, { fetchedAt: snapshot.fetchedAt }),
    );
    console.log(
      `${locale}: merged ${result.addedSynonyms} synonyms from ${result.matchedItems} Wikidata ` +
        `items (source -> ${targetSource}); skipped ${result.skippedUnknownEsco} unknown + ` +
        `${result.skippedDuplicateEsco} duplicate escoId items; ` +
        `${result.preferredDiffs.length} preferred diffs -> ${reportPath} — review the diff.`,
    );
  }
}

main();
