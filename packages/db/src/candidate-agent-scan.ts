import {
  type CandidateProfile,
  deriveCandidateAgentRunState,
  type DisclosureContext,
  frameFromProfile,
  candidateProfileMatchReadiness,
  type JobFrame,
  type PrivateConditionRule,
} from "@matchwire/schema";
import { asc, gt } from "drizzle-orm";
import { recordAgentActivityEventsIfNew } from "./agent-activity";
import { listPublishedJobsInFrame } from "./job-frame";
import { enabledConditionRules } from "./private-conditions";
import { organizations, persons } from "./schema";
import type { AnyDb } from "./transaction";

/**
 * Keep this scan independent of model calls and delegation decisions. Use the same
 * published-job filters for activity counts and the matches sent to assessment. Record
 * only new activity so repeated or overlapping scans cannot duplicate ledger entries. A
 * background scan shows no results and must not record impressions (ADR-0072). Only the
 * activity writer may write here (ADR-0101). Leave consent, intent, delegation and
 * profile data untouched (ADR-0093, ADR-0109).
 */

/** Persons per keyset page of the walk. */
export const SCAN_PAGE_LIMIT = 100;

/**
 * Ceiling on postings examined per person × organization in one run, in
 * `published_at DESC` order — so one person's worst case across a whole run is
 * `organizations × this × 2` rows (2 = the two kinds). Spelled per
 * organization because the frame read itself is organization-scoped.
 *
 * The PEOPLE side is deliberately unbounded — a truncated person is a silent
 * skip, indistinguishable from dormancy, which would be a lie in the report.
 * Postings past the ceiling simply wait; scaling the population is out of
 * scope (PRD §Out of scope).
 */
export const MAX_JOBS_PER_PERSON_PER_RUN = 500;

/** The all-published population: every axis spelled as "no condition". */
const EMPTY_FRAME: JobFrame = {
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
};

/** Injectable seams (defaults are the real ones). */
export interface CandidateAgentScanDeps {
  /** The scan's "now" — the `occurred_at` every row of this run carries. */
  now?: () => Date;
  /**
   * Organizations to leave out of this run entirely (the caller-injected
   * matching-pause read — this module stays billing-free). Excluded
   * organizations get NOT ONE ROW, exactly like an organization with no
   * postings in frame.
   */
  isOrganizationExcluded?: (organizationId: string) => Promise<boolean>;
  /**
   * The job ids to leave out of this run, among the ones handed in — the
   * edition's one question asked for a list of jobs (ADR-0133; the read the
   * worker tier owns — this module stays edition-free). Asked ONCE per
   * organization per run with every job the organization could hand out
   * (the all-published population, no side-job lens); an excluded job
   * appears in neither funnel stage, exactly like a posting outside the
   * frame.
   */
  excludedJobIds?: (
    organizationId: string,
    jobIds: readonly string[],
  ) => Promise<ReadonlySet<string>>;
}

/**
 * The scan's per-organization exclusion sets: {@link CandidateAgentScanDeps.excludedJobIds}
 * asked once per organization with every published job it could hand out
 * (the all-published population, no side-job lens — the same read the
 * funnel's `considered` stage makes). Shared by the daily run and the
 * one-person cycle so both ask the same question with the same list; an
 * organization with nothing to hand out is asked nothing.
 */
export async function excludedJobsByOrganization(
  db: AnyDb,
  orgs: readonly { id: string }[],
  excludedJobIds: NonNullable<CandidateAgentScanDeps["excludedJobIds"]>,
): Promise<Map<string, ReadonlySet<string>>> {
  const excludedJobsByOrg = new Map<string, ReadonlySet<string>>();
  for (const org of orgs) {
    const jobIds = await jobIdsInFrame(db, { organizationId: org.id }, EMPTY_FRAME, false);
    if (jobIds.length === 0) continue;
    excludedJobsByOrg.set(org.id, await excludedJobIds(org.id, jobIds));
  }
  return excludedJobsByOrg;
}

/** One scan's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface CandidateAgentScanResult {
  /** Persons walked, running or not. */
  scanned: number;
  /** Persons the state rule called running. */
  running: number;
  /** Ledger rows this run newly appended (dedupe-suppressed replays excluded). */
  inserted: number;
}

/**
 * Job ids inside `frame`, newest publication first, capped at
 * {@link MAX_JOBS_PER_PERSON_PER_RUN}. Keyset paging through the shared frame
 * read — no predicate is re-expressed here. The side-job lens rides the
 * shared facet arm, so a side-job-only person's funnel never contains a
 * posting they could not take.
 */
async function jobIdsInFrame(
  db: AnyDb,
  context: DisclosureContext,
  frame: JobFrame,
  sideJobAcceptedOnly: boolean,
  relaxRules: readonly PrivateConditionRule[] = [],
): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  while (ids.length < MAX_JOBS_PER_PERSON_PER_RUN) {
    const page = await listPublishedJobsInFrame(
      db,
      {
        frame,
        // The ledger stamps the organization that OWNS each posting, so this
        // scan walks one employer at a time and says so explicitly — the market
        // read itself no longer narrows by organization.
        organizationId: context.organizationId,
        ...(sideJobAcceptedOnly ? { sideJobAcceptedOnly } : {}),
        cursor,
        limit: Math.min(100, MAX_JOBS_PER_PERSON_PER_RUN - ids.length),
      },
      { relaxRules },
    );
    ids.push(...page.rows.map((row) => row.jobId));
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return ids;
}

/** One walked person's page row — the projection the scan body reads. */
export interface ScanPersonRow {
  id: string;
  resume: unknown;
  onboardedAt: Date | null;
}

