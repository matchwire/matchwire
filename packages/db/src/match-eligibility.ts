import {
  ACTIVE_CANDIDACY_STATES,
  CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS,
  DISCLOSING_MOBILITY_KINDS,
  type DisclosureContext,
  REMOTE_MODE_LEVEL_RANGES,
} from "@matchwire/schema";
import { and, eq, type SQL, sql } from "drizzle-orm";
import { textArray } from "./candidate-decisions";
import { officeFrequencyOrdinalSql } from "./candidate-profile";
import { UUID_PATTERN } from "./ids";
import {
  postingAnnualAmountSql,
  postingHasAnnualSalarySql,
  postingLocationListSql,
  postingSalaryCurrencySql,
} from "./job-frame";
import { jobRecruitingSql } from "./job-recruitment";
import { jobStaffVisibilitySql } from "./job-visibility";
import { declineVisibleSql } from "./match-declines";
import {
  candidacies,
  candidatePrivateConditions,
  candidateRefusals,
  jobConditions,
  jobs,
  matchDeclines,
  occupations,
  organizationKnownNames,
  organizations,
  orgMemberships,
  persons,
  requisitions,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

const NEVER_MATCHING_PERSON_ID = "00000000-0000-0000-0000-000000000000";

/**
 * The engine eligibility seam (ADR-0136): the ONE SQL predicate the matching
 * engine composes into BOTH directions' counterpart loads, so every serve
 * path inherits the rules from engine internals — no serve path has a
 * parameter, and none may be added. The one optional field
 * ({@link MatchEligibilityAxes.personCameThemselves}) belongs to the proposal
 * path, which serves nobody. Excluded counterparts drop at load time, BEFORE the
 * impressions write (the ADR-0072 vanished-between-phases path; the result
 * may under-fill the limit). Eligibility is not a ranking stage: composing
 * here never touches the ranker version grammar.
 *
 * Composed rules:
 *
 * - **Recruiting job, BOTH directions** (ADR-0136): a job on hold, filled or
 *   closed is served to nobody and nobody is served for it
 *   ({@link jobRecruitingSql}). It is a fact of the job and of no person, so
 *   {@link countMatchExclusions} counts no one under it.
 * - **Single active engine match per organization × person** (ADR-0136):
 *   while a person holds an ACTIVE candidacy with an organization, the
 *   engine proposes no OTHER job of that organization in either direction.
 *   The seat's own job stays eligible (the one match IS that pursuit), and
 *   any terminal transition makes the predicate true again. Candidacy
 *   opens only on a mutual pair (ADR-0135; the person's own designation
 *   gates their expression of interest — `recordInterestCore`'s `refused_organization`), so a
 *   concurrent same-organization ACTIVE pair can only come
 *   from the employer's own proposals.
 * - **Candidate refusal, BOTH directions** (ADR-0137): an active
 *   `candidate_refusals` row drops the (person, organization) pair from
 *   every serve — the refusal is the person's own knowledge, so it gates
 *   both ways, and it stays INVISIBLE on the employer side (no exclusion
 *   count, no wire trace; see {@link MATCH_EXCLUSION_REASONS}).
 * - **Derived current employer, BOTH directions** (ADR-0205
 *   revised): a work-history entry with `current: true` whose `name` is a
 *   CERTAIN match (ADR-0203 decision 3 — core equal, non-empty, legal forms not
 *   disagreeing) of the organization's official name or a declared known
 *   name drops the pair. No row is written anywhere: the derivation is
 *   computed from the resume at every evaluation, so editing the entry
 *   (ending the tenure) takes effect at the next serve with nothing to
 *   revoke. `current: true` is the ONE signal — a legacy entry missing both
 *   `endDate` and `current` derives nothing (its self-heal is the write
 *   boundary's job). The certain match completes in SQL (`mw_company_name_*`
 *   twins, migrations 0173/0185); like the refusal it is uncounted and
 *   invisible on the employer side.
 * - **Reasoned employer decline, job→persons ONLY** (ADR-0137): an active
 *   `match_declines` row withholds the person from the org's serve —
 *   org-wide for `company_unfit`, the declined job only for the other kinds,
 *   `timing_not_now` only while `now() < resume_at` (the serve-time date
 *   check; waiting is DB state, ADR-0080). The candidate-facing direction is
 *   NEVER gated by a decline: a vanishing job would be the one observation
 *   channel for exactly the fact that must stay imperceptible — the
 *   direction axis below is engine-internal, never caller input.
 * - **Profile material, BOTH directions** (ADR-0151 revised): a person whose stored profile has neither a
 *   work-history nor an education entry (skills / certificates / languages
 *   alone do not count) enters no NEW matching — job→persons drops the person from the serve, person→jobs
 *   serves them nothing. {@link candidateProfileMaterialSql} is the
 *   hand-mirror of the canonical `candidateProfileMatchReadiness`
 *   (`@matchwire/schema`); its key list derives from the same locked section
 *   vocabulary, and the db-int matrix suite pins the two judgments
 *   equivalent over real rows. Existing engagements and rooms are untouched —
 *   this gates the counterpart LOAD only, the same read-time seat as every
 *   other rule here.
 * - **Desired locations, BOTH directions**: a person whose stored
 *   `desiredLocations` is absent (the one "not yet set" spelling — the 0172
 *   normalization removed the stored `[]` shape, and the arm still treats a
 *   raw `[]` as unset) enters no NEW matching — job→persons drops the
 *   person, person→jobs serves them nothing.
 *   {@link candidateDesiredLocationsSql} is the hand-mirror of the canonical
 *   `deriveCandidateAgentRunState`'s `hasDesiredLocations` interlock
 *   (`@matchwire/schema`); the db-int matrix suite pins the two judgments
 *   equivalent over real rows. Existing engagements and rooms are untouched.
 * - **Intentions, job→persons ONLY** (ADR-0165): a person who wants neither
 *   a new job nor side work, or who has not chosen, is outside matching and
 *   drops from every organization's serve.
 *   {@link candidateMatchingIntentSql} is the hand-mirror of
 *   `deriveMatchingLens(...) !== null` (`@matchwire/schema`); the db-int
 *   matrix suite pins the two judgments equivalent over real rows. A person
 *   open to side work stays in the serve of every job. The person→jobs
 *   direction reads the intentions in its callers. Like the refusal the rule
 *   is uncounted and invisible on the employer side. The proposal writer
 *   lifts it for a person who came to the organization themselves
 *   ({@link MatchEligibilityAxes.personCameThemselves}).
 * - **Private-condition `reject`, BOTH directions** (ADR-0167): a
 *   person's LIVE compiled `reject` rule (`candidate_private_conditions`,
 *   `auto` ∧ `enabled` ∧ `kind = 'reject'`) whose EVERY predicate is
 *   definitely true of the served posting drops the pair — the SQL twin of
 *   `rejectRuleOutcome === "reject"` ({@link privateConditionRejectSql}),
 *   pinned equivalent to the TS fold by the db-int matrix and property
 *   suites. An undisclosed posting axis never fires a rule (`unknown` folds
 *   to "not true").
 *   Like the refusal it is the person's own knowledge, so it gates both
 *   ways, and it is uncounted and invisible on the employer side — the
 *   proposal picker's generic refusal is this rule reaching the employer as
 *   an unexplained no (product canon §3 4.).
 * - **Job-condition `reject`, job→persons ONLY** (ADR-0167): the
 *   served job's LIVE compiled rule (`job_conditions`, `auto` ∧
 *   `enabled`; rejecting is its only effect) whose EVERY predicate is definitely true
 *   of the person's REGISTERED preferences drops the person from that job's
 *   serve — the SQL twin of `judgeCandidateAgainstJobConditions === "reject"`
 *   ({@link jobConditionRejectSql}), pinned equivalent by its own db-int
 *   matrix and property suites. An unregistered axis never fires. It is the
 *   ORGANIZATION's knowledge, so it gates one way and is COUNTED
 *   (`job_rule_hit`): the candidate-facing serve is never gated by it — a
 *   vanishing job would be the observation channel for the organization's
 *   private condition, the decline's posture — while on the employer side the
 *   drop is the staff's own rule at work, and the proposal picker's
 *   generic refusal gives no reason here either.
 */
export interface MatchEligibilityAxes {
  /**
   * The served job's organization, as a SQL expression — a bound parameter
   * (job→persons: the serve context's organization) or a column reference
   * (person→jobs: the counterpart job row's own organization).
   */
  organizationId: SQL;
  /** The person axis of the pair — column reference or bound parameter. */
  personId: SQL;
  /**
   * The job being served — the posting under evaluation at every
   * composition point (the counterpart row's own id in person→jobs, the
   * bound serve id in job→persons): the ONE seat the candidacy rule never
   * excludes, and the posting the posting-reading rules (the
   * private-condition reject) evaluate.
   */
  servedJobId: SQL;
  /**
   * Which way the engine is serving — an ENGINE-INTERNAL axis set by the two
   * `matchCounterparts` call sites, never a caller parameter (the decline
   * gate's direction asymmetry is ADR-0137's core, so no serve path can opt
   * a direction in or out).
   */
  direction: MatchServeDirection;
  /**
   * job→persons only: the person started the relationship with this
   * organization and it still stands, so the intentions rule does not apply
   * (ADR-0143). Only the proposal path sets it, from the pair's own records.
   * The engine never does, and an absent value is the strict rule.
   */
  personCameThemselves?: boolean;
}

/** The two serve directions, as the engine names them. */
export type MatchServeDirection = "person->jobs" | "job->persons";

/**
 * True ⇔ the stored resume JSONB carries at least one work-history or
 * education entry — the SQL mirror of `candidateProfileMatchReadiness`
 * (`@matchwire/schema`; two sections). The section
 * keys are the CANONICAL locked vocabulary, never a hand-typed list, so
 * changing the gate's sections is one edit on the schema side (the 5→2
 * narrowing changed nothing here); the semantic mirror (array non-emptiness, absent =
 * empty) is still fixed by the db-int TS↔SQL matrix test, the same treatment
 * as the `employments`-style CHECK pairs.
 */
export function candidateProfileMaterialSql(resume: SQL): SQL {
  return sql`(${sql.join(
    CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS.map(
      // The key is inlined (sql.raw), never a bound parameter: `jsonb -> ?`
      // is ambiguous between the text and integer operators, and the values
      // come from the compile-time locked vocabulary, not from input.
      (section) =>
        sql`jsonb_array_length(coalesce(${resume} -> ${sql.raw(`'${section}'`)}, '[]'::jsonb)) > 0`,
    ),
    sql` OR `,
  )})`;
}

/**
 * True ⇔ the stored resume JSONB carries at least one desired work location —
 * the SQL hand-mirror of the `hasDesiredLocations` interlock in
 * `deriveCandidateAgentRunState` (`@matchwire/schema`), where the TS
 * side derives `(profile?.desiredLocations?.length ?? 0) > 0`. Absent and a
 * raw `[]` (a shape only a raw write can store after the 0172 normalization)
 * both read as unset, matching the TS derivation's treatment; the db-int
 * TS↔SQL matrix test pins the equivalence — the same treatment as
 * {@link candidateProfileMaterialSql}.
 */
export function candidateDesiredLocationsSql(resume: SQL): SQL {
  return sql`jsonb_array_length(coalesce(${resume} -> 'desiredLocations', '[]'::jsonb)) > 0`;
}

/**
 * True ⇔ the stored intentions keep the person in matching — the SQL
 * hand-mirror of `deriveMatchingLens(...) !== null` (`@matchwire/schema`): an
 * outward job-change intention, or an open side-job desire. An absent or
 * unknown value is not outward. It reads `mobility`, as the function does,
 * never the stored `openToWork`.
 */
export function candidateMatchingIntentSql(resume: SQL): SQL {
  return sql`(
    coalesce(${resume} ->> 'mobility' = ANY(${textArray(DISCLOSING_MOBILITY_KINDS)}), false)
    OR coalesce(${resume} ->> 'sideJobDesire' = 'open', false)
  )`;
}

/**
 * True ⇔ ONE compiled private-condition predicate
 * (`conditionRulePredicateSchema`, `@matchwire/schema`) is DEFINITELY true of
 * the posting expression — the SQL twin of
 * `evaluateConditionPredicate(posting, predicate, names) === "true"`. The
 * three values collapse to two on purpose: the engine asks only "definitely
 * true" (the reject fires, the relaxation applies) against everything else, so
 * `false` and `unknown` (an undisclosed axis — the arm yields NULL, or an
 * EXISTS over nothing) both read as "not true" once the caller folds the arm through
 * `coalesce(…, false)`. Per axis, each the twin of the TS arm:
 *
 * - `occupation` — {@link occupationSurfacesContainTermSql} over the
 *   posting's `occupations` (each reference's NUMBER, joined to its
 *   `occupations` row's four display names). No `occupations` key is unknown
 *   (NULL); an empty array is false, exactly as the TS arm.
 * - `remote` / `employmentType` — exact set membership of the posting's value
 *   in the rule's `anyOf` (`includes`); an absent value is unknown (NULL).
 * - `location` — the read-through list (`postingLocationListSql`, the
 *   `jobLocationsOf` twin) overlapping ANY rule entry
 *   ({@link locationEntriesOverlapSql}) — the ON-SITE arm only
 *   (`onSiteWithinLocations`), never the frame's remote reach.
 * - `annualSalary` — the frame's one annualization (`postingAnnualAmountSql`:
 *   upper bound else lower, MONTH×12, HOUR never comparable) under the rule's
 *   currency, `gte` / `lt` against the amount; no comparable figure is unknown.
 *
 * `predicate` and `posting` are raw expressions (`mw_pred`,
 * `mw_reject_job.posting`, `jobs.posting`), inlined per use — never bound
 * parameters.
 */
function conditionPredicateTrueSql(predicate: SQL, posting: SQL): SQL {
  const anyOf = sql`${predicate} -> 'anyOf'`;
  return sql`CASE ${predicate} ->> 'field'
    WHEN 'occupation' THEN (
      CASE WHEN jsonb_typeof(${posting} -> 'occupations') = 'array' THEN ${occupationSurfacesContainTermSql(
        sql`${posting} -> 'occupations'`,
        sql`${predicate} -> 'anyOfTerms'`,
      )} END
    )
    WHEN 'remote' THEN ${anyOf} ? (${posting} ->> 'remote')
    WHEN 'employmentType' THEN ${anyOf} ? (${posting} ->> 'employmentType')
    WHEN 'location' THEN ${locationEntriesOverlapSql(postingLocationListSql(posting), anyOf)}
    WHEN 'annualSalary' THEN (
      ${postingHasAnnualSalarySql(posting)}
      AND ${postingSalaryCurrencySql(posting)} = ${predicate} ->> 'currency'
      AND CASE ${predicate} ->> 'op'
        WHEN 'gte' THEN ${postingAnnualAmountSql(posting)} >= (${predicate} ->> 'amount')::numeric
        WHEN 'lt' THEN ${postingAnnualAmountSql(posting)} < (${predicate} ->> 'amount')::numeric
      END
    )
  END`;
}

/**
 * True ⇔ EVERY predicate in `predicates` (a JSONB array) is definitely true of the posting, and true for an
 * empty array: the SQL twin of `triAll(…) === "true"`. A `reject` rule's `when` and a relax rule's `scope`
 * share it. Coalesce a missing value to false before negation. Otherwise SQL drops the unknown comparison
 * from the inner query, and a job that disclosed nothing would meet every predicate.
 */
export function conditionPredicatesAllTrueSql(predicates: SQL, posting: SQL): SQL {
  return sql`NOT EXISTS (
    SELECT 1 FROM jsonb_array_elements(${predicates}) AS mw_pred
    WHERE NOT coalesce(${conditionPredicateTrueSql(sql.raw("mw_pred"), posting)}, false)
  )`;
}

/**
 * True ⇔ ANY occupation reference in `surfaces` (a JSONB array of `{ id, name? }`,
 * ADR-0237 — a posting's `occupations` and a person's `desiredOccupations`
 * share the shape) names an `occupations` row ANY of whose four display names
 * (`name_en` / `name_ja` / `name_zh_hans` / `name_zh_hant`) contains ANY term of
 * `terms` (a JSONB array of strings) after `mw_normalize_occupation` (migration
 * 0222, the twin of `normalizeOccupationQuery`) on both sides —
 * `String.prototype.includes` over the normalized pair. The reference is read
 * by its NUMBER, never by its stored `name`: the inner lateral join on the row's
 * primary key (the `id` cast under a shape guard, so a non-uuid string is "no
 * row", not a cast error) drops a reference whose row is gone, which the
 * `coalesce(…, false)` seat reads as "not true" — the same side the TS twin
 * `occupationNamesContainTerm` lands its `unknown` on. `unnest` over the four
 * columns keeps one `strpos` (a `||` concatenation would match across a column
 * boundary). EXISTS over an empty array is false. Shared by both predicate
 * twins so the fold has one spelling.
 *
 * Each `OFFSET 0` stops the planner from merging a subquery into the query around
 * it. Keep them all. Without them the answer stays the same and only the cost grows:
 *
 * - The one on `mw_surface` and the one on `mw_word` normalize each name and each
 *   term once per test. Merging one of them normalizes its side again for every pair.
 * - The one inside the `LATERAL` reads each referenced row by its primary key. A
 *   merged lookup let PostgreSQL 16 read the whole `occupations` table for each test.
 */
function occupationSurfacesContainTermSql(surfaces: SQL, terms: SQL): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM (
      SELECT mw_normalize_occupation(mw_name) AS key
      FROM jsonb_array_elements(${surfaces}) AS mw_occupation
      CROSS JOIN LATERAL (
        SELECT mw_occupation_match.*
        FROM ${occupations} AS mw_occupation_match
        WHERE mw_occupation_match.id = (
          CASE WHEN (mw_occupation ->> 'id') ~* ${UUID_PATTERN.source}
            THEN (mw_occupation ->> 'id')::uuid
          END
        )
        OFFSET 0
      ) AS mw_occupation_row,
      unnest(ARRAY[
        mw_occupation_row.name_en,
        mw_occupation_row.name_ja,
        mw_occupation_row.name_zh_hans,
        mw_occupation_row.name_zh_hant
      ]) AS mw_name
      OFFSET 0
    ) AS mw_surface,
    (
      SELECT mw_normalize_occupation(mw_term) AS key
      FROM jsonb_array_elements_text(${terms}) AS mw_term
      OFFSET 0
    ) AS mw_word
    WHERE strpos(mw_surface.key, mw_word.key) > 0
  )`;
}

/**
 * Match identical location codes and country-region pairs in either order. Both lists
 * contain validated codes, so a country prefix identifies its regions. Keep this
 * consistent with `onSiteWithinLocations`.
 */
function locationEntriesOverlapSql(list: SQL, entries: SQL): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(${list}) AS mw_location,
         jsonb_array_elements_text(${entries}) AS mw_entry
    WHERE mw_location = mw_entry
      OR (strpos(mw_location, '-') = 0 AND starts_with(mw_entry, mw_location || '-'))
      OR (strpos(mw_entry, '-') = 0 AND starts_with(mw_location, mw_entry || '-'))
  )`;
}

