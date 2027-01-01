import { type CandidateProfile, normalizeSkillTerm } from "@matchwire/schema";
import { and, asc, desc, gt, inArray, type SQL, sql } from "drizzle-orm";
import { jobRecruitingSql } from "./job-recruitment";
import { escapeLikePattern } from "./like-pattern";
import { certTerms, companyTerms, jobs, jobSkillTerms, persons, skillTerms } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Harvested term aggregates (ADR-0155): suggestion sources grown from what
 * candidates already stated, never a curated master. Structure over policy —
 * no person/organization columns, a k-threshold before any term becomes
 * visible to others, and no auto-promotion into any vocabulary. The SQL fold
 * is `mw_normalize_skill_term` (migration 0075) BY REFERENCE — its TS twin
 * `normalizeSkillTerm` binds query parameters; neither side grows a third
 * implementation.
 *
 * - {@link recountPersonTerms} is the write choke of the three person
 *   vocabularies: every write that changes a stored profile hands it the
 *   names stated before and after, and the names on one side only are counted
 *   again (`person_count` is a census, never an increment).
 * - {@link searchSkillTerms} is the ONE read the typeahead builds on. It
 *   exposes a term only at `person_count >= TERM_SUGGESTION_MIN_PERSON_COUNT`
 *   and never returns the count itself (ordering-only use).
 */

/**
 * Minimum persons stating a term before the typeahead offers it to OTHERS.
 * Below it, showing the term would come close to exposing one person's
 * profile content as a suggestion (k-anonymity flavor, ADR-0155).
 */
export const TERM_SUGGESTION_MIN_PERSON_COUNT = 3;

/** Typeahead result cap bounds (the `/api/occupations` clamp, shared shape). */
const SEARCH_DEFAULT_LIMIT = 10;

/** A normalized query of ASCII letters and digits only — matched at word starts. */
const ASCII_QUERY_PATTERN = /^[a-z0-9]+$/;

/** One term typeahead hit — deliberately WITHOUT the census count. */
export interface TermAggregateHit {
  /** First-observed verbatim spelling — what the picker inserts. */
  display: string;
}

/** The normalized names one stored profile states, per vocabulary. */
export interface StatedTerms {
  skills: string[];
  companies: string[];
  certificates: string[];
}

/**
 * {@link StatedTerms} as columns of any statement over `persons`, a
 * `RETURNING` included. The folds are the index's own SQL functions, never
 * the TypeScript twin: the two class a few whitespace characters differently,
 * and these functions accept every stored document, so a write that removes a
 * profile cannot fail on one that no longer parses.
 */
export const statedTermColumns = {
  skills: sql<string[]>`mw_normalized_skill_names(${persons.resume})`,
  companies: sql<string[]>`mw_normalized_company_names(${persons.resume})`,
  certificates: sql<string[]>`mw_normalized_certificate_names(${persons.resume})`,
};

/** Each vocabulary's table and the fold its census counts with. */
const personVocabularies = {
  skills: { table: skillTerms, statedNames: statedTermColumns.skills },
  companies: { table: companyTerms, statedNames: statedTermColumns.companies },
  certificates: { table: certTerms, statedNames: statedTermColumns.certificates },
} as const satisfies Record<keyof StatedTerms, unknown>;

/**
 * The one advisory lock of the three profile vocabularies, released at
 * commit. A write to a profile takes it through {@link recountPersonTerms}, as
 * the last lock of its transaction, so its holder never waits for another
 * writer. Migration 0274, which counted every name again once, took it too.
 */
const personTermsLock = sql`SELECT pg_advisory_xact_lock(hashtextextended('person-terms', 42))`;

/** One write to one person's profile, as {@link recountPersonTerms} sees it. */
export interface PersonTermsChange {
  /** What the profile stated before the write. */
  before: StatedTerms;
  /** What it states now; absent when the write left no profile. */
  after?: StatedTerms;
  /** The document as written: the spellings of the names it adds. */
  resume?: CandidateProfile;
}

/**
 * Recount the names that a write to one profile added or removed, inside the
 * write's own transaction and after the `persons` row changed. A write that
 * changes no name takes no lock and runs no statement.
 *
 * The lock comes before the count: under READ COMMITTED each statement takes
 * a fresh snapshot, so the later of two transactions that remove the same
 * name counts after the earlier one committed. Without it both would count
 * the other's person and leave a name that nobody states. The parameter is a
 * {@link Transaction} because on a pool connection the lock is released at
 * once.
 *
 * One statement per vocabulary counts the people who state each name,
 * deletes the rows that reach zero, and writes the rest. `display` keeps the
 * stored spelling. A name the profile no longer states only updates a row
 * that exists: the spelling of a person who removed it is never stored anew.
 */
