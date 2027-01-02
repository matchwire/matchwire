import { candidateDisplayName, resolveCandidateIdentities } from "./candidate-visibility";
import { UUID_PATTERN } from "./ids";
import { isUniqueViolation } from "./pg-errors";
import { personIdsForTokens } from "./person-lookup";
import { isPersonSurfacedToOrganization, isPersonSurfacedToStaff } from "./surfaced-person";
import {
  type CandidateEvaluation,
  type CandidateProfile,
  type DesiredSalaryRow,
  candidateCardFields,
  candidateProfileSchema,
  type DisclosureContext,
  type DisclosedIntentFieldsOutput,
  type ProgressWorkFlags,
  type TalentPoolMemberSource,
  WATCHLIST_POOL_NAME,
  type WorkStateFilter,
} from "@matchwire/schema";
import { and, asc, count, countDistinct, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { jobStaffVisibilitySql } from "./job-visibility";
import { evaluationStatesFor } from "./evaluations";
import { intentViewerScopeOf, resolveIntentViewerScopes } from "./intent-visibility";
import { recordShownImpressions } from "./impressions";
import {
  candidateEvaluations,
  persons,
  jobs,
  type TalentPool,
  type TalentPoolMember,
  talentPoolMembers,
  talentPools,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";
import {
  candidateThreadParticipationExists,
  consideringExists,
  inContactExists,
  progressStatesFor,
} from "./work-states";
import { openDecisionExistsForPerson } from "./decision-queue";

/**
 * These functions are the only writers of `talent_pools` and
 * `talent_pool_members`; transport tiers never touch the tables directly.
 * Pools are mutable, erasable, employer-internal working state rather than
 * capture, and are invisible to candidates. No pool operation
 * publishes notifications, records interests, or records impressions — the
 * ONE exception is the viewer-facing member-list composition
 * `listPoolMembersForViewer`, which logs the shown set through the
 * shared `recordShownImpressions` helper at the presentation boundary
 * (exposure-or-fail, ADR-0072). Every refusal is typed and writes nothing;
 * nonexistent, cross-organization, and garbage ids are one indistinguishable
 * refusal, so the seam exposes no existence oracle.
 */

/** Why a pool operation was refused. Refusals write NOTHING. */
export type TalentPoolRefusalReason =
  /** The pool does not exist in the caller's organization (cross-organization and garbage ids are indistinguishable). */
  | "pool_not_found"
  /** The organization already has a pool with this name (`UNIQUE(organization_id, name)`), or the name is the reserved watchlist name. */
  | "duplicate_pool_name"
  /** The job anchor does not exist in the caller's organization (cross-organization and garbage ids are indistinguishable; unpublished organization jobs ARE valid). */
  | "job_not_found"
  /** The id points at THE system watchlist — it cannot be renamed, re-anchored, or deleted. */
  | "watchlist_immutable"
  /** The person does not exist or never surfaced to the caller's organization (unknown, unmet and garbage ids are indistinguishable). */
  | "person_not_found";

const REFUSAL_MESSAGES: Record<TalentPoolRefusalReason, string> = {
  pool_not_found: "no such talent pool in this organization",
  duplicate_pool_name: "a talent pool with this name already exists in this organization",
  job_not_found: "no such job to anchor to in this organization",
  watchlist_immutable: "the built-in watchlist cannot be renamed, re-anchored, or deleted",
  person_not_found: "no such person in this organization",
};

/** Stable, non-leaky refusal — safe to surface verbatim. */
export class TalentPoolRefusedError extends Error {
  override name = "TalentPoolRefusedError";
  constructor(readonly reason: TalentPoolRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
  }
}

function refuse(reason: TalentPoolRefusalReason): never {
  throw new TalentPoolRefusedError(reason);
}

const NAME_UNIQUE = "talent_pools_organization_id_name_unique";

/** The pool in the caller's organization, or ONE indistinguishable `pool_not_found`. */
async function poolInOrg(
  tx: Transaction,
  context: DisclosureContext,
  poolId: string,
): Promise<TalentPool> {
  if (!UUID_PATTERN.test(poolId)) refuse("pool_not_found");
  const [pool] = await tx
    .select()
    .from(talentPools)
    .where(and(eq(talentPools.id, poolId), eq(talentPools.organizationId, context.organizationId)))
    .limit(1);
  if (pool === undefined) refuse("pool_not_found");
  return pool;
}

export interface SaveTalentPoolInput {
  /** Present = rename/re-anchor this pool; absent = create a new one. */
  id?: string;
  /** Non-empty display name, unique per organization; the watchlist name is reserved. */
  name: string;
  /** Present ⇒ the pool is a job-anchored target list (unpublished organization jobs ARE valid). */
  jobId?: string;
}

/**
 * Create or rename/re-anchor a pool. Create (no `id`): `jobId`
 * present ⇒ kind `target`, else `pool`. Update (`id` present): declarative —
 * `jobId` present ⇒ target anchored there, absent ⇒ plain pool. Refusals
 * (typed, zero writes, no existence oracle): `pool_not_found`,
 * `duplicate_pool_name` (unique backstop + the reserved watchlist name),
 * `job_not_found` (unpublished organization jobs ARE valid — target lists precede
 * publish), `watchlist_immutable`. An empty/whitespace `name` throws a
 * `RangeError` (a caller bug, not a user-typed refusal).
 */
export async function saveTalentPool(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  input: SaveTalentPoolInput,
): Promise<TalentPool> {
  const name = input.name.trim();
  if (name === "") {
    throw new RangeError("a talent pool needs a non-empty name");
  }
  try {
    return await withTransaction(db, async (tx) => {
      // The watchlist name is reserved — ★ must always have exactly one
      // destination, so a user pool can never squat on it.
      if (name === WATCHLIST_POOL_NAME) refuse("duplicate_pool_name");
      const jobId = input.jobId;
      if (jobId !== undefined) {
        if (!UUID_PATTERN.test(jobId)) refuse("job_not_found");
        const [job] = await tx
          .select({ id: jobs.id })
          .from(jobs)
          .where(
            and(
              eq(jobs.id, jobId),
              eq(jobs.organizationId, context.organizationId),
              // ADR-0149: anchoring a pool to an invisible assignee-only job
              // refuses exactly like a missing one.
              jobStaffVisibilitySql(viewer),
            ),
          )
          .limit(1);
        if (job === undefined) refuse("job_not_found");
      }
      const kind = jobId !== undefined ? ("target" as const) : ("pool" as const);
      if (input.id === undefined) {
        const [created] = await tx
          .insert(talentPools)
          .values({ organizationId: context.organizationId, kind, name, jobId: jobId ?? null })
          .returning();
        if (created === undefined) {
          throw new Error("talent pool insert returned no row");
        }
        return created;
      }
      const existing = await poolInOrg(tx, context, input.id);
      if (existing.kind === "watchlist") refuse("watchlist_immutable");
      const [updated] = await tx
        .update(talentPools)
        .set({ name, kind, jobId: jobId ?? null, updatedAt: new Date() })
        .where(
          and(
            eq(talentPools.id, existing.id),
            eq(talentPools.organizationId, context.organizationId),
          ),
        )
        .returning();
      if (updated === undefined) {
        throw new Error("talent pool update returned no row");
      }
      return updated;
    });
  } catch (error) {
    if (isUniqueViolation(error, NAME_UNIQUE)) {
      throw new TalentPoolRefusedError("duplicate_pool_name");
    }
    throw error;
  }
}

/**
 * Delete a pool; memberships CASCADE. Refusals: `pool_not_found`
 * (nonexistent / cross-organization / garbage — ONE shape), `watchlist_immutable`.
 */
export async function deleteTalentPool(
  db: AnyDb,
  context: DisclosureContext,
  id: string,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const pool = await poolInOrg(tx, context, id);
    if (pool.kind === "watchlist") refuse("watchlist_immutable");
    await tx
      .delete(talentPools)
      .where(
        and(eq(talentPools.id, pool.id), eq(talentPools.organizationId, context.organizationId)),
      );
  });
}