function modeWhenClause(mode: string, range: readonly [lo: number, hi: number], end: 0 | 1) {
  return sql`WHEN ${sql.raw(`'${mode}'`)} THEN ${sql.raw(String(range[end]))}`;
}

/**
 * True ⇔ ONE compiled job-condition predicate (the same
 * `conditionRulePredicateSchema`) is DEFINITELY true of the person's
 * REGISTERED preferences in the resume expression — the SQL twin of
 * `evaluateJobConditionPredicate(profile, predicate, names) === "true"`
 * (`@matchwire/schema`). The same two-valued collapse as
 * {@link conditionPredicateTrueSql}: `false` and `unknown` (an axis the person
 * has not registered — NULL here) both read "not true" once folded through
 * `coalesce(…, false)`. Per axis, each the twin of the TS arm:
 *
 * - `occupation` — {@link occupationSurfacesContainTermSql} over
 *   `desiredOccupations` (each reference's number joined to its row's four
 *   display names); absent, non-array AND EMPTY (any occupation) are
 *   unknown — the OPPOSITE of the posting side, where `[]` is false.
 * - `remote` — CONTAINMENT: every ordinal from `desiredOfficeFrequency.min`
 *   to `.max` lies in some `anyOf` mode's interval, the intervals generated
 *   from the shared `REMOTE_MODE_LEVEL_RANGES`; either end absent or out of
 *   vocabulary (NULL ordinal) is unknown — the ordinal non-NULL test sits in
 *   the subquery's WHERE so a NULL bound can never make `generate_series`
 *   empty and the inner NOT EXISTS vacuously true.
 * - `employmentType` — any `desiredEmploymentTypes` entry in `anyOf`; a
 *   non-array is unknown.
 * - `location` — {@link locationEntriesOverlapSql} over `desiredLocations`;
 *   absent or empty is unknown.
 * - `annualSalary` — the FIRST `desiredSalaries` row in the rule's currency
 *   (`resolveDesiredSalaryRows(...).find`, so ordinality orders the pick),
 *   comparing its `min` under `gte` / `lt`; no row in that currency is a
 *   scalar subquery over nothing, i.e. unknown.
 *
 * `predicate` and `resume` are raw expressions (`mw_job_pred`,
 * `mw_job_rule_person.resume`), inlined per use — never bound parameters.
 * Corrupt data yields NULL (never fires), never a crash.
 */