export async function recountPersonTerms(
  tx: Transaction,
  { before, after, resume }: PersonTermsChange,
): Promise<void> {
  const written: Record<keyof StatedTerms, readonly { name: string }[] | undefined> = {
    skills: resume?.skills,
    companies: resume?.work,
    certificates: resume?.certificates,
  };
  const changes = (["skills", "companies", "certificates"] as const)
    .map((kind) => ({
      ...personVocabularies[kind],
      keys: changedKeys(before[kind], after?.[kind] ?? []),
      names: (written[kind] ?? []).map((entry) => entry.name),
    }))
    .filter((change) => change.keys.length > 0);
  if (changes.length === 0) return;
  await tx.execute(personTermsLock);
  for (const { table, statedNames, keys, names } of changes) {
    await tx.execute(sql`
      WITH spelled AS (
        SELECT DISTINCT ON (normalized) normalized, name AS display
        FROM (
          SELECT
            public.mw_normalize_skill_term(listed.name) AS normalized,
            listed.name,
            listed.ordinality
          FROM unnest(${sql.param(names)}::text[]) WITH ORDINALITY AS listed(name, ordinality)
        ) AS folded
        ORDER BY normalized, ordinality
      ),
      counted AS (
        SELECT
          changed.normalized,
          spelled.display,
          (
            SELECT count(*)::int FROM ${persons}
            WHERE ${statedNames} @> ARRAY[changed.normalized]
          ) AS person_count
        FROM unnest(${sql.param(keys)}::text[]) AS changed(normalized)
        LEFT JOIN spelled USING (normalized)
      ),
      pruned AS (
        DELETE FROM ${table}
        WHERE normalized IN (SELECT normalized FROM counted WHERE person_count = 0)
      ),
      lowered AS (
        UPDATE ${table} AS term
        SET person_count = counted.person_count
        FROM counted
        WHERE term.normalized = counted.normalized
          AND counted.person_count > 0
          AND counted.display IS NULL
      )
      INSERT INTO ${table} (normalized, display, person_count)
      SELECT normalized, display, person_count FROM counted
      WHERE person_count > 0 AND display IS NOT NULL
      ON CONFLICT (normalized) DO UPDATE SET person_count = excluded.person_count
    `);
  }
}

/** The non-empty names that stand on one side only. */
function changedKeys(before: readonly string[], after: readonly string[]): string[] {
  const was = new Set(before);
  const is = new Set(after);
  return [...new Set([...was, ...is])].filter((key) => key !== "" && was.has(key) !== is.has(key));
}

export interface SearchSkillTermsInput {
  query: string;
  /** Result cap; default 10 (the typeahead slice). The route owns clamping. */
  limit?: number;
}

/**
 * Deterministic skill-term typeahead search over the aggregate. Matching runs
 * on the flat normalized key (`normalizeSkillTerm` binds the query); the
 * ASCII/word-boundary vs substring split mirrors `searchOccupations`. Only
 * terms at or above {@link TERM_SUGGESTION_MIN_PERSON_COUNT} are exposed.
 * Order: prefix hits first, then census desc (ordering-only use of the
 * count), then `normalized` asc — a total order.
 */
export async function searchSkillTerms(
  db: AnyDb,
  { query, limit = SEARCH_DEFAULT_LIMIT }: SearchSkillTermsInput,
): Promise<TermAggregateHit[]> {
  const normalized = normalizeSkillTerm(query);
  if (normalized === "") return [];
  const prefix = `${escapeLikePattern(normalized)}%`;
  const isAsciiQuery = ASCII_QUERY_PATTERN.test(normalized);
  // ASCII queries match the flat prefix OR a word start in the display
  // spelling (the searchOccupations shape — "sre" must not match mid-word);
  // other scripts match as a flat substring, trigram-accelerated.
  const matchFilter = isAsciiQuery
    ? sql`(${skillTerms.normalized} LIKE ${prefix} OR ${skillTerms.display} ~* ${`\\m${normalized}`})`
    : sql`${skillTerms.normalized} LIKE ${`%${escapeLikePattern(normalized)}%`}`;
  return await db
    .select({ display: skillTerms.display })
    .from(skillTerms)
    .where(sql`${skillTerms.personCount} >= ${TERM_SUGGESTION_MIN_PERSON_COUNT} AND ${matchFilter}`)
    .orderBy(
      sql`(${skillTerms.normalized} LIKE ${prefix}) DESC`,
      sql`${skillTerms.personCount} DESC`,
      sql`${skillTerms.normalized} ASC`,
    )
    .limit(limit);
}

