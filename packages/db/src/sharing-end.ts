import {
  ACTIVE_CANDIDACY_STATES,
  type InterestEvent,
  isLaterEvent,
  resolveInterestState,
  SHARING_END_GRACE_DAYS,
  wasPairEverMutual,
} from "@matchwire/schema";
import { and, eq, sql } from "drizzle-orm";
import { lapseAgreementsOfClosedChats } from "./agreements";
import { personTokenInTx, textArray } from "./candidate-decisions";
import { lockConsentPair, recordSharingEndConsentClosure } from "./consent";
import { toInterestEvent } from "./interests";
import { recordSharingEndMaterialClosures } from "./material-disclosure";
import { closeThreadsForSharingEnd } from "./messaging";
import { lockInterestPair } from "./pair-lock";
import { listWithdrawnSelections } from "./renewed-interest";
import {
  agreements,
  candidacies,
  interests,
  jobs,
  requisitions,
  threadParticipants,
  threadTopics,
  threads,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The sharing-end clock: when EVERY engagement of a
 * (person, organization) pair has ended and the grace period has elapsed,
 * ONE transaction per pair closes what the relationship held together — the
 * `full` consent grant (a `withdrawn` row carrying `end_trigger`), every
 * living material share (`company_withdrawn` rows, same trigger), the
 * conversation rooms (`threads.closed_at`), and with them every agreement
 * record those rooms held still awaiting its answer (`lapsed`: a closed room
 * cannot take the proceed, so the question would stand unanswerable and keep
 * the pair's one open record taken). Ended-company cleanup is nobody's
 * homework: the clock is the writer, the screens only read it.
 *
 * This module composes the four seams' tx-taking system arms and writes NO
 * table itself, so the single-writer registrations (ADR-0101) stay with the
 * owning modules. The pair's "ended" reading is the engagement ledger's own
 * (`getEngagementTimeline`): a terminal candidacy, or a dissolved mutual —
 * WITH candidacy-less mutual pairs included (a
 * scout-only pair that dissolved must not keep its room and shares forever).
 * An untriaged scout (no person-side strong verb, never mutual) is not an
 * engagement and starts no clock — the decision queue owns it.
 *
 * A selection on agreed terms (ADR-0229) counts beside the jobs: the terms
 * the person answered `proceed` are alive until every candidacy on their seat
 * is terminal, and ended at the last of those ends. Terms nobody proposed an
 * interview on have no end to read, so they keep the pair open for as long as
 * their chat is open — the company can still propose that interview there,
 * also after the chat turned to a job.
 */

/** Milliseconds of the sharing-end grace period (UTC instant arithmetic). */
export const SHARING_END_GRACE_MS = SHARING_END_GRACE_DAYS * 24 * 60 * 60 * 1000;

/** One pair the sweep may need to close, with both person spellings resolved. */
interface SharingEndPair {
  personId: string;
  personToken: string;
  organizationId: string;
}

/** The pair's clock reading — shared by the sweep and the timeline read. */
export interface PairSharingClockStatus {
  /** True ⇔ the pair has at least one engagement and every one of them has ended. */
  allEnded: boolean;
  /** The pair's LAST engagement-end instant; null unless `allEnded`. */
  lastEndedAt: Date | null;
  /** `lastEndedAt` + grace — when the clock closes (or closed); null unless `allEnded`. */
  shareEndsAt: Date | null;
  /**
   * The selection that ended last — where the ② row's link opens: the job's
   * ended screen, or for agreed terms the chat they were agreed in. Null
   * unless `allEnded`.
   */
  lastEnded: PairLastEndedSelection | null;
}

/** The selection whose end started the grace period: a job, or agreed terms with their chat. */
export type PairLastEndedSelection =
  | { kind: "job"; jobId: string }
  | { kind: "agreement"; agreementId: string; threadId: string | null };

/** A job's classified reading inside {@link resolvePairSharingClock}. */
type JobReading = { engagement: "active" } | { engagement: "ended"; endedAt: Date } | null;

/** Total fold order, ascending — the prefix walk's and "latest event" reads' shared sort. */
function inFoldOrder(events: readonly InterestEvent[]): InterestEvent[] {
  return [...events].sort((a, b) => (isLaterEvent(a, b) ? 1 : isLaterEvent(b, a) ? -1 : 0));
}

/**
 * The instant a once-mutual pair dissolved: the last event whose arrival
 * turned the fold's `mutual` from true to false — the canonical fold over
 * every prefix, never a SQL reimplementation (ADR-0084). Sorts its input
 * into the fold's total order itself, so callers pass events as read.
 */
function dissolutionInstant(events: readonly InterestEvent[]): Date | null {
  const ordered = inFoldOrder(events);
  let wasMutual = false;
  let dissolvedAt: Date | null = null;
  for (let index = 0; index < ordered.length; index += 1) {
    const mutual = resolveInterestState(ordered.slice(0, index + 1)).mutual;
    const event = ordered[index];
    if (wasMutual && !mutual && event !== undefined) dissolvedAt = event.occurredAt;
    wasMutual = mutual;
  }
  return dissolvedAt;
}

/**
 * Read one pair's sharing clock: every engagement's ended/active reading and
 * the derived grace end. The classification mirrors `getEngagementTimeline`
 * job by job — a candidacy'd job is ended iff its states are all terminal and
 * the person has not shown interest again since they withdrew; a
 * candidacy-less job is active while it folds mutual, ended when the mutual
 * dissolved (or a threaded scout the person acted on and left), and no
 * engagement at all otherwise. Agreed terms are read by their own seat: an
 * answer other than `proceed` is no selection; `proceed` with candidacies is
 * ended at the latest terminal instant; `proceed` without one is alive while
 * the terms' chat is open and not counted once that chat is closed. A pair
 * with zero engagements has no clock.
 */
export async function resolvePairSharingClock(
  tx: Transaction,
  input: SharingEndPair,
): Promise<PairSharingClockStatus> {
  const none: PairSharingClockStatus = {
    allEnded: false,
    lastEndedAt: null,
    shareEndsAt: null,
    lastEnded: null,
  };

  // The pair's candidacies (all states), keyed by job or agreed terms through the seat.
  const candidacyRows = await tx
    .select({
      jobId: requisitions.jobId,
      agreementId: requisitions.agreementId,
      state: candidacies.state,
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
        eq(candidacies.organizationId, input.organizationId),
      ),
    );
  for (const row of candidacyRows) {
    if ((ACTIVE_CANDIDACY_STATES as readonly string[]).includes(row.state)) return none;
  }

  // The person withdrew from one of the jobs and then showed interest in it
  // again: nothing has ended on that job, so the pair has not ended either.
  const withdrawn = await listWithdrawnSelections(tx, {
    personIds: [input.personId],
    jobIds: candidacyRows.flatMap((row) => row.jobId ?? []),
  });
  if (withdrawn.some((selection) => selection.renewedAt !== null)) return none;

  const interestRows = await tx
    .select({ interest: interests })
    .from(interests)
    .innerJoin(jobs, eq(jobs.id, interests.jobId))
    .where(
      and(
        eq(interests.personToken, input.personToken),
        eq(jobs.organizationId, input.organizationId),
      ),
    );

  // Jobs the pair's chat has had as a topic (one chat per pair; every job
  // it turned to is a job the person was in a room about).
  const threadJobRows = await tx
    .select({ jobId: threadTopics.ref })
    .from(threadTopics)
    .innerJoin(
      threadParticipants,
      and(
        eq(threadParticipants.threadId, threadTopics.threadId),
        eq(threadParticipants.personId, input.personId),
        eq(threadParticipants.role, "candidate"),
      ),
    )
    .where(
      and(eq(threadTopics.organizationId, input.organizationId), eq(threadTopics.kind, "job")),
    );

  // The terms the person agreed to, each with its chat. Unanswered, passed
  // and lapsed records are no selection.
  const agreedRows = await tx
    .select({
      agreementId: agreements.id,
      threadId: agreements.threadId,
      chatClosedAt: threads.closedAt,
    })
    .from(agreements)
    .leftJoin(threads, eq(threads.id, agreements.threadId))
    .where(
      and(
        eq(agreements.personId, input.personId),
        eq(agreements.organizationId, input.organizationId),
        eq(agreements.answer, "proceed"),
      ),
    );

  const candidacyByJob = new Map<string, { endedAt: Date }>();
  const candidacyByAgreement = new Map<string, { endedAt: Date }>();
  for (const row of candidacyRows) {
    const [seats, seatId] =
      row.jobId !== null ? [candidacyByJob, row.jobId] : [candidacyByAgreement, row.agreementId];
    if (seatId === null) continue;
    const current = seats.get(seatId);
    if (current === undefined || row.stateChangedAt > current.endedAt) {
      seats.set(seatId, { endedAt: row.stateChangedAt });
    }
  }
  const interestsByJob = new Map<string, InterestEvent[]>();
  for (const { interest } of interestRows) {
    const event = toInterestEvent(interest);
    interestsByJob.set(event.jobId, [...(interestsByJob.get(event.jobId) ?? []), event]);
  }
  const threadJobs = new Set<string>(
    threadJobRows.filter((row) => row.jobId !== null).map((row) => row.jobId),
  );

  const jobIds = new Set<string>([
    ...candidacyByJob.keys(),
    ...interestsByJob.keys(),
    ...threadJobs,
  ]);
  let lastEndedAt: Date | null = null;
  let lastEnded: PairLastEndedSelection | null = null;
  let engagementCount = 0;
  for (const jobId of jobIds) {
    const reading = ((): JobReading => {
      const candidacy = candidacyByJob.get(jobId);
      if (candidacy !== undefined) {
        // Non-terminal states already returned `none` above.
        return { engagement: "ended", endedAt: candidacy.endedAt };
      }
      const ordered = inFoldOrder(interestsByJob.get(jobId) ?? []);
      const state = resolveInterestState(ordered);
      if (state.mutual) return { engagement: "active" };
      if (wasPairEverMutual(ordered)) {
        const dissolvedAt = dissolutionInstant(ordered);
        return dissolvedAt === null ? null : { engagement: "ended", endedAt: dissolvedAt };
      }
      if (threadJobs.has(jobId) && state.personToJob.strong !== undefined) {
        // A threaded scout the person acted on and left — the timeline's
        // dissolved-engagement branch. The strong verb's own instant ends it.
        return { engagement: "ended", endedAt: state.personToJob.strong.occurredAt };
      }
      // An untriaged scout or one-sided interest — not an engagement.
      return null;
    })();
    if (reading === null) continue;
    if (reading.engagement === "active") return none;
    engagementCount += 1;
    if (lastEndedAt === null || reading.endedAt > lastEndedAt) {
      lastEndedAt = reading.endedAt;
      lastEnded = { kind: "job", jobId };
    }
  }
  const agreedById = new Map(agreedRows.map((row) => [row.agreementId, row]));
  for (const [agreementId, candidacy] of candidacyByAgreement) {
    // Non-terminal states already returned `none` above: the selection ended.
    engagementCount += 1;
    if (lastEndedAt === null || candidacy.endedAt > lastEndedAt) {
      lastEndedAt = candidacy.endedAt;
      lastEnded = {
        kind: "agreement",
        agreementId,
        threadId: agreedById.get(agreementId)?.threadId ?? null,
      };
    }
  }
  for (const row of agreedRows) {
    if (candidacyByAgreement.has(row.agreementId)) continue;
    // Agreed, no interview proposed yet: nothing has ended, and the company
    // can still propose one in the terms' chat. A closed chat can take no
    // proposal, so those terms are over and count for nothing.
    if (row.chatClosedAt === null) return none;
  }
  if (engagementCount === 0 || lastEndedAt === null) return none;
  return {
    allEnded: true,
    lastEndedAt,
    shareEndsAt: new Date(lastEndedAt.getTime() + SHARING_END_GRACE_MS),
    lastEnded,
  };
}

/**
 * How many pairs ONE sweep run may CLOSE — a bound on the transactions a run
 * opens, never on the window it looks through. The distinction is the whole
 * point: the candidate enumeration is dominated by PERMANENT RESIDENTS (every
 * live pair's open room, every standing grant) that the clock reads and skips
 * forever, so a `LIMIT` on the query would hand the same non-closable prefix
 * to every run and starve everything behind it. Bounding the writes instead
 * makes progress monotone — each run walks the whole list and stops after it
 * has actually closed this many pairs, so the next fire resumes where the
 * work is, not where the ordering happens to start.
 */
export const SHARING_END_SWEEP_MAX_PAIRS = 500;

/**
 * The privacy surface's clock read: one pair reading per named
 * organization, for the ② rows' days of sharing left cell. Bounded by the
 * caller's row set — never an all-organization enumeration (ADR-0203's
 * list-reads posture). A missing/erased person yields an empty map.
 */
export async function listPairSharingClocksForPerson(
  db: AnyDb,
  personId: string,
  organizationIds: readonly string[],
): Promise<Map<string, PairSharingClockStatus>> {
  const clocks = new Map<string, PairSharingClockStatus>();
  if (organizationIds.length === 0) return clocks;
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, personId);
    if (personToken === null) return clocks;
    for (const organizationId of organizationIds) {
      clocks.set(
        organizationId,
        await resolvePairSharingClock(tx, { personId, personToken, organizationId }),
      );
    }
    return clocks;
  });
}