function candidatePredicateTrueSql(predicate: SQL, resume: SQL): SQL {
  const anyOf = sql`${predicate} -> 'anyOf'`;
  const desiredOccupations = sql`${resume} -> 'desiredOccupations'`;
  const locations = sql`${resume} -> 'desiredLocations'`;
  const types = sql`${resume} -> 'desiredEmploymentTypes'`;
  const salaries = sql`${resume} -> 'desiredSalaries'`;
  // The mode → interval CASEs are generated from the compile-time locked
  // table and inlined (sql.raw), like the section keys of
  // `candidateProfileMaterialSql`: the values come from the vocabulary, not
  // from input. A mode outside it yields NULL bounds — covers no level.
  const modeBound = (end: 0 | 1) =>
    sql`(CASE mw_mode ${sql.join(
      Object.entries(REMOTE_MODE_LEVEL_RANGES).map(([mode, range]) =>
        modeWhenClause(mode, range, end),
      ),
      sql` `,
    )} END)`;
  return sql`CASE ${predicate} ->> 'field'
    WHEN 'occupation' THEN (
      CASE WHEN jsonb_typeof(${desiredOccupations}) = 'array' AND jsonb_array_length(${desiredOccupations}) > 0
        THEN ${occupationSurfacesContainTermSql(desiredOccupations, sql`${predicate} -> 'anyOfTerms'`)} END
    )
    WHEN 'remote' THEN (
      SELECT NOT EXISTS (
        SELECT 1 FROM generate_series(mw_wish.lo, mw_wish.hi) AS mw_level
        WHERE NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(${anyOf}) AS mw_mode
          WHERE mw_level BETWEEN ${modeBound(0)} AND ${modeBound(1)}
        )
      )
      FROM (
        SELECT ${officeFrequencyOrdinalSql(sql`${resume} #>> '{desiredOfficeFrequency,min}'`)} AS lo,
               ${officeFrequencyOrdinalSql(sql`${resume} #>> '{desiredOfficeFrequency,max}'`)} AS hi
      ) AS mw_wish
      WHERE mw_wish.lo IS NOT NULL AND mw_wish.hi IS NOT NULL
    )
    WHEN 'employmentType' THEN (
      CASE WHEN jsonb_typeof(${types}) = 'array' THEN EXISTS (
        SELECT 1 FROM jsonb_array_elements_text(${types}) AS mw_wanted_type
        WHERE ${anyOf} ? mw_wanted_type
      ) END
    )
    WHEN 'location' THEN (
      CASE WHEN jsonb_typeof(${locations}) = 'array' AND jsonb_array_length(${locations}) > 0
        THEN ${locationEntriesOverlapSql(locations, anyOf)} END
    )
    WHEN 'annualSalary' THEN (
      SELECT CASE ${predicate} ->> 'op'
        WHEN 'gte' THEN (mw_salary_row.value ->> 'min')::numeric >= (${predicate} ->> 'amount')::numeric
        WHEN 'lt' THEN (mw_salary_row.value ->> 'min')::numeric < (${predicate} ->> 'amount')::numeric
      END
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${salaries}) = 'array' THEN ${salaries} ELSE '[]'::jsonb END)
        WITH ORDINALITY AS mw_salary_row
      WHERE mw_salary_row.value ->> 'currency' = ${predicate} ->> 'currency'
      ORDER BY mw_salary_row.ordinality
      LIMIT 1
    )
  END`;
}

/**
 * True ⇔ one of the served job's LIVE rules (`job_conditions`:
 * `classification = 'auto'`, `enabled`) DEFINITELY matches the person's
 * registered preferences. Rejecting is the only effect of a job's rule, so
 * the rule names no effect and the predicate reads its `when` alone —
 * the SQL twin of
 * `judgeCandidateAgainstJobConditions(profile, enabledJobConditionRules) === "reject"`
 * (`@matchwire/schema`), the mirror of
 * {@link privateConditionRejectSql} with the two axes swapped: the rules hang
 * off the JOB, the predicates read the PERSON. Read in SQL for the same
 * reasons — the seam it composes into is SQL, and job→persons needs a
 * DIFFERENT person's resume per counterpart row. The conjunction is the same
 * inner double NOT EXISTS with `coalesce(…, false)`, so an unregistered axis
 * (NULL) never completes a rule; `unknown` and `false` are not told apart —
 * the three-valued reading belongs to the TS judge and the comparison table, never to the
 * engine. Composed into {@link matchEligibilitySql}'s
 * job→persons branch (so every job→persons serve and the proposal picker's
 * `proposableJobIds` inherit it) and mirrored by hand as the `job_rule_hit`
 * arm of {@link countMatchExclusions}.
 *
 * Distinct `mw_job_*` aliases for the same reason as every gate (the outer
 * loads select FROM `persons` / FROM `jobs`). A served job that does not exist,
 * or carries no rows, reads false; a paused row, a non-`auto` row (which
 * carries no rule by the table's CHECK) contributes nothing — the same reading
 * as `enabledJobConditionRules`. No index: the job's own rows
 * (≤ `JOB_CONDITION_ROWS_MAX`) against ONE person per pair evaluation.
 */
export function jobConditionRejectSql(axes: { personId: SQL; servedJobId: SQL }): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM ${jobConditions} AS mw_job_rule
    JOIN ${persons} AS mw_job_rule_person ON mw_job_rule_person.id = ${axes.personId}
    WHERE mw_job_rule.job_id = ${axes.servedJobId}
      AND mw_job_rule.classification = 'auto'
      AND mw_job_rule.enabled
      AND NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(mw_job_rule.rule -> 'when') AS mw_job_pred
        WHERE NOT coalesce(${candidatePredicateTrueSql(sql.raw("mw_job_pred"), sql.raw("mw_job_rule_person.resume"))}, false)
      )
  )`;
}

