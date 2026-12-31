import {
  type DisclosureContext,
  INTEREST_DELIVERY_HOLD_MS,
  resolveInterestState,
} from "@matchwire/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { type PairWindow, pairWindow } from "./pair-window";
import { toInterestEvent } from "./interest-events";
import { getEffectiveJobBriefRecord, isJudgeableBrief } from "./job-briefs";
import { suppressedPersonIdsInTx } from "./match-declines";
import { type Interest, interests, jobFitReports, jobs, persons } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The third leg of the fit scan's pair universe (ADR-0235 §5): the
 * pairs whose CANDIDATE said interested and whose company has answered with
 * neither a proposal nor a pass — the cards a staff member is about to decide
 * on (propose or pass), whether the interest arrived on an engine
 * card before anyone looked, or from a job page the candidate found by
 * search. Neither writes an exposure row (design ledger D-090 (5)), so before
 * this leg such a pair had no way into the universe and its fit report stayed
 * pending for as long as the card stood.
 *
 * A module of the brief-derived SUMMARY lane (registered in the matching-path
 * guard's `LANE_MODULE_PATHS`, the `job-fit-person-pairs.ts` posture): it
 * exists only to tell the fit scan, the single-job re-judgement, the consent
 * choke's re-judge and the one-person rewrite WHICH pairs to judge. Nothing on
 * the matching path reads it back, and no screen's order, no visibility and no
 * match derives from it.
 *
 * THE STATE is read off the ONE fold every surface uses
 * (`resolveInterestState`) — never a second predicate: the candidate side's
 * latest strong verb is `interested`, the company side's is not `offered`
 * (that pair is mutual and, once screening starts, the candidacy leg's). The
 * historical `interested` spelling on the employer's direction folds as the
 * proposal there, as everywhere. A live decline (`match_declines`, the
 * company's pass or a reasoned decline — org-wide for `company_unfit`) takes
 * the pair out, judged by the SAME predicate the company's faces judge it
 * with ({@link suppressedPersonIdsInTx}); a released decline brings it back
 * on the next read. A withdrawn interest, a candidate's pass, and the weak
 * marks (`saved`, `dismissed`) never enter. The job must be PUBLISHED: an
 * interest is only ever written on a published job, but a job unpublished
 * since keeps its interest rows standing, and the company's faces do not
 * list such a pair (`publishedJobInTx`) — a leg with no window of its own
 * would otherwise grow with the organization's history and re-judge cards
 * nobody can open. A pair in the job's pipeline (a live candidacy) is NOT
 * excluded here: the candidacy leg lists it first and the scan's dedupe
 * keeps the first occurrence, so the pair keeps its `appliedAt`.
 *
 * Ids only — no name, no note, no posting text. An erased person's verbs
 * outlive the row and read as no pair.
 *
 * THE HOLD ({@link heldInterestPersonIdsInTx}) is the other
 * direction of the same fact: the company's faces ask this module which of a
 * job's standing interests are still being judged, and show those pairs as
 * they stood BEFORE the interest until the report row exists or the hold's
 * ceiling passes — the pair is judged first and
 * the interest reaches the company after. The faces never read the report
 * itself, its verdicts or its reading here: only whether a row exists, for
 * pairs younger than the ceiling, on a job that can be judged at all.
 */

/** One pair on the interest leg — ids and the interest's own instant, nothing else. Spelled `JobFit…` so the matching-path guard's census sees the lane by name. */
export interface JobFitInterestPair {
  personId: string;
  jobId: string;
  /** The winning `interested` row's `occurred_at` — the leg's order (newest first). */
  interestedAt: Date;
}

/** A pair the fold reads as the candidate's standing, unanswered interest — by token, before the person row is resolved. */
interface StandingInterest {
  organizationId: string;
  jobId: string;
  personToken: string;
  /** The winning `interested` row. */
  interestId: string;
  interestedAt: Date;
}

/**
 * The pure half: fold every (organization, job, person) stream in `rows`
 * through `resolveInterestState` and keep the pairs standing at the
 * candidate's `interested` with no company `offered`. Rows may span
 * organizations and persons; each pair's stream must be complete (every row
 * of that pair), or the fold reads a truncated history.
 */
function foldStandingInterests(rows: readonly Interest[]): StandingInterest[] {
  const streams = new Map<string, Interest[]>();
  for (const row of rows) {
    const key = `${row.organizationId}\n${row.jobId}\n${row.personToken}`;
    streams.set(key, [...(streams.get(key) ?? []), row]);
  }
  const standing: StandingInterest[] = [];
  for (const stream of streams.values()) {
    const state = resolveInterestState(stream.map(toInterestEvent));
    const strong = state.personToJob.strong;
    if (
      strong === undefined ||
      strong.kind !== "interested" ||
      state.jobToPerson.strong?.kind === "offered"
    )
      continue;
    const head = stream[0];
    if (head === undefined) continue;
    standing.push({
      organizationId: head.organizationId,
      jobId: head.jobId,
      personToken: head.personToken,
      interestId: strong.eventId,
      interestedAt: strong.occurredAt,
    });
  }
  return standing;
}

/** The ids among `jobIds` whose job is published — the faces' own gate on the job. */
async function publishedJobIdsInTx(
  tx: Transaction,
  jobIds: readonly string[],
): Promise<Set<string>> {
  if (jobIds.length === 0) return new Set();
  const rows = await tx
    .select({ id: jobs.id })
    .from(jobs)
    .where(and(inArray(jobs.id, [...jobIds]), sql`${jobs.publishedAt} IS NOT NULL`));
  return new Set(rows.map((row) => row.id));
}

/**
 * Drop the pairs whose job is no longer published and the pairs whose person
 * holds a live decline on the pair's job (or an org-wide `company_unfit`) at
 * `now` — one read per job, through the faces' own predicate. `personIdOf`
 * resolves a token to the person's id; a token that resolves to nothing (an
 * erased person) is dropped as no pair.
 */
async function withoutLiveDeclinesInTx<T extends StandingInterest>(
  tx: Transaction,
  standing: readonly T[],
  personIdOf: (personToken: string) => string | undefined,
  now: Date,
): Promise<(T & { personId: string })[]> {
  const published = await publishedJobIdsInTx(tx, [...new Set(standing.map((pair) => pair.jobId))]);
  const byJob = new Map<string, (T & { personId: string })[]>();
  for (const pair of standing) {
    if (!published.has(pair.jobId)) continue;
    const personId = personIdOf(pair.personToken);
    if (personId === undefined) continue;
    const key = `${pair.organizationId}\n${pair.jobId}`;
    byJob.set(key, [...(byJob.get(key) ?? []), { ...pair, personId }]);
  }
  const kept: (T & { personId: string })[] = [];
  for (const pairs of byJob.values()) {
    const head = pairs[0];
    if (head === undefined) continue;
    const suppressed = await suppressedPersonIdsInTx(
      tx,
      { organizationId: head.organizationId },
      head.jobId,
      pairs.map((pair) => pair.personId),
      now,
    );
    for (const pair of pairs) {
      if (!suppressed.has(pair.personId)) kept.push(pair);
    }
  }
  return kept;
}

/**
 * The organization's pairs on the interest leg, newest interest first,
 * bounded by `limit` — ONE ceiling over the leg (the `FIT_PAIR_SCAN_LIMIT`
 * shape the other two legs take). The read pulls every stream that holds a
 * candidate `interested` row for one of the organization's jobs and folds
 * it, so the fold sees the whole pair, never a cut history; the ceiling
 * applies to the folded result.
 */
export async function listInterestedPairsForOrganization(
  db: AnyDb,
  context: DisclosureContext,
  input: PairWindow & { now: Date; jobId?: string },
): Promise<JobFitInterestPair[]> {
  if (!Number.isInteger(input.limit) || input.limit < 1) {
    throw new RangeError("limit must be a positive integer");
  }
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select()
      .from(interests)
      .where(
        and(
          eq(interests.organizationId, context.organizationId),
          input.jobId === undefined ? undefined : eq(interests.jobId, input.jobId),
          sql`(${interests.personToken}, ${interests.jobId}) IN (
            SELECT mw_seed.person_token, mw_seed.job_id FROM ${interests} AS mw_seed
            WHERE mw_seed.organization_id = ${context.organizationId}
              ${input.jobId === undefined ? sql`` : sql`AND mw_seed.job_id = ${input.jobId}`}
              AND mw_seed.direction = 'person_to_job'
              AND mw_seed.kind = 'interested'
          )`,
        ),
      );
    const standing = foldStandingInterests(rows);
    if (standing.length === 0) return [];
    const personRows = await tx
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(inArray(persons.subjectToken, [...new Set(standing.map((pair) => pair.personToken))]));
    const personByToken = new Map(personRows.map((row) => [row.subjectToken, row.id]));
    const kept = await withoutLiveDeclinesInTx(
      tx,
      standing,
      (token) => personByToken.get(token),
      input.now,
    );
    kept.sort(
      (a, b) =>
        b.interestedAt.getTime() - a.interestedAt.getTime() ||
        b.interestId.localeCompare(a.interestId),
    );
    return pairWindow(kept, input).map((pair) => ({
      personId: pair.personId,
      jobId: pair.jobId,
      interestedAt: pair.interestedAt,
    }));
  });
}

/**
 * The interest leg narrowed to ONE person at ONE organization — the consent
 * choke's re-judge reads it beside the candidacy and exposure legs
 * (`consent.ts`), so a disclosure stage that moved re-judges the pair the
 * scan will read. Job ids only, in no particular order (the caller sorts its
 * keys). Package-internal: not on the public API.
 */
export async function interestedJobIdsForPersonInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: { personToken: string; now: Date },
): Promise<string[]> {
  const rows = await tx
    .select()
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, context.organizationId),
        eq(interests.personToken, input.personToken),
      ),
    );
  const standing = foldStandingInterests(rows);
  if (standing.length === 0) return [];
  const [person] = await tx
    .select({ id: persons.id })
    .from(persons)
    .where(eq(persons.subjectToken, input.personToken))
    .limit(1);
  if (person === undefined) return [];
  const kept = await withoutLiveDeclinesInTx(tx, standing, () => person.id, input.now);
  return kept.map((pair) => pair.jobId);
}