export interface TalentPoolAggregates {
  /** Exact member count (the render cap never truncates counts). */
  members: number;
  /** Members without a chat the viewer can read about a job or agreed terms. */
  uncontacted: number;
  /** Members whose evaluation has a grade; a comment alone does not count as evaluated. */
  evaluated: number;
  /** `members - evaluated`. */
  unevaluated: number;
}

export interface TalentPoolWithAggregates {
  pool: TalentPool;
  aggregates: TalentPoolAggregates;
}

/**
 * The evaluation seam is the only place the evaluated count is produced. A member is evaluated exactly when
 * their organization-level evaluation row has a grade (`grade IS NOT NULL`): a shortlist-only or label-only person is
 * NOT counted. Distinct per person by construction — memberships and evaluations are both unique
 * per (organization, person). The query uses the same set-based per-pool shape as `contactedCountsByPool`.
 */
async function evaluatedCountsByPool(
  tx: Transaction,
  context: DisclosureContext,
  poolIds: string[],
): Promise<Map<string, number>> {
  if (poolIds.length === 0) return new Map();
  const rows = await tx
    .select({
      poolId: talentPoolMembers.poolId,
      evaluated: countDistinct(talentPoolMembers.personId),
    })
    .from(talentPoolMembers)
    .innerJoin(
      candidateEvaluations,
      and(
        eq(candidateEvaluations.personId, talentPoolMembers.personId),
        eq(candidateEvaluations.organizationId, context.organizationId),
      ),
    )
    .where(
      and(
        eq(talentPoolMembers.organizationId, context.organizationId),
        inArray(talentPoolMembers.poolId, poolIds),
        isNotNull(candidateEvaluations.grade),
      ),
    )
    .groupBy(talentPoolMembers.poolId);
  return new Map(rows.map((row) => [row.poolId, row.evaluated]));
}