/**
 * ONE person's scan body — the daily walk and the event-driven person cycle call this SAME
 * function, so the state rule, the two funnel
 * reads, and the ledger write can never drift between the two cadences.
 * Dormant ⇒ NOT ONE ROW anywhere: a resting person's report must not
 * accumulate while they rest.
 */
export async function scanCandidateAgentPerson(
  db: AnyDb,
  args: {
    person: ScanPersonRow;
    /** Organizations to cover, already filtered by the caller's pause read. */
    orgs: readonly { id: string }[];
    /** Per-organization paused job ids (empty set = nothing paused). */
    excludedJobsByOrg: ReadonlyMap<string, ReadonlySet<string>>;
    /** The `occurred_at` every row of this pass carries. */
    now: Date;
  },
): Promise<{ running: boolean; inserted: number }> {
  const profile = args.person.resume as CandidateProfile & { mobility?: string };
  const state = deriveCandidateAgentRunState({
    mobility: profile?.mobility,
    sideJobDesire: profile?.sideJobDesire,
    onboardedAt: args.person.onboardedAt,
    hasProfileMaterial: candidateProfileMatchReadiness(profile).ready,
    hasDesiredLocations: (profile?.desiredLocations?.length ?? 0) > 0,
  });
  if (!state.running) return { running: false, inserted: 0 };
  // Under the side-job lens BOTH funnel stages narrow: a posting the
  // person could not take was never "considered" either.
  const sideJobOnly = state.lens === "side_job_only";

  // A relax rule loosens the frame only for the jobs inside its scope (ADR-0167). Reject rules never
  // narrow here: scan is supply, not decision.
  const frame = frameFromProfile(profile);
  const relaxRules = await enabledConditionRules(db, args.person.id);
  let inserted = 0;
  for (const org of args.orgs) {
    const context = { organizationId: org.id };
    const excluded = args.excludedJobsByOrg.get(org.id);
    // A capped-out job leaves BOTH funnel stages: `frame_matched` stays a
    // subset of `considered` because matched intersects consideredSet.
    const considered = (await jobIdsInFrame(db, context, EMPTY_FRAME, sideJobOnly)).filter(
      (jobId) => excluded === undefined || !excluded.has(jobId),
    );
    if (considered.length === 0) continue;
    const consideredSet = new Set(considered);
    // Intersecting back onto the population keeps `frame_matched` a
    // subset even at the ceiling, where the two reads can otherwise end on
    // different postings.
    const matched = (await jobIdsInFrame(db, context, frame, sideJobOnly, relaxRules)).filter(
      (jobId) => consideredSet.has(jobId),
    );
    const written = await recordAgentActivityEventsIfNew(db, context, [
      ...considered.map((jobId) => ({
        personId: args.person.id,
        kind: "considered" as const,
        jobId,
        occurredAt: args.now,
        provenance: "inferred" as const,
      })),
      ...matched.map((jobId) => ({
        personId: args.person.id,
        kind: "frame_matched" as const,
        jobId,
        occurredAt: args.now,
        provenance: "inferred" as const,
      })),
    ]);
    inserted += written.inserted;
  }
  return { running: true, inserted };
}

/**
 * Run one candidate-agent scan.
 *
 * Organizations are covered exhaustively (the frame predicate is
 * organization-scoped while persons are service-global, so a single
 * organization would leave the rest of the market unscanned), and each row is
 * stamped with the organization that OWNS the posting. The organization list
 * is read once and applied per running person rather than re-walking `persons`
 * per organization: identical coverage and identical frame-query count, with a
 * stable `scanned` count and one keyset walk instead of N.
 *
 * The walk is keyed on `persons.id` — immutable, so a profile edited mid-run
 * can neither be visited twice nor skipped (the `updated_at DESC` list order
 * would allow both).
 */
export async function runCandidateAgentScan(
  db: AnyDb,
  deps: CandidateAgentScanDeps = {},
): Promise<CandidateAgentScanResult> {
  const now = deps.now?.() ?? new Date();
  const allOrgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(asc(organizations.createdAt), asc(organizations.id));
  const orgs: typeof allOrgs = [];
  for (const org of allOrgs) {
    if (deps.isOrganizationExcluded === undefined || !(await deps.isOrganizationExcluded(org.id))) {
      orgs.push(org);
    }
  }
  const result: CandidateAgentScanResult = { scanned: 0, running: 0, inserted: 0 };
  if (orgs.length === 0) return result;
  // One question per organization per RUN (not per person): the answer set
  // is stable enough for a scan, and the walk stays O(orgs) on it.
  const excludedJobsByOrg =
    deps.excludedJobIds === undefined
      ? new Map<string, ReadonlySet<string>>()
      : await excludedJobsByOrganization(db, orgs, deps.excludedJobIds);

  let after: string | undefined;
  for (;;) {
    const page = await db
      .select({
        id: persons.id,
        resume: persons.resume,
        onboardedAt: persons.onboardedAt,
      })
      .from(persons)
      .where(after === undefined ? undefined : gt(persons.id, after))
      .orderBy(asc(persons.id))
      .limit(SCAN_PAGE_LIMIT);
    if (page.length === 0) break;

    for (const person of page) {
      result.scanned += 1;
      const outcome = await scanCandidateAgentPerson(db, {
        person,
        orgs,
        excludedJobsByOrg,
        now,
      });
      if (outcome.running) result.running += 1;
      result.inserted += outcome.inserted;
    }

    if (page.length < SCAN_PAGE_LIMIT) break;
    after = page[page.length - 1]?.id;
  }
  return result;
}
