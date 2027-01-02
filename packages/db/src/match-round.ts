import { createHash } from "node:crypto";
import {
  ACTIVE_CANDIDACY_STATES,
  type CandidateAgentJobLens,
  deriveMatchingLens,
  MATCH_NOTE_DRAFT_TASK,
  matchNoteDraftJobKey,
  STRONG_INTEREST_KINDS,
} from "@matchwire/schema";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { recordImpressionsCore } from "./impressions";
import { sideJobAcceptedSql } from "./job-frame";
import {
  listStandingInTx,
  type StandingMatchCard,
  standingCardsFromSql,
  standingWindowFloor,
} from "./match-cards";
import { matchEligibilitySql } from "./match-eligibility";
import { personTokenInTx } from "./person-token";
import { enqueueJobInTx } from "./queue";
import {
  agentActivityEvents,
  candidacies,
  interests,
  jobs,
  matchCards,
  matchDeclines,
  matchRankings,
  persons,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The draw — the other half of the match-card seam (ADR-0235 §1)
 * and the only APPENDER of `match_cards` (`match-cards.ts` holds the reads
 * and the closing writers). Read-time, under a per-person advisory lock, and
 * only when nothing stands: the reserve is derived, never stored — the
 * `frame_matched` ledger ∩ published ∩ the engine's own eligibility ∩ no
 * counterpart record ∩ never answered before, ordered by the stored
 * ranking's strength (ledger order after the ranked jobs), one job per
 * company, the first {@link MATCH_RESERVE_SIZE} — and the round is its first
 * {@link MATCH_ROUND_SIZE} the edition's one question accepts, written as
 * rows and logged as exposure in the same transaction (ADR-0072: what was
 * drawn, never what was held back). Whether a job has a free place is the
 * question's answer (ADR-0133: this module stays edition-free and hands the
 * answer in); what the core knows is how many places it already holds — the
 * cards standing on the job — and it says so with every question. The draw
 * also reports the round it closes — how many of the previous round's cards
 * were answered — for the tab's one line.
 *
 * The two numbers below are operator constants (ADR-0235 §1's table), not
 * settings the person sees.
 */

/** How many cards one round holds. */
export const MATCH_ROUND_SIZE = 20;
/** How deep the reserve reaches — the next rounds draw from here without a new scan. */
export const MATCH_RESERVE_SIZE = 50;
/** Where the drawn round logs its exposure (ADR-0072 observed-exposure). */
export const MATCH_ROUND_SURFACE = "decisions:match-round";
/** The ranker attribution of a drawn card the stored ranking did not place (ledger order). */
export const MATCH_LEDGER_ORDER_RANKER = "frame-matched-order";
/** How many ledger rows one draw reads before the per-company fold — the scan's own per-person ceiling. */
const RESERVE_SCAN_LIMIT = 500;

/** The line the tab prints once — how the previous round closed, and what this draw put out. */
export interface MatchRoundNote {
  /** Cards of the round just closed that the person answered (cards that left unanswered are not counted). */
  answered: number;
  /** Cards this draw put out; 0 when the reserve was empty. */
  drawn: number;
}

/** The match draw's question to its caller; the last argument is the transaction the draw holds open. */
export type IsJobExcluded = (
  organizationId: string,
  jobId: string,
  heldPlaces: number,
  tx: Transaction,
) => Promise<boolean>;

export interface ReadMatchRoundInput {
  /** The person whose round this is (`persons.id` — the session person). */
  personId: string;
  /** Injectable clock (defaults to now) — the standing window and the exposure instant. */
  now?: Date;
  /**
   * The edition's one question, asked per reserve row (ADR-0133; the read
   * the web and MCP tiers own — this module stays edition-free): does this
   * organization accept a new relationship on this job now, given the
   * `heldPlaces` the core already holds on it (the cards standing unanswered
   * for the job)? The organization's arm and the job's arm are one answer. A
   * row answered `true` is left in the reserve's tail. Defaults to "nothing
   * excluded". Asked inside the person's lock and handed the round's
   * transaction, so an answer that has to be read is read through it and
   * never on a second connection (ADR-0265).
   */
  isJobExcluded?: IsJobExcluded;
}

export interface MatchRoundRead {
  /** The standing cards, oldest draw first. */
  cards: StandingMatchCard[];
  /**
   * Non-null exactly when THIS read found the round empty and a previous
   * round existed — the read that closes a round is the one that reports
   * it; the next read finds cards standing and reports nothing.
   */
  note: MatchRoundNote | null;
}

interface ReserveRow {
  job_id: string;
  organization_id: string;
  ranker_version: string | null;
}

/**
 * The reserve, derived: the ledger's `frame_matched` jobs for this person
 * that are published, pass the engine's own eligibility for the
 * person→jobs direction (active candidacy elsewhere at the company, the
 * person's refusal of the company, the derived current employer, profile
 * material, work locations, the person's private reject rules — one seam,
 * ADR-0136/0137), have no candidacy in progress at the company at all, are
 * settled by no counterpart record, were never answered on an earlier card
 * (a pass is final on the person's side — the company may still propose),
 * and whose company has no card standing already — strongest stored
 * standing first, then ledger order, folded to one job per company and cut
 * at {@link MATCH_RESERVE_SIZE}. Under the `side_job_only` lens the job must
 * also accept side work now: the posting is read at the draw, so a job
 * recorded while the person was looking, or one that has stopped accepting
 * side work, stays out (ADR-0165). The edition's question is asked
 * afterwards, per job, so a job it refuses leaves the round to the next
 * reserve entry rather than shrinking it.
 */
async function deriveReserve(
  tx: Transaction,
  personId: string,
  personToken: string,
  now: Date,
  lens: CandidateAgentJobLens,
): Promise<ReserveRow[]> {
  const sideWorkArm = lens === "side_job_only" ? sql`AND ${sideJobAcceptedSql()}` : sql``;
  const result = await tx.execute(sql`
    SELECT ${jobs.id} AS job_id, ${jobs.organizationId} AS organization_id,
      ${matchRankings.rankerVersion} AS ranker_version
    FROM ${agentActivityEvents}
    JOIN ${jobs} ON ${jobs.id} = ${agentActivityEvents.jobId} AND ${jobs.publishedAt} IS NOT NULL
    LEFT JOIN ${matchRankings}
      ON ${matchRankings.direction} = 'person_to_job'
      AND ${matchRankings.personId} = ${personId}
      AND ${matchRankings.jobId} = ${jobs.id}
    WHERE ${agentActivityEvents.personToken} = ${personToken}
      AND ${agentActivityEvents.kind} = 'frame_matched'
      ${sideWorkArm}
      AND ${matchEligibilitySql({
        organizationId: sql`${jobs.organizationId}`,
        personId: sql`${personId}`,
        servedJobId: sql`${jobs.id}`,
        direction: "person->jobs",
      })}
      AND NOT EXISTS (
        SELECT 1 FROM ${candidacies} AS mw_reserve_candidacy
        WHERE mw_reserve_candidacy.organization_id = ${jobs.organizationId}
          AND mw_reserve_candidacy.person_id = ${personId}
          AND ${inArray(sql.raw("mw_reserve_candidacy.state"), [...ACTIVE_CANDIDACY_STATES])}
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${interests} AS mw_reserve_interest
        WHERE mw_reserve_interest.job_id = ${jobs.id}
          AND mw_reserve_interest.person_token = ${personToken}
          AND (
            (mw_reserve_interest.direction = 'person_to_job'
              AND ${inArray(sql.raw("mw_reserve_interest.kind"), [...STRONG_INTEREST_KINDS])})
            OR (mw_reserve_interest.direction = 'job_to_person' AND mw_reserve_interest.kind = 'offered')
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${matchDeclines} AS mw_reserve_decline
        WHERE mw_reserve_decline.organization_id = ${jobs.organizationId}
          AND mw_reserve_decline.person_id = ${personId}
          AND mw_reserve_decline.released_at IS NULL
          AND mw_reserve_decline.lapsed_at IS NULL
          AND (
            (mw_reserve_decline.kind = 'company_unfit' AND mw_reserve_decline.job_id IS NOT NULL)
            OR mw_reserve_decline.job_id = ${jobs.id}
          )
          AND (mw_reserve_decline.kind <> 'timing_not_now' OR mw_reserve_decline.resume_at > ${now.toISOString()}::timestamptz)
      )
      AND NOT EXISTS (
        SELECT 1 FROM ${matchCards} AS mw_answered_card
        WHERE mw_answered_card.person_id = ${personId}
          AND mw_answered_card.job_id = ${jobs.id}
          AND mw_answered_card.answered_at IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 ${standingCardsFromSql(
          now,
          sql`mw_card.person_id = ${personId} AND mw_card.organization_id = ${jobs.organizationId}`,
        )}
      )
    ORDER BY (${matchRankings.rank} IS NULL) ASC, ${matchRankings.rank} ASC,
      ${agentActivityEvents.occurredAt} ASC, ${jobs.id} ASC
    LIMIT ${RESERVE_SCAN_LIMIT}
  `);
  const seenOrganizations = new Set<string>();
  const reserve: ReserveRow[] = [];
  for (const row of result.rows as unknown as ReserveRow[]) {
    if (seenOrganizations.has(row.organization_id)) continue;
    seenOrganizations.add(row.organization_id);
    reserve.push(row);
    if (reserve.length === MATCH_RESERVE_SIZE) break;
  }
  return reserve;
}

/**
 * How many cards stand unanswered on each of `jobIds` — the places the core
 * already holds on the job, which it reports with every question it asks
 * about the job (ADR-0235 §1: a standing card holds a place until it is
 * answered or lapses). A job with no standing card is absent from the map.
 */
async function standingPlacesByJob(
  tx: Transaction,
  jobIds: readonly string[],
  now: Date,
): Promise<Map<string, number>> {
  if (jobIds.length === 0) return new Map();
  const result = await tx.execute(sql`
    SELECT mw_card.job_id AS job_id, count(*)::int AS standing
    ${standingCardsFromSql(now, inArray(sql`mw_card.job_id`, [...jobIds]))}
    GROUP BY mw_card.job_id
  `);
  const rows = result.rows as unknown as { job_id: string; standing: number }[];
  return new Map(rows.map((row) => [row.job_id, row.standing]));
}

/** Count distinct jobs because reopening a card can leave two answered rows in one round. */
async function previousRoundInTx(
  tx: Transaction,
  personId: string,
): Promise<{ round: number; answered: number } | null> {
  const result = await tx.execute(sql`
    SELECT ${matchCards.round} AS round,
      count(DISTINCT ${matchCards.jobId}) FILTER (WHERE ${matchCards.answeredAt} IS NOT NULL)::int AS answered
    FROM ${matchCards}
    WHERE ${matchCards.personId} = ${personId}
    GROUP BY ${matchCards.round}
    ORDER BY ${matchCards.round} DESC
    LIMIT 1
  `);
  const row = result.rows[0] as { round: number; answered: number } | undefined;
  return row === undefined ? null : { round: row.round, answered: row.answered };
}

/**
 * The person's round, drawn if empty: the ONE read every
 * candidate face takes. Inside the caller's transaction (or its own), under
 * the per-person advisory lock `match-round:<personId>` — two faces reading
 * at once draw once. While cards stand, they are returned as they are. No card
 * stands while the person's two intentions leave the person outside matching
 * (`match-cards.ts`), and nothing is drawn then either. When none stands and
 * the intentions keep the person in matching ({@link deriveMatchingLens}), the
 * reserve is derived under that lens, jobs without a free place and paused
 * organizations are passed over, the first {@link MATCH_ROUND_SIZE} become
 * the next round (`round` = previous + 1, `position` = the draw's order) and
 * are logged as exposure in the same transaction (exposure-or-fail: a failed
 * log rolls the draw back).
 * The first read of a person who has never drawn puts out the first round —
 * home, Decisions or the patrol, whichever comes first. A missing/erased
 * person reads empty.
 */
export async function readOrDrawMatchRound(
  db: AnyDb | Transaction,
  input: ReadMatchRoundInput,
): Promise<MatchRoundRead> {
  if (!UUID_PATTERN.test(input.personId)) return { cards: [], note: null };
  const now = input.now ?? new Date();
  return await withTransaction(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`match-round:${input.personId}`}, 42))`,
    );
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return { cards: [], note: null };
    const standing = await listStandingInTx(tx, now, { personId: input.personId });
    if (standing.length > 0) {
      return { cards: standing.map(({ personId: _personId, ...card }) => card), note: null };
    }
    // The intent gate: a person whom the two intentions leave outside
    // matching draws nothing and has no reserve — the same silence as the
    // home's market count, which reads the same lens.
    const [person] = await tx
      .select({
        mobility: sql<string | null>`${persons.resume} ->> 'mobility'`,
        sideJobDesire: sql<string | null>`${persons.resume} ->> 'sideJobDesire'`,
      })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    const lens = person === undefined ? null : deriveMatchingLens(person);
    if (lens === null) return { cards: [], note: null };
    // The person's own cards left standing past the window close here, the
    // daily sweep's stamp one person early: the readers already hide them by
    // the same floor, and closing them first frees the pair's unique index
    // so a job that left unanswered can re-enter this very round (R5) — a
    // read between the window's end and the 02:00 sweep must never collide.
    await tx
      .update(matchCards)
      .set({ releasedAt: now })
      .where(
        and(
          eq(matchCards.personId, input.personId),
          isNull(matchCards.answeredAt),
          isNull(matchCards.releasedAt),
          sql`${matchCards.drawnAt} <= ${standingWindowFloor(now).toISOString()}::timestamptz`,
        ),
      );
    const previous = await previousRoundInTx(tx, input.personId);
    const reserve = await deriveReserve(tx, input.personId, personToken, now, lens);
    const heldPlaces = await standingPlacesByJob(
      tx,
      reserve.map((row) => row.job_id),
      now,
    );
    // One question per job, with the places the core holds on it; the
    // answer is memoed by job so a reserve naming a job twice asks once.
    const excludedJobs = new Map<string, boolean>();
    const isExcluded = async (row: ReserveRow): Promise<boolean> => {
      const known = excludedJobs.get(row.job_id);
      if (known !== undefined) return known;
      const excluded =
        (await input.isJobExcluded?.(
          row.organization_id,
          row.job_id,
          heldPlaces.get(row.job_id) ?? 0,
          tx,
        )) ?? false;
      excludedJobs.set(row.job_id, excluded);
      return excluded;
    };
    const drawn: ReserveRow[] = [];
    for (const row of reserve) {
      if (drawn.length === MATCH_ROUND_SIZE) break;
      if (await isExcluded(row)) continue;
      drawn.push(row);
    }
    const note: MatchRoundNote | null =
      previous === null ? null : { answered: previous.answered, drawn: drawn.length };
    if (drawn.length === 0) return { cards: [], note };
    const round = (previous?.round ?? 0) + 1;
    await tx.insert(matchCards).values(
      drawn.map((row, position) => ({
        personId: input.personId,
        jobId: row.job_id,
        organizationId: row.organization_id,
        drawnAt: now,
        round,
        position,
      })),
    );
    // The exposure log (ADR-0072): the drawn cards, in round order, one
    // shared set hash — the `recordShownImpressions` shape, written through
    // the impressions core so the draw and its log are one transaction.
    const refs = drawn.map((row) => row.job_id);
    const setHash = createHash("sha256").update(refs.join("\n")).digest("hex");
    await recordImpressionsCore(
      tx,
      null,
      drawn.map((row, rank) => ({
        viewerToken: personToken,
        itemKind: "job" as const,
        itemRef: row.job_id,
        surface: MATCH_ROUND_SURFACE,
        rank,
        setHash,
        rankerVersion: row.ranker_version ?? MATCH_LEDGER_ORDER_RANKER,
        provenance: "observed" as const,
        occurredAt: now,
      })),
    );
    // The drafts: the person's note-draft job rides the draw's
    // transaction — one per person under its key, so a second face drawing
    // at the same instant folds into the same run. Generation happens only
    // here and on the candidate's request for a draft; reading a job page prepares nothing (D-052).
    await enqueueJobInTx(
      tx,
      MATCH_NOTE_DRAFT_TASK,
      { personId: input.personId },
      { jobKey: matchNoteDraftJobKey(input.personId) },
    );
    const cards = await listStandingInTx(tx, now, { personId: input.personId });
    return { cards: cards.map(({ personId: _personId, ...card }) => card), note };
  });
}