/**
 * Count a member once if the viewer can read any period of their chat about
 * a job or agreed terms. An active candidacy alone counts only for `in_contact`.
 */
async function contactedCountsByPool(
  tx: Transaction,
  context: DisclosureContext,
  viewer: { personId: string | null },
  poolIds: string[],
): Promise<Map<string, number>> {
  if (poolIds.length === 0) return new Map();
  const rows = await tx
    .select({
      poolId: talentPoolMembers.poolId,
      contacted: count(),
    })
    .from(talentPoolMembers)
    .where(
      and(
        eq(talentPoolMembers.organizationId, context.organizationId),
        inArray(talentPoolMembers.poolId, poolIds),
        candidateThreadParticipationExists(
          context.organizationId,
          viewer,
          sql`${talentPoolMembers.personId}`,
        ),
      ),
    )
    .groupBy(talentPoolMembers.poolId);
  return new Map(rows.map((row) => [row.poolId, row.contacted]));
}

async function aggregatesFor(
  tx: Transaction,
  context: DisclosureContext,
  viewer: { personId: string | null },
  pools: TalentPool[],
): Promise<Map<string, TalentPoolAggregates>> {
  const poolIds = pools.map((pool) => pool.id);
  const memberRows =
    poolIds.length === 0
      ? []
      : await tx
          .select({ poolId: talentPoolMembers.poolId, members: count() })
          .from(talentPoolMembers)
          .where(
            and(
              eq(talentPoolMembers.organizationId, context.organizationId),
              inArray(talentPoolMembers.poolId, poolIds),
            ),
          )
          .groupBy(talentPoolMembers.poolId);
  const membersByPool = new Map(memberRows.map((row) => [row.poolId, row.members]));
  // Set-based like contactedCountsByPool: three queries total,
  // regardless of the pool count — never per-pool round-trips.
  const contactedByPool = await contactedCountsByPool(tx, context, viewer, poolIds);
  const evaluatedByPool = await evaluatedCountsByPool(tx, context, poolIds);
  const aggregates = new Map<string, TalentPoolAggregates>();
  for (const pool of pools) {
    const members = membersByPool.get(pool.id) ?? 0;
    const contacted = contactedByPool.get(pool.id) ?? 0;
    const evaluated = evaluatedByPool.get(pool.id) ?? 0;
    aggregates.set(pool.id, {
      members,
      uncontacted: members - contacted,
      evaluated,
      unevaluated: members - evaluated,
    });
  }
  return aggregates;
}