/**
 * The interest leg over ONE person's whole stream, across organizations —
 * the one-person rewrite's read (`job-fit-person-pairs.ts`), which already
 * holds the stream for its tier fold and hands it here so the leg and the
 * tier read one set of rows. `rows` must be the person's complete stream.
 * Package-internal.
 */
export async function standingInterestedPairsForPersonInTx(
  tx: Transaction,
  input: { personId: string; rows: readonly Interest[]; now: Date },
): Promise<{ organizationId: string; jobId: string }[]> {
  const standing = foldStandingInterests(input.rows);
  if (standing.length === 0) return [];
  const kept = await withoutLiveDeclinesInTx(tx, standing, () => input.personId, input.now);
  return kept.map((pair) => ({ organizationId: pair.organizationId, jobId: pair.jobId }));
}

/**
 * Which of a job's standing candidate interests the company's faces HOLD
 * right now: the interest is younger than
 * {@link INTEREST_DELIVERY_HOLD_MS}, the job can be judged
 * ({@link isJudgeableBrief} — a job with nothing to judge against delivers
 * at once), and no fit report row stands for the pair yet (a pair judged
 * earlier — by an exposure, say — has a row and delivers at once; a stale row
 * is the re-judge's business, not the hold's). The company's `offered` is the
 * caller's exclusion: a mutual pair is never held. Returns the held persons'
 * ids. In the steady state — no interest younger than the ceiling — this
 * reads nothing: the brief and the report table are asked only for the
 * candidates that are young enough.
 */
export async function heldInterestPersonIdsInTx(
  tx: Transaction,
  context: DisclosureContext,
  input: {
    jobId: string;
    candidates: readonly { personId: string; interestedAt: Date }[];
    now: Date;
  },
): Promise<Set<string>> {
  const floor = input.now.getTime() - INTEREST_DELIVERY_HOLD_MS;
  const young = input.candidates.filter((pair) => pair.interestedAt.getTime() > floor);
  if (young.length === 0) return new Set();
  if (!isJudgeableBrief(await getEffectiveJobBriefRecord(tx, context, input.jobId))) {
    return new Set();
  }
  const judged = await tx
    .select({ personId: jobFitReports.personId })
    .from(jobFitReports)
    .where(
      and(
        eq(jobFitReports.organizationId, context.organizationId),
        eq(jobFitReports.jobId, input.jobId),
        inArray(
          jobFitReports.personId,
          young.map((pair) => pair.personId),
        ),
      ),
    );
  const reported = new Set(judged.map((row) => row.personId));
  return new Set(young.filter((pair) => !reported.has(pair.personId)).map((pair) => pair.personId));
}