/**
 * Match only enabled automatic rejection rules whose entire conjunction is definitely
 * true ({@link conditionPredicatesAllTrueSql}). Keep this equivalent to
 * `rejectRuleOutcome`. Resolve each person's rules inside SQL and use distinct aliases
 * because outer queries also read people or jobs. A missing job must never trigger
 * rejection.
 */
export function privateConditionRejectSql(axes: { personId: SQL; servedJobId: SQL }): SQL {
  return sql`EXISTS (
    SELECT 1
    FROM ${candidatePrivateConditions} AS mw_reject_rule
    JOIN ${jobs} AS mw_reject_job ON mw_reject_job.id = ${axes.servedJobId}
    WHERE mw_reject_rule.person_id = ${axes.personId}
      AND mw_reject_rule.classification = 'auto'
      AND mw_reject_rule.enabled
      AND mw_reject_rule.rule ->> 'kind' = 'reject'
      AND ${conditionPredicatesAllTrueSql(sql`mw_reject_rule.rule -> 'when'`, sql.raw("mw_reject_job.posting"))}
  )`;
}

/**
 * True ⇔ the (organization, person) pair is eligible for the served job —
 * the predicate both `matchPersonsForJob` and `matchJobsForPerson` AND into
 * their counterpart load WHERE. See the module doc for the composed rules.
 */