/** Injectable seams for the sweep (defaults are the real ones). */
export interface SharingEndSweepDeps {
  /** The sweep's "now" — injectable so tests can pin the grace boundary. */
  now?: () => Date;
  /** Pairs one run may CLOSE; defaults to {@link SHARING_END_SWEEP_MAX_PAIRS}. */
  maxPairs?: number;
}

/** One sweep's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface SharingEndSweepResult {
  /** Pairs this run closed (0 on a re-run — naturally idempotent). */
  closedPairs: number;
  /** Clock-written `withdrawn` consent rows. */
  withdrawnConsents: number;
  /** Clock-written `company_withdrawn` material rows. */
  closedMaterialShares: number;
  /** Rooms stamped `closed_at`. */
  closedThreads: number;
  /**
   * True ⇔ the run stopped at its closure ceiling with candidates still
   * unexamined — the next fire continues the drain. The worker logs it, so a
   * ceiling that never clears is visible rather than a silent stall.
   */
  reachedLimit: boolean;
}

/**
 * Candidate pairs — a NECESSARY-condition pre-filter, never the judgment:
 * pairs still holding something the clock could close (an open room, a
 * granted consent stream with no newer withdrawal, or a material grant with
 * no newer withdrawal on its axis), minus pairs with an active candidacy
 * (cheap SQL; the mutual fold stays in TS per ADR-0084). The per-pair
 * transaction re-reads everything under the pair lock before writing, so
 * over-enumeration costs a read, not a wrong write.
 */