/**
 * The import review's alignment read: one exact batch lookup over
 * caller-normalized keys (`normalizeSkillTerm` output — this function never
 * re-normalizes), answering `Map<normalized, display>`. The k-threshold lives
 * in THIS WHERE and nowhere later: a below-threshold display never leaves the
 * process boundary (ADR-0155 — and, like every read here, the count itself is
 * never returned). All keys resolve in a single SELECT; empty input answers an
 * empty Map without touching the database (the `searchSkillTerms` short-circuit
 * shape).
 */
export async function lookupSkillTermDisplays(
  db: AnyDb,
  normalizedKeys: readonly string[],
): Promise<Map<string, string>> {
  if (normalizedKeys.length === 0) return new Map();
  const rows = await db
    .select({ normalized: skillTerms.normalized, display: skillTerms.display })
    .from(skillTerms)
    .where(
      sql`${skillTerms.personCount} >= ${TERM_SUGGESTION_MIN_PERSON_COUNT} AND ${inArray(
        skillTerms.normalized,
        [...normalizedKeys],
      )}`,
    );
  return new Map(rows.map((row) => [row.normalized, row.display]));
}

export interface SearchCompanyTermsInput {
  query: string;
  /** Result cap; default 10 (the typeahead slice). The route owns clamping. */
  limit?: number;
}

/**
 * The `searchSkillTerms` twin over the company aggregate — same threshold and
 * order, but the match is a flat SUBSTRING for EVERY script: `Hoge` must
 * reach `株式会社Hoge` (Hoge Inc.), and a legal-form prefix glues onto the name as ONE
 * PG regex word, so the occupation-style ASCII word-start lane would never
 * see it (matching across the legal form is exactly why no stripping
 * normalization exists). Company names are short, so occupation-label
 * mid-word noise does not apply.
 */
export async function searchCompanyTerms(
  db: AnyDb,
  { query, limit = SEARCH_DEFAULT_LIMIT }: SearchCompanyTermsInput,
): Promise<TermAggregateHit[]> {
  const normalized = normalizeSkillTerm(query);
  if (normalized === "") return [];
  const prefix = `${escapeLikePattern(normalized)}%`;
  const matchFilter = sql`${companyTerms.normalized} LIKE ${`%${escapeLikePattern(normalized)}%`}`;
  return await db
    .select({ display: companyTerms.display })
    .from(companyTerms)
    .where(
      sql`${companyTerms.personCount} >= ${TERM_SUGGESTION_MIN_PERSON_COUNT} AND ${matchFilter}`,
    )
    .orderBy(
      sql`(${companyTerms.normalized} LIKE ${prefix}) DESC`,
      sql`${companyTerms.personCount} DESC`,
      sql`${companyTerms.normalized} ASC`,
    )
    .limit(limit);
}

export interface SearchCertTermsInput {
  query: string;
  /** Result cap; default 10 (the typeahead slice). The route owns clamping. */
  limit?: number;
}

/**
 * The `searchSkillTerms` twin over the certificate aggregate — same
 * threshold, order, and SKILLS-shaped match (ASCII queries match the flat
 * prefix OR a display word start; other scripts match as a flat substring):
 * certificate names are often multi-word ASCII labels ("AWS Certified
 * Solutions Architect"), so an abbreviation query ("saa", "pmp") must not
 * match mid-word — and no legal-form prefix glues onto them, so the
 * company-style flat substring lane buys nothing here.
 */
export async function searchCertTerms(
  db: AnyDb,
  { query, limit = SEARCH_DEFAULT_LIMIT }: SearchCertTermsInput,
): Promise<TermAggregateHit[]> {
  const normalized = normalizeSkillTerm(query);
  if (normalized === "") return [];
  const prefix = `${escapeLikePattern(normalized)}%`;
  const isAsciiQuery = ASCII_QUERY_PATTERN.test(normalized);
  const matchFilter = isAsciiQuery
    ? sql`(${certTerms.normalized} LIKE ${prefix} OR ${certTerms.display} ~* ${`\\m${normalized}`})`
    : sql`${certTerms.normalized} LIKE ${`%${escapeLikePattern(normalized)}%`}`;
  return await db
    .select({ display: certTerms.display })
    .from(certTerms)
    .where(sql`${certTerms.personCount} >= ${TERM_SUGGESTION_MIN_PERSON_COUNT} AND ${matchFilter}`)
    .orderBy(
      sql`(${certTerms.normalized} LIKE ${prefix}) DESC`,
      sql`${certTerms.personCount} DESC`,
      sql`${certTerms.normalized} ASC`,
    )
    .limit(limit);
}