export function matchEligibilitySql(axes: MatchEligibilityAxes): SQL {
  const gates: SQL[] = [
    jobRecruitingSql({ id: axes.servedJobId, organizationId: axes.organizationId }),
    sql`NOT EXISTS (
      SELECT 1 FROM ${candidacies}
      JOIN ${requisitions}
        ON ${requisitions.id} = ${candidacies.requisitionId}
        AND ${requisitions.organizationId} = ${candidacies.organizationId}
      WHERE ${candidacies.organizationId} = ${axes.organizationId}
        AND ${candidacies.personId} = ${axes.personId}
        AND ${candidacies.state} = ANY(${textArray(ACTIVE_CANDIDACY_STATES)})
        AND ${requisitions.jobId} <> ${axes.servedJobId}
    )`,
    sql`NOT EXISTS (
      SELECT 1 FROM ${candidateRefusals}
      WHERE ${candidateRefusals.personId} = ${axes.personId}
        AND ${candidateRefusals.refusedOrgId} = ${axes.organizationId}
        AND ${candidateRefusals.revokedAt} IS NULL
    )`,
    // Derived current employer: both directions, no stored row —
    // the resume's `current: true` entries are unnested per evaluation and
    // certain-matched (core equal + non-empty + forms not disagreeing; the
    // 0173/0185 SQL twins) against the organization's official name plus its
    // declared known names. Every table takes a distinct mw_* alias: the
    // outer counterpart loads select FROM persons (job→persons) and FROM
    // jobs (person→jobs), and an unaliased inner reference would self-resolve
    // against the outer row (the mw_material_person lesson below).
    sql`NOT EXISTS (
      SELECT 1
      FROM ${persons} AS mw_current_person
      CROSS JOIN LATERAL jsonb_array_elements(coalesce(mw_current_person.resume -> 'work', '[]'::jsonb)) AS mw_work_entry
      WHERE mw_current_person.id = ${axes.personId}
        AND mw_work_entry -> 'current' = 'true'::jsonb
        AND EXISTS (
          SELECT 1 FROM (
            SELECT mw_named_org.name FROM ${organizations} AS mw_named_org
            WHERE mw_named_org.id = ${axes.organizationId}
            UNION ALL
            SELECT mw_known_name.name FROM ${organizationKnownNames} AS mw_known_name
            WHERE mw_known_name.organization_id = ${axes.organizationId}
          ) AS mw_org_names
          WHERE mw_company_name_core(mw_work_entry ->> 'name') <> ''
            AND mw_company_name_core(mw_work_entry ->> 'name') = mw_company_name_core(mw_org_names.name)
            AND (
              mw_company_name_form(mw_work_entry ->> 'name') IS NULL
              OR mw_company_name_form(mw_org_names.name) IS NULL
              OR mw_company_name_form(mw_work_entry ->> 'name') = mw_company_name_form(mw_org_names.name)
            )
        )
    )`,
    // Structured profile material: both directions — in
    // job→persons `personId` is the counterpart row's column, in
    // person→jobs it is the served person, so an unready person's serve
    // returns nothing. Written as a subquery on `persons` so the predicate
    // works whichever form the axis takes — under an ALIAS, because the
    // job→persons counterpart load itself selects FROM persons: an unaliased
    // inner `persons.id = persons.id` would self-resolve and pass every row
    // whenever ANY person has material (caught by the rag int suite).
    sql`EXISTS (
      SELECT 1 FROM ${persons} AS mw_material_person
      WHERE mw_material_person.id = ${axes.personId}
        AND ${candidateProfileMaterialSql(sql.raw("mw_material_person.resume"))}
    )`,
    // Desired locations: both directions — the same aliased
    // subquery seat as the material gate (an unaliased inner
    // `persons.id = persons.id` would self-resolve and pass every row
    // whenever ANY person has locations; the alias inherits that lesson).
    sql`EXISTS (
      SELECT 1 FROM ${persons} AS mw_locations_person
      WHERE mw_locations_person.id = ${axes.personId}
        AND ${candidateDesiredLocationsSql(sql.raw("mw_locations_person.resume"))}
    )`,
    // Private-condition reject: both directions — the person's own
    // compiled `reject` rules are the person's knowledge (the refusal's
    // posture), so a served posting they definitely match is dropped
    // whichever way the engine serves, and stays INVISIBLE on the employer
    // side (no exclusion count, no wire trace). Aliased inside, like every
    // gate above; a nonexistent served job joins nothing and reads eligible.
    sql`NOT ${privateConditionRejectSql({ personId: axes.personId, servedJobId: axes.servedJobId })}`,
  ];
  if (axes.direction === "job->persons") {
    // Intentions: job→persons only. Aliased inside like every gate.
    if (axes.personCameThemselves !== true) {
      gates.push(sql`EXISTS (
        SELECT 1 FROM ${persons} AS mw_intent_person
        WHERE mw_intent_person.id = ${axes.personId}
          AND ${candidateMatchingIntentSql(sql.raw("mw_intent_person.resume"))}
      )`);
    }
    gates.push(sql`NOT EXISTS (
      SELECT 1 FROM ${matchDeclines}
      WHERE ${matchDeclines.organizationId} = ${axes.organizationId}
        AND ${matchDeclines.personId} = ${axes.personId}
        AND ${matchDeclines.releasedAt} IS NULL
        AND ${matchDeclines.lapsedAt} IS NULL
        AND (
          (${matchDeclines.kind} = 'company_unfit' AND ${matchDeclines.jobId} IS NOT NULL)
          OR ${matchDeclines.jobId} = ${axes.servedJobId}
        )
        AND (${matchDeclines.kind} <> 'timing_not_now' OR ${matchDeclines.resumeAt} > now())
    )`);
    // Job-condition reject: job→persons only — the served job's own
    // compiled `reject` rules are the organization's knowledge (the decline's
    // posture), so they withhold the person from THIS job's serve and never
    // touch what the person is shown. Aliased inside like every gate; a
    // nonexistent served job, or one with no rows, reads eligible.
    gates.push(
      sql`NOT ${jobConditionRejectSql({ personId: axes.personId, servedJobId: axes.servedJobId })}`,
    );
  }
  return sql`(${sql.join(gates, sql` AND `)})`;
}