/** Per-state member counts of ONE pool (the detail filter's `(N)` preview). */
export interface PoolWorkStateCounts {
  members: number;
  unevaluated: number;
  evaluated: number;
  considering: number;
  inContact: number;
  decisionPending: number;
}

/**
 * One pool's member counts per derived work state, in ONE statement over the
 * SAME predicates the member filter and the row chips read (`work-states.ts`
 * + the queue's person-scoped open predicate) — the filter options' `(N)`
 * preview, the filtered list, and the chips come from one ledger and cannot
 * disagree, viewer axis included (decision ②: a count and its row set must derive
 * from the same visible thread set). Evaluation counts partition
 * (`unevaluated + evaluated = members`); progress counts overlap by design.
 * Refusal: `pool_not_found`.
 */
export async function workStateCountsForPool(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  poolId: string,
): Promise<PoolWorkStateCounts> {
  return await withTransaction(db, async (tx) => {
    const pool = await poolInOrg(tx, context, poolId);
    const organizationId = context.organizationId;
    const memberPersonId = sql`${talentPoolMembers.personId}`;
    const memberToken = sql`${persons.subjectToken}`;
    const evaluated = sql`EXISTS (
      SELECT 1 FROM ${candidateEvaluations}
      WHERE ${candidateEvaluations.organizationId} = ${organizationId}
        AND ${candidateEvaluations.personId} = ${talentPoolMembers.personId}
        AND ${candidateEvaluations.grade} IS NOT NULL
    )`;
    const result = await tx.execute(sql`
      SELECT
        count(*)::int AS "members",
        (count(*) FILTER (WHERE NOT ${evaluated}))::int AS "unevaluated",
        (count(*) FILTER (WHERE ${evaluated}))::int AS "evaluated",
        (count(*) FILTER (WHERE ${consideringExists(
          organizationId,
          viewer,
          memberPersonId,
          memberToken,
        )}))::int AS "considering",
        (count(*) FILTER (WHERE ${inContactExists(organizationId, viewer, memberPersonId)}))::int
          AS "inContact",
        (count(*) FILTER (WHERE ${openDecisionExistsForPerson(organizationId, viewer, memberPersonId)}))::int
          AS "decisionPending"
      FROM ${talentPoolMembers}
      JOIN ${persons} ON ${persons.id} = ${talentPoolMembers.personId}
      WHERE ${talentPoolMembers.organizationId} = ${organizationId}
        AND ${talentPoolMembers.poolId} = ${pool.id}
    `);
    const [row] = result.rows as unknown as PoolWorkStateCounts[];
    return (
      row ?? {
        members: 0,
        unevaluated: 0,
        evaluated: 0,
        considering: 0,
        inContact: 0,
        decisionPending: 0,
      }
    );
  });
}

export async function listTalentPools(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
): Promise<TalentPoolWithAggregates[]> {
  return await withTransaction(db, async (tx) => {
    const pools = await tx
      .select()
      .from(talentPools)
      .where(eq(talentPools.organizationId, context.organizationId))
      .orderBy(asc(talentPools.name), asc(talentPools.id));
    const aggregates = await aggregatesFor(tx, context, viewer, pools);
    return pools.map((pool) => {
      const found = aggregates.get(pool.id);
      if (found === undefined) {
        throw new Error("aggregates missing for a listed pool");
      }
      return { pool, aggregates: found };
    });
  });
}

/** One pool with aggregates. Refusal: `pool_not_found`. */
export async function getTalentPool(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  id: string,
): Promise<TalentPoolWithAggregates> {
  return await withTransaction(db, async (tx) => {
    const pool = await poolInOrg(tx, context, id);
    const aggregates = await aggregatesFor(tx, context, viewer, [pool]);
    const found = aggregates.get(pool.id);
    if (found === undefined) {
      throw new Error("aggregates missing for the pool");
    }
    return { pool, aggregates: found };
  });
}