/**
 * The public-job skill vocabulary (ADR-0242): the search band's chips can
 * only be words some published job that recruits lists, because the search
 * list leaves out a job on hold, filled or closed. `job_skill_terms` is the
 * one home of the words and counts every PUBLISHED posting
 * (`published_at IS NOT NULL`), stopped ones included: no count moves when
 * recruitment stops or resumes. The two reads below ask the jobs themselves
 * and leave out a word that no recruiting job lists. The fold is the SAME
 * `mw_normalize_skill_term` by reference, and there is NO k-threshold —
 * public postings are public information, so one posting's term is already a
 * candidate.
 *
 * - {@link recountJobSkillTerms} is the write choke: the three
 *   `jobs.published_at`-writing transactions (publish, unpublish, and a save
 *   while published) feed it the names the posting listed before and after,
 *   and the names are re-censused in ONE statement under the vocabulary's one
 *   advisory lock.
 * - {@link searchJobSkillTerms} is the ONE typeahead read (`/api/job-skills`).
 * - {@link lookupJobSkillTermDisplays} is the ONE exact read — the
 *   natural-language interpretation seam's vocabulary choke.
 * - {@link rebuildJobSkillTerms} counts every word again from a full walk,
 *   for tests whose postings came from raw SQL, and is the migration
 *   backfill's runtime twin. No production path needs it. It sits under the
 *   SAME lock, so a rebuild and a recount never interleave.
 */

/**
 * The vocabulary's ONE advisory-lock statement. The key is the
 * vocabulary, not the term: a posting listing thousands of words takes one
 * lock (the shared lock table is sized from `max_locks_per_transaction`
 * across all connections, and a per-term key grew with the posting), two
 * transactions recounting any overlapping words
 * serialize exactly as a per-term key would, and the rebuild can take the
 * same key. `pg_advisory_xact_lock` releases at commit, so every taker must
 * be inside a transaction — the parameter types say so.
 */
const jobSkillTermsLock = sql`SELECT pg_advisory_xact_lock(hashtextextended('job-skill-terms', 42))`;

/**
 * Re-census the vocabulary rows for the given skill names INSIDE the caller's
 * transaction, after the `jobs` row it changed was written. The parameter is
 * a {@link Transaction} on purpose: `pg_advisory_xact_lock` is a silent no-op
 * on a pool connection, and the lock is the whole guarantee. Two statements,
 * whatever the number of names:
 *
 * 1. {@link jobSkillTermsLock} — the vocabulary's ONE advisory lock. Two
 *    transactions recounting the same word serialize, and the later one's
 *    census runs on a snapshot that already sees the earlier commit (READ
 *    COMMITTED takes a fresh snapshot per statement), so a concurrent
 *    unpublish pair cannot leave a stale `job_count` behind.
 * 2. One statement over the names as an array: fold each with the SQL
 *    `mw_normalize_skill_term`, keep the FIRST spelling per key
 *    (`DISTINCT ON` over the array's ordinality), count the published
 *    postings listing each key with the search band's own containment
 *    (`mw_normalized_job_skill_names(posting) @> …`, the `jobWithinSkills`
 *    predicate over `jobs_skill_names_idx`, spelled here with the SQL fold —
 *    importing `job-frame.ts` would close an import cycle through
 *    `candidate-profile.ts`), DELETE the rows
 *    whose count is zero and upsert the rest (`display` keeps the stored
 *    spelling: the `ON CONFLICT` set carries `job_count` only) — the table
 *    holds only words a published posting lists today. Whether one of those
 *    jobs recruits is the reads' question ({@link listedByRecruitingJobSql}).
 *
 * Names that fold to nothing are dropped before the round trip; an input
 * with no key left returns without touching the database.
 */
