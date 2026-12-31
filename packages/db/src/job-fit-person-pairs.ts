import {
  ACTIVE_CANDIDACY_STATES,
  FIT_EXPOSURE_SURFACES,
  FIT_EXPOSURE_WINDOW_DAYS,
  resolveInterestState,
} from "@matchwire/schema";
import { and, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { toInterestEvent } from "./interest-events";
import { standingInterestedPairsForPersonInTx } from "./job-fit-interest-pairs";
import {
  candidacies,
  type Interest,
  impressions,
  interests,
  matchCards,
  matchRankings,
  persons,
  requisitions,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * ONE person's pairs in the fit scan's universe, in the order the per-person
 * re-judgment rewrites them (ADR-0235 §6).
 *
 * A module of the brief-derived SUMMARY lane (registered in the matching-path
 * guard's `LANE_MODULE_PATHS`): it exists only to tell `agent:job_fit_person_rejudge`
 * which reports to rewrite and in what order. It READS the interest stream
 * and the person's ranking to decide a background job's order — nothing on
 * the matching path reads this module back, and no screen's order, no
 * visibility and no match derives from it.
 *
 * THE SET is the daily floor's own universe narrowed to one person, across
 * every organization — a re-judgment never reaches a pair the floor would
 * not: the person's live candidacies on a JOB seat (an agreement seat names
 * no job, and a fit report is the job's), plus the jobs this person was shown
 * under on the company's matched-candidates faces ({@link FIT_EXPOSURE_SURFACES}) inside the last
 * {@link FIT_EXPOSURE_WINDOW_DAYS} days, plus the jobs this person's own
 * interest stands on unanswered — no company proposal, no live decline
 * (`job-fit-interest-pairs.ts`; read off the same interest stream
 * the tier fold below reads). The consent choke's re-judge reads the same
 * three legs for one grantee organization (`consent.ts`); this is that read
 * without the organization narrowing.
 *
 * THE ORDER is three tiers, then the person's own ranking:
 * 1. the company is acting on this person — its proposal stands on the pair,
 *    or the pair is a live candidacy (it is waiting on this person's answer
 *    or screening them right now, so its view is the first to be current);
 * 2. the person expressed interest in the job;
 * 3. the rest — the engine's matches.
 * The tier is read off the ONE interest fold every surface uses
 * (`resolveInterestState`), never a second predicate. Inside a tier: the
 * person's `person_to_job` rank ascending, unranked pairs after, `jobId` as
 * the deterministic tie-break. Right after a save the ranking may still be
 * the previous one (the reindex → recompute chain is asynchronous); the
 * tiers do not depend on it.
 *
 * Ids only — no name, no posting text — plus the live candidacy's
 * `applied_at` (the application→fit-judgement latency anchor the floor
 * carries too). A missing or erased person and a garbage id read the same
 * empty list: no existence oracle.
 */
export interface JobFitPersonPair {
  organizationId: string;
  jobId: string;
  /** The newest live candidacy's `applied_at` — candidacy-sourced pairs only. */
  appliedAt?: Date;
}

const pairKey = (organizationId: string, jobId: string): string => `${organizationId}:${jobId}`;

const compare = <T extends number | string>(a: T, b: T): number => (a < b ? -1 : a > b ? 1 : 0);

export async function listJobFitPairsForPerson(
  db: AnyDb,
  input: { personId: string; now: Date },
): Promise<JobFitPersonPair[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return [];

    const candidacyRows = await tx
      .select({
        organizationId: candidacies.organizationId,
        jobId: requisitions.jobId,
        appliedAt: candidacies.appliedAt,
        stateChangedAt: candidacies.stateChangedAt,
      })
      .from(candidacies)
      .innerJoin(
        requisitions,
        and(
          eq(requisitions.id, candidacies.requisitionId),
          eq(requisitions.organizationId, candidacies.organizationId),
        ),
      )
      .where(
        and(
          eq(candidacies.personId, input.personId),
          isNotNull(requisitions.jobId),
          inArray(candidacies.state, [...ACTIVE_CANDIDACY_STATES]),
        ),
      );

    // The person's whole interest stream, read ONCE (the candidate report's
    // read): it names organizations for the exposure read below and feeds the
    // tier fold further down.
    const interestRows = await tx
      .select()
      .from(interests)
      .where(eq(interests.personToken, person.subjectToken));

    // `impressions` is indexed organization-first (and partitioned by month),
    // so the exposure leg is asked per organization that CAN have shown this
    // person on the room rail. The rail serves a job's matched candidates —
    // the engine's cards and the pairs the person answered — and its older
    // serve read the job's ranking, so the union below (cards, rankings,
    // interests, candidacies) covers every organization with such a row. An
    // exposure outside it is a pair this read skips and the daily floor
    // still reaches.
    const cardOrgs = await tx
      .selectDistinct({ organizationId: matchCards.organizationId })
      .from(matchCards)
      .where(eq(matchCards.personId, input.personId));
    const rankingOrgs = await tx
      .selectDistinct({ organizationId: matchRankings.organizationId })
      .from(matchRankings)
      .where(eq(matchRankings.personId, input.personId));
    const exposureOrgIds = [
      ...new Set(
        [...candidacyRows, ...interestRows, ...cardOrgs, ...rankingOrgs].map(
          (row) => row.organizationId,
        ),
      ),
    ];
    const since = new Date(input.now.getTime() - FIT_EXPOSURE_WINDOW_DAYS * DAY_MS);
    const exposureJobId = sql<string>`${impressions.context} ->> 'jobId'`;
    const exposureRows =
      exposureOrgIds.length === 0
        ? []
        : await tx
            .select({ organizationId: impressions.organizationId, jobId: exposureJobId })
            .from(impressions)
            .where(
              and(
                inArray(impressions.organizationId, exposureOrgIds),
                inArray(impressions.surface, [...FIT_EXPOSURE_SURFACES]),
                eq(impressions.itemKind, "person"),
                eq(impressions.itemRef, person.subjectToken),
                gt(impressions.occurredAt, since),
                sql`${impressions.context} ->> 'jobId' IS NOT NULL`,
              ),
            )
            .groupBy(impressions.organizationId, exposureJobId);

    // Candidacies first: the pair keeps its `appliedAt`, and the newest state
    // change represents a pair with more than one live candidacy (the floor's
    // own dedupe).
    const pairs = new Map<string, JobFitPersonPair & { candidacy: boolean }>();
    const newestFirst = [...candidacyRows].sort(
      (a, b) => b.stateChangedAt.getTime() - a.stateChangedAt.getTime(),
    );
    for (const row of newestFirst) {
      if (row.jobId === null) continue;
      const key = pairKey(row.organizationId, row.jobId);
      if (pairs.has(key)) continue;
      pairs.set(key, {
        organizationId: row.organizationId,
        jobId: row.jobId,
        appliedAt: row.appliedAt,
        candidacy: true,
      });
    }
    for (const row of exposureRows) {
      // The stamp is engine-written JSON: validated the way the floor validates it.
      if (!UUID_PATTERN.test(row.jobId)) continue;
      const key = pairKey(row.organizationId, row.jobId);
      if (pairs.has(key)) continue;
      pairs.set(key, { organizationId: row.organizationId, jobId: row.jobId, candidacy: false });
    }
    // The interest leg: the same stream, folded once per pair.
    for (const row of await standingInterestedPairsForPersonInTx(tx, {
      personId: input.personId,
      rows: interestRows,
      now: input.now,
    })) {
      const key = pairKey(row.organizationId, row.jobId);
      if (pairs.has(key)) continue;
      pairs.set(key, { organizationId: row.organizationId, jobId: row.jobId, candidacy: false });
    }
    if (pairs.size === 0) return [];

    const jobIds = [...new Set([...pairs.values()].map((pair) => pair.jobId))];
    const interestsByJob = new Map<string, Interest[]>();
    for (const row of interestRows) {
      interestsByJob.set(row.jobId, [...(interestsByJob.get(row.jobId) ?? []), row]);
    }
    const rankRows = await tx
      .select({ jobId: matchRankings.jobId, rank: matchRankings.rank })
      .from(matchRankings)
      .where(
        and(
          eq(matchRankings.direction, "person_to_job"),
          eq(matchRankings.personId, input.personId),
          inArray(matchRankings.jobId, jobIds),
        ),
      );
    const rankByJob = new Map(rankRows.map((row) => [row.jobId, row.rank]));

    const tierOf = (pair: { jobId: string; candidacy: boolean }): 1 | 2 | 3 => {
      const pairStream = (interestsByJob.get(pair.jobId) ?? []).map(toInterestEvent);
      const state = resolveInterestState(pairStream);
      if (pair.candidacy || state.jobToPerson.strong?.kind === "offered") return 1;
      if (state.personToJob.strong?.kind === "interested") return 2;
      return 3;
    };
    return [...pairs.values()]
      .map((pair) => ({
        pair,
        tier: tierOf(pair),
        rank: rankByJob.get(pair.jobId) ?? Number.POSITIVE_INFINITY,
      }))
      .sort(
        (a, b) =>
          compare(a.tier, b.tier) || compare(a.rank, b.rank) || compare(a.pair.jobId, b.pair.jobId),
      )
      .map(({ pair }) => ({
        organizationId: pair.organizationId,
        jobId: pair.jobId,
        ...(pair.appliedAt === undefined ? {} : { appliedAt: pair.appliedAt }),
      }));
  });
}