/** Card projection with name and facet-relevant fields, but no contact data. */
export interface TalentPoolMemberCard {
  name: string;
  skills: string[];
  desiredLocations?: NonNullable<CandidateProfile["desiredLocations"]>;
  /** The resolved per-currency desired-salary rows; omitted when the profile states none. */
  desiredSalaries?: DesiredSalaryRow[];
  /** Present only while the person's openToWork is on (ADR-0084). */
  intent?: DisclosedIntentFieldsOutput;
}

/** One pool member entry, ordered by addition descending. */
export interface TalentPoolMemberEntry {
  personId: string;
  /** Opaque `subject_token` — the impressions `itemRef`, never PII (ADR-0064). */
  personToken: string;
  source: TalentPoolMemberSource;
  addedAt: Date;
  /** True if the viewer can read a chat with this candidate about a job or agreed terms. */
  contacted: boolean;
  /**
   * The consent fold's answer for the viewing organization (ADR-0200): at
   * `anonymous` the card's `name` carries the pseudonymous handle, never the
   * real name.
   */
  identityLevel: "full" | "anonymous";
  card: TalentPoolMemberCard;
}

/**
 * A pool's members with the shared card projection, ordered by addition
 * descending with an id tiebreak. Records no impressions itself; the caller
 * that presents results owns exposure-or-fail. Refusal: `pool_not_found`.
 */
export async function listTalentPoolMembers(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  poolId: string,
): Promise<TalentPoolMemberEntry[]> {
  return await withTransaction(db, async (tx) => {
    const pool = await poolInOrg(tx, context, poolId);
    const rows = await tx
      .select({
        personId: talentPoolMembers.personId,
        source: talentPoolMembers.source,
        addedAt: talentPoolMembers.createdAt,
        personToken: persons.subjectToken,
        name: persons.name,
        resume: persons.resume,
      })
      .from(talentPoolMembers)
      .innerJoin(persons, eq(persons.id, talentPoolMembers.personId))
      .where(
        and(
          eq(talentPoolMembers.organizationId, context.organizationId),
          eq(talentPoolMembers.poolId, pool.id),
        ),
      )
      .orderBy(desc(talentPoolMembers.createdAt), desc(talentPoolMembers.id));
    if (rows.length === 0) return [];
    const contactedRows = await tx
      .select({ personId: persons.id })
      .from(persons)
      .where(
        and(
          inArray(
            persons.id,
            rows.map((row) => row.personId),
          ),
          candidateThreadParticipationExists(context.organizationId, viewer, sql`${persons.id}`),
        ),
      );
    const contacted = new Set(contactedRows.map((row) => row.personId));
    // The consent fold (ADR-0200): below an active full grant the card
    // carries the pseudonymous handle in its name seat, never the real name.
    const identities = await resolveCandidateIdentities(
      tx,
      context,
      rows.map((row) => row.personToken),
    );
    // The cross-organization viewer geometry (ADR-0117), batch-resolved
    // through the deny-list seam: same-employer blind (both intent axes) plus
    // the person's active exclusions. The scope reaches the CARD projection
    // only — member selection, order and counts above never read it.
    const intentScopes = await resolveIntentViewerScopes(tx, {
      personIds: rows.map((row) => row.personId),
      viewerOrgId: context.organizationId,
    });
    return rows.map((row) => {
      const parsed = candidateProfileSchema.parse(row.resume);
      const identity = identities.get(row.personToken);
      return {
        personId: row.personId,
        personToken: row.personToken,
        source: row.source,
        addedAt: row.addedAt,
        contacted: contacted.has(row.personId),
        identityLevel: identity?.level ?? "anonymous",
        // The ADR-0084/0165 gating happens inside the shared projection.
        card: {
          name: candidateDisplayName(identity, row.personId, row.name),
          ...candidateCardFields(parsed, intentViewerScopeOf(intentScopes, row.personId)),
        },
      };
    });
  });
}

