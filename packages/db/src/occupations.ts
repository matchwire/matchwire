import {
  normalizeOccupationQuery,
  type OccupationDisplayNames,
  type OccupationRef,
  type OccupationRefNamed,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";
import { and, asc, eq, inArray, isNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { staleOccupationEmbeddings } from "./embedding-record";
import { UUID_PATTERN } from "./ids";
import { isLockContention } from "./pg-errors";
import { type EmbedTextsOptions, QUERY_EMBEDDING_TIMEOUT_MS } from "./query-embedding-limit";
import {
  EMBEDDING_DIMENSIONS,
  jobs,
  type OccupationLocale,
  occupationMerges,
  occupations,
  persons,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The occupation chokes (ADR-0102). One
 * table, one row per occupation: a number, four display names, one embedding
 * with its embedder recorded, and the tidied mark. ESCO is the default
 * dictionary seeded in that shape, and there is no alias table beside it
 * (ADR-0237 Decision 2): ESCO's English alternate labels are embedding
 * material, and the vocabulary files' synonyms never become rows (the ja
 * file's serve only the dev-dataset seed's word resolution and the Wikidata
 * merge).
 *
 * - {@link searchOccupationsSemantic} is the one search over the vocabulary
 *  : one embedding per keystroke through a seam, the partial HNSW
 *   neighbourhood, the exact display name pinned first, the viewer's
 *   language — and `exact_only` when no vector comes. There is no
 *   text-match read beside it (ADR-0237 Decision 2): a typed word that no
 *   meaning reaches becomes a row of its own instead.
 * - {@link upsertOccupationVocabulary} is the import's write core, the
 *   `import-occupations` CLI its only caller: ESCO rows land already tidied,
 *   keyed on `esco_uri`. A change in a
 *   row's embedding material clears its embedding in the same statement.
 * - {@link reembedOccupations} fills or rebuilds embeddings from the row's
 *   own material (the seed CLI `embed-occupations` in `@matchwire/rag`, the
 *   nightly tidy); the embedder is a seam argument — this module imports no
 *   LLM or embedding SDK.
 * - {@link markOccupationNormalized} sets the tidied mark once per row and
 *   is the only writer of a tidied row's names; {@link suggestibleOccupations}
 *   is the one spelling of the "may be suggested to others" rule, shared
 *   with the partial HNSW index's predicate; {@link awaitingOccupationNormalization}
 *   and {@link listOccupationsAwaitingNormalization} are the nightly tidy's
 *   read — the rows without the mark, oldest first.
 * - {@link createOccupationFromText} is the row a typed word becomes
 *  : the number comes back at once, untidied, and joins other
 *   people's suggestions only after the nightly tidy. The web resource
 *   route's action and the MCP write tools' `{ name }`-only elements
 *   (through {@link resolveOrCreateOccupationRefs}) reach it.
 * - {@link requireOccupationRows} is the existence check every save choke
 *   that stores occupation references runs inside its own transaction
 *   (the candidate profile's two writers, the posting's two): a number that
 *   names no row refuses the whole save ({@link OccupationUnknownError},
 *   the numbers listed), so a stored reference always points at a row and
 *   the display rule's last fallback (the number as its own name) is
 *   reached only by a row deleted after the save. The read holds
 *   `FOR KEY SHARE`, so the sweep below waits for the save to commit.
 * - {@link sweepUnreferencedOccupations} is the nightly delete (ADR-0237 Decision 5): a row a
 *   typed word became that no person's
 *   desired occupations and no posting's occupations reference, once its
 *   {@link OCCUPATION_SWEEP_GRACE_HOURS} have passed, leaves the table.
 *   ESCO rows never do. Candidates are locked `FOR UPDATE` and recounted in
 *   a second statement, so a save that read a row first is never orphaned.
 * - {@link repointOccupationReferences} is the near-duplicate merge's
 *   physics (ADR-0237 Decision 5): every person's and every
 *   posting's reference to one user-added row is rewritten to another row
 *   in one SQL statement per document table (order kept, a duplicate
 *   folded), and the emptied row leaves in the same transaction. Which pair
 *   to merge is the judgement's — {@link findOccupationMergeCandidates}
 *   below reads the pairs and `runOccupationMerge` in `@matchwire/jobs`
 *   walks them — never the repoint's. The rewrite bypasses the
 *   save chokes on purpose — the same occupation under a new number is no
 *   edit — and yields to a foreground save under
 *   {@link OCCUPATION_REPOINT_LOCK_TIMEOUT_MS}.
 * - {@link findOccupationMergeCandidates} and {@link mergeOccupationPair}
 *   are the merge's judgement and its per-pair transaction (ADR-0237 Decision 5): among the
 *   tidied user-added rows the running
 *   embedder embedded, every row whose nearest OLDER row lies at cosine
 *   {@link OCCUPATION_MERGE_THRESHOLD} or above folds into it — the repoint
 *   above as a savepoint, one `occupation_merges` ledger row (the counts,
 *   the similarity, the embedder and the four names the row had) in the
 *   same transaction, nothing on the survivor written. The nightly walk
 *   over the pairs (one fold per row per night) is `runOccupationMerge` in
 *   `@matchwire/jobs`.
 */

/**
 * Global collector tables hold operational state shared across organizations. The
 * application needs read and write access without a tenant filter. Keep this
 * classification separate from organization-isolated data (ADR-0102).
 */
export const GLOBAL_COLLECTOR_TABLES: readonly string[] = [
  // The one table of occupations: ESCO's default dictionary and the
  // rows people add share one shape, no organization or person column by
  // structure. Owned by the chokes in this module.
  "occupations",
  // The near-duplicate merge's ledger: which user-added row folded
  // into which, the counts and the folded row's names — no organization or
  // person column by structure. Written by `mergeOccupationPair` alone.
  "occupation_merges",
  // Provider bounce/complaint suppression ledger (ADR-0124): a service-global
  // ledger that is neither org-attributed nor person-owned — it stores ONLY
  // the SHA-256 of the normalized address (no person FK, no organization FK)
  // and deliberately survives person erasure (`pseudonymous_survivor`) to keep
  // protecting sender reputation. Owned by the `email-suppression.ts` choke.
  "email_suppressions",
  // Harvested skill-term, company-name, and certificate-name aggregates
  // (ADR-0155): cross-organization censuses of stated terms, no
  // person/organization columns by structure. Owned by the
  // `term-aggregates.ts` chokes.
  "skill_terms",
  "company_terms",
  "cert_terms",
  // The public-job skill vocabulary (ADR-0242): a cross-organization census
  // of the words published postings list, no person/organization columns by
  // structure. Owned by the `term-aggregates.ts` chokes.
  "job_skill_terms",
  // The daily LLM spend ledger (ADR-0199): service-global operating-cost
  // counters per (day, lane) — organization-independent by design (the
  // ledger observes the whole service and is never a per-org quota;
  // ADR-0133's billing boundary stays untouched) and person-free by
  // structure. Owned by the `llm-spend-ledger.ts` choke.
  "llm_spend_ledger",
];

/**
 * The display-name read fetches its numbers in slices of this many — a bounded
 * IN per statement, never a silent cut: a decisions page carries 20 cards × 3
 * jobs plus the person's 20 desires, and every number handed in is resolved.
 */
export const OCCUPATION_NAMES_CHUNK = 100;

/**
 * The four display names of one occupation, keyed by locale — `@matchwire/schema`'s
 * `OccupationDisplayNames`, the one definition (the condition-reject twins take a
 * `ReadonlyMap` of it, `OccupationNamesById`, which the `"all"` form of
 * {@link getOccupationNames} produces).
 */
export type OccupationNames = OccupationDisplayNames;

export interface GetOccupationNamesInput {
  ids: readonly string[];
  /** One UI locale for that locale's column, or `"all"` for the four columns (the reject twins' input). */
  locale: OccupationLocale | "all";
}

const namesSelection = {
  id: occupations.id,
  nameEn: occupations.nameEn,
  nameJa: occupations.nameJa,
  nameZhHans: occupations.nameZhHans,
  nameZhHant: occupations.nameZhHant,
} as const;

type OccupationNameRow = {
  id: string;
  nameEn: string;
  nameJa: string;
  nameZhHans: string;
  nameZhHant: string;
};

/** The four columns of every known number among `ids`, read in bounded slices. */
async function readOccupationNameRows(
  db: AnyDb,
  ids: readonly string[],
): Promise<OccupationNameRow[]> {
  const unique = [...new Set(ids)].filter((id) => UUID_PATTERN.test(id));
  const rows: OccupationNameRow[] = [];
  for (let i = 0; i < unique.length; i += OCCUPATION_NAMES_CHUNK) {
    const slice = unique.slice(i, i + OCCUPATION_NAMES_CHUNK);
    rows.push(
      ...(await db.select(namesSelection).from(occupations).where(inArray(occupations.id, slice))),
    );
  }
  return rows;
}

/**
 * The display names of a set of occupations, keyed by number — the ONE read
 * every face that shows an occupation name goes through (ADR-0237: a stored
 * reference is a number; its display name is the viewer's-language column).
 * Two forms of one function: a UI locale answers that locale's column alone
 * ({@link occupationNameFor} — the four columns are NOT NULL, so no fallback
 * rule lives here); `"all"` answers the four columns for a reader that keeps
 * every language (the condition-reject twins). Unknown numbers and strings
 * that are not a uuid are simply absent from the map — the caller decides its
 * degraded display ({@link displayOccupationRefs} is the display rule). Reads
 * every number handed in, {@link OCCUPATION_NAMES_CHUNK} per statement, and
 * applies no suggestibility filter: a number a document already holds is
 * shown whether or not the row is tidied. GLOBAL COLLECTOR read —
 * organization-independent, read-only, bounded IN-fetch (ADR-0100's shape).
 */
export async function getOccupationNames(
  db: AnyDb,
  input: { ids: readonly string[]; locale: OccupationLocale },
): Promise<Map<string, string>>;
export async function getOccupationNames(
  db: AnyDb,
  input: { ids: readonly string[]; locale: "all" },
): Promise<Map<string, OccupationNames>>;
export async function getOccupationNames(
  db: AnyDb,
  { ids, locale }: GetOccupationNamesInput,
): Promise<Map<string, string> | Map<string, OccupationNames>> {
  const rows = await readOccupationNameRows(db, ids);
  if (locale === "all") {
    const names = new Map<string, OccupationNames>(
      rows.map((row) => [
        row.id,
        {
          en: row.nameEn,
          ja: row.nameJa,
          zhHans: row.nameZhHans,
          zhHant: row.nameZhHant,
        },
      ]),
    );
    return names;
  }
  const names = new Map<string, string>(
    rows.map((row) => [row.id, occupationNameFor(row, locale)]),
  );
  return names;
}

export interface DisplayOccupationRefsInput {
  refs: readonly OccupationRef[];
  locale: OccupationLocale;
}

/**
 * The display rule for stored occupation references, in one place: the
 * viewer's-language column of the row the number names; when the vocabulary
 * does not know the number, the name the document stored; when it stored
 * none, the number itself. Order is the input's, and the database is read
 * once whatever the count. Every web loader that puts occupation names on a
 * page calls this and nothing else, so a tidied row (the 05:00 JST pass) and
 * a viewer in another language both read the table, never the typed word.
 */
export async function displayOccupationRefs(
  db: AnyDb,
  { refs, locale }: DisplayOccupationRefsInput,
): Promise<OccupationRefNamed[]> {
  const names =
    refs.length === 0
      ? new Map<string, string>()
      : await getOccupationNames(db, { ids: refs.map((ref) => ref.id), locale });
  return nameOccupationRefs(refs, names);
}

/**
 * The display rule of {@link displayOccupationRefs} with the names already
 * read — the column for the number, else the stored name, else the number —
 * so a reader that resolves a whole page's numbers in one
 * {@link getOccupationNames} call (the MCP list tools) applies the same rule
 * per list. Pure; order is the input's.
 */
export function nameOccupationRefs(
  refs: readonly OccupationRef[],
  names: ReadonlyMap<string, string>,
): OccupationRefNamed[] {
  return refs.map((ref) => ({ id: ref.id, name: names.get(ref.id) ?? ref.name ?? ref.id }));
}

/**
 * A document whose `occupations` are filled: every reference carries its
 * display name. Distributive, so a union document (a full profile or its
 * anonymous projection) keeps each arm's own keys.
 */
export type WithOccupationNames<T extends { occupations?: readonly OccupationRef[] }> =
  T extends unknown ? Omit<T, "occupations"> & { occupations?: OccupationRefNamed[] } : never;

/** A profile slice whose `desiredOccupations` are filled — the candidate-side twin, distributive too. */
export type WithDesiredOccupationNames<
  T extends { desiredOccupations?: readonly OccupationRef[] },
> = T extends unknown
  ? Omit<T, "desiredOccupations"> & { desiredOccupations?: OccupationRefNamed[] }
  : never;

export interface WithOccupationNamesInput<T> {
  locale: OccupationLocale;
  doc: T;
}

/**
 * Fill a posting's or a job-facts fragment's `occupations` with the
 * locale's display names — the document-shaped door onto
 * {@link displayOccupationRefs}: one explicit key, no walk for likely keys.
 * Every face that hands a document with occupation names to a reader (a web
 * loader, an agent tool's answer) fills it here or through its twin below.
 * `null` passes through (the job row is gone); an absent key stays absent.
 */
export async function withOccupationNames<T extends { occupations?: readonly OccupationRef[] }>(
  db: AnyDb,
  input: WithOccupationNamesInput<T>,
): Promise<WithOccupationNames<T>>;
export async function withOccupationNames<T extends { occupations?: readonly OccupationRef[] }>(
  db: AnyDb,
  input: WithOccupationNamesInput<T | null>,
): Promise<WithOccupationNames<T> | null>;
export async function withOccupationNames<T extends { occupations?: readonly OccupationRef[] }>(
  db: AnyDb,
  { locale, doc }: WithOccupationNamesInput<T | null>,
): Promise<WithOccupationNames<T> | null> {
  if (doc === null) return null;
  const { occupations, ...rest } = doc;
  return {
    ...rest,
    ...(occupations !== undefined && {
      occupations: await displayOccupationRefs(db, { refs: occupations, locale }),
    }),
  } as WithOccupationNames<T>;
}

/** Fill a profile slice's `desiredOccupations` — the candidate-side twin of {@link withOccupationNames}. */
export async function withDesiredOccupationNames<
  T extends { desiredOccupations?: readonly OccupationRef[] },
>(db: AnyDb, { locale, doc }: WithOccupationNamesInput<T>): Promise<WithDesiredOccupationNames<T>> {
  const { desiredOccupations, ...rest } = doc;
  return {
    ...rest,
    ...(desiredOccupations !== undefined && {
      desiredOccupations: await displayOccupationRefs(db, { refs: desiredOccupations, locale }),
    }),
  } as WithDesiredOccupationNames<T>;
}

/** One occupation's vocabulary entry for the import. */
export interface OccupationVocabularyEntry {
  /** ESCO occupation URI — the import's upsert key. */
  escoUri: string;
  /** The four display names (each locale's preferred label, English where a locale has none). */
  names: OccupationNames;
  /** Embedding material: ESCO's English description. Omitted → `null`. */
  description?: string | null;
  /** Embedding material: ESCO's English alternate labels. Omitted → `[]`. */
  altLabels?: readonly string[];
}

export interface UpsertOccupationVocabularyInput {
  entries: readonly OccupationVocabularyEntry[];
}

export interface UpsertOccupationVocabularyResult {
  occupations: number;
  /** Rows whose embedding was cleared because their material changed in this run. */
  embeddingsInvalidated: number;
  /** Rows of the whole table still waiting for an embedding after this run (the seed step's work). */
  pendingEmbeddings: number;
}

const INSERT_CHUNK = 500;

function collectChunkValues(entries: readonly OccupationVocabularyEntry[], i: number) {
  const values = entries.slice(i, i + INSERT_CHUNK).map((entry) => ({
    escoUri: entry.escoUri,
    nameEn: entry.names.en,
    nameJa: entry.names.ja,
    nameZhHans: entry.names.zhHans,
    nameZhHant: entry.names.zhHant,
    description: entry.description ?? null,
    altLabels: [...(entry.altLabels ?? [])],
    normalizedAt: sql`now()`,
  }));
  // An embedding is "the embedding of the current material" (the ADR's
  // one meaning of NULL): a row whose names, description or alternate
  // labels change here loses its embedding and its embedder record in the
  // same transaction, and the seed step re-embeds it. Counted first, on
  // the rows that already exist and are embedded; the upsert below then
  // converges the material without touching the embedding columns.
  const materials = sql.join(
    values.map(
      (v) =>
        // `sql.param` sends the array as ONE bind (the column's own
        // encoding); a bare array in a template renders as a `(a, b)` list.
        sql`(${v.escoUri}, ${v.nameEn}, ${v.nameJa}, ${v.nameZhHans}, ${v.nameZhHant}, ${v.description}::text, ${sql.param(v.altLabels, occupations.altLabels)}::text[])`,
    ),
    sql`, `,
  );
  return { values, materials };
}

/**
 * The import's write core, wrapped by the `import-occupations` CLI. Idempotent: occupations upsert on
 * `esco_uri` (the number `id` never changes on a re-run; the four display names and the
 * embedding material converge; `normalized_at` is set on the first import and kept afterwards — ESCO rows
 * are seeded already tidied). Re-runs converge and leave no ledger behind (the import's provenance is the
 * CLI's own log line).
 */
export async function upsertOccupationVocabulary(
  db: AnyDb,
  { entries }: UpsertOccupationVocabularyInput,
): Promise<UpsertOccupationVocabularyResult> {
  return await db.transaction(async (tx) => {
    let occupationCount = 0;
    let embeddingsInvalidated = 0;
    for (let i = 0; i < entries.length; i += INSERT_CHUNK) {
      const { values, materials } = collectChunkValues(entries, i);
      const invalidated = await tx.execute(sql`
        UPDATE ${occupations} AS o
           SET embedding = NULL, embedding_model = NULL, embedding_dims = NULL
          FROM (VALUES ${materials}) AS v(esco_uri, name_en, name_ja, name_zh_hans, name_zh_hant, description, alt_labels)
         WHERE o.esco_uri = v.esco_uri
           AND o.embedding IS NOT NULL
           AND (o.name_en, o.name_ja, o.name_zh_hans, o.name_zh_hant, o.description, o.alt_labels)
               IS DISTINCT FROM (v.name_en, v.name_ja, v.name_zh_hans, v.name_zh_hant, v.description, v.alt_labels)
        RETURNING o.id`);
      embeddingsInvalidated += invalidated.rows.length;
      const rows = await tx
        .insert(occupations)
        .values(values)
        .onConflictDoUpdate({
          target: occupations.escoUri,
          set: {
            nameEn: sql`excluded.name_en`,
            nameJa: sql`excluded.name_ja`,
            nameZhHans: sql`excluded.name_zh_hans`,
            nameZhHant: sql`excluded.name_zh_hant`,
            description: sql`excluded.description`,
            altLabels: sql`excluded.alt_labels`,
            normalizedAt: sql`COALESCE(${occupations.normalizedAt}, excluded.normalized_at)`,
          },
        })
        .returning({ id: occupations.id });
      occupationCount += rows.length;
    }

    const pending = await tx.execute(
      sql`SELECT count(*)::int AS n FROM ${occupations} WHERE ${embeddingMissing()}`,
    );
    return {
      occupations: occupationCount,
      embeddingsInvalidated,
      pendingEmbeddings: (pending.rows[0] as { n: number }).n,
    };
  });
}

// ---------------------------------------------------------------------------
// The embedding document, its fill, the tidied mark, and the suggestibility
// rule. The embedder never lives here: `reembedOccupations` takes
// it as a seam, so this module stays free of every LLM / embedding SDK.
// ---------------------------------------------------------------------------

/** The material one occupation's embedding is built from. */
export interface OccupationDocumentMaterial {
  nameEn: string;
  description: string | null;
  altLabels: readonly string[];
  nameJa: string;
  nameZhHans: string;
  nameZhHant: string;
}

/**
 * The embedding document: headed lines in a fixed order — the English name,
 * the description, the alternate labels, then the three other display names.
 * A line whose material is empty is left out (a user-added row before the
 * tidy has four names and nothing else). Pure and deterministic: the same
 * material always yields the same text, so "material changed" and "document
 * changed" are the same fact.
 */
export function buildOccupationDocument(row: OccupationDocumentMaterial): string {
  const lines = [`occupation: ${row.nameEn}`];
  const description = row.description?.trim() ?? "";
  if (description !== "") lines.push(`description: ${description}`);
  const alternates = row.altLabels.map((label) => label.trim()).filter((label) => label !== "");
  if (alternates.length > 0) lines.push(`also known as: ${alternates.join(", ")}`);
  lines.push(`ja: ${row.nameJa}`, `zh-Hans: ${row.nameZhHans}`, `zh-Hant: ${row.nameZhHant}`);
  return lines.join("\n");
}

/**
 * Use the same eligibility check wherever an occupation can be suggested. Imported
 * entries are normalized immediately. User entries must first pass nightly normalization.
 */
export function suggestibleOccupations(): SQL {
  return sql`${occupations.normalizedAt} IS NOT NULL AND NOT ${occupations.notAnOccupation}`;
}

/**
 * An unset mark covers both new rows and failed attempts. Rejected text receives a mark
 * too, so it cannot consume another batch on every retry.
 */
export function awaitingOccupationNormalization(): SQL {
  return sql`${occupations.escoUri} IS NULL AND ${occupations.normalizedAt} IS NULL`;
}

/**
 * The most rows one `occupation:normalize` run reads: 20
 * calls of 20 items; rows beyond it wait for the next night. Lives here
 * because the read enforces it; the worker imports it.
 */
export const OCCUPATION_NORMALIZE_RUN_LIMIT = 400;

export interface ListOccupationsAwaitingNormalizationInput {
  /** 1..{@link OCCUPATION_NORMALIZE_RUN_LIMIT}; out of range → `RangeError`. */
  limit: number;
}

/** One row waiting for the tidy: its number and the text as typed (the four names are all that text). */
export interface OccupationAwaitingNormalization {
  id: string;
  text: string;
}

function isOutOfRangeRunLimit(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > OCCUPATION_NORMALIZE_RUN_LIMIT;
}

/**
 * The rows the nightly tidy picks up, oldest first (`created_at, id` — the
 * seed's rule), at most `limit`. `text` is `name_en`: before the tidy the
 * four display names all hold the typed word, so one column represents it.
 */
export async function listOccupationsAwaitingNormalization(
  db: AnyDb,
  { limit }: ListOccupationsAwaitingNormalizationInput,
): Promise<OccupationAwaitingNormalization[]> {
  if (isOutOfRangeRunLimit(limit)) {
    throw new RangeError(
      `listOccupationsAwaitingNormalization limit must be 1..${OCCUPATION_NORMALIZE_RUN_LIMIT}, got ${limit}`,
    );
  }
  return await db
    .select({ id: occupations.id, text: occupations.nameEn })
    .from(occupations)
    .where(awaitingOccupationNormalization())
    .orderBy(asc(occupations.createdAt), asc(occupations.id))
    .limit(limit);
}

/** Rows waiting for an embedding: no vector yet, and not a row the tidy rejected. */
function embeddingMissing(): SQL {
  return sql`${occupations.embedding} IS NULL AND NOT ${occupations.notAnOccupation}`;
}

/** The embedding seam: `embedTexts` in `@matchwire/rag`, a deterministic fake in tests. */
export type EmbedOccupationTexts = (
  texts: string[],
  options?: EmbedTextsOptions,
) => Promise<number[][]>;

export interface ReembedOccupationsInput {
  /**
   * Use missing for backfill, stale when the model changed, and all for a rebuild.
   * Replacing embeddings must leave the names, description and normalization mark
   * untouched.
   */
  where: "missing" | "stale" | "all" | { ids: readonly string[] };
  embed: EmbedOccupationTexts;
  /**
   * The embedder's id, recorded on every row this call writes — and, for
   * `"stale"`, the embedder the rows are compared against: "rows not made by
   * the running embedder, remade by the running embedder" is one value.
   */
  model: string;
  /** Documents per `embed` call; default 200. */
  batchSize?: number;
}

export interface ReembedOccupationsResult {
  embedded: number;
}

const REEMBED_DEFAULT_BATCH = 200;

function checkReturnedVectors(vectors: number[][], documents: string[]) {
  if (vectors.length !== documents.length) {
    throw new Error(
      `occupation embedding returned ${vectors.length} vectors for ${documents.length} documents`,
    );
  }
  const wrong = vectors.find((vector) => vector.length !== EMBEDDING_DIMENSIONS);
  if (wrong !== undefined) {
    throw new Error(
      `occupation embedding returned a ${wrong.length}-dimension vector; the column is ${EMBEDDING_DIMENSIONS}`,
    );
  }
}

/**
 * Fill or rebuild embeddings from the rows' own material. Each batch is
 * embedded OUTSIDE a transaction (the `reindex.ts` posture) and written in
 * one: a vector count that differs from the document count, or a vector of
 * the wrong width, throws before anything is written; an `embed` failure
 * propagates and the rows stay as they were, so a retry converges. A row
 * whose material changed between the read and the write is skipped (and not
 * counted): the vector belongs to the document that was read, and NULL keeps
 * its one meaning — "no embedding for the current material" — until the next
 * `missing` pass embeds the new material.
 */
export async function reembedOccupations(
  db: AnyDb,
  { where, embed, model, batchSize = REEMBED_DEFAULT_BATCH }: ReembedOccupationsInput,
): Promise<ReembedOccupationsResult> {
  const target =
    where === "missing"
      ? embeddingMissing()
      : where === "stale"
        ? staleOccupationEmbeddings({ model, dims: EMBEDDING_DIMENSIONS })
        : where === "all"
          ? sql`NOT ${occupations.notAnOccupation}`
          : where.ids.length === 0
            ? sql`false`
            : inArray(occupations.id, [...where.ids]);
  const rows = await db
    .select({
      id: occupations.id,
      nameEn: occupations.nameEn,
      description: occupations.description,
      altLabels: occupations.altLabels,
      nameJa: occupations.nameJa,
      nameZhHans: occupations.nameZhHans,
      nameZhHant: occupations.nameZhHant,
    })
    .from(occupations)
    .where(target)
    .orderBy(asc(occupations.id));

  let embedded = 0;
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    const documents = batch.map((row) => buildOccupationDocument(row));
    const vectors = await embed(documents);
    checkReturnedVectors(vectors, documents);
    embedded += await db.transaction(async (tx) => {
      let written = 0;
      for (const [index, row] of batch.entries()) {
        const updatedRows = await tx
          .update(occupations)
          .set({
            embedding: vectors[index] as number[],
            embeddingModel: model,
            embeddingDims: EMBEDDING_DIMENSIONS,
          })
          .where(
            and(
              eq(occupations.id, row.id),
              // Only the material the document was built from (`sql.param`
              // sends the array as one bind).
              sql`(${occupations.nameEn}, ${occupations.nameJa}, ${occupations.nameZhHans}, ${occupations.nameZhHant}, ${occupations.description}, ${occupations.altLabels}) IS NOT DISTINCT FROM (${row.nameEn}, ${row.nameJa}, ${row.nameZhHans}, ${row.nameZhHant}, ${row.description}::text, ${sql.param(row.altLabels, occupations.altLabels)}::text[])`,
            ),
          )
          .returning({ id: occupations.id });
        written += updatedRows.length;
      }
      return written;
    });
  }
  return { embedded };
}

export interface MarkOccupationNormalizedInput {
  id: string;
  names: OccupationNames;
  description: string | null;
  /** The tidy's verdict that the typed word is not an occupation at all. */
  notAnOccupation: boolean;
}

export interface MarkOccupationNormalizedResult {
  /** False when the row is already tidied, is an ESCO row, or does not exist — nothing was written. */
  applied: boolean;
}

/**
 * Save all four names, description and verdict with the normalization mark. Check the
 * mark in the update so concurrent retries cannot overwrite completed work.
 */
export async function markOccupationNormalized(
  db: AnyDb,
  { id, names, description, notAnOccupation }: MarkOccupationNormalizedInput,
): Promise<MarkOccupationNormalizedResult> {
  const rows = await db
    .update(occupations)
    .set({
      nameEn: names.en,
      nameJa: names.ja,
      nameZhHans: names.zhHans,
      nameZhHant: names.zhHant,
      description,
      notAnOccupation,
      normalizedAt: sql`now()`,
      embedding: null,
      embeddingModel: null,
      embeddingDims: null,
    })
    .where(
      and(eq(occupations.id, id), isNull(occupations.normalizedAt), isNull(occupations.escoUri)),
    )
    .returning({ id: occupations.id });
  return { applied: rows.length === 1 };
}

// ---------------------------------------------------------------------------
// The meaning-based read (ADR-0237 Decision 2): one embedding per
// keystroke, the partial HNSW neighbourhood, the display-name exact match
// pinned first, the viewer's language. The embedder is a seam argument here
// too — `@matchwire/rag` depends on this package, never the reverse.
// ---------------------------------------------------------------------------

/** One meaning-search hit: the row's number, the viewer's display name, whether it was pinned by exact name, its cosine distance. */
export interface OccupationSemanticHit {
  id: string;
  name: string;
  /** True for a row whose display name (any of the four) folds onto the typed word's key. */
  exact: boolean;
  /**
   * `embedding <=> query` (0 = identical). `null` in `exact_only`, and for
   * a pinned row that has no embedding yet (added on a keyless deployment,
   * tidied, not yet re-embedded).
   */
  distance: number | null;
}

/** `semantic` = the neighbourhood was read; `exact_only` = no query vector, so only the pinned rows answer. */
export type OccupationSemanticMode = "semantic" | "exact_only";

export interface OccupationSemanticResult {
  mode: OccupationSemanticMode;
  hits: OccupationSemanticHit[];
}

export interface SearchOccupationsSemanticInput {
  query: string;
  locale: OccupationLocale;
  /** 1..{@link OCCUPATION_SEMANTIC_LIMIT_MAX}; default {@link OCCUPATION_SEMANTIC_DEFAULT_LIMIT}. Out of range → `RangeError`. */
  limit?: number;
  /**
   * The embedding seam (`embedTexts` in `@matchwire/rag`; a deterministic
   * fake in tests). REQUIRED — this package cannot import the embedder.
   */
  embed: EmbedOccupationTexts;
  /**
   * The running embedder's id (`EMBEDDING_MODEL` in `@matchwire/rag`), the
   * one `embed` produces vectors in. REQUIRED for the same reason as `embed`:
   * only rows this embedder made are neighbours — a row another
   * embedder made is in another space until `rag:reembed_all` remakes it.
   */
  model: string;
  /**
   * How long the read waits on `embed` for the query vector. Default
   * {@link QUERY_EMBEDDING_TIMEOUT_MS}; a test passes a shorter one.
   */
  queryEmbeddingTimeoutMs?: number;
}

/**
 * The cosine-distance ceiling a neighbour must clear to be shown. Derived
 * from audit ①'s preliminary measurement (the true row of 100 workplace
 * words sat at p95 0.686 / max 0.729 of distance; the one-letter "a" at
 * 0.829) with headroom, and confirmed on the draft's re-measurement. Neighbours only — a
 * pinned exact-name row is shown at any
 * distance.
 */
export const OCCUPATION_SEMANTIC_MAX_DISTANCE = 0.75;

/**
 * The largest `limit` the read accepts. `hnsw.ef_search` (default 40) is the
 * horizon of a non-iterative index walk: a LIMIT past it is silently cut
 * (ADR-0191), so the seam refuses rather than under-fills.
 */
export const OCCUPATION_SEMANTIC_LIMIT_MAX = 40;

/** The default `limit` — one readable list. */
export const OCCUPATION_SEMANTIC_DEFAULT_LIMIT = 10;

/** The columns both statements read: the number, the four display names, and the row's distance to the query. */
export interface OccupationSemanticRow {
  id: string;
  nameEn: string;
  nameJa: string;
  nameZhHans: string;
  nameZhHant: string;
  /** `null` when the statement carried no query vector, or the row has no embedding. */
  distance: number | null;
}

/**
 * The import and normalization steps supply all four labels. Read the requested language
 * directly so every surface uses the same fallback.
 */
export function occupationNameFor(
  row: Pick<OccupationSemanticRow, "nameEn" | "nameJa" | "nameZhHans" | "nameZhHant">,
  locale: OccupationLocale,
): string {
  switch (locale) {
    case "en":
      return row.nameEn;
    case "ja":
      return row.nameJa;
    case "zh-Hans":
      return row.nameZhHans;
    case "zh-Hant":
      return row.nameZhHant;
  }
}

const semanticSelection = {
  id: occupations.id,
  nameEn: occupations.nameEn,
  nameJa: occupations.nameJa,
  nameZhHans: occupations.nameZhHans,
  nameZhHant: occupations.nameZhHant,
} as const;

/** The query vector as ONE bind of the column's own type (`sql.param`, the posture of `upsertOccupationVocabulary`). */
function queryVectorParam(embedding: readonly number[]): SQL {
  return sql`${sql.param([...embedding], occupations.embedding)}`;
}

/**
 * The neighbourhood statement: the `limit` nearest tidied rows by cosine
 * distance. The WHERE is {@link suggestibleOccupations} verbatim — the
 * partial HNSW index's own predicate — plus the running embedder (a bind
 * the heap recheck applies after the graph walk; the index predicate cannot
 * hold a running value, and the iterative scan walks on until `limit` rows
 * pass, bounded by `hnsw.max_scan_tuples`), and the ORDER BY is the raw distance ascending with no
 * secondary key, which is the one shape that walks
 * `occupations_embedding_idx` (ADR-0191). No headroom over `limit`: nothing
 * downstream discards a neighbour, so `limit` rows are enough. Exported so
 * the EXPLAIN acceptance inspects the exact SQL the read issues.
 */
export function occupationNeighbourQuery(
  db: AnyDb,
  { embedding, limit, model }: { embedding: readonly number[]; limit: number; model: string },
) {
  const distance = sql`${occupations.embedding} <=> ${queryVectorParam(embedding)}`;
  return db
    .select({ ...semanticSelection, distance: sql<number | null>`${distance}` })
    .from(occupations)
    .where(and(suggestibleOccupations(), eq(occupations.embeddingModel, model)))
    .orderBy(asc(distance))
    .limit(limit);
}

/**
 * Compare the normalized key against all four names. Return distinct matching rows even
 * when they share a name because merging is a separate decision. Include distance only
 * when a query vector is available.
 */
export function occupationExactNameQuery(
  db: AnyDb,
  { key, embedding }: { key: string; embedding?: readonly number[] },
) {
  const distance =
    embedding === undefined
      ? sql<number | null>`NULL::float8`
      : sql<number | null>`${occupations.embedding} <=> ${queryVectorParam(embedding)}`;
  return db
    .select({ ...semanticSelection, distance })
    .from(occupations)
    .where(
      and(
        suggestibleOccupations(),
        sql`(mw_normalize_occupation(${occupations.nameEn}) = ${key}
          OR mw_normalize_occupation(${occupations.nameJa}) = ${key}
          OR mw_normalize_occupation(${occupations.nameZhHans}) = ${key}
          OR mw_normalize_occupation(${occupations.nameZhHant}) = ${key})`,
      ),
    );
}

export interface RankOccupationSemanticHitsInput {
  mode: OccupationSemanticMode;
  /** The neighbourhood rows, in the statement's own order (ignored in `exact_only`). */
  neighbours: readonly OccupationSemanticRow[];
  /** The exact-name rows. */
  exact: readonly OccupationSemanticRow[];
  locale: OccupationLocale;
  limit: number;
  maxDistance: number;
}

function compareDistanceThenId(a: OccupationSemanticRow, b: OccupationSemanticRow): number {
  if (a.distance !== b.distance) {
    if (a.distance === null) return 1;
    if (b.distance === null) return -1;
    return a.distance - b.distance;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function uniqueById(rows: readonly OccupationSemanticRow[]): OccupationSemanticRow[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (seen.has(row.id)) return false;
    seen.add(row.id);
    return true;
  });
}

/**
 * The ranking, pure (unit + property tested). `semantic`: the exact-name rows
 * first — distance ascending, `null` (no embedding) last, then `id` — every
 * one of them, whether or not the neighbourhood held it; then the neighbours
 * that are not exact-name rows, cut at `maxDistance` and re-sorted here as
 * distance ascending, `id` ascending — the SQL ORDER BY cannot carry the
 * secondary key without leaving the index path, so the total order is made
 * in memory (the `sortHitsBestFirst` reason). Ids are unique in the output;
 * the list is cut at `limit`. `exact_only`: the exact-name rows only, every
 * distance `null`, ordered by the viewer's name then `id`.
 */
export function rankOccupationSemanticHits({
  mode,
  neighbours,
  exact,
  locale,
  limit,
  maxDistance,
}: RankOccupationSemanticHitsInput): OccupationSemanticResult {
  const toHit = (row: OccupationSemanticRow, isExact: boolean): OccupationSemanticHit => ({
    id: row.id,
    name: occupationNameFor(row, locale),
    exact: isExact,
    distance: row.distance,
  });
  if (mode === "exact_only") {
    const hits = uniqueById(exact)
      .map((row) => toHit({ ...row, distance: null }, true))
      .sort((a, b) =>
        a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
      );
    return { mode, hits: hits.slice(0, limit) };
  }
  const pinned = uniqueById(exact).sort(compareDistanceThenId);
  const pinnedIds = new Set(pinned.map((row) => row.id));
  const near = uniqueById(
    neighbours.filter(
      (row) => !pinnedIds.has(row.id) && row.distance !== null && row.distance <= maxDistance,
    ),
  ).sort(compareDistanceThenId);
  return {
    mode,
    hits: [...pinned.map((row) => toHit(row, true)), ...near.map((row) => toHit(row, false))].slice(
      0,
      limit,
    ),
  };
}

/**
 * One query vector from the seam, or `undefined` when the seam cannot give
 * one: a throw, no answer within `timeoutMs` (the seam is handed a signal
 * that fires then), no vector, a vector of the wrong width, or one with a
 * non-finite component (pgvector rejects NaN/Infinity at the statement, and
 * that refusal must not escape either). Nothing here escapes — the
 * occupation field can still answer with exact names, and an empty answer
 * would leave the person unable to pick anything.
 */
async function queryVector(
  embed: EmbedOccupationTexts,
  text: string,
  timeoutMs: number,
): Promise<number[] | undefined> {
  let vectors: number[][];
  try {
    vectors = await embed([text], { abortSignal: AbortSignal.timeout(timeoutMs) });
  } catch {
    return undefined;
  }
  const vector = vectors?.[0];
  const isUsableVector =
    Array.isArray(vector) &&
    vector.length === EMBEDDING_DIMENSIONS &&
    vector.every((component) => Number.isFinite(component));
  return isUsableVector ? vector : undefined;
}

function isOutOfRangeSemanticLimit(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > OCCUPATION_SEMANTIC_LIMIT_MAX;
}

/**
 * The meaning-based occupation search: the typed text — trimmed,
 * cut at the short-string ceiling, the letters as typed and not the folded
 * key, since case and spacing are embedding material — is embedded ONCE, the
 * neighbourhood and the exact-name rows are read in that order on the same
 * handle, and {@link rankOccupationSemanticHits} pins the exact-name rows
 * first, cuts the neighbours at {@link OCCUPATION_SEMANTIC_MAX_DISTANCE} and
 * names every hit in the viewer's language. A text that folds to nothing
 * (empty, whitespace, a middle dot) answers `[]` without the seam or the
 * database. When the seam yields no usable vector, or none within
 * `queryEmbeddingTimeoutMs`, the read degrades to
 * `mode: "exact_only"` — the exact-name rows alone, `distance: null` — and
 * never throws for it (the caller decides whether to say so). Only tidied
 * rows the tidy judged occupations are ever read (both statements
 * carry {@link suggestibleOccupations}); the `visibility` question does not
 * exist here — everyone searches the same table (decision (a), from the first user onward).
 * The neighbourhood is read in the running embedder's space only (`model`); the exact-name pin
 * is not a distance question, so a pinned row
 * another embedder made is still shown first — its distance orders nothing.
 * Read-only, no LLM: an embedding is a transformation, not a judgement.
 */
export async function searchOccupationsSemantic(
  db: AnyDb,
  {
    query,
    locale,
    limit = OCCUPATION_SEMANTIC_DEFAULT_LIMIT,
    embed,
    model,
    queryEmbeddingTimeoutMs = QUERY_EMBEDDING_TIMEOUT_MS,
  }: SearchOccupationsSemanticInput,
): Promise<OccupationSemanticResult> {
  if (isOutOfRangeSemanticLimit(limit)) {
    throw new RangeError(
      `searchOccupationsSemantic: limit must be an integer in 1..${OCCUPATION_SEMANTIC_LIMIT_MAX}, got ${limit}`,
    );
  }
  const key = normalizeOccupationQuery(query);
  if (key === "") return { mode: "semantic", hits: [] };
  const text = query.trim().slice(0, STRING_SHORT_MAX_LENGTH);
  const embedding = await queryVector(embed, text, queryEmbeddingTimeoutMs);
  const rank = (
    mode: OccupationSemanticMode,
    neighbours: readonly OccupationSemanticRow[],
    exact: readonly OccupationSemanticRow[],
  ) =>
    rankOccupationSemanticHits({
      mode,
      neighbours,
      exact,
      locale,
      limit,
      maxDistance: OCCUPATION_SEMANTIC_MAX_DISTANCE,
    });
  if (embedding === undefined) {
    return rank("exact_only", [], await occupationExactNameQuery(db, { key }));
  }
  const neighbours = (await occupationNeighbourQuery(db, { embedding, limit, model })).map(
    asSemanticRow,
  );
  const exact = (await occupationExactNameQuery(db, { key, embedding })).map(asSemanticRow);
  return rank("semantic", neighbours, exact);
}

/** The driver hands `<=>` back as float8; `Number` keeps the ranker's arithmetic honest whatever the driver's parser does. */
function asSemanticRow(row: OccupationSemanticRow): OccupationSemanticRow {
  return { ...row, distance: row.distance === null ? null : Number(row.distance) };
}

// ---------------------------------------------------------------------------
// The row a typed word becomes (ADR-0237 Decision 3): "add as typed"
// creates the row at the moment of adding and hands the number back — no
// LLM, no embedding (the nightly tidy, embeds the tidied material;
// an embedding made here would be read by nobody and cleared by the mark).
// The person keeps their chip; other people's suggestions see the row only
// after the tidy (`suggestibleOccupations` already excludes it).
// ---------------------------------------------------------------------------

/** Why a typed word cannot become a row: nothing typed, over the short-string ceiling, or a word whose key folds to nothing (a lone middle dot). */
export type OccupationTextInvalidReason = "empty" | "too_long" | "no_key";

/** Thrown by {@link createOccupationFromText} before anything is written. */
export class OccupationTextInvalidError extends Error {
  readonly reason: OccupationTextInvalidReason;
  constructor(reason: OccupationTextInvalidReason) {
    super(`occupation text is invalid: ${reason}`);
    this.name = "OccupationTextInvalidError";
    this.reason = reason;
  }
}

/**
 * The DB-free half of the create choke's guard: the reason a typed word is
 * refused, or `null` when it may become a row. Length is the schema's
 * (`STRING_SHORT_MAX_LENGTH`, UTF-16 units — the same count zod's `.max`
 * applies at the write boundary); the key is `normalizeOccupationQuery`, the
 * TS twin of `mw_normalize_occupation`.
 */
export function occupationTextInvalidReason(text: string): OccupationTextInvalidReason | null {
  const trimmed = text.trim();
  if (trimmed === "") return "empty";
  if (trimmed.length > STRING_SHORT_MAX_LENGTH) return "too_long";
  if (normalizeOccupationQuery(trimmed) === "") return "no_key";
  return null;
}

export interface CreateOccupationFromTextInput {
  /** The word as typed; trimmed here, otherwise kept letter for letter. */
  text: string;
}

export interface CreateOccupationFromTextResult {
  /** The row's number — an existing row's when the key folded onto one. */
  id: string;
  /** Keep the trimmed input separate from the localized display name. */
  name: string;
  /** True when this call inserted the row; false when the key folded onto an existing one. */
  created: boolean;
}

/**
 * The typed word's normalization key in SQL — `mw_normalize_occupation`
 * (migration 0222), the twin of `normalizeOccupationQuery`, applied on both
 * sides so the fold is decided by one function.
 */
function occupationKeyOf(value: SQLWrapper | string): SQL {
  return sql`mw_normalize_occupation(${value})`;
}

function validateOccupationText(text: string) {
  const reason = occupationTextInvalidReason(text);
  if (reason !== null) throw new OccupationTextInvalidError(reason);
  const trimmed = text.trim();
  const key = occupationKeyOf(trimmed);
  return { trimmed, key };
}

/**
 * The fourth write core of the one occupation table: the row a
 * typed word becomes. The word's key (`mw_normalize_occupation`) is looked
 * up against the four display names of every row — ESCO rows, tidied rows
 * and rows the tidy rejected alike, one key one row — and the oldest match
 * (`created_at, id`, the seed's rule) is returned with `created: false`;
 * with no match, one row is inserted: `esco_uri NULL`, the four names = the
 * typed word, no description, no alternate labels, no embedding,
 * `normalized_at NULL` and `not_an_occupation false` — the shape the nightly
 * tidy picks up and the unreferenced-row sweep may
 * remove. Lookup and insert run in one transaction under a per-key
 * advisory lock (`consent.ts`' shape): the key indexes are not UNIQUE
 * (four columns cannot carry one constraint), so two calls with the same
 * word at once — a double press, two tabs, an agent's retry — serialize on
 * the key and fold onto one row. Two SQL statements on the common path, no
 * LLM, no embedding. Refuses (`OccupationTextInvalidError`) before any
 * statement when the word is empty, over the short-string ceiling, or
 * folds to an empty key.
 */
export async function createOccupationFromText(
  db: AnyDb,
  { text }: CreateOccupationFromTextInput,
): Promise<CreateOccupationFromTextResult> {
  const { trimmed, key } = validateOccupationText(text);
  return await db.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended('occupation:' || ${key}, 42))`,
    );
    const existing = await tx
      .select({ id: occupations.id })
      .from(occupations)
      .where(
        sql`(${occupationKeyOf(occupations.nameEn)} = ${key}
          OR ${occupationKeyOf(occupations.nameJa)} = ${key}
          OR ${occupationKeyOf(occupations.nameZhHans)} = ${key}
          OR ${occupationKeyOf(occupations.nameZhHant)} = ${key})`,
      )
      .orderBy(asc(occupations.createdAt), asc(occupations.id))
      .limit(1);
    const hit = existing[0];
    if (hit !== undefined) return { id: hit.id, name: trimmed, created: false };
    const inserted = await tx
      .insert(occupations)
      .values({
        escoUri: null,
        nameEn: trimmed,
        nameJa: trimmed,
        nameZhHans: trimmed,
        nameZhHant: trimmed,
        description: null,
        altLabels: [],
        normalizedAt: null,
        notAnOccupation: false,
      })
      .returning({ id: occupations.id });
    const row = inserted[0];
    if (row === undefined) throw new Error("occupations insert returned no row");
    return { id: row.id, name: trimmed, created: true };
  });
}

/**
 * One element a writer may hand over: a reference that already carries its
 * number (`name` optional — the save choke drops it either way), or a bare
 * typed word that still needs one.
 */
export type OccupationRefInput = OccupationRef | { name: string };

export interface ResolveOccupationRefsInput {
  refs: readonly OccupationRefInput[];
}

/**
 * The agent door's resolution: every `{ name }`-only
 * element becomes `{ id, name }` through {@link createOccupationFromText},
 * and every element that already carries a number passes through untouched,
 * name and all (no existence check here — the save chokes'
 * {@link requireOccupationRows} refuses a number that names no row before
 * anything is stored). The result is
 * deduplicated on `id`, first occurrence wins, input order kept: two
 * spellings that fold onto one key become one element, so the save chokes'
 * "unique by id" refine holds. For a frame answer the caller passes the
 * profile transaction so a failed answer rolls back any new rows. Outside
 * a save transaction, a failed save can leave an unreferenced row for the
 * sweep to remove.
 */
export async function resolveOrCreateOccupationRefs(
  db: AnyDb,
  { refs }: ResolveOccupationRefsInput,
): Promise<OccupationRef[]> {
  const resolved: OccupationRef[] = [];
  const seen = new Set<string>();
  for (const ref of refs) {
    let next: OccupationRef;
    if ("id" in ref) {
      // Verbatim: an element that arrived without a name keeps arriving
      // without one (the caller's own schema decided whether that is legal).
      next = ref;
    } else {
      const created = await createOccupationFromText(db, { text: ref.name });
      next = { id: created.id, name: created.name };
    }
    if (seen.has(next.id)) continue;
    seen.add(next.id);
    resolved.push(next);
  }
  return resolved;
}

/**
 * Thrown by {@link requireOccupationRows} when a reference names no row.
 * `ids` are the offending numbers in input order, deduplicated; the message
 * lists them and nothing else (a number is not personal data).
 */
export class OccupationUnknownError extends Error {
  readonly ids: readonly string[];
  constructor(ids: readonly string[]) {
    super(`occupation ids name no row: ${ids.join(", ")}`);
    this.name = "OccupationUnknownError";
    this.ids = ids;
  }
}

export interface RequireOccupationRowsInput {
  refs: readonly OccupationRef[];
}

/**
 * The save chokes' existence check (ADR-0237): every number a document
 * references must name an `occupations` row. One `SELECT id … WHERE id IN`
 * per save, none at all for an empty list; the numbers that name no row
 * refuse the whole save with {@link OccupationUnknownError} (input order,
 * deduplicated) and the caller writes nothing. Runs inside the CALLER's
 * transaction and opens none of its own — the check and the write commit
 * together. The read holds the rows `FOR KEY SHARE` until the caller's
 * transaction ends: the unreferenced-row sweep
 * ({@link sweepUnreferencedOccupations}) locks its candidates `FOR UPDATE`,
 * so a sweep that reaches a row this save has read waits for the save to
 * commit and then recounts — the reference written here keeps the row. A
 * row the sweep deleted first does not come back from this read and the
 * save is refused ({@link OccupationUnknownError}), so a stored reference
 * never points at a row that is gone. `KEY SHARE` conflicts with nothing
 * else on the table: the nightly tidy's UPDATE of non-key columns
 * (`markOccupationNormalized`) and other saves' `KEY SHARE` both proceed.
 */
export async function requireOccupationRows(
  db: AnyDb,
  { refs }: RequireOccupationRowsInput,
): Promise<void> {
  const ids = [...new Set(refs.map((ref) => ref.id))];
  if (ids.length === 0) return;
  const rows = await db
    .select({ id: occupations.id })
    .from(occupations)
    .where(inArray(occupations.id, ids))
    .for("key share");
  const found = new Set(rows.map((row) => row.id));
  const unknown = ids.filter((id) => !found.has(id));
  if (unknown.length > 0) throw new OccupationUnknownError(unknown);
}

/**
 * Allow a grace period between creating a row and saving a document that references it,
 * regardless of which client initiated the save.
 */
export const OCCUPATION_SWEEP_GRACE_HOURS = 24;

export interface SweepUnreferencedOccupationsInput {
  /** The sweep's clock (defaults to the caller's `new Date()`); tests inject it to measure the grace boundary. */
  now?: Date;
}

/**
 * The containment arm that finds every document referencing one occupation
 * number: `[{ "id": <number> }]`, matched with `@>` against
 * `persons.resume->'desiredOccupations'` and `jobs.posting->'occupations'`.
 * One spelling for the sweep's NOT EXISTS and the repoint's WHERE, so both
 * ride the same two GIN indexes.
 */
function occupationReferenceArm(id: SQL | SQLWrapper): SQL {
  return sql`jsonb_build_array(jsonb_build_object('id', ${id}))`;
}

/**
 * Check current profiles and current posting versions by ID alone. A historical version
 * or an old display name must not determine whether the row is still in use.
 */
function unreferencedOccupation(): SQL {
  const arm = occupationReferenceArm(occupations.id);
  return sql`NOT EXISTS (
      SELECT 1 FROM ${persons} p
       WHERE p.resume->'desiredOccupations' @> ${arm})
    AND NOT EXISTS (
      SELECT 1 FROM ${jobs} j
       WHERE j.posting->'occupations' @> ${arm})`;
}

/**
 * The candidate predicate of {@link sweepUnreferencedOccupations}, one
 * spelling for the sweep and its planner probe: a row a typed word became
 * (`esco_uri IS NULL`), older than the grace, that
 * {@link unreferencedOccupation} nothing references. `esco_uri IS NULL`
 * rides the unique btree's index condition, so the walk is over the
 * user-added rows alone (structurally few), never the dictionary.
 */
export function occupationSweepCandidates(now: Date): SQL {
  return sql`${isNull(occupations.escoUri)}
    AND ${occupations.createdAt} < ${now.toISOString()}::timestamptz
      - make_interval(hours => ${OCCUPATION_SWEEP_GRACE_HOURS})
    AND ${unreferencedOccupation()}`;
}

/**
 * Sweep unreferenced user entries once their creation grace period expires, including
 * rejected terms. Retain imported entries. Lock candidates in ID order, then recount
 * references in a separate statement. A single delete would keep its earlier snapshot
 * after waiting for a concurrent save and could leave a dangling reference. If deletion
 * wins, refuse a subsequent save. Reusing an old entry does not renew its grace period
 * (ADR-0237).
 */
export async function sweepUnreferencedOccupations(
  db: AnyDb,
  { now = new Date() }: SweepUnreferencedOccupationsInput = {},
): Promise<{ deleted: number }> {
  return await db.transaction(async (tx) => {
    const candidates = await tx
      .select({ id: occupations.id })
      .from(occupations)
      .where(occupationSweepCandidates(now))
      .orderBy(asc(occupations.id))
      .for("update");
    if (candidates.length === 0) return { deleted: 0 };
    const deleted = await tx
      .delete(occupations)
      .where(
        and(
          inArray(
            occupations.id,
            candidates.map((row) => row.id),
          ),
          unreferencedOccupation(),
        ),
      )
      .returning({ id: occupations.id });
    return { deleted: deleted.length };
  });
}

/**
 * How long the repoint may wait on any ONE lock before it yields, in
 * milliseconds — the `SET LOCAL lock_timeout` of its transaction. The save
 * chokes take the person's or the job's row first and the occupation rows
 * second (`requireOccupationRows`, `FOR KEY SHARE`); the repoint takes the
 * occupation rows first and the documents second, so a save of a document
 * that names `from` while the repoint runs can close a cycle. Postgres's
 * detector would break it after `deadlock_timeout` (default one second) and
 * pick a victim at random; a `lock_timeout` shorter than that makes the
 * repoint the side that always gives way, so the foreground save never
 * loses to the background merge (ADR-0237 Decision 5: a merge waits for no
 * one and asks no one). Long against a save's few milliseconds, short
 * against the detector. Read next to the SQL that applies it.
 */
export const OCCUPATION_REPOINT_LOCK_TIMEOUT_MS = 500;

export interface RepointOccupationReferencesInput {
  /** The number that disappears — a row a typed word became (`esco_uri IS NULL`). */
  from: string;
  /** The number that survives; its row is locked and read, never written. */
  into: string;
}

export interface RepointOccupationReferencesResult {
  /** `persons` rows whose `desiredOccupations` were rewritten. */
  persons: number;
  /** `jobs` rows whose `occupations` were rewritten. */
  jobs: number;
  /** Whether the `from` row left the table in this transaction. */
  deletedFrom: boolean;
}

/**
 * Why {@link repointOccupationReferences} refused before writing anything:
 * `same_row` (`from === into`), `from_is_esco` (an ESCO row is never merged
 * away — a judgement error, not swallowed), `into_missing` (the surviving
 * row is gone, so the rewrite would leave numbers pointing at nothing).
 */
export type OccupationRepointRefusedReason = "same_row" | "from_is_esco" | "into_missing";

/**
 * Thrown by {@link repointOccupationReferences} on a guard violation; the
 * transaction wrote nothing. The message carries the reason and the two
 * numbers only — never a display name or a typed word.
 */
export class OccupationRepointRefusedError extends Error {
  readonly reason: OccupationRepointRefusedReason;
  readonly from: string;
  readonly into: string;
  constructor(
    reason: OccupationRepointRefusedReason,
    { from, into }: RepointOccupationReferencesInput,
  ) {
    super(`occupation repoint refused (${reason}): from ${from} into ${into}`);
    this.name = "OccupationRepointRefusedError";
    this.reason = reason;
    this.from = from;
    this.into = into;
  }
}

/**
 * Thrown by {@link repointOccupationReferences} when a lock wait ran past
 * {@link OCCUPATION_REPOINT_LOCK_TIMEOUT_MS} or the deadlock detector chose
 * this side; the whole transaction rolled back and nothing changed. The
 * caller (the nightly merge) reads it as "not tonight" — the pair is judged
 * again on the next run. Numbers only in the message.
 */
export class OccupationRepointContendedError extends Error {
  readonly from: string;
  readonly into: string;
  constructor({ from, into }: RepointOccupationReferencesInput, options?: ErrorOptions) {
    super(`occupation repoint contended: from ${from} into ${into}`, options);
    this.name = "OccupationRepointContendedError";
    this.from = from;
    this.into = into;
  }
}

/**
 * The folded array: every element whose `id` is `from` becomes `{ id: into }`
 * (the save chokes' number-only shape — a `name` migration 0237 left on it
 * was `from`'s typed word and would now lie), every other element stays as
 * stored, and of the elements that then share one number only the first in
 * document order remains (`row_number() OVER (PARTITION BY number ORDER BY
 * ord) = 1`, `jsonb_agg(… ORDER BY ord)` — migration 0237's fold). Length
 * never grows, so the contracts' ceilings hold without a check.
 */
function repointedOccupationArray(
  array: SQL,
  { from, into }: RepointOccupationReferencesInput,
): SQL {
  return sql`(
    SELECT jsonb_agg(r.element ORDER BY r.ord)
      FROM (
        SELECT e.ord,
               CASE WHEN e.entry->>'id' = ${from}::text
                    THEN jsonb_build_object('id', ${into}::text)
                    ELSE e.entry END AS element,
               row_number() OVER (
                 PARTITION BY CASE WHEN e.entry->>'id' = ${from}::text
                                   THEN ${into}::text
                                   ELSE e.entry->>'id' END
                 ORDER BY e.ord) AS rn
          FROM jsonb_array_elements(${array}) WITH ORDINALITY AS e(entry, ord)
      ) AS r
     WHERE r.rn = 1)`;
}

/**
 * The repoint's two document statements, one spelling for the choke and its
 * planner probe: `UPDATE persons` over `resume->'desiredOccupations'` and
 * `UPDATE jobs` over `posting->'occupations'`, each touching only the rows
 * whose array contains `[{ "id": from }]` (the GIN indexes
 * `persons_desired_occupations_idx` / `jobs_occupations_idx` answer the
 * `@>`). `jsonb_set(…, false)` because the path exists in every matched
 * row; a posting's array never empties (`from` is replaced, not removed), so
 * no `- 'occupations'` arm is needed. Neither statement touches
 * `updated_at`: the same occupation under a new number is no edit.
 */
export function occupationRepointStatements(input: RepointOccupationReferencesInput): {
  persons: SQL;
  jobs: SQL;
} {
  const arm = occupationReferenceArm(sql`${input.from}::text`);
  return {
    persons: sql`UPDATE ${persons}
       SET resume = jsonb_set(${persons.resume}, '{desiredOccupations}',
                              ${repointedOccupationArray(sql`${persons.resume}->'desiredOccupations'`, input)},
                              false)
     WHERE ${persons.resume}->'desiredOccupations' @> ${arm}`,
    jobs: sql`UPDATE ${jobs}
       SET posting = jsonb_set(${jobs.posting}, '{occupations}',
                               ${repointedOccupationArray(sql`${jobs.posting}->'occupations'`, input)},
                               false)
     WHERE ${jobs.posting}->'occupations' @> ${arm}`,
  };
}

/**
 * The near-duplicate merge's repoint (ADR-0237 Decision 5): every
 * person's desired occupation and every posting's occupation that names
 * `from` names `into` afterwards, and the `from` row is gone — one
 * transaction, five statements, in this order.
 *
 * 1. `SET LOCAL lock_timeout` to {@link OCCUPATION_REPOINT_LOCK_TIMEOUT_MS}
 *    — the repoint is the side that yields (see the constant).
 * 2. `SELECT … FROM occupations WHERE id IN (from, into) ORDER BY id FOR
 *    UPDATE` — the same order the sweep locks in, so the two never take the
 *    rows opposite ways. `from` is locked so a save that read it first
 *    (`FOR KEY SHARE`) commits its reference before the rewrite sees the
 *    document, and a save that comes later finds no row and is refused
 *    ({@link OccupationUnknownError}) rather than orphaned. `into` is
 *    locked, not written (a tidied row's names
 *    never change again), so a sweep running at the same time waits for
 *    this commit and then sees the new references instead of deleting the
 *    survivor under them. The guards read this result: no `from` row →
 *    `{ 0, 0, false }` (a second call, or a row the sweep took first —
 *    nothing left to repoint); `from` an ESCO row or `into` missing →
 *    {@link OccupationRepointRefusedError}.
 * 3. `UPDATE persons` and 4. `UPDATE jobs` ({@link occupationRepointStatements}).
 * 5. `DELETE FROM occupations WHERE id = from AND esco_uri IS NULL AND
 *    <nothing references it>` — the NOT EXISTS re-check, on a snapshot that
 *    sees 3 and 4, is the guard against a writer outside the chokes having
 *    left a reference; `deletedFrom` reports whether the row went.
 *
 * What the transaction does NOT do (the reason it is not a save):
 * `job_versions` and `profile_versions` gain no row (old versions keep
 * naming `from`; readers take `max(version)` alone), no `rag:reindex_job`
 * or person reindex is enqueued (occupations are not in the RAG chunks),
 * `match_declines` are not lapsed (the matching projection did not change
 * in meaning), `updated_at` does not move, and no column of `into` is
 * written. A lock wait past the timeout or a detected deadlock rolls the
 * whole thing back as {@link OccupationRepointContendedError}. Accepts a
 * {@link Transaction} too (the caller's ledger row then commits with the
 * repoint, as a savepoint — `SET LOCAL` then lasts to the outer commit).
 */
export async function repointOccupationReferences(
  db: AnyDb | Transaction,
  input: RepointOccupationReferencesInput,
): Promise<RepointOccupationReferencesResult> {
  const { from, into } = input;
  if (from === into) throw new OccupationRepointRefusedError("same_row", input);
  try {
    return await withTransaction(db, async (tx) => {
      await tx.execute(
        sql.raw(`SET LOCAL lock_timeout = '${OCCUPATION_REPOINT_LOCK_TIMEOUT_MS}ms'`),
      );
      const rows = await tx
        .select({ id: occupations.id, escoUri: occupations.escoUri })
        .from(occupations)
        .where(inArray(occupations.id, [from, into]))
        .orderBy(asc(occupations.id))
        .for("update");
      const fromRow = rows.find((row) => row.id === from);
      if (fromRow === undefined) return { persons: 0, jobs: 0, deletedFrom: false };
      if (fromRow.escoUri !== null) throw new OccupationRepointRefusedError("from_is_esco", input);
      if (!rows.some((row) => row.id === into)) {
        throw new OccupationRepointRefusedError("into_missing", input);
      }
      const statements = occupationRepointStatements(input);
      const personsResult = await tx.execute(statements.persons);
      const jobsResult = await tx.execute(statements.jobs);
      const deleted = await tx
        .delete(occupations)
        .where(and(eq(occupations.id, from), isNull(occupations.escoUri), unreferencedOccupation()))
        .returning({ id: occupations.id });
      return {
        persons: personsResult.rowCount ?? 0,
        jobs: jobsResult.rowCount ?? 0,
        deletedFrom: deleted.length === 1,
      };
    });
  } catch (error) {
    if (isLockContention(error)) throw new OccupationRepointContendedError(input, { cause: error });
    throw error;
  }
}

// ---------------------------------------------------------------------------
// The near-duplicate merge's judgement (ADR-0237 Decision 5): which
// pairs of user-added rows fold tonight, and the ledger row each fold leaves.
// The physics is `repointOccupationReferences` above; the cadence is the
// nightly tidy's task body (`occupation-merge.ts` in `@matchwire/jobs`).
// ---------------------------------------------------------------------------

/**
 * Synonyms and neighboring occupations reached the same maximum similarity of 0.971 in
 * the sample. Set the threshold above both so only near-identical entries merge. SQL uses
 * cosine distance, so the cutoff is one minus this value.
 */
export const OCCUPATION_MERGE_THRESHOLD = 0.975;

export interface OccupationMergeCandidate {
  /** The newer row — the one that disappears. */
  from: string;
  /** The older row — the one that survives. */
  into: string;
  /** Cosine similarity of the two embeddings, at or above the threshold. */
  similarity: number;
}

export interface FindOccupationMergeCandidatesInput {
  /** The running embedder's id (`EMBEDDING_MODEL` in `@matchwire/rag`); rows another embedder made are not compared. */
  model: string;
}

/**
 * Compare two accepted user entries only if both embeddings come from the running model.
 * Distances across models have no meaning.
 */
function mergeableOccupations(model: string): SQL {
  return sql`${isNull(occupations.escoUri)} AND ${suggestibleOccupations()}
    AND ${occupations.embedding} IS NOT NULL AND ${occupations.embeddingModel} = ${model}`;
}

/**
 * The candidate statement, one spelling for the read and its planner probe.
 * The mergeable rows are gathered ONCE into a materialized CTE (the btree's
 * index condition on `esco_uri IS NULL` — the user-added rows, structurally
 * few), and every row's nearest OLDER row (`(created_at, id)` below its own —
 * the seed's order, so equal timestamps fall to the smaller id) is taken by
 * exact distance over that set with `LATERAL … ORDER BY <=> LIMIT 1`; two
 * older rows at the same distance (three identical documents) fall to the
 * OLDEST, so the choice never depends on the planner and a chain of equals
 * folds onto its oldest row in one night. Exact
 * by construction: the partial HNSW index is never walked, so its
 * `ef_search`-bounded neighbourhood can never drop a user-added row that
 * hides among the dictionary's thousands (the reason the issue's HNSW sketch
 * was not built). Cost is quadratic in the number of user-added rows — 14
 * rows take 1.9 ms today; the switch to `hnsw.iterative_scan` over the
 * partial index waits for the day that number reaches the ten thousands.
 * Pairs at or above the threshold only, newest `from` first — the order the
 * nightly stage walks them, one fold per row per night.
 */
export function occupationMergeCandidateQuery(model: string): SQL {
  return sql`WITH mergeable AS MATERIALIZED (
      SELECT ${occupations.id} AS id, ${occupations.createdAt} AS created_at, ${occupations.embedding} AS embedding
        FROM ${occupations}
       WHERE ${mergeableOccupations(model)}
    )
    SELECT f.id AS "from", n.id AS "into", 1 - n.distance AS similarity
      FROM mergeable f
      JOIN LATERAL (
        SELECT o.id, o.embedding <=> f.embedding AS distance
          FROM mergeable o
         WHERE (o.created_at, o.id) < (f.created_at, f.id)
         ORDER BY o.embedding <=> f.embedding, o.created_at, o.id
         LIMIT 1
      ) n ON n.distance <= 1 - ${OCCUPATION_MERGE_THRESHOLD}::float8
     ORDER BY f.created_at DESC, f.id DESC`;
}

/**
 * The read: every pair the threshold admits tonight, newest `from` first.
 * One statement, no LLM, no embedding call — the vectors compared are the
 * rows' own. A row appears as `from` at most once (its one nearest older
 * row); the same older row may be the `into` of several.
 */
export async function findOccupationMergeCandidates(
  db: AnyDb,
  { model }: FindOccupationMergeCandidatesInput,
): Promise<OccupationMergeCandidate[]> {
  const result = await db.execute<{ from: string; into: string; similarity: number | string }>(
    occupationMergeCandidateQuery(model),
  );
  return result.rows.map((row) => ({
    from: row.from,
    into: row.into,
    similarity: Number(row.similarity),
  }));
}

export interface MergeOccupationPairInput {
  /** The newer row, which disappears. */
  from: string;
  /** The older row, which survives untouched. */
  into: string;
  /** The similarity the judgement measured — written to the ledger as is. */
  similarity: number;
  /** The embedder the similarity was measured under — written to the ledger as is. */
  model: string;
}

export interface MergeOccupationPairResult extends RepointOccupationReferencesResult {
  /** Whether one `occupation_merges` row was written (false when there was nothing to fold). */
  recorded: boolean;
}

/**
 * Repoint references and record the merge in one transaction. Skip a pair if the rows
 * changed or a foreground save holds the lock. Never record a merge without its reference
 * updates.
 */
export async function mergeOccupationPair(
  db: AnyDb,
  { from, into, similarity, model }: MergeOccupationPairInput,
): Promise<MergeOccupationPairResult> {
  return await withTransaction(db, async (tx) => {
    const named = await tx
      .select({
        en: occupations.nameEn,
        ja: occupations.nameJa,
        zhHans: occupations.nameZhHans,
        zhHant: occupations.nameZhHant,
      })
      .from(occupations)
      .where(eq(occupations.id, from));
    const fromNames = named[0];
    if (fromNames === undefined) {
      return { persons: 0, jobs: 0, deletedFrom: false, recorded: false };
    }
    const repointed = await repointOccupationReferences(tx, { from, into });
    const hasNothingToFold =
      repointed.persons === 0 && repointed.jobs === 0 && !repointed.deletedFrom;
    if (hasNothingToFold) {
      return { ...repointed, recorded: false };
    }
    await tx.insert(occupationMerges).values({
      fromId: from,
      intoId: into,
      similarity,
      embeddingModel: model,
      fromNames,
      persons: repointed.persons,
      jobs: repointed.jobs,
    });
    return { ...repointed, recorded: true };
  });
}
