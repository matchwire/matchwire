import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { closeDb, getDb, upsertOccupationVocabulary } from "../index";
import {
  buildVocabularyEntries,
  formatImportSummary,
  parseEscoCsv,
  parseVocabularyFile,
  VOCABULARY_FILE_BY_LOCALE,
  vocabularyImportSource,
} from "./occupation-data";

/**
 * Import the occupation vocabulary from the committed ESCO v1.2.1
 * occupations EN CSV (six columns, descriptions included) + the committed
 * self-built ja/zh-Hans/zh-Hant vocabularies, through the write core
 * `upsertOccupationVocabulary`: every ESCO row lands in the one-table shape,
 * already tidied, with its embedding material on the row and its embedding
 * empty. Idempotent — a re-run converges (the number never changes, labels
 * dedup on the normalized UNIQUE key, an embedding survives unless the
 * material changed) and logs the dataset revision it imported (the only
 * provenance kept). This CLI never calls an embedding API: the seed fill is
 * the next step it prints (`pnpm --filter @matchwire/rag embed-occupations`).
 *
 * Run it on an operator/owner `DATABASE_URL`, never an application DSN.
 */

const DATA_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../data");

const USAGE =
  "usage: pnpm --filter @matchwire/db import-occupations -- " +
  "[--csv <path to occupations_en.csv>] [--ja <path>] [--zh-hans <path>] [--zh-hant <path>]\n" +
  "Run on an operator/owner DATABASE_URL (the default).";

async function main(): Promise<void> {
  // pnpm forwards the `--` separator verbatim; drop it.
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  let values: { csv?: string; ja?: string; "zh-hans"?: string; "zh-hant"?: string };
  try {
    ({ values } = parseArgs({
      args,
      options: {
        csv: { type: "string" },
        ja: { type: "string" },
        "zh-hans": { type: "string" },
        "zh-hant": { type: "string" },
      },
    }));
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const csvPath = values.csv ?? resolve(DATA_DIR, "esco/occupations_en.csv");
  const jaPath = values.ja ?? resolve(DATA_DIR, VOCABULARY_FILE_BY_LOCALE.ja);
  const zhHansPath = values["zh-hans"] ?? resolve(DATA_DIR, VOCABULARY_FILE_BY_LOCALE["zh-Hans"]);
  const zhHantPath = values["zh-hant"] ?? resolve(DATA_DIR, VOCABULARY_FILE_BY_LOCALE["zh-Hant"]);

  const esco = parseEscoCsv(readFileSync(csvPath, "utf8"));
  const ja = parseVocabularyFile(readFileSync(jaPath, "utf8"));
  const zhHans = parseVocabularyFile(readFileSync(zhHansPath, "utf8"));
  const zhHant = parseVocabularyFile(readFileSync(zhHantPath, "utf8"));
  const entries = buildVocabularyEntries(esco, [
    { locale: "ja", vocabulary: ja },
    { locale: "zh-Hans", vocabulary: zhHans },
    { locale: "zh-Hant", vocabulary: zhHant },
  ]);

  const source = vocabularyImportSource(ja, { hans: zhHans, hant: zhHant });
  try {
    const result = await upsertOccupationVocabulary(getDb(), { entries });
    console.log(formatImportSummary(result, source));
  } finally {
    await closeDb();
  }
}

await main();