/**
 * The closed reason vocabulary of the engine's silent drops for ONE served
 * job — exactly the gates `matchPersonsForJob` ANDs into its
 * counterpart load that the ORGANIZATION may know about, one name per
 * predicate:
 *
 * - `active_candidacy_elsewhere` — {@link matchEligibilitySql}'s candidacy
 *   gate (ADR-0136), counted from the candidacies of jobs the reading staff
 *   member can see;
 * - `closed_org_member` — the `excludeClosedOrgMembers` filter arm
 *   (membership ∧ ¬openToWork, hiring-team noise reduction);
 * - `declined` — the reasoned-decline gate (ADR-0137): the org's own
 *   bookkeeping, so it counts — from the declines recorded on jobs the
 *   reading staff member can see, the organization-wide kind included;
 * - `self` — the `excludePersonId` arm (the viewer's own profile);
 * - `no_profile_material` — the profile-material gate:
 *   the profile has neither a work-history nor an education entry, an org-neutral fact
 *   about the document rather than anyone's decision, so it counts;
 * - `no_desired_locations` — the desired-locations gate: the
 *   profile carries no desired work location — the same org-neutral
 *   document fact as `no_profile_material`, so it counts too;
 * - `job_rule_hit` — the job-condition reject gate (ADR-0167): the
 *   served job's own LIVE `reject` rule definitely matches the person's
 *   registered preferences — the STAFF's own condition at work, so it counts
 *   (the mirror image of the uncounted private-condition reject below). The
 *   name carries neither `reject` nor `condition`, the stems the unit suite
 *   bans for the candidate's silent gate — a deliberate spelling, so the
 *   vocabulary pin keeps telling the two lanes apart.
 *
 * The candidate-refusal gate (ADR-0137), the derived current-employer gate
 * (ADR-0205 revised), the private-condition reject gate
 * (ADR-0167) and the intentions gate (ADR-0165) are DELIBERATELY absent and
 * must never grow an arm: refused people — people whose current employer the
 * serve belongs to, people whose own private condition rejects the posting,
 * and people outside matching by their own intentions — are
 * indistinguishable from people the content never matched. The four
 * silences differ by design from the counted arms, and the unit suite pins
 * this vocabulary against refusal, current-employer, private-condition AND
 * intention terms.
 *
 * The decision queue counts comparisons it omits for undisclosed intent.
 * Those omissions occur after retrieval, so exclude them from the room's counts.
 */
