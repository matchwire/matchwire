import {
  type DesiredSalaryRow,
  deriveJobFacts,
  desiredSalariesSchema,
  type EmploymentType,
  employmentTypeSchema,
  employmentTypesCondition,
  type JobEmploymentFacetOptions,
  jobEmploymentFacetOptionsSchema,
  type JobFrame,
  type JobFrameCount,
  type JobFrameListInput,
  jobFrameListInputSchema,
  type JobFrameListPage,
  jobFrameListRowSchema,
  jobFrameSchema,
  jobSkillsFacetSchema,
  locationPreferenceSchema,
  normalizeSkillTerm,
  type PrivateConditionRule,
  relaxFrame,
} from "@matchwire/schema";
import { and, desc, eq, isNotNull, notInArray, or, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import {
  InvalidCursorError,
  PG_TIMESTAMPTZ_TEXT_PATTERN,
  translateCursorCast,
} from "./candidate-profile";
import { UUID_PATTERN } from "./ids";
import { type RecordShownImpressionsDeps, recordShownImpressions } from "./impressions";
import { jobRecruitingSql } from "./job-recruitment";
// `match-eligibility` imports this module's posting helpers; the cycle is
// benign because each side reaches the other only inside a function body —
// no top-level evaluation crosses it — and it keeps the reject predicate's
// ONE home where the engine seam composes it (ADR-0241).
import { conditionPredicatesAllTrueSql, privateConditionRejectSql } from "./match-eligibility";
import { jobs, organizations } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Job-frame predicates over `jobs.posting`, the count aggregation composing them ({@link
 * countPublishedJobsInFrame}), and the frame-list read model ({@link listPublishedJobsInFrame} + {@link
 * jobEmploymentFacetOptions}).
 *
 * Read-only SQL — never writers (no CHOKE_WRITE_PROTECTION concern). The predicate builders return `SQL |
 * undefined` (`undefined` = "no condition on this axis") for callers to compose into their own `SELECT ...
 * WHERE`.
 */

const desiredLocationsInputSchema = z
  .array(locationPreferenceSchema)
  .describe("Preferred work locations: country (ISO 3166-1) and/or region (ISO 3166-2) codes.");

/** The country component of a validated entry — `"JP-13"` → `"JP"`, `"US"` → `"US"`. */
const countryOf = (entry: string): string => entry.slice(0, 2);

/**
 * The posting's work-location read-through list as a jsonb array — the SQL
 * twin of `jobLocationsOf` (`@matchwire/schema`) over a posting EXPRESSION:
 * the plural `jobLocations` array when stored, else the single `jobLocation`
 * as a one-entry array, else `[]`. Expression-parametrized (the
 * `candidateProfileMaterialSql(resume)` shape) because the eligibility seam's
 * private-condition `location` predicate reads an ALIASED job row,
 * where a `jobs.posting`-bound constant would self-resolve against the outer
 * counterpart load; the frame's own location arm passes `jobs.posting`.
 */
export function postingLocationListSql(posting: SQL): SQL {
  return sql`CASE WHEN jsonb_typeof(${posting} -> 'jobLocations') = 'array' THEN ${posting} -> 'jobLocations' WHEN ${posting} ->> 'jobLocation' IS NOT NULL THEN jsonb_build_array(${posting} -> 'jobLocation') ELSE '[]'::jsonb END`;
}

/**
 * Is the job within the candidate's desired work locations? The posting side is the READ-THROUGH location list
 * (`jobLocations`, falling back to a one-entry list built from the deprecated single `jobLocation` — the SQL
 * twin of `jobLocationsOf`). A job is within the frame iff either:
 *
 * (a) on-site reach — some posting entry OVERLAPS some desired entry: equal codes, a desired COUNTRY containing
 * a posting region by prefix (`JP-13` ⊂ `JP`), or a posting COUNTRY entry containing a desired region (the
 * symmetric arm — a "anywhere in JP" posting is visible to a candidate desiring Tokyo); or (b) remote reach —
 * `posting.remote = 'full'` AND `applicantLocation` intersects the desired COUNTRY SET (the country component
 * of every entry): `{ type: "anywhere" }` always intersects, `{ type: "countries" }` via jsonb `?|` any-overlap.
 *
 * Fail closed: `remote = 'full'` with `applicantLocation` absent (undisclosed) does not satisfy (b) —
 * undisclosed is never `anywhere`; counts stay honest on the low side. Likewise an undisclosed location (both
 * fields absent — empty read-through list) never satisfies (a).
 *
 * The /search work location facet arm in `matchesJobSearchFacets` (`@matchwire/schema`,
 * `onSiteWithinLocations`) mirrors this predicate; the predicate-alignment db-int tests pin SQL ≡ TS on every
 * fixture.
 *
 * Every entry is parsed by `locationPreferenceSchema` at the function boundary, so the `LIKE` patterns built
 * here can never contain wildcard characters. An EMPTY list returns `undefined` ("no location condition") for
 * the caller to omit from its `and()`.
 */
export function jobWithinDesiredLocations(desiredLocations: readonly string[]): SQL | undefined {
  const entries = desiredLocationsInputSchema.parse(desiredLocations);
  if (entries.length === 0) return undefined;

  const countries = entries.filter((entry) => !entry.includes("-"));
  const countrySet = [...new Set(entries.map(countryOf))];
  // Exact-code matches: every desired entry itself, plus the country
  // component of every entry — the symmetric arm, where a posting COUNTRY
  // entry overlaps a desired region of that country. (A posting REGION entry
  // can never equal a country code, so the widened set adds no false hit.)
  const exactCodes = [...new Set([...entries, ...countrySet])];

  // The read-through list (the SQL twin of jobLocationsOf), over this
  // predicate's own column.
  const locationList = postingLocationListSql(sql`${jobs.posting}`);

  const pairArms: SQL[] = [sql`loc.code = ANY(${sql.param(exactCodes)}::text[])`];
  if (countries.length > 0) {
    pairArms.push(
      sql`loc.code LIKE ANY(${sql.param(countries.map((country) => `${country}-%`))}::text[])`,
    );
  }
  const arms: SQL[] = [
    sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(${locationList}) AS loc(code) WHERE ${sql.join(pairArms, sql` OR `)})`,
  ];
  arms.push(
    sql`(${jobs.posting} ->> 'remote' = 'full' AND ((${jobs.posting} -> 'applicantLocation' ->> 'type') = 'anywhere' OR ((${jobs.posting} -> 'applicantLocation' ->> 'type') = 'countries' AND (${jobs.posting} -> 'applicantLocation' -> 'countries') ?| ${sql.param(countrySet)}::text[])))`,
  );
  return sql`(${sql.join(arms, sql` OR `)})`;
}

/**
 * Is the job within the candidate's desired salaries? Matching is strict
 * against the posting's own currency: values are never converted or compared
 * across currencies. A job is within the frame iff any of:
 *
 * | posting side                                   | verdict                          |
 * | posting side                                      | verdict                                                   |
 * | ------------------------------------------------- | --------------------------------------------------------- |
 * | `baseSalary` absent, or both min and max absent    | within; the axis has no comparable value                  |
 * | `baseSalary.unit = 'HOUR'`                        | within; annualization needs a working-hours assumption    |
 * | no row for `baseSalary.currency`                  | within; no salary condition exists for that currency      |
 * | row exists, unit `YEAR`                           | `COALESCE(max, min) >= row.min`                            |
 * | row exists, unit `MONTH`                          | `COALESCE(max, min) × 12 >= row.min`                       |
 *
 * The row's `max` is never read (lower-bound rows — display/negotiation
 * material only). The matching table lives here in SQL with exactly one
 * audited TS mirror: `salaryWithinFacet` (`@matchwire/schema`, the
 * /search facet arm); the predicate-alignment db-int tests pin SQL ≡ TS on
 * every fixture, so the mirror cannot drift silently. Never add a third
 * implementation.
 * Their salary table holds a fixture for every row of the table, on both
 * sides of each bound. Saved postings always carry explicit
 * `currency`/`unit` (the choke point stores parsed documents, so the Zod
 * defaults are materialized).
 *
 * Input is parsed at the function boundary. An empty row
 * list returns `undefined` ("no salary condition") for the caller to omit
 * from its `and()`. Rows are the RESOLVED spelling — callers pass
 * `resolveDesiredSalaryRows(profile)`, never the raw key.
 */
/**
 * `posting -> 'baseSalary'` — the shared jsonb anchor for the salary reads,
 * over a posting EXPRESSION. The three reads below come in two spellings: a
 * function of the expression (for a seat that reads an aliased job row — the
 * eligibility seam's private-condition `annualSalary` predicate,
 * where a `jobs.posting`-bound constant would self-resolve against the outer
 * counterpart load) and the `jobs.posting`-bound constant every frame and
 * market read keeps using. One conversion, two spellings — never a third
 * implementation.
 */
const baseSalaryOf = (posting: SQL): SQL => sql`${posting} -> 'baseSalary'`;

/** {@link POSTING_SALARY_CURRENCY} over a posting expression. */
export function postingSalaryCurrencySql(posting: SQL): SQL {
  return sql`${baseSalaryOf(posting)} ->> 'currency'`;
}

/** {@link POSTING_ANNUAL_AMOUNT} over a posting expression. */
export function postingAnnualAmountSql(posting: SQL): SQL {
  const base = baseSalaryOf(posting);
  return sql`(COALESCE((${base} ->> 'max')::numeric, (${base} ->> 'min')::numeric) * (CASE WHEN ${base} ->> 'unit' = 'MONTH' THEN 12 ELSE 1 END))`;
}

/** {@link POSTING_HAS_ANNUAL_SALARY} over a posting expression. */
export function postingHasAnnualSalarySql(posting: SQL): SQL {
  const base = baseSalaryOf(posting);
  return sql`(${base} IS NOT NULL AND (${base} ->> 'currency') IS NOT NULL AND ((${base} ->> 'min') IS NOT NULL OR (${base} ->> 'max') IS NOT NULL) AND ${base} ->> 'unit' <> 'HOUR')`;
}

const BASE_SALARY = baseSalaryOf(sql`${jobs.posting}`);

/** The posting's salary currency (`baseSalary.currency`), the axis every salary read groups or matches on. */
export const POSTING_SALARY_CURRENCY = postingSalaryCurrencySql(sql`${jobs.posting}`);

/**
 * The posting's comparable annual amount: upper bound, else lower bound,
 * ×12 when the posting range is monthly. This is the single conversion shared
 * by the lenient frame arm, the strict band arm, the EE module's market
 * reads (through this package's barrel) and the eligibility seam's
 * private-condition salary predicate (`postingAnnualAmountSql`), so the
 * number a candidate's desired salary is matched against, the number the
 * market distribution is built from and the number a candidate's own
 * `annualSalary` rule reads can never drift apart.
 */
export const POSTING_ANNUAL_AMOUNT = postingAnnualAmountSql(sql`${jobs.posting}`);

/**
 * Does the posting carry an annualizable salary at all — a `baseSalary` with
 * a currency, at least one bound, and a non-hourly unit? The strict band arm
 * requires it, and the market reads use it to decide which postings become a
 * data point (an hourly rate would need a working-hours assumption to
 * annualize, so it is never compared and never counted).
 */
export const POSTING_HAS_ANNUAL_SALARY = postingHasAnnualSalarySql(sql`${jobs.posting}`);

const salaryRowArm = (row: DesiredSalaryRow): SQL =>
  sql`(${BASE_SALARY} ->> 'currency' = ${sql.param(row.currency)} AND ${POSTING_ANNUAL_AMOUNT} >= ${sql.param(row.min)}::numeric)`;

export function jobWithinDesiredSalaries(rows: readonly DesiredSalaryRow[]): SQL | undefined {
  const parsed = desiredSalariesSchema.parse(rows);
  if (parsed.length === 0) return undefined;

  const base = BASE_SALARY;
  const currencies = parsed.map((row) => row.currency);
  const rowArms = parsed.map(salaryRowArm);

  return sql`(${base} IS NULL OR ((${base} ->> 'min') IS NULL AND (${base} ->> 'max') IS NULL) OR ${base} ->> 'unit' = 'HOUR' OR NOT (${base} ->> 'currency' = ANY(${sql.param(currencies)}::text[])) OR ${sql.join(rowArms, sql` OR `)})`;
}

const desiredOccupationsInputSchema = z
  .array(z.uuid())
  .describe("Preferred occupation IDs (`occupations.id`) used in stored references.");

/**
 * Use one JSON containment test per occupation ID so the index can serve the query.
 * Ignore stored names because a rename cannot change the match.
 */
export function jobWithinDesiredOccupations(occupationIds: readonly string[]): SQL | undefined {
  const ids = desiredOccupationsInputSchema.parse(occupationIds);
  if (ids.length === 0) return undefined;

  const arms = ids.map(
    (id) => sql`${jobs.posting} -> 'occupations' @> ${sql.param(JSON.stringify([{ id }]))}::jsonb`,
  );
  return sql`(${sql.join(arms, sql` OR `)})`;
}

const officeModesInputSchema = z
  .strictObject({ none: z.boolean(), hybrid: z.boolean(), full: z.boolean() })
  .describe("The office-frequency mapping as one boolean per posting remote mode.");

/**
 * Is the job within the candidate's accepted office-frequency range? The TS half of the mode mapping is
 * `officeFrequencyRemoteModes(range)` (`@matchwire/schema`) — this lowers its 3-boolean hand-off to SQL exactly
 * as that helper's docblock specifies: `remote IS NULL OR remote IN (<allowed modes>)`. A posting whose
 * `remote` is ABSENT (undisclosed) is ALWAYS within the frame — the axis carries no constraint (the mapping
 * table treats absent as a match).
 *
 * All-true = `undefined` ("no work-style condition"). Zero allowed modes keeps the same shape (`= ANY('{}')` is
 * always false — only undisclosed postings stay in frame). A range ending at `office_daily_remote_ok` already
 * maps to `none: false`, so on-site-only postings are not counted; the UI surfaces that as a clarification point.
 */
/**
 * The side-job point predicate over the posting document — the SQL twin of
 * the pure `jobAcceptsSideWork` (one vocabulary, two runtimes). Shared by the
 * frame list's side-job facet arm and the matching delivery arm, so the
 * side-job lens can never drift between the agent's scan and the person's
 * match lens. Absent and a disclosed no are both non-matching.
 */
export function sideJobAcceptedSql(): SQL {
  return sql`(${jobs.posting} -> 'sideJobAcceptance' ->> 'available')::boolean IS TRUE`;
}

export function jobWithinOfficeModes(modes: {
  none: boolean;
  hybrid: boolean;
  full: boolean;
}): SQL | undefined {
  const parsed = officeModesInputSchema.parse(modes);
  const hasNoWorkStyleCondition = parsed.none && parsed.hybrid && parsed.full;
  if (hasNoWorkStyleCondition) return undefined;

  const allowed = (["none", "hybrid", "full"] as const).filter((mode) => parsed[mode]);
  return sql`(${jobs.posting} ->> 'remote' IS NULL OR ${jobs.posting} ->> 'remote' = ANY(${sql.param(
    [...allowed],
  )}::text[]))`;
}

/**
 * Is the job within the desired employment types? The ONE home of the
 * employment arm's SQL: `posting ->> 'employmentType' = ANY(...)` over the
 * shared {@link employmentTypesCondition} spelling — empty or every type is
 * `undefined` (no condition, the caller omits it), so an UNDISCLOSED
 * employmentType (SQL NULL) is within the frame only under that spelling;
 * under any real condition `NULL = ANY(...)` is not true and the posting is
 * out. Stricter than the salary and work-style arms on purpose: the search
 * page's list has always read employment this way, and the frame counting
 * the same set is what lets the two numbers agree. Re-mapped here even though
 * `frameFromProfile` already spells the condition, so a hand-built frame
 * naming all five types is the same no-condition read.
 */
export function jobWithinEmploymentTypes(types: readonly EmploymentType[]): SQL | undefined {
  const condition = employmentTypesCondition(types);
  if (condition === undefined) return undefined;
  return sql`${jobs.posting} ->> 'employmentType' = ANY(${sql.param(condition)}::text[])`;
}

/**
 * Does the posting list EVERY named skill? The search band's only skills
 * condition (ADR-0242) — a band-only arm beside the frame, never one of its
 * five axes: `mw_normalized_job_skill_names(posting) @> <folded terms>`, where
 * the SQL function (migration 0240) is the union of the flat `skills` entries
 * and every `skillRequirements` name (required and preferred alike) folded by
 * `mw_normalize_skill_term`, and the parameter side folds through the TS twin
 * `normalizeSkillTerm` BEFORE binding (the 0075 posture: only the column side
 * calls the function, so the expression index `jobs_skill_names_idx` serves
 * the `@>`). `text[] @>` is whole-element containment — "Go" never matches
 * "Google" — and a posting listing nothing yields `'{}'`, so it falls out
 * (honest on the low side, the occupation arm's polarity). Duplicate terms
 * after folding bind once.
 *
 * The ONE audited TS mirror is `jobSkillsWithinFacet` (`@matchwire/schema`);
 * the predicate-alignment db-int tests pin SQL ≡ TS on every fixture. Input
 * is parsed at the function boundary. An empty list returns `undefined` ("no
 * skills condition") for the caller to omit from its `and()`.
 */
export function jobWithinSkills(skills: readonly string[]): SQL | undefined {
  if (skills.length === 0) return undefined;
  const terms = jobSkillsFacetSchema.parse(skills);
  const folded = [...new Set(terms.map(normalizeSkillTerm))];
  return sql`mw_normalized_job_skill_names(${jobs.posting}) @> ${sql.param(folded)}::text[]`;
}

/**
 * One frame arm with the person's relax rules for that axis: the base condition, OR for each rule the
 * condition loosened by that rule AND the rule's scope. A job that leaves a scoped field undisclosed does not
 * meet the scope, so the base condition decides. `undefined` = no condition, as in the arms themselves.
 * Keep the loosened condition before the scope, which is a subquery that costs far more. PostgreSQL 16 runs
 * them in the written order here; only the cost depends on it.
 */
function relaxableArm(
  frame: JobFrame,
  rules: readonly PrivateConditionRule[],
  kind: "relax_location" | "relax_salary" | "relax_workstyle",
  arm: (frame: JobFrame) => SQL | undefined,
): SQL | undefined {
  const base = arm(frame);
  if (base === undefined) return undefined;
  const ways: SQL[] = [base];
  for (const rule of rules) {
    if (rule.kind !== kind) continue;
    const scope =
      rule.scope.length === 0
        ? undefined
        : conditionPredicatesAllTrueSql(
            sql`${sql.param(JSON.stringify(rule.scope))}::jsonb`,
            sql`${jobs.posting}`,
          );
    const way = and(arm(relaxFrame(frame, rule)), scope);
    if (way === undefined) return undefined;
    ways.push(way);
  }
  return or(...ways);
}

/**
 * The five-axis frame lowered to its composable SQL arms (absent axes omitted).
 * The count aggregation, the frame list and the single-job membership read
 * all build their WHERE from this composition. The input is already parsed by
 * `jobFrameSchema`. `relaxRules` stay beside the frame, which describes no
 * person (ADR-0241). The readers that speak for matching pass them: the scan,
 * the publication fan-out and the market count of Home and the report.
 */
function framePredicates(frame: JobFrame, relaxRules: readonly PrivateConditionRule[] = []): SQL[] {
  return [
    jobWithinDesiredOccupations(frame.occupations),
    relaxableArm(frame, relaxRules, "relax_location", (axes) =>
      jobWithinDesiredLocations(axes.locations),
    ),
    relaxableArm(frame, relaxRules, "relax_salary", (axes) =>
      jobWithinDesiredSalaries(axes.salaryRows),
    ),
    relaxableArm(frame, relaxRules, "relax_workstyle", (axes) =>
      jobWithinOfficeModes(axes.officeModes),
    ),
    jobWithinEmploymentTypes(frame.employmentTypes),
  ].filter((predicate): predicate is SQL => predicate !== undefined);
}

/**
 * Is ONE published posting within the five-axis frame? The single-job
 * membership read the publication fan-out asks per person: the SAME
 * {@link framePredicates} composition as the count and the list — never a
 * second implementation of the frame — narrowed to `jobs.id` with the same
 * visibility read (`published_at IS NOT NULL`, ADR-0082) and
 * {@link jobRecruitingSql}. An unpublished, stopped or vanished job is simply
 * not in any frame. `relaxRules` are the person's
 * enabled rules, each applied inside its own scope. Read-only; also accepts a
 * {@link Transaction} for composed operations.
 */
export async function isPublishedJobInFrame(
  db: AnyDb | Transaction,
  input: { jobId: string; frame: JobFrame; relaxRules?: readonly PrivateConditionRule[] },
): Promise<boolean> {
  const frame = jobFrameSchema.parse(input.frame);
  const rows = await withTransaction(db, async (tx) =>
    tx
      .select({ one: sql<number>`1` })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, input.jobId),
          isNotNull(jobs.publishedAt),
          jobRecruitingSql(),
          ...framePredicates(frame, input.relaxRules),
        ),
      )
      .limit(1),
  );
  return rows.length > 0;
}

/** The GROUP BY row shape of the one aggregation statement in {@link countPublishedJobsInFrame}. */
interface FrameCountRow {
  currency: string | null;
  count: number;
  newCount: number;
  bandCount: number;
}

/**
 * Does the posting explicitly satisfy the desired salary band? This is the
 * strict complement of {@link jobWithinDesiredSalaries}'s lenient
 * frame: same rows, same annualization (`COALESCE(max, min)`, ×12 on MONTH —
 * the shared conversion mirrored by `salaryWithinFacet`), but every
 * lenient arm counts as NOT satisfied — `baseSalary` absent, min+max absent,
 * `HOUR` unit, and a currency without a row all yield false. Empty rows =
 * `FALSE` (no band exists, nothing satisfies it).
 */
function jobSatisfiesDesiredBand(rows: readonly DesiredSalaryRow[]): SQL {
  const parsed = desiredSalariesSchema.parse(rows);
  if (parsed.length === 0) return sql`false`;

  const rowArms = parsed.map(salaryRowArm);
  return sql`(${POSTING_HAS_ANNUAL_SALARY} AND (${sql.join(rowArms, sql` OR `)}))`;
}

/**
 * The candidate face's organization exclusion (ADR-0133): whether an
 * organization is taking new relationships now is the CALLER's answer —
 * resolved above this package, where the edition seam lives. Each read finds
 * the organizations holding a published posting inside its predicates and
 * asks each exactly once. The list turns the ones answered true into one more
 * arm of the WHERE its total and its page share, and the count leaves their
 * rows out of every number, so the total, the page and the rail's numbers
 * move as one and a page never comes back short. Absent = nothing is asked and no
 * extra statement is issued (today's SQL verbatim). Each read asks inside
 * its own transaction and hands it over, so an answer that has to be read is
 * read through it and never on a second connection (ADR-0265).
 */
export type IsOrganizationExcluded = (organizationId: string, tx: Transaction) => Promise<boolean>;

/** The list's `organization_id NOT IN (...)` arm for the organizations the caller's answer excludes; `undefined` when none. */
async function excludedOrganizationsArm(
  tx: Transaction,
  predicates: readonly SQL[],
  isOrganizationExcluded: IsOrganizationExcluded | undefined,
): Promise<SQL | undefined> {
  if (isOrganizationExcluded === undefined) return undefined;
  const owners = await tx
    .selectDistinct({ organizationId: jobs.organizationId })
    .from(jobs)
    .where(and(...predicates));
  const excluded: string[] = [];
  for (const owner of owners) {
    if (await isOrganizationExcluded(owner.organizationId, tx)) excluded.push(owner.organizationId);
  }
  return excluded.length === 0 ? undefined : notInArray(jobs.organizationId, excluded);
}

/**
 * The count's rows without the organizations the caller's answer excludes, added up by currency. The rows
 * themselves name the organizations to ask, so the person's conditions are evaluated in one statement.
 */
async function acceptedCurrencyRows(
  tx: Transaction,
  rows: readonly (FrameCountRow & { organizationId: string })[],
  isOrganizationExcluded: IsOrganizationExcluded,
): Promise<FrameCountRow[]> {
  const excluded = new Map<string, boolean>();
  const byCurrency = new Map<string | null, FrameCountRow>();
  for (const { organizationId, ...row } of rows) {
    let isExcluded = excluded.get(organizationId);
    if (isExcluded === undefined) {
      isExcluded = await isOrganizationExcluded(organizationId, tx);
      excluded.set(organizationId, isExcluded);
    }
    if (isExcluded) continue;
    const sum = byCurrency.get(row.currency);
    if (sum === undefined) {
      byCurrency.set(row.currency, row);
    } else {
      sum.count += row.count;
      sum.newCount += row.newCount;
      sum.bandCount += row.bandCount;
    }
  }
  return [...byCurrency.values()];
}

/**
 * Frame-count aggregation: how many published postings
 * fall within the five-axis frame — total, per-currency breakdown, and the
 * fixed 7-day new-posting window — in one `GROUP BY` statement (the
 * ADR-0100 bounded-aggregate shape: O(matching set) in SQL, row transfer =
 * currency groups only, no posting document is Zod-parsed). With
 * `isOrganizationExcluded` the same statement also groups by organization, and
 * {@link acceptedCurrencyRows} adds up the rows that stay. The
 * `count(*) FILTER` column shares the statement's WHERE, so "does
 * `newLast7Days` count the same frame?" is structure, not a checklist item.
 *
 * Visibility = the `/search` read: `published_at IS NOT NULL` (published ⇔
 * non-null, ADR-0082) while the job recruits ({@link jobRecruitingSql}, ADR-0234),
 * and nothing else. The market is the whole install
 * (ADR-0070: one shared marketplace, `organizations` the employer entity) —
 * a candidate belongs to no organization, so no organization narrows the
 * count. This is what the module's `candidate_side` posture in
 * `JOB_STAFF_VISIBILITY_COVERAGE` has always declared. A caller that wants
 * ONE employer's count passes `organizationId` explicitly, exactly as
 * {@link listPublishedJobsInFrame} takes it in its input. Organization
 * narrowing is an argument a caller states, never an ambient property of who
 * is asking — this read takes no viewer at all, so there is no ambient
 * organization for it to fall back on.
 *
 * `byCurrency` semantics: in-frame
 * postings grouped by `baseSalary.currency`; a posting without a disclosed
 * currency is in `total` only — no bucket (honest about the currency not
 * existing; a NULL bucket would hand the UI a fake option). `applied` is the
 * PER-CURRENCY fact "does the frame have a row for this currency"
 * (`"matched"` / `"no_row"`) — an HOUR posting (never matched, always in
 * frame) counted under a `"matched"` currency is not a lie. Ordering is
 * decided here in TS: count desc, then currency code asc for deterministic
 * results. The result feeds
 * `suggestOnDemandCurrencies(locations, rows, byCurrency)` structurally.
 *
 * The frame stays person-less (ADR-0241); what matching additionally
 * changes for ONE person rides as three explicit options beside the
 * organization arm. `relaxRules` widen: they reach {@link framePredicates}
 * as the frame list passes them, each rule inside its own scope. Two narrow,
 * each the existing SQL twin pushed onto the same predicate list — never a
 * third spelling: `sideJobAcceptedOnly` is
 * {@link sideJobAcceptedSql} (the side-job-only lens), `rejectFor` is
 * `NOT` {@link privateConditionRejectSql} over that person's live `reject`
 * rules (the engine seam's own reading, served job = the counted row). The
 * four numbers share the one statement's WHERE, so an option moves all of
 * them by structure. `bandSatisfied` still reads the frame's own salary rows,
 * so a job that only a lower salary lets in never satisfies the band. The
 * matching-facing faces (the report's market tiles, the home status row) pass
 * all three options; no other caller passes any of them. `isOrganizationExcluded`
 * is about the organization, not the person, and Search and the agent's count
 * pass it too.
 * A `rejectFor.personId` that is not a UUID is refused before any query,
 * like the list input's own `organizationId` shape check. The band-only
 * skills condition (ADR-0242) is another optional narrowing on the same list
 * — {@link jobWithinSkills}, the day's search words rather than the person's
 * state — so the search band's list and count read one predicate; the frame
 * itself keeps its five arms and nothing is saved.
 *
 * Read-only — no impression is recorded (a count is an aggregate, not a
 * result set — ADR-0072, the `candidates-count.tsx` rationale) and nothing
 * is cached (the read exists to answer edits immediately). Also accepts a
 * {@link Transaction} for composed operations.
 */
export async function countPublishedJobsInFrame(
  db: AnyDb | Transaction,
  frame: JobFrame,
  options: {
    organizationId?: string;
    /** Count only postings that declare side-job acceptance (the `side_job_only` lens). */
    sideJobAcceptedOnly?: boolean;
    /** The person's enabled rules, each `relax_*` rule applied inside its own scope. */
    relaxRules?: readonly PrivateConditionRule[];
    /** Drop the postings this person's enabled auto `reject` rules refuse. */
    rejectFor?: { personId: string };
    /** Keep only postings listing EVERY named skill (the search band's all-of condition, ADR-0242). */
    skills?: readonly string[];
    /** Drop the postings of every organization this answers true for — the candidate face's exclusion ({@link IsOrganizationExcluded}). */
    isOrganizationExcluded?: IsOrganizationExcluded;
  } = {},
): Promise<JobFrameCount> {
  const parsed = jobFrameSchema.parse(frame);
  if (options.rejectFor !== undefined && !UUID_PATTERN.test(options.rejectFor.personId)) {
    throw new RangeError(`rejectFor.personId ${options.rejectFor.personId} is not a UUID`);
  }
  const predicates = framePredicates(parsed, options.relaxRules);
  if (options.organizationId !== undefined) {
    predicates.push(eq(jobs.organizationId, options.organizationId));
  }
  if (options.sideJobAcceptedOnly === true) {
    predicates.push(sideJobAcceptedSql());
  }
  const skillsPredicate = jobWithinSkills(options.skills ?? []);
  if (skillsPredicate !== undefined) {
    predicates.push(skillsPredicate);
  }
  if (options.rejectFor !== undefined) {
    // The seam's spelling: the person as a bound parameter, the served job
    // as the outer row. The predicate aliases its own `jobs` join, so the
    // outer `FROM jobs` never self-resolves into it.
    predicates.push(
      sql`NOT ${privateConditionRejectSql({
        personId: sql`${options.rejectFor.personId}::uuid`,
        servedJobId: sql`${jobs.id}`,
      })}`,
    );
  }

  const currency = sql<string | null>`${jobs.posting} -> 'baseSalary' ->> 'currency'`;
  const bandPredicate = jobSatisfiesDesiredBand(parsed.salaryRows);
  const columns = {
    currency,
    count: sql<number>`count(*)::int`,
    newCount: sql<number>`count(*) FILTER (WHERE ${jobs.publishedAt} >= now() - interval '7 days')::int`,
    // Keep the strict-band count in the same bounded GROUP BY aggregation
    // so it adds no extra row transfer.
    bandCount: sql<number>`count(*) FILTER (WHERE ${bandPredicate})::int`,
  };
  const visible = and(isNotNull(jobs.publishedAt), jobRecruitingSql(), ...predicates);
  const { isOrganizationExcluded } = options;
  const rows: FrameCountRow[] = await withTransaction(db, async (tx) => {
    if (isOrganizationExcluded === undefined) {
      return tx.select(columns).from(jobs).where(visible).groupBy(currency);
    }
    const owned = await tx
      .select({ organizationId: jobs.organizationId, ...columns })
      .from(jobs)
      .where(visible)
      .groupBy(jobs.organizationId, currency);
    return acceptedCurrencyRows(tx, owned, isOrganizationExcluded);
  });

  const rowCurrencies = new Set(parsed.salaryRows.map((row) => row.currency));
  return {
    total: rows.reduce((sum, row) => sum + row.count, 0),
    newLast7Days: rows.reduce((sum, row) => sum + row.newCount, 0),
    byCurrency: rows
      .filter((row): row is FrameCountRow & { currency: string } => row.currency !== null)
      .map((row) => ({
        currency: row.currency,
        count: row.count,
        applied: rowCurrencies.has(row.currency) ? ("matched" as const) : ("no_row" as const),
        // A "no_row" currency has no band to satisfy — structurally 0 (the
        // band predicate carries no arm for it), stated here for the reader.
        bandSatisfied: rowCurrencies.has(row.currency) ? row.bandCount : 0,
      }))
      .sort((a, b) => b.count - a.count || a.currency.localeCompare(b.currency)),
  };
}

/** Boundary row carried by a frame-list cursor (`published_at::text`, µs preserved). */
interface FrameListCursorPayload {
  publishedAt: string;
  id: string;
}

function encodeListCursor(payload: FrameListCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode + validate a frame-list cursor token; any shape failure is the typed
 * {@link InvalidCursorError}; a raw SQL/JSON error
 * must never escape). A syntactically valid but stale token simply selects
 * from that keyset position; the token carries no authority of its own —
 * every row it can reach is a published posting, which is public to every
 * candidate anyway (ADR-0070/0082).
 */
function decodeListCursor(cursor: string): FrameListCursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
  const { publishedAt, id } = parsed as { publishedAt?: unknown; id?: unknown };
  const isMalformedCursor =
    typeof publishedAt !== "string" ||
    !PG_TIMESTAMPTZ_TEXT_PATTERN.test(publishedAt) ||
    typeof id !== "string" ||
    !UUID_PATTERN.test(id);
  if (isMalformedCursor) {
    throw new InvalidCursorError();
  }
  return { publishedAt, id };
}

function keysetConditions(predicates: SQL[], boundary: FrameListCursorPayload | null) {
  const conditions: SQL[] = [...predicates];
  if (boundary !== null) {
    conditions.push(
      sql`(${jobs.publishedAt} < ${boundary.publishedAt}::timestamptz OR (${jobs.publishedAt} = ${boundary.publishedAt}::timestamptz AND ${jobs.id} < ${boundary.id}::uuid))`,
    );
  }
  return conditions;
}

/**
 * Frame-list page for the search surface's default view: published postings within the five-axis frame, in
 * `(published_at DESC, id DESC)` keyset order. Newest publication is the fixed order;
 * sort options are deliberately unavailable. The ADR-0100 list shape: every predicate and the
 * LIMIT in SQL, only the fetched rows (≤ limit+1) touched in TS, `deriveJobFacts` per returned row — never a
 * memory fold.
 *
 * The WHERE composes EXACTLY {@link countPublishedJobsInFrame}'s frame arms (the shared {@link
 * framePredicates}) + the same visibility read (`published_at IS NOT NULL`,
 * ADR-0082, on a job that recruits). The employment condition is the frame's own arm ({@link jobWithinEmploymentTypes}) — the search
 * page's band and the MCP override both spell it INTO the frame, never beside it. The band-only skills
 * condition rides BESIDE the frame as the optional `skills` input ({@link jobWithinSkills}, ADR-0242), on the
 * same predicate list as the side-job arm, so `total` and the page narrow together. The market is the whole
 * install (ADR-0070); a caller that wants ONE employer's postings — the
 * posting page's "other open jobs at this company" — passes `organizationId` explicitly, derived from the job it
 * is about. Organization narrowing is an argument, never an ambient property of who is asking.
 *
 * `total` is `count(*)` over the same predicates as the page, issued in the same `withTransaction` transaction (a
 * page beyond the end still reports the true total). Over the bare frame it is the same number {@link
 * countPublishedJobsInFrame} reports — one {@link framePredicates} — so a surface showing both never narrates two.
 *
 * `orgName` joins `organizations.name` on the job's own organization — the employer whose posting this is, since
 * a page can span employers; a missing row folds to `""`.
 *
 * The cursor decode happens before `withTransaction`, so a refused token never opens a transaction or touches the
 * DB. Read-only — no impression is recorded here; the consuming surface calls `recordShownImpressions`. Also
 * accepts a {@link Transaction} for composed operations.
 */
export async function listPublishedJobsInFrame(
  db: AnyDb | Transaction,
  input: JobFrameListInput,
  options: {
    /** Drop the postings of every organization this answers true for — the candidate face's exclusion ({@link IsOrganizationExcluded}); beside the parsed input because a function never rides the contract. */
    isOrganizationExcluded?: IsOrganizationExcluded;
    /**
     * The person's enabled rules, each applied inside its own scope. Pass `organizationId` with them: a
     * scope is a subquery per job that a rule could admit, which is slow over the whole market.
     */
    relaxRules?: readonly PrivateConditionRule[];
  } = {},
): Promise<JobFrameListPage> {
  const parsed = jobFrameListInputSchema.parse(input);
  const boundary = parsed.cursor === undefined ? null : decodeListCursor(parsed.cursor);
  const predicates: SQL[] = [
    isNotNull(jobs.publishedAt),
    jobRecruitingSql(),
    ...framePredicates(parsed.frame, options.relaxRules),
  ];
  if (parsed.organizationId !== undefined) {
    predicates.push(eq(jobs.organizationId, parsed.organizationId));
  }
  if (parsed.sideJobAcceptedOnly === true) {
    predicates.push(sideJobAcceptedSql());
  }
  const skillsPredicate = jobWithinSkills(parsed.skills ?? []);
  if (skillsPredicate !== undefined) {
    predicates.push(skillsPredicate);
  }
  return await withTransaction(db, async (tx) => {
    // The exclusion joins the predicate list BEFORE the total and the page
    // read it, so both narrow together and the page fills to `limit`.
    const excludedArm = await excludedOrganizationsArm(
      tx,
      predicates,
      options.isOrganizationExcluded,
    );
    if (excludedArm !== undefined) predicates.push(excludedArm);
    const [countRow] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(...predicates));
    const conditions = keysetConditions(predicates, boundary);
    // limit + 1 probes for a next page without a second query; the extra
    // row is never parsed or returned. The numbered pager's `offset` walks
    // the SAME order over the SAME predicates as the keyset boundary (the
    // schema refuses both at once), so a page past the end is `rows: []`
    // with the true total.
    const rows = await tx
      .select({
        id: jobs.id,
        title: jobs.title,
        posting: jobs.posting,
        publishedAt: jobs.publishedAt,
        publishedAtText: sql<string>`${jobs.publishedAt}::text`,
        orgName: organizations.name,
      })
      .from(jobs)
      .leftJoin(organizations, eq(organizations.id, jobs.organizationId))
      .where(and(...conditions))
      .orderBy(desc(jobs.publishedAt), desc(jobs.id))
      .offset(parsed.offset ?? 0)
      .limit(parsed.limit + 1)
      .catch((error: unknown) => {
        throw boundary !== null ? translateCursorCast(error) : error;
      });
    const pageRows = rows.slice(0, parsed.limit);
    const last = pageRows.at(-1);
    return {
      total: countRow?.total ?? 0,
      rows: pageRows.map((row) =>
        jobFrameListRowSchema.parse({
          jobId: row.id,
          orgName: row.orgName ?? "",
          publishedAt: row.publishedAt,
          facts: deriveJobFacts({
            title: row.title,
            posting: row.posting,
            publishedAt: row.publishedAt,
          }),
        }),
      ),
      nextCursor:
        rows.length > parsed.limit && last !== undefined
          ? encodeListCursor({ publishedAt: last.publishedAtText, id: last.id })
          : null,
    };
  });
}

/**
 * The browse lane's ranker version: frame predicate + publication recency is
 * a ranker (ADR-0072 — recency is a
 * ranker too, and a changed predicate is a NEW ranker name). Shared by the
 * web `/search` browse loader (`web:job-browse`) and the MCP
 * `list_jobs_in_frame` tool (`mcp:job-frame-browse`) because the ranking is
 * identical — only the surfaces differ. {@link listJobsInFrameForBrowse}
 * stamps it itself; this export is for tests and analysis (the
 * corresponding candidate browse ranker).
 */
export const JOB_BROWSE_RANKER_VERSION = "browse:frame-recency:1";

/**
 * Input for {@link listJobsInFrameForBrowse}: the {@link JobFrameListInput}
 * semantics verbatim, plus the exposure axes the log needs.
 */
export type ListJobsInFrameForBrowseInput = JobFrameListInput & {
  /** The exposure surface to log (e.g. `"web:job-browse"`, `"mcp:job-frame-browse"`). */
  surface: string;
  /** The viewing person's `subject_token`. */
  viewerToken: string;
  /** The candidate face's organization exclusion, handed through to {@link listPublishedJobsInFrame}. */
  isOrganizationExcluded?: IsOrganizationExcluded;
};

/**
 * The frame-browse composition: the one implementation of "list → log"
 * that the web `/search` browse loader and the MCP `list_jobs_in_frame` tool
 * both delegate to, so page semantics, ranking, and exposure-or-fail logging
 * can never drift between the two surfaces. One
 * {@link listPublishedJobsInFrame} page — by keyset (`cursor`/`nextCursor`,
 * the MCP tool's walk) or by `offset` (the web page's numbered pager), both
 * passed through verbatim — then exactly one impression per returned row via
 * `recordShownImpressions` (`itemKind: "job"`, `itemRef` = the job id, ranker
 * {@link JOB_BROWSE_RANKER_VERSION} stamped here, exposure-or-fail: a failed
 * write rejects and nothing is returned; an empty page logs nothing). The
 * `/search/:jobId` neighbor read (no impression — deliberate navigation)
 * stays on the bare page read.
 */
export async function listJobsInFrameForBrowse(
  db: AnyDb,
  input: ListJobsInFrameForBrowseInput,
  deps: RecordShownImpressionsDeps = {},
): Promise<JobFrameListPage> {
  const { surface, viewerToken, isOrganizationExcluded, ...listInput } = input;
  const page = await listPublishedJobsInFrame(db, listInput, {
    ...(isOrganizationExcluded !== undefined && { isOrganizationExcluded }),
  });
  await recordShownImpressions(
    db,
    // The frame is the market's (ADR-0070); every logged row is attributed
    // to the job it showed, never to whoever browsed.
    null,
    {
      viewerToken,
      itemKind: "job",
      surface,
      rankerVersion: JOB_BROWSE_RANKER_VERSION,
      refs: page.rows.map((row) => row.jobId),
    },
    deps,
  );
  return page;
}

/**
 * The employment-type chip vocabulary: published postings that recruit (over the whole market —
 * chips are the pre-frame option list; the frame is deliberately NOT applied) grouped by
 * `posting ->> 'employmentType'` in one `GROUP BY` statement (the ADR-0100
 * bounded-aggregate shape — row transfer = employment groups only, no posting document is Zod-parsed).
 *
 * An undisclosed employmentType (SQL NULL) has no bucket — the byCurrency no-bucket rule: the UI never gets a
 * fake option. Ordering is decided here in TS: `employmentTypeSchema` enum declaration order (FULL_TIME → … →
 * INTERN — the mock's fixed chip order); values that never occur — or a degraded value outside the enum — have
 * no entry. Read-only; also accepts a {@link Transaction}.
 */
export async function jobEmploymentFacetOptions(
  db: AnyDb | Transaction,
): Promise<JobEmploymentFacetOptions> {
  const value = sql<string>`${jobs.posting} ->> 'employmentType'`;
  const predicates: SQL[] = [
    isNotNull(jobs.publishedAt),
    jobRecruitingSql(),
    sql`${jobs.posting} ->> 'employmentType' IS NOT NULL`,
  ];
  const rows = await withTransaction(db, async (tx) =>
    tx
      .select({ value, count: sql<number>`count(*)::int` })
      .from(jobs)
      .where(and(...predicates))
      .groupBy(value),
  );
  const counts = new Map(rows.map((row) => [row.value, row.count]));
  return jobEmploymentFacetOptionsSchema.parse(
    employmentTypeSchema.options
      .filter((option) => counts.has(option))
      .map((option) => ({ value: option, count: counts.get(option) })),
  );
}