/**
 * The pool lane's shared ranker version:
 * member recency is a ranker too. Shared by the web `/pools` detail loader
 * (`web:talent-pool`) and the MCP `list_talent_pool_members` tool
 * (`mcp:talent-pool`) because the ranking is identical — only the surfaces
 * differ. {@link listPoolMembersForViewer} stamps it itself; this export
 * keeps tests and analysis on the same version constant.
 */
export const POOL_MEMBER_RANKER_VERSION = "pool:member-recency:1";

/**
 * Filter semantics over the bulk lookups: the evaluation axis reads the grade
 * fact; the progress axis reads the derived flags (`work-states.ts` — the same
 * predicates the counts use, so a filtered list and its `(N)` preview cannot
 * disagree). The filter vocabulary is `@matchwire/schema`'s
 * `WORK_STATE_FILTER_VALUES` registry — locale-free pure contract.
 */
function matchesWorkStateFilter(
  filter: WorkStateFilter,
  evaluation: CandidateEvaluation | undefined,
  progress: ProgressWorkFlags | undefined,
): boolean {
  switch (filter) {
    case "unevaluated":
      return evaluation === undefined || evaluation.grade === null;
    case "evaluated":
      return evaluation !== undefined && evaluation.grade !== null;
    case "considering":
      return progress?.considering === true;
    case "in_contact":
      return progress?.inContact === true;
    case "decision_pending":
      return progress?.decisionPending === true;
    default:
      return true;
  }
}

/** The progress-axis filter values — the only filters that need the derived flags. */
const PROGRESS_FILTERS: ReadonlySet<WorkStateFilter> = new Set([
  "considering",
  "in_contact",
  "decision_pending",
]);

/** One shown pool member: the member entry plus the organization-level evaluation (null = never evaluated). */
export interface TalentPoolMemberWithEvaluation extends TalentPoolMemberEntry {
  evaluation: CandidateEvaluation | null;
}

export interface ListPoolMembersForViewerInput {
  poolId: string;
  /** The exposure surface to log (e.g. `"web:talent-pool"`, `"mcp:talent-pool"`). */
  surface: string;
  /** The viewing person's `subject_token`. */
  viewerToken: string;
  /** Optional member filter (the work-state registry's 6 values); omitted means all members. */
  filter?: WorkStateFilter;
  /** Skip this many matching members before applying the limit. */
  offset?: number;
  /** Optional display cap, applied AFTER the filter; omitted = uncapped. */
  limit?: number;
}

/**
 * The single pool member-list composition for
 * "list → filter/cap → log → return" that the web `/pools` detail loader and
 * the MCP `list_talent_pool_members` tool both delegate to.
 * {@link listTalentPoolMembers} (added-desc order) + {@link evaluationStatesFor}
 * (bulk badge lookup over ALL members — the filter needs every state; the
 * progress flags load the same way, and only when a progress filter asks),
 * then `filter`, `offset` and `limit` select the page, and ONLY the shown set is
 * logged via `recordShownImpressions` (`itemRef` = `subject_token`, ranker
 * {@link POOL_MEMBER_RANKER_VERSION} stamped here, exposure-or-fail; an
 * empty shown set logs nothing). `pool_not_found` propagates from the member
 * read BEFORE anything is logged.
 */
export async function listPoolMembersForViewer(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  input: ListPoolMembersForViewerInput,
): Promise<TalentPoolMemberWithEvaluation[]> {
  const members = await listTalentPoolMembers(db, context, viewer, input.poolId);
  const states = await evaluationStatesFor(
    db,
    context,
    members.map((member) => member.personId),
  );
  const filter = input.filter ?? "all";
  const progress = PROGRESS_FILTERS.has(filter)
    ? await progressStatesFor(
        db,
        context,
        members.map((member) => member.personId),
        viewer,
      )
    : new Map<string, ProgressWorkFlags>();
  const filtered = members.filter((member) =>
    matchesWorkStateFilter(filter, states.get(member.personId), progress.get(member.personId)),
  );
  const offset = input.offset ?? 0;
  const shown = filtered.slice(
    offset,
    input.limit === undefined ? undefined : offset + input.limit,
  );
  await recordShownImpressions(db, context, {
    viewerToken: input.viewerToken,
    itemKind: "person",
    surface: input.surface,
    rankerVersion: POOL_MEMBER_RANKER_VERSION,
    refs: shown.map((member) => member.personToken),
  });
  return shown.map((member) => ({
    ...member,
    evaluation: states.get(member.personId) ?? null,
  }));
}