export const MATCH_EXCLUSION_REASONS = [
  "active_candidacy_elsewhere",
  "closed_org_member",
  "declined",
  "self",
  "no_profile_material",
  "no_desired_locations",
  "job_rule_hit",
] as const;

export type MatchExclusionReason = (typeof MATCH_EXCLUSION_REASONS)[number];

/** Per-reason counts and NOTHING else — no ids, no names, no rows. */
export type MatchExclusionCounts = Record<MatchExclusionReason, number>;

/**
 * The staff member the counts answer; `null` is a caller bound to no person,
 * who is shown what a job open to the whole organization holds and nothing
 * of a job kept to its assignees (ADR-0149's unbound caller).
 */
export interface MatchExclusionViewer {
  personId: string | null;
}

/**
 * Count, per {@link MATCH_EXCLUSION_REASONS} reason, the candidates the
 * engine's load gates withhold from the served job's match rail — the
 * transparency read behind the room's excluded candidate count footer.
 *
 * A MIRROR of the gates, never a reuse: ADR-0136 rules that eligibility
 * never enters `CandidateProfileListFilter` (pool rules and fit counts must
 * not inherit it), so this module restates each predicate next to
 * {@link matchEligibilitySql} where drift is visible; the db-int suite pins
 * the restated semantics over fixtures (a rule composed into the seam later
 * must be mirrored here BY HAND — the colocation is the reminder, not a
 * mechanical guarantee).
 *
 * The mirror differs from the seam in ONE respect, and it is the point of
 * the read: this is a STAFF face (ADR-0149), so it is read as the required
 * staff viewer, composed here and never a caller's option. Whom the engine
 * withholds does not depend on who asks — the seam takes no viewer — but
 * what a staff member is TOLD about it does: the two arms that speak of
 * another job (`active_candidacy_elsewhere`, `declined`) count only what
 * happened on jobs this viewer can see (`jobStaffVisibilitySql`; the decline
 * arm through the decline module's own {@link declineVisibleSql}). A person
 * withheld only by something on a job the viewer cannot see leaves those two
 * arms and is counted under a later arm if one holds, or under none — to
 * this viewer, a person the content never matched. A viewer who can see
 * every job reads the engine's own numbers.
 *
 * Counts are bounded aggregates
 * (ADR-0100: O(matching set) in SQL, no row transfer) and aggregates emit no
 * impressions (ADR-0072). The return type carries numbers only — person
 * enumeration is impossible at the type level (the ADR-0134 three-list
 * constraint: no fourth list, not even a leaked one).
 *
 * The reasons form a PARTITION of withheld people — each person counts under
 * exactly one reason (precedence: `self` → `active_candidacy_elsewhere` →
 * `closed_org_member` → `declined` → `no_profile_material` →
 * `no_desired_locations` → `job_rule_hit`) so the footer's
 * total number of excluded candidates is a distinct-person total, never a double count (the
 * staff viewer is typically both an org member and the self-exclusion; an
 * active candidate can also be a member, and a declined or material-less
 * person can be either). Each arm added later sits behind every earlier one
 * — `no_desired_locations` behind `no_profile_material`,
 * `job_rule_hit` last of all — so the pre-existing arms keep their
 * exact populations.
 *
 * An invisible job (nonexistent, cross-organization, garbage id, or kept to
 * assignees the viewer is not among) counts one indistinguishable all-zero
 * answer — no existence oracle. `self` counts the viewer's own withheld card
 * (1 when the viewer is a person): the rule is categorical, so the count is
 * too.
 */