export async function recountJobSkillTerms(
  db: Transaction,
  names: readonly string[],
): Promise<void> {
  const byKey = new Map<string, string>();
  for (const name of names) {
    // The TS twin only gates degenerate input; the stored key is the SQL fold.
    const key = normalizeSkillTerm(name);
    if (key === "" || byKey.has(key)) continue;
    byKey.set(key, name);
  }
  if (byKey.size === 0) return;
  await db.execute(jobSkillTermsLock);
  await db.execute(sql`
    WITH keyed AS (
      SELECT DISTINCT ON (normalized) normalized, name AS display
      FROM (
        SELECT
          public.mw_normalize_skill_term(listed.name) AS normalized,
          listed.name,
          listed.ordinality
        FROM unnest(${sql.param([...byKey.values()])}::text[])
          WITH ORDINALITY AS listed(name, ordinality)
      ) AS folded
      WHERE normalized <> ''
      ORDER BY normalized, ordinality
    ),
    counted AS (
      SELECT
        keyed.normalized,
        keyed.display,
        (
          SELECT count(*)::int FROM ${jobs}
          WHERE ${jobs.publishedAt} IS NOT NULL
            AND mw_normalized_job_skill_names(${jobs.posting}) @> ARRAY[keyed.normalized]
        ) AS job_count
      FROM keyed
    ),
    pruned AS (
      DELETE FROM job_skill_terms
      WHERE normalized IN (SELECT normalized FROM counted WHERE job_count = 0)
    )
    INSERT INTO job_skill_terms (normalized, display, job_count)
    SELECT normalized, display, job_count FROM counted WHERE job_count > 0
    ON CONFLICT (normalized) DO UPDATE
      SET job_count = excluded.job_count
  `);
}

export interface SearchJobSkillTermsInput {
  query: string;
  /** Result cap; default 10 (the typeahead slice). The route owns clamping. */
  limit?: number;
}

/**
 * True while a published job that recruits lists the word, by the same three
 * conditions the search list reads. The person's other conditions and an
 * excluded organization can still leave nothing to find. It reads the jobs as
 * they are now, so a stop or a reopening needs no recount.
 */
