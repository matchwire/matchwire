import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { modelFor } from "@matchwire/agent";
import { generateObject } from "ai";
import { z } from "zod";
import {
  type EscoOccupationRow,
  parseEscoCsv,
  parseVocabularyFile,
  VOCABULARY_FILE_BY_LOCALE,
  type VocabularyFile,
  type VocabularyLocale,
} from "./occupation-data";

/**
 * Offline batch: translate ESCO English preferred labels into one target
 * locale with `modelFor("fast")` and merge the result into the COMMITTED,
 * human-reviewable `packages/db/data/occupations-<locale>.json`. The runtime
 * never calls an LLM — this script is a maintainer workflow whose output is
 * reviewed in the PR diff, exactly like a code generator. Existing entries
 * are never overwritten (hand-curated labels win); re-running only fills
 * gaps. Each locale is an INDEPENDENT translation of the English source —
 * zh-Hant is never derived from zh-Hans by script conversion.
 */

const DATA_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../data");

/**
 * The initial scope covers ICT and engineering ISCO groups plus the major
 * non-engineering occupations represented in the acceptance fixture (sales,
 * HR, accounting, marketing, support, management). Prefix-matched against
 * `iscoGroup`.
 */
const DEFAULT_ISCO_PREFIXES = [
  // --- engineering/ICT ---
  "133", // ICT service managers
  "251", // software and applications developers and analysts
  "252", // database and network professionals
  "2166", // graphic and multimedia designers (UI/UX)
  "35", // information and communications technicians
  // --- major non-engineering ---
  "1211", // finance managers
  "1212", // human resource managers
  "1221", // sales and marketing managers
  "1222", // advertising and public relations managers
  "2411", // accountants
  "2421", // management and organization analysts
  "2423", // personnel and careers professionals
  "2431", // advertising and marketing professionals
  "2432", // public relations professionals
  "2433", // technical and medical sales professionals
  "2434", // ICT sales professionals
  "3313", // accounting associate professionals
  "3322", // commercial sales representatives
  "4222", // contact centre information clerks
  "4311", // accounting and bookkeeping clerks
  "4416", // personnel clerks
  "5223", // shop sales assistants
];

const USAGE =
  "usage: pnpm --filter @matchwire/db generate-occupations -- " +
  "[--locale <ja|zh-Hans|zh-Hant>] [--all | --isco <comma-separated ISCO prefixes>] " +
  "[--batch <n>] [--dry-run]\n" +
  "Requires ANTHROPIC_API_KEY. Merges translations for uncovered occupations\n" +
  "into data/occupations-<locale>.json (existing entries win; default locale ja).\n" +
  "--all drops the ISCO prefix filter and targets every ESCO occupation.";

const translationSchema = z.object({
  translations: z.array(
    z.object({
      en: z.string().describe("the English occupation label, copied verbatim from the input"),
      label: z.string().describe("the natural job-title translation in the target locale"),
    }),
  ),
});

const SHARED_RULES = [
  "- One label only — no alternatives, no parentheses unless the target-language",
  "  term itself conventionally carries one.",
  "- Return every input label exactly once, with `en` copied verbatim.",
];

/**
 * Locale-specific system prompts. Each states its own market's conventions —
 * the two zh prompts are deliberately independent framings, not one prompt
 * with a script switch, so both sides are translated on their own terms.
 */
const SYSTEM_PROMPTS: Record<VocabularyLocale, string> = {
  ja: [
    "You translate English occupation names (from the ESCO classification) into",
    "natural Japanese job titles as they would appear on a Japanese job board.",
    "Rules:",
    "- Use the term actually used in Japanese workplaces (e.g. 'software",
    "  developer' → ソフトウェアエンジニア, not ソフトウェア開発者を直訳).",
    "- Established loanwords stay katakana; established kanji titles stay kanji",
    "  (accountant → 経理, not アカウンタント).",
    ...SHARED_RULES,
  ].join("\n"),
  "zh-Hans": [
    "You translate English occupation names (from the ESCO classification) into",
    "natural Simplified Chinese job titles as they would appear on a mainland",
    "China job board (招聘平台).",
    "Rules:",
    "- Use the term actually used in mainland Chinese workplaces",
    "  (e.g. 'software developer' → 软件工程师).",
    "- Simplified characters and mainland terminology only (职位/招聘 register) —",
    "  never Traditional characters or Taiwan-specific vocabulary.",
    ...SHARED_RULES,
  ].join("\n"),
  "zh-Hant": [
    "You translate English occupation names (from the ESCO classification) into",
    "natural Traditional Chinese job titles as they would appear on a Taiwan",
    "job board (求職平台such as 104人力銀行).",
    "Rules:",
    "- Use the term actually used in Taiwanese workplaces",
    "  (e.g. 'software developer' → 軟體工程師, never 软件工程师).",
    "- Traditional characters and Taiwan terminology only (職缺/招募 register) —",
    "  never Simplified characters or mainland-specific vocabulary. Translate",
    "  from the English source, not by converting a Simplified Chinese",
    "  translation.",
    ...SHARED_RULES,
  ].join("\n"),
};