async function enumerateCandidatePairs(db: AnyDb): Promise<SharingEndPair[]> {
  return await withTransaction(db, async (tx) => {
    const result = await tx.execute(sql`
      SELECT DISTINCT pair.person_id AS "personId",
             pair.person_token AS "personToken",
             pair.organization_id AS "organizationId"
      FROM (
        SELECT tp.person_id, p.subject_token AS person_token, t.organization_id
        FROM threads t
        JOIN thread_participants tp ON tp.thread_id = t.id AND tp.role = 'candidate'
        JOIN persons p ON p.id = tp.person_id
        WHERE t.closed_at IS NULL
        UNION
        SELECT p.id, g.person_token, g.grantee_organization_id
        FROM consent_records g
        JOIN persons p ON p.subject_token = g.person_token
        WHERE g.kind = 'granted'
          AND NOT EXISTS (
            SELECT 1 FROM consent_records w
            WHERE w.person_token = g.person_token
              AND w.grantee_organization_id = g.grantee_organization_id
              AND w.kind = 'withdrawn'
              AND w.occurred_at > g.occurred_at
          )
        UNION
        SELECT p.id, g.person_token, g.grantee_organization_id
        FROM material_consent_records g
        JOIN persons p ON p.subject_token = g.person_token
        WHERE g.kind = 'company_granted'
          AND NOT EXISTS (
            SELECT 1 FROM material_consent_records w
            WHERE w.person_token = g.person_token
              AND w.material_id = g.material_id
              AND w.grantee_organization_id = g.grantee_organization_id
              AND w.kind = 'company_withdrawn'
              AND w.occurred_at > g.occurred_at
          )
      ) AS pair
      WHERE NOT EXISTS (
        SELECT 1 FROM candidacies c
        WHERE c.person_id = pair.person_id
          AND c.organization_id = pair.organization_id
          AND c.state = ANY(${textArray(ACTIVE_CANDIDACY_STATES)})
      )
    `);
    return result.rows as unknown as SharingEndPair[];
  });
}