function listedByRecruitingJobSql(normalized: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${jobs}
    WHERE ${jobs.publishedAt} IS NOT NULL
      AND mw_normalized_job_skill_names(${jobs.posting}) @> ARRAY[${normalized}]
      AND ${jobRecruitingSql()}
  )`;
}

/**
 * The `searchSkillTerms` twin over the public-job vocabulary — the same
 * SKILLS-shaped match (ASCII queries match the flat prefix OR a display word
 * start; other scripts match as a flat substring) and the same order (prefix
 * hits first, then census desc as an ordering-only use, then `normalized`
 * asc). No k-threshold; `job_count > 0` is a second fence beside the write
 * choke's DELETE, never a policy. Returns spellings only.
 *
 * Only words a recruiting job lists ({@link listedByRecruitingJobSql}), left
 * out before the limit. The matching words are sorted in a subquery and
 * checked in that order outside it, so the database stops once the limit
 * is filled. With the check beside the match it would look up the jobs of
 * every matching word first, which took seconds for one letter while
 * `jobs_skill_names_idx` held a long pending list.
 */
export async function searchJobSkillTerms(
  db: AnyDb,
  { query, limit = SEARCH_DEFAULT_LIMIT }: SearchJobSkillTermsInput,
): Promise<TermAggregateHit[]> {
  const normalized = normalizeSkillTerm(query);
  if (normalized === "") return [];
  const prefix = `${escapeLikePattern(normalized)}%`;
  const isAsciiQuery = ASCII_QUERY_PATTERN.test(normalized);
  const matchFilter = isAsciiQuery
    ? sql`(${jobSkillTerms.normalized} LIKE ${prefix} OR ${jobSkillTerms.display} ~* ${`\\m${normalized}`})`
    : sql`${jobSkillTerms.normalized} LIKE ${`%${escapeLikePattern(normalized)}%`}`;
  const matched = db
    .select({
      normalized: jobSkillTerms.normalized,
      display: jobSkillTerms.display,
      jobCount: jobSkillTerms.jobCount,
      isPrefixHit: sql<boolean>`${jobSkillTerms.normalized} LIKE ${prefix}`.as("is_prefix_hit"),
    })
    .from(jobSkillTerms)
    .where(sql`${jobSkillTerms.jobCount} > 0 AND ${matchFilter}`)
    .orderBy((word) => [desc(word.isPrefixHit), desc(word.jobCount), asc(word.normalized)])
    .as("matched");
  return await db
    .select({ display: matched.display })
    .from(matched)
    .where(listedByRecruitingJobSql(sql`${matched.normalized}`))
    .orderBy(desc(matched.isPrefixHit), desc(matched.jobCount), asc(matched.normalized))
    .limit(limit);
}

/**
 * The `lookupSkillTermDisplays` twin over the public-job vocabulary: one exact
 * batch lookup over caller-normalized keys (`normalizeSkillTerm` output — this
 * function never re-normalizes), answering `Map<normalized, display>` in a
 * single SELECT. This is how the interpretation seam turns a surface word into
 * a chip: only a normalized-EXACT row counts ("go" never answers "Google"),
 * and only while a recruiting job lists it ({@link listedByRecruitingJobSql}),
 * so a word no such job lists — or a hallucinated one — cannot
 * become a chip. No k-threshold (public postings are public information);
 * `job_count > 0` is the same second fence `searchJobSkillTerms` keeps. Empty
 * input answers an empty Map without touching the database.
 */
export async function lookupJobSkillTermDisplays(
  db: AnyDb,
  normalizedKeys: readonly string[],
): Promise<Map<string, string>> {
  if (normalizedKeys.length === 0) return new Map();
  const rows = await db
    .select({ normalized: jobSkillTerms.normalized, display: jobSkillTerms.display })
    .from(jobSkillTerms)
    .where(
      and(
        gt(jobSkillTerms.jobCount, 0),
        inArray(jobSkillTerms.normalized, [...normalizedKeys]),
        listedByRecruitingJobSql(sql`${jobSkillTerms.normalized}`),
      ),
    );
  return new Map(rows.map((row) => [row.normalized, row.display]));
}

/**
 * Rebuild the vocabulary from a full walk over PUBLISHED postings: re-census
 * every listed term, drop rows no published posting lists anymore, and keep
 * the stored `display` of surviving rows. The two enumerations are the ones
 * `mw_normalized_job_skill_names` (0240) folds; the fold is the same scalar
 * by reference. Set-based and idempotent — the same statement as migration
 * 0241's backfill, so the deploy-time seed and this walk agree by
 * construction. Runs in its own transaction under {@link jobSkillTermsLock}: a recount in
 * flight makes the walk wait for its commit, and a
 * walk in flight makes the recount wait, so the walk can neither write a
 * pre-recount snapshot back over the recount's rows nor deadlock with it on
 * row locks. The migration's one-shot backfill stays lock-free — no choke
 * runs while it does.
 */
export async function rebuildJobSkillTerms(db: AnyDb): Promise<{ terms: number }> {
  return await withTransaction(db, async (tx) => {
    await tx.execute(jobSkillTermsLock);
    const result = await tx.execute(sql`
    WITH stated AS (
      SELECT
        public.mw_normalize_skill_term(listed.name) AS normalized,
        mode() WITHIN GROUP (ORDER BY listed.name) AS display,
        count(DISTINCT listed.job_id)::int AS job_count
      FROM (
        SELECT j.id AS job_id, skill #>> '{}' AS name
        FROM jobs j,
          LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(j.posting -> 'skills') = 'array'
                 THEN j.posting -> 'skills' ELSE '[]'::jsonb END
          ) AS skill
        WHERE j.published_at IS NOT NULL AND jsonb_typeof(skill) = 'string'
        UNION ALL
        SELECT j.id AS job_id, requirement ->> 'name' AS name
        FROM jobs j,
          LATERAL jsonb_array_elements(
            CASE WHEN jsonb_typeof(j.posting -> 'skillRequirements') = 'array'
                 THEN j.posting -> 'skillRequirements' ELSE '[]'::jsonb END
          ) AS requirement
        WHERE j.published_at IS NOT NULL
          AND jsonb_typeof(requirement) = 'object'
          AND jsonb_typeof(requirement -> 'name') = 'string'
      ) AS listed
      WHERE public.mw_normalize_skill_term(listed.name) <> ''
      GROUP BY 1
    ),
    pruned AS (
      DELETE FROM job_skill_terms
      WHERE normalized NOT IN (SELECT normalized FROM stated)
    )
    INSERT INTO job_skill_terms (normalized, display, job_count)
    SELECT normalized, display, job_count FROM stated
    ON CONFLICT (normalized) DO UPDATE
      SET job_count = excluded.job_count
    RETURNING normalized
  `);
    return { terms: result.rows.length };
  });
}