/**
 * The person, when they surfaced to the caller's organization
 * ({@link isPersonSurfacedToOrganization}), or ONE indistinguishable
 * `person_not_found` — a person the organization never met is refused exactly
 * like one that does not exist.
 */
async function requireSurfacedPerson(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<{ id: string }> {
  if (!(await isPersonSurfacedToOrganization(tx, context, personId))) refuse("person_not_found");
  return { id: personId };
}

/**
 * Idempotent membership insert: an existing membership returns the existing
 * row UNCHANGED (source is provenance of the FIRST add — a re-add must be a
 * no-op, `UNIQUE(organization_id, pool_id, person_id)` is the lock).
 */
async function addMemberInTx(
  tx: Transaction,
  context: DisclosureContext,
  poolId: string,
  personId: string,
  source: TalentPoolMemberSource,
): Promise<TalentPoolMember> {
  const [inserted] = await tx
    .insert(talentPoolMembers)
    .values({ organizationId: context.organizationId, poolId, personId, source })
    .onConflictDoNothing()
    .returning();
  if (inserted !== undefined) return inserted;
  const [existing] = await tx
    .select()
    .from(talentPoolMembers)
    .where(
      and(
        eq(talentPoolMembers.organizationId, context.organizationId),
        eq(talentPoolMembers.poolId, poolId),
        eq(talentPoolMembers.personId, personId),
      ),
    )
    .limit(1);
  if (existing === undefined) {
    throw new Error("membership neither inserted nor found");
  }
  return existing;
}

export interface AddTalentPoolMemberInput {
  poolId: string;
  personId: string;
  source: TalentPoolMemberSource;
}

/**
 * Add a member idempotently: an existing membership returns the
 * existing row unchanged. Only a person who surfaced to the organization may
 * be added; an existing membership does not count as surfacing. Refusals:
 * `pool_not_found`, then `person_not_found` for a person who does not exist or
 * never surfaced (both zero-write, no existence oracle).
 */
export async function addTalentPoolMember(
  db: AnyDb,
  context: DisclosureContext,
  input: AddTalentPoolMemberInput,
): Promise<TalentPoolMember> {
  return await withTransaction(db, async (tx) => {
    const pool = await poolInOrg(tx, context, input.poolId);
    const person = await requireSurfacedPerson(tx, context, input.personId);
    return await addMemberInTx(tx, context, pool.id, person.id, input.source);
  });
}

/** A candidate from a staff listing must still be visible when the caller adds them. */
export async function addVisibleCandidateToPool(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  input: ({ personToken: string } | { personId: string }) &
    ({ poolId: string } | { watchlist: true }),
): Promise<TalentPoolMember> {
  return withTransaction(db, async (tx) => {
    const pool = "poolId" in input ? await poolInOrg(tx, context, input.poolId) : undefined;
    const id =
      "personId" in input
        ? input.personId
        : (await personIdsForTokens(tx, [input.personToken]))?.[0];
    if (id === undefined || !(await isPersonSurfacedToStaff(tx, context, viewer, id))) {
      refuse("person_not_found");
    }
    await requireSurfacedPerson(tx, context, id);
    const destination = pool ?? (await ensureWatchlist(tx, context));
    return addMemberInTx(tx, context, destination.id, id, "manual");
  });
}

export interface RemoveTalentPoolMemberInput {
  poolId: string;
  personId: string;
}

/**
 * Remove a member idempotently: an absent membership is a no-op.
 * Refusal: `pool_not_found`.
 */
export async function removeTalentPoolMember(
  db: AnyDb,
  context: DisclosureContext,
  input: RemoveTalentPoolMemberInput,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const pool = await poolInOrg(tx, context, input.poolId);
    // A non-UUID personId cannot be a member — the same no-op as an absent
    // membership (never a raw PG cast error).
    if (!UUID_PATTERN.test(input.personId)) return;
    await tx
      .delete(talentPoolMembers)
      .where(
        and(
          eq(talentPoolMembers.organizationId, context.organizationId),
          eq(talentPoolMembers.poolId, pool.id),
          eq(talentPoolMembers.personId, input.personId),
        ),
      );
  });
}