/**
 * THE deterministic closure sweep: for every candidate pair, ONE
 * transaction re-reads the clock under the pair's locks and — iff every
 * engagement ended and the grace elapsed — runs the four closure arms with
 * one shared instant. The pair's conversation lock comes first and the
 * consent lock second, the order every writer of the pair keeps
 * (`pair-lock.ts`). Taking them BEFORE the re-read serializes the sweep
 * against a concurrent new engagement — an application committing first is
 * seen (active pair, no write); one blocking on the lock lands after the
 * closure and re-arms as the new epoch — and against an agreement record or
 * answer: one landing first is closed or lapsed with its room, one queued
 * behind the closure finds the room closed. Cron-shaped like
 * `sweepExpiredProposedInterviewSlots`: the worker names cadence only, the
 * transaction lives here.
 */
export async function sweepEndedSharing(
  db: AnyDb,
  deps: SharingEndSweepDeps = {},
): Promise<SharingEndSweepResult> {
  const clock = deps.now ?? (() => new Date());
  const pairs = await enumerateCandidatePairs(db);
  const maxPairs = deps.maxPairs ?? SHARING_END_SWEEP_MAX_PAIRS;
  const result: SharingEndSweepResult = {
    closedPairs: 0,
    withdrawnConsents: 0,
    closedMaterialShares: 0,
    closedThreads: 0,
    reachedLimit: false,
  };
  for (const pair of pairs) {
    const closure = await withTransaction(db, async (tx) => {
      await lockInterestPair(tx, pair.organizationId, pair.personToken);
      await lockConsentPair(tx, pair.personToken, pair.organizationId);
      const status = await resolvePairSharingClock(tx, pair);
      // The instant is read INSIDE the pair's transaction, not once for the
      // run: a long sweep would otherwise stamp late pairs with a `now` from
      // minutes ago, and a person's own grant landing meanwhile would fold
      // AFTER the clock's withdrawal — the grant surviving while the room and
      // the materials closed. One closure, one instant; one run, many.
      const now = clock();
      const isNotClosable =
        !status.allEnded || status.shareEndsAt === null || status.shareEndsAt > now;
      if (isNotClosable) {
        return null;
      }
      const consent = await recordSharingEndConsentClosure(tx, {
        personToken: pair.personToken,
        granteeOrganizationId: pair.organizationId,
        occurredAt: now,
      });
      const materials = await recordSharingEndMaterialClosures(tx, {
        personToken: pair.personToken,
        granteeOrganizationId: pair.organizationId,
        occurredAt: now,
      });
      const rooms = await closeThreadsForSharingEnd(tx, {
        personId: pair.personId,
        organizationId: pair.organizationId,
        closedAt: now,
      });
      await lapseAgreementsOfClosedChats(tx, {
        personId: pair.personId,
        organizationId: pair.organizationId,
        closedAt: now,
      });
      return { consent, materials, rooms };
    });
    if (closure === null) continue;
    const wrote =
      (closure.consent.withdrawn ? 1 : 0) + closure.materials.closed + closure.rooms.closed;
    if (wrote === 0) continue;
    result.closedPairs += 1;
    result.withdrawnConsents += closure.consent.withdrawn ? 1 : 0;
    result.closedMaterialShares += closure.materials.closed;
    result.closedThreads += closure.rooms.closed;
    if (result.closedPairs >= maxPairs) {
      // Stop after this many CLOSURES, not this many looks: the pairs we
      // skipped cost a read and are skipped again next run, while the ones
      // still waiting move up. Every run therefore makes progress.
      result.reachedLimit = true;
      break;
    }
  }
  return result;
}
