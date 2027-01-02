import {
  addTalentPoolMember,
  addToWatchlist,
  deleteTalentPool,
  getDb,
  getPersonToken,
  listJobPostingSelectors,
  listPoolMembersForViewer,
  listTalentPools,
  listWatchlistPersonIds,
  type PoolWorkStateCounts,
  removeFromWatchlist,
  removeTalentPoolMember,
  saveTalentPool,
  type TalentPoolAggregates,
  type TalentPoolMemberEntry,
  type TalentPoolMemberWithEvaluation,
  TalentPoolRefusedError,
  type TalentPoolRefusalReason,
  workStateCountsForPool,
} from "@matchwire/db";
import type { DisclosureContext, WorkStateFilter } from "@matchwire/schema";
import { clampPage, pageCountOf } from "./lib/page-param";
import type { EvaluationBadge } from "./evaluations.server";

/**
 * Server-side talent-pool data access (ADR-0077): the `/pools`
 * loaders/actions call the database choke points directly — this module adds no
 * write path. Exposure logging for the member list is seam-owned since
 * the detail loader delegates to `listPoolMembersForViewer`
 * (`@matchwire/db`), which logs one impression per shown card
 * (exposure-or-fail, ADR-0072) — a member may be first exposed on this page.
 */

const POOL_MEMBER_PAGE_SIZE = 50;

/** Filter value → the ledger count field that previews it (`all` previews everyone). */
export const FILTER_COUNT_KEYS = {
  all: "members",
  unevaluated: "unevaluated",
  evaluated: "evaluated",
  considering: "considering",
  in_contact: "inContact",
  decision_pending: "decisionPending",
} as const satisfies Record<WorkStateFilter, keyof PoolWorkStateCounts>;

export interface PoolListEntry {
  id: string;
  kind: string;
  name: string;
  /** The anchor job's id, for target lists — member links carry it as `?job=`. */
  jobId?: string;
  /** The anchor job's title, for target lists. */
  jobTitle?: string;
  aggregates: TalentPoolAggregates;
}

export interface PoolsPageData {
  pools: PoolListEntry[];
  /** Published-OR-DRAFT jobs for the create form — target lists precede publish. */
  jobs: Array<{ jobId: string; title: string }>;
}