async function watchlistOf(
  tx: Transaction,
  context: DisclosureContext,
): Promise<TalentPool | undefined> {
  const [watchlist] = await tx
    .select()
    .from(talentPools)
    .where(
      and(
        eq(talentPools.organizationId, context.organizationId),
        eq(talentPools.kind, "watchlist"),
      ),
    )
    .limit(1);
  return watchlist;
}

/**
 * THE organization watchlist, created lazily on first use. Concurrent-create safe:
 * the partial unique (`ONE watchlist per organization`) plus `ON CONFLICT DO
 * NOTHING` + re-read collapse the race onto the winner.
 */
async function ensureWatchlist(tx: Transaction, context: DisclosureContext): Promise<TalentPool> {
  const existing = await watchlistOf(tx, context);
  if (existing !== undefined) return existing;
  const [created] = await tx
    .insert(talentPools)
    .values({
      organizationId: context.organizationId,
      kind: "watchlist",
      name: WATCHLIST_POOL_NAME,
    })
    .onConflictDoNothing()
    .returning();
  if (created !== undefined) return created;
  const winner = await watchlistOf(tx, context);
  if (winner === undefined) {
    throw new Error("watchlist neither created nor found after conflict");
  }
  return winner;
}

/**
 * ★ on: lazily ensures THE organization watchlist, then adds the person (manual,
 * idempotent). Refusal: `person_not_found` for a person who does not exist or
 * never surfaced to the organization (zero-write — the check runs before the
 * ensure, so a refused add creates no watchlist).
 */
export async function addToWatchlist(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
): Promise<TalentPoolMember> {
  return await withTransaction(db, async (tx) => {
    const person = await requireSurfacedPerson(tx, context, personId);
    const watchlist = await ensureWatchlist(tx, context);
    return await addMemberInTx(tx, context, watchlist.id, person.id, "manual");
  });
}

/**
 * ★ off — IDEMPOTENT: no watchlist yet, or an absent membership, is a no-op
 * (a pure removal never creates state).
 */
export async function removeFromWatchlist(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
): Promise<void> {
  // A non-UUID personId cannot be a member — the same no-op (never a raw
  // PG cast error).
  if (!UUID_PATTERN.test(personId)) return;
  await withTransaction(db, async (tx) => {
    const watchlist = await watchlistOf(tx, context);
    if (watchlist === undefined) return;
    await tx
      .delete(talentPoolMembers)
      .where(
        and(
          eq(talentPoolMembers.organizationId, context.organizationId),
          eq(talentPoolMembers.poolId, watchlist.id),
          eq(talentPoolMembers.personId, personId),
        ),
      );
  });
}

/**
 * The person ids on the organization's watchlist — ★ state for discovery cards
 * Empty when no watchlist exists yet.
 */
export async function listWatchlistPersonIds(
  db: AnyDb,
  context: DisclosureContext,
): Promise<Set<string>> {
  return await withTransaction(db, async (tx) => {
    const watchlist = await watchlistOf(tx, context);
    if (watchlist === undefined) return new Set<string>();
    const rows = await tx
      .select({ personId: talentPoolMembers.personId })
      .from(talentPoolMembers)
      .where(
        and(
          eq(talentPoolMembers.organizationId, context.organizationId),
          eq(talentPoolMembers.poolId, watchlist.id),
        ),
      );
    return new Set(rows.map((row) => row.personId));
  });
}
