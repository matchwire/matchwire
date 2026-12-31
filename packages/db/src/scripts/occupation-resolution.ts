import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import type { getDb } from "../index";
import { occupations } from "../schema";
import {
  parseVocabularyFile,
  VOCABULARY_FILE_BY_LOCALE,
  type VocabularyFile,
} from "./occupation-data";

type Db = ReturnType<typeof getDb>;

/** One occupation reference as a seed hands it over: the row's number and the display name as selected (a save choke keeps the number alone). */
export interface SeedOccupationRef {
  id: string;
  name: string;
}

const DATA_DIR = resolve(fileURLToPath(new URL(".", import.meta.url)), "../../data");

/** The committed Japanese vocabulary (`packages/db/data/occupations-ja.json`) — the import's own input. */
export function readJaVocabulary(): VocabularyFile {
  return parseVocabularyFile(readFileSync(resolve(DATA_DIR, VOCABULARY_FILE_BY_LOCALE.ja), "utf8"));
}

function firstUriByLabel(vocabulary: VocabularyFile) {
  const uriByLabel = new Map<string, string>();
  for (const [uri, entry] of Object.entries(vocabulary.occupations)) {
    for (const label of [
      ...(entry.preferred === undefined ? [] : [entry.preferred]),
      ...entry.synonyms,
    ]) {
      if (!uriByLabel.has(label)) uriByLabel.set(label, uri);
    }
  }
  return uriByLabel;
}

function labelsByUri(labels: readonly string[], uriByLabel: Map<string, string>) {
  const wanted = new Map<string, string[]>();
  for (const label of labels) {
    const uri = uriByLabel.get(label);
    if (uri === undefined) continue;
    wanted.set(uri, [...(wanted.get(uri) ?? []), label]);
  }
  return wanted;
}

/**
 * Japanese vocabulary label → the `occupations` row it names, resolved once for a whole dataset. The word is
 * looked up in the committed ja vocabulary — the import's own input — under its preferred AND synonym
 * spellings (the table keeps only the preferred one as `name_ja`, so a dataset word such as "SRE" reaches the
 * ESCO row through the synonym list alone), and the ESCO URI it maps to is then read from `occupations.esco_uri`.
 * A word the vocabulary does not carry, or whose ESCO row the import has not loaded, is absent from the map —
 * the caller decides whether the word becomes a row of its own ({@link getOrCreateOccupationByName}).
 */
export async function resolveOccupationsByLabel(
  db: Db,
  labels: readonly string[],
  vocabulary: VocabularyFile = readJaVocabulary(),
): Promise<Map<string, SeedOccupationRef>> {
  const found = new Map<string, SeedOccupationRef>();
  if (labels.length === 0) return found;
  // First spelling wins: an ESCO URI is listed once, and a label that two
  // entries share resolves to the entry that comes first in the file.
  const uriByLabel = firstUriByLabel(vocabulary);
  const wanted = labelsByUri(labels, uriByLabel);
  if (wanted.size === 0) return found;
  const rows = await db.execute<{ esco_uri: string; id: string }>(
    sql`SELECT esco_uri, id
        FROM occupations
        WHERE esco_uri IN (${sql.join(
          [...wanted.keys()].map((uri) => sql`${uri}`),
          sql`, `,
        )})`,
  );
  for (const row of rows.rows) {
    for (const label of wanted.get(row.esco_uri) ?? []) {
      if (!found.has(label)) found.set(label, { id: row.id, name: label });
    }
  }
  return found;
}

/**
 * A word the vocabulary has no label for: the `occupations` row whose four display names fold onto it under
 * `mw_normalize_occupation` (migration 0222 — the same rule the create choke applies), else a new row with
 * `esco_uri NULL`, the four names = the raw word, `normalized_at = now()` (seed data is development data, so
 * it counts as tidied and enters suggestions), and no embedding. Idempotent: a re-run finds the row it made.
 * Seeds are outside the choke-write sweep (`choke-write-coverage.ts`, `packages/db/src/scripts/`), which is
 * why this insert may live here rather than behind a product choke.
 */
export async function getOrCreateOccupationByName(
  db: Db,
  name: string,
): Promise<SeedOccupationRef & { created: boolean }> {
  const word = name.trim();
  const key = sql`mw_normalize_occupation(${word})`;
  const existing = await db.execute<{ id: string }>(
    sql`SELECT id
        FROM occupations
        WHERE mw_normalize_occupation(name_ja) = ${key}
           OR mw_normalize_occupation(name_en) = ${key}
           OR mw_normalize_occupation(name_zh_hans) = ${key}
           OR mw_normalize_occupation(name_zh_hant) = ${key}
        ORDER BY created_at, id
        LIMIT 1`,
  );
  const hit = existing.rows[0];
  if (hit !== undefined) return { id: hit.id, name: word, created: false };
  const [inserted] = await db
    .insert(occupations)
    .values({
      escoUri: null,
      nameEn: word,
      nameJa: word,
      nameZhHans: word,
      nameZhHant: word,
      normalizedAt: new Date(),
    })
    .returning({ id: occupations.id });
  if (inserted === undefined) throw new Error(`occupations insert returned no row for ${word}`);
  return { id: inserted.id, name: word, created: true };
}