export async function loadPoolsPage(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<PoolsPageData> {
  const db = getDb();
  // Title map + create-form job list use the title-only selector
  // read — drafts included (target lists precede publish), no JSONB.
  const [pools, postings] = await Promise.all([
    listTalentPools(db, context, { personId: viewerPersonId }),
    listJobPostingSelectors(db, context, { side: "staff", personId: viewerPersonId }),
  ]);
  const titleByJob = new Map(postings.map((record) => [record.jobId, record.title]));
  return {
    pools: pools.map(({ pool, aggregates }) => ({
      id: pool.id,
      kind: pool.kind,
      name: pool.name,
      ...(pool.jobId !== null && titleByJob.has(pool.jobId)
        ? { jobTitle: titleByJob.get(pool.jobId) }
        : {}),
      aggregates,
    })),
    jobs: postings.map((record) => ({ jobId: record.jobId, title: record.title })),
  };
}

type PoolLensRow = PoolListEntry;

export interface PoolLensData {
  /** The watchlist row first (when it exists), then `listTalentPools` order. */
  pools: PoolLensRow[];
  /** Published-OR-DRAFT jobs for the create form — target lists precede publish. */
  jobs: Array<{ jobId: string; title: string }>;
}

/**
 * Load the `/candidates?tab=pool` on-hand lens: the pool list with the
 * watchlist pinned first. The lens renders no member cards, so this read logs
 * no impression (ADR-0072 exposure 1:1).
 */
export async function loadPoolLensPage(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<PoolLensData> {
  const page = await loadPoolsPage(context, viewerPersonId);
  return {
    pools: [
      ...page.pools.filter((row) => row.kind === "watchlist"),
      ...page.pools.filter((row) => row.kind !== "watchlist"),
    ],
    jobs: page.jobs,
  };
}

export interface PoolDetailData {
  pool: PoolListEntry;
  page: number;
  pageSize: number;
  /** Matching members across all pages. */
  total: number;
  members: TalentPoolMemberEntry[];
  /** Evaluation badges for the shown members (absent = never evaluated). */
  evaluations: Record<string, EvaluationBadge>;
  /** The applied member filter (`all` or one of the five work states). */
  filter: WorkStateFilter;
  /**
   * Exact per-state member counts — the filter options' `(N)` preview, from
   * the SAME ledger predicates the filtered list reads (never truncated by
   * the render cap).
   */
  filterCounts: PoolWorkStateCounts;
}

/**
 * Load one pool's detail page. The member list is the shared composition
 * `listPoolMembersForViewer` (`@matchwire/db`) — the same
 * "list → filter/cap → log → return" core the MCP
 * `list_talent_pool_members` tool reads through: bulk evaluation lookup,
 * the evaluation filter, the render cap, and one `web:talent-pool`
 * impression per rendered card (exposure-or-fail, so a logging failure
 * fails the render). Typed results distinguish these route outcomes:
 * `null` = the session person vanished (route signs out);
 * `{ refused }` = the pool is not visible to the organization (route 404s) —
 * never thrown across the route boundary.
 */
export async function loadPoolDetail(
  context: DisclosureContext,
  input: { poolId: string; viewerPersonId: string; filter?: WorkStateFilter; page?: string | null },
): Promise<PoolDetailData | { refused: TalentPoolRefusalReason } | null> {
  const db = getDb();
  const viewerToken = await getPersonToken(db, input.viewerPersonId);
  if (viewerToken === null) return null;
  // The staff viewer axis (ADR-0149): chips, filter counts, aggregates, and
  // each row's contacted flag all derive from this ONE viewer's visible
  // thread set, so the numbers and the rows cannot disagree (ruling 2).
  const viewer = { personId: input.viewerPersonId };

  const pools = await listTalentPools(db, context, viewer);
  const found = pools.find((entry) => entry.pool.id === input.poolId);
  if (found === undefined) return { refused: "pool_not_found" };
  // Anchor-job title map uses the title-only selector read — drafts
  // included (a pool may anchor a draft job), no JSONB.
  const postings = await listJobPostingSelectors(db, context, {
    side: "staff",
    personId: input.viewerPersonId,
  });
  const titleByJob = new Map(postings.map((record) => [record.jobId, record.title]));

  // Filter + render cap + exposure ride the shared composition:
  // only the members actually rendered are logged (exposure = the shown
  // set, ADR-0072).
  const filter = input.filter ?? "all";
  // The pool may vanish between the list read and the member read (delete
  // race) — convert that refusal at the choke-point call, like the action
  // helpers below; anything else stays the ErrorBoundary's 500.
  let members: TalentPoolMemberWithEvaluation[];
  let filterCounts: PoolWorkStateCounts;
  let total: number;
  let page: number;
  try {
    filterCounts = await workStateCountsForPool(db, context, viewer, input.poolId);
    total = filterCounts[FILTER_COUNT_KEYS[filter]];
    page = clampPage(input.page ?? null, pageCountOf(total, POOL_MEMBER_PAGE_SIZE));
    members = await listPoolMembersForViewer(db, context, viewer, {
      poolId: input.poolId,
      surface: "web:talent-pool",
      viewerToken,
      filter,
      offset: (page - 1) * POOL_MEMBER_PAGE_SIZE,
      limit: POOL_MEMBER_PAGE_SIZE,
    });
  } catch (error) {
    if (error instanceof TalentPoolRefusedError) return { refused: error.reason };
    throw error;
  }

  return {
    pool: {
      id: found.pool.id,
      kind: found.pool.kind,
      name: found.pool.name,
      // The anchor's id rides only with its title: a job this viewer cannot
      // see names neither (ADR-0149) — the pool itself is the organization's.
      ...(found.pool.jobId !== null && titleByJob.has(found.pool.jobId)
        ? { jobId: found.pool.jobId, jobTitle: titleByJob.get(found.pool.jobId) }
        : {}),
      aggregates: found.aggregates,
    },
    page,
    pageSize: POOL_MEMBER_PAGE_SIZE,
    total,
    members,
    evaluations: Object.fromEntries(
      members.flatMap((member) =>
        member.evaluation === null
          ? []
          : [[member.personId, { grade: member.evaluation.grade }] as const],
      ),
    ),
    filter,
    filterCounts,
  };
}

/** ★ state + pool options for the discovery surfaces. */
export interface DiscoveryPoolContext {
  /** person ids currently on the organization's watchlist. */
  watchlist: string[];
  /** Non-watchlist pools for the "Add to pool" select. */
  pools: Array<{ id: string; name: string }>;
}

export async function loadDiscoveryPoolContext(
  context: DisclosureContext,
  viewerPersonId: string,
): Promise<DiscoveryPoolContext> {
  const db = getDb();
  const [watchlist, pools] = await Promise.all([
    listWatchlistPersonIds(db, context),
    listTalentPools(db, context, { personId: viewerPersonId }),
  ]);
  return {
    watchlist: [...watchlist],
    pools: pools
      .filter((entry) => entry.pool.kind !== "watchlist")
      .map((entry) => ({ id: entry.pool.id, name: entry.pool.name })),
  };
}

export type PoolActionResult = { ok: true } | { refused: TalentPoolRefusalReason };

/** Create a pool (job anchor optional — published or draft) through the single writer. */
export async function createPool(
  context: DisclosureContext,
  viewerPersonId: string,
  input: { name: string; jobId?: string },
): Promise<PoolActionResult> {
  try {
    await saveTalentPool(getDb(), context, { personId: viewerPersonId }, input);
  } catch (error) {
    if (error instanceof TalentPoolRefusedError) return { refused: error.reason };
    throw error;
  }
  return { ok: true };
}

/** Delete a pool (never the watchlist) through the single writer. */
export async function removePool(
  context: DisclosureContext,
  id: string,
): Promise<PoolActionResult> {
  try {
    await deleteTalentPool(getDb(), context, id);
  } catch (error) {
    if (error instanceof TalentPoolRefusedError) return { refused: error.reason };
    throw error;
  }
  return { ok: true };
}

/** Manual member addition (the "Add to pool" gesture). */
export async function addMember(
  context: DisclosureContext,
  input: { poolId: string; personId: string },
): Promise<PoolActionResult> {
  try {
    await addTalentPoolMember(getDb(), context, { ...input, source: "manual" });
  } catch (error) {
    if (error instanceof TalentPoolRefusedError) return { refused: error.reason };
    throw error;
  }
  return { ok: true };
}

/** Member remove (idempotent at the choke point). */
export async function removeMember(
  context: DisclosureContext,
  input: { poolId: string; personId: string },
): Promise<PoolActionResult> {
  try {
    await removeTalentPoolMember(getDb(), context, input);
  } catch (error) {
    if (error instanceof TalentPoolRefusedError) return { refused: error.reason };
    throw error;
  }
  return { ok: true };
}

/** The ★ toggle: on = lazy watchlist add, off = idempotent remove. */
export async function toggleWatchlist(
  context: DisclosureContext,
  input: { personId: string; on: boolean },
): Promise<PoolActionResult> {
  try {
    if (input.on) await addToWatchlist(getDb(), context, input.personId);
    else await removeFromWatchlist(getDb(), context, input.personId);
  } catch (error) {
    if (error instanceof TalentPoolRefusedError) return { refused: error.reason };
    throw error;
  }
  return { ok: true };
}