export async function countMatchExclusions(
  db: AnyDb,
  context: DisclosureContext,
  viewer: MatchExclusionViewer,
  input: { jobId: string },
): Promise<MatchExclusionCounts> {
  const zero: MatchExclusionCounts = {
    active_candidacy_elsewhere: 0,
    closed_org_member: 0,
    declined: 0,
    self: 0,
    no_profile_material: 0,
    no_desired_locations: 0,
    job_rule_hit: 0,
  };
  if (!UUID_PATTERN.test(input.jobId)) return zero;
  if (viewer.personId !== null && !UUID_PATTERN.test(viewer.personId)) {
    throw new RangeError("the viewer must be a UUID (the session person, never a form value)");
  }
  return await withTransaction(db, async (tx) => {
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, input.jobId),
          eq(jobs.organizationId, context.organizationId),
          jobStaffVisibilitySql(viewer),
        ),
      )
      .limit(1);
    if (job === undefined) return zero;

    // The viewer's uuid participates in the partition predicates; a
    // never-matching uuid keeps the SQL total for a viewer who is no person.
    const self = viewer.personId ?? NEVER_MATCHING_PERSON_ID;
    const [row] = (
      await tx.execute(sql`
        WITH active_elsewhere AS (
          SELECT DISTINCT ${candidacies.personId} AS person_id
          FROM ${candidacies}
          JOIN ${requisitions}
            ON ${requisitions.id} = ${candidacies.requisitionId}
            AND ${requisitions.organizationId} = ${candidacies.organizationId}
          WHERE ${candidacies.organizationId} = ${context.organizationId}
            AND ${candidacies.state} = ANY(${textArray(ACTIVE_CANDIDACY_STATES)})
            AND ${requisitions.jobId} <> ${input.jobId}
            -- A staff face (ADR-0149): only a candidacy on a job this viewer
            -- can see is counted. The seam's gate takes no viewer.
            AND EXISTS (
              SELECT 1 FROM ${jobs}
              WHERE ${jobs.id} = ${requisitions.jobId}
                AND ${jobs.organizationId} = ${requisitions.organizationId}
                AND ${jobStaffVisibilitySql(viewer)}
            )
            AND ${candidacies.personId} <> ${self}::uuid
        ),
        closed_member AS (
          SELECT ${persons.id} AS person_id
          FROM ${persons}
          WHERE EXISTS (
              SELECT 1 FROM ${orgMemberships}
              WHERE ${orgMemberships.personId} = ${persons.id}
            )
            AND (${persons.resume} -> 'openToWork') IS DISTINCT FROM 'true'::jsonb
            AND ${persons.id} <> ${self}::uuid
            AND ${persons.id} NOT IN (SELECT person_id FROM active_elsewhere)
        )
        , declined_set AS (
          -- The declined arm (ADR-0137): the restated mirror of the seam's
          -- decline gate — active rows only, org-wide company_unfit or this
          -- job, timing only while the date is ahead. DISTINCT: one person
          -- can hold an org-wide row plus this job's row. The refusal gate
          -- and the private-condition reject gate deliberately have NO arm
          -- here, and neither has a decline recorded on the agreed terms
          -- (job_id NULL, ADR-0229): the seam keys on jobs, so that row is a
          -- record and never a suppression. A staff face (ADR-0149): only a
          -- decline this viewer may be shown is counted, by the decline
          -- module's own predicate.
          SELECT DISTINCT ${matchDeclines.personId} AS person_id
          FROM ${matchDeclines}
          WHERE ${matchDeclines.organizationId} = ${context.organizationId}
            AND ${matchDeclines.releasedAt} IS NULL
            AND ${matchDeclines.lapsedAt} IS NULL
            AND (
              (${matchDeclines.kind} = 'company_unfit' AND ${matchDeclines.jobId} IS NOT NULL)
              OR ${matchDeclines.jobId} = ${input.jobId}
            )
            AND (${matchDeclines.kind} <> 'timing_not_now' OR ${matchDeclines.resumeAt} > now())
            AND ${declineVisibleSql(viewer, context.organizationId)}
            AND ${matchDeclines.personId} <> ${self}::uuid
            AND ${matchDeclines.personId} NOT IN (SELECT person_id FROM active_elsewhere)
            AND ${matchDeclines.personId} NOT IN (SELECT person_id FROM closed_member)
        ),
        no_material AS (
          -- The profile check here repeats the logic
          -- of the seam's material gate — no work-history and no education entry.
          SELECT ${persons.id} AS person_id
          FROM ${persons}
          WHERE NOT ${candidateProfileMaterialSql(sql`${persons.resume}`)}
            AND ${persons.id} <> ${self}::uuid
            AND ${persons.id} NOT IN (SELECT person_id FROM active_elsewhere)
            AND ${persons.id} NOT IN (SELECT person_id FROM closed_member)
            AND ${persons.id} NOT IN (SELECT person_id FROM declined_set)
        ),
        no_locations AS (
          -- Check for missing locations using the same logic as the
          -- seam's locations gate — no desired work location stored. Last in
          -- the partition precedence, so the five pre-existing arms keep
          -- their exact populations.
          SELECT ${persons.id} AS person_id
          FROM ${persons}
          WHERE NOT ${candidateDesiredLocationsSql(sql`${persons.resume}`)}
            AND ${persons.id} <> ${self}::uuid
            AND ${persons.id} NOT IN (SELECT person_id FROM active_elsewhere)
            AND ${persons.id} NOT IN (SELECT person_id FROM closed_member)
            AND ${persons.id} NOT IN (SELECT person_id FROM declined_set)
            AND ${persons.id} NOT IN (SELECT person_id FROM no_material)
        ),
        job_rule_hit AS (
          -- Count rejected candidates using the same logic as the
          -- seam's job→persons rule gate — the served job's own LIVE reject
          -- rule definitely matches the person's registered preferences.
          -- Last in the partition precedence, so the six earlier arms keep
          -- their exact populations. The refusal gate, the current-employer
          -- gate and the PRIVATE-condition reject gate still have NO arm.
          SELECT ${persons.id} AS person_id
          FROM ${persons}
          WHERE ${jobConditionRejectSql({
            personId: sql`${persons.id}`,
            servedJobId: sql`${input.jobId}::uuid`,
          })}
            AND ${persons.id} <> ${self}::uuid
            AND ${persons.id} NOT IN (SELECT person_id FROM active_elsewhere)
            AND ${persons.id} NOT IN (SELECT person_id FROM closed_member)
            AND ${persons.id} NOT IN (SELECT person_id FROM declined_set)
            AND ${persons.id} NOT IN (SELECT person_id FROM no_material)
            AND ${persons.id} NOT IN (SELECT person_id FROM no_locations)
        )
        SELECT
          (SELECT count(*)::int FROM active_elsewhere) AS active_candidacy_elsewhere,
          (SELECT count(*)::int FROM closed_member) AS closed_org_member,
          (SELECT count(*)::int FROM declined_set) AS declined,
          (SELECT count(*)::int FROM no_material) AS no_profile_material,
          (SELECT count(*)::int FROM no_locations) AS no_desired_locations,
          (SELECT count(*)::int FROM job_rule_hit) AS job_rule_hit
      `)
    ).rows as {
      active_candidacy_elsewhere: number;
      closed_org_member: number;
      declined: number;
      no_profile_material: number;
      no_desired_locations: number;
      job_rule_hit: number;
    }[];

    return {
      active_candidacy_elsewhere: row?.active_candidacy_elsewhere ?? 0,
      closed_org_member: row?.closed_org_member ?? 0,
      declined: row?.declined ?? 0,
      self: viewer.personId !== null ? 1 : 0,
      no_profile_material: row?.no_profile_material ?? 0,
      no_desired_locations: row?.no_desired_locations ?? 0,
      job_rule_hit: row?.job_rule_hit ?? 0,
    };
  });
}