/** The `source` a freshly created vocabulary file starts from. */
const INITIAL_SOURCE: Record<VocabularyLocale, string> = {
  ja: "ja-r1",
  "zh-Hans": "zh-r1",
  "zh-Hant": "zh-r1",
};

function isVocabularyLocale(value: string): value is VocabularyLocale {
  return value in VOCABULARY_FILE_BY_LOCALE;
}

async function translateBatch(
  locale: VocabularyLocale,
  labels: string[],
): Promise<Map<string, string>> {
  const { object } = await generateObject({
    model: modelFor("fast"),
    schema: translationSchema,
    abortSignal: AbortSignal.timeout(120_000),
    system: SYSTEM_PROMPTS[locale],
    prompt: `Translate these occupation labels:\n${labels.map((l) => `- ${l}`).join("\n")}`,
  });
  return new Map(object.translations.map((t) => [t.en, t.label]));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const { values } = parseArgs({
    args,
    options: {
      locale: { type: "string" },
      all: { type: "boolean" },
      isco: { type: "string" },
      batch: { type: "string" },
      "dry-run": { type: "boolean" },
    },
  });
  const locale = values.locale ?? "ja";
  if (!isVocabularyLocale(locale)) {
    console.error(`unknown locale: ${locale}`);
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  if (process.env.ANTHROPIC_API_KEY === undefined && values["dry-run"] !== true) {
    console.error("ANTHROPIC_API_KEY is not set — this offline batch needs it.");
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }

  const prefixes = values.isco?.split(",").map((s) => s.trim()) ?? DEFAULT_ISCO_PREFIXES;
  const batchSize = values.batch === undefined ? 30 : Number.parseInt(values.batch, 10);

  const esco = parseEscoCsv(readFileSync(resolve(DATA_DIR, "esco/occupations_en.csv"), "utf8"));
  const vocabularyPath = resolve(DATA_DIR, VOCABULARY_FILE_BY_LOCALE[locale]);
  const vocabulary: VocabularyFile = existsSync(vocabularyPath)
    ? parseVocabularyFile(readFileSync(vocabularyPath, "utf8"))
    : { source: INITIAL_SOURCE[locale], occupations: {} };

  const inScope = (row: EscoOccupationRow): boolean =>
    values.all === true ||
    (row.iscoGroup !== null && prefixes.some((p) => row.iscoGroup?.startsWith(p)));
  const targets = esco.filter(
    (row: EscoOccupationRow) =>
      inScope(row) && vocabulary.occupations[row.uri]?.preferred === undefined,
  );
  console.log(`selected ${targets.length} occupations lacking a ${locale} preferred label`);
  if (values["dry-run"] === true) {
    for (const row of targets) console.log(`  ${row.iscoGroup} ${row.preferredLabel}`);
    return;
  }

  const write = (): number => {
    const sorted = Object.fromEntries(
      Object.entries(vocabulary.occupations).sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    writeFileSync(
      vocabularyPath,
      `${JSON.stringify({ ...vocabulary, occupations: sorted }, null, 2)}\n`,
    );
    return Object.keys(sorted).length;
  };

  for (let i = 0; i < targets.length; i += batchSize) {
    const batch = targets.slice(i, i + batchSize);
    let translated: Map<string, string>;
    try {
      translated = await translateBatch(
        locale,
        batch.map((row) => row.preferredLabel),
      );
    } catch (error) {
      // A failed or timed-out batch is skipped, never fatal — a re-run only
      // targets the rows still lacking `preferred`, so gaps close over runs.
      console.error(
        `batch at ${i} failed — skipping ${batch.length} rows: ` +
          `${error instanceof Error ? error.message : error}`,
      );
      continue;
    }
    for (const row of batch) {
      const label = translated.get(row.preferredLabel);
      if (label === undefined) {
        console.error(`no translation returned for: ${row.preferredLabel} — skipping`);
        continue;
      }
      const existing = vocabulary.occupations[row.uri];
      vocabulary.occupations[row.uri] = {
        synonyms: [],
        ...existing,
        preferred: label,
      };
    }
    // Persist after every batch: an interrupted run keeps what it paid for,
    // and the gap-fill filter makes the re-run resume where it stopped.
    write();
    console.log(`translated ${Math.min(i + batchSize, targets.length)}/${targets.length}`);
  }

  const total = write();
  const remaining = targets.filter(
    (row) => vocabulary.occupations[row.uri]?.preferred === undefined,
  );
  console.log(`wrote ${total} ${locale} entries to ${vocabularyPath} — review the diff.`);
  if (remaining.length > 0) {
    console.error(
      `${remaining.length} target occupations still lack a ${locale} preferred — re-run to fill.`,
    );
  }
}

await main();
