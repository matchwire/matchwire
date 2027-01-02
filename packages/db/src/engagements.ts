import {
  ACTIVE_CANDIDACY_STATES,
  type ActiveCandidacyState,
  cancelledInterviewOf,
  type CandidacyState,
  type DisclosureContext,
  deriveEngagementStage,
  deriveJobFacts,
  deriveNextActor,
  type Engagement,
  type EngagementFacts,
  type EndedEngagement,
  endedEngagementSchema,
  type EngagementTimeline,
  type EngagementTimelineEntry,
  engagementSchema,
  engagementTimelineSchema,
  PRE_OFFER_CANDIDACY_STATES,
  resolveInterestState,
  STRONG_INTEREST_KINDS,
  type StrongInterestKind,
  TERMINAL_CANDIDACY_STATES,
  truncatePoints,
  wasPairEverMutual,
} from "@matchwire/schema";
import { and, asc, desc, eq, inArray, type SQL, sql } from "drizzle-orm";
import { personTokenInTx, textArray } from "./candidate-decisions";
import { UUID_PATTERN } from "./ids";
import {
  interviewDoneExists,
  interviewDoneSlotConditions,
  interviewEffectiveEndsAtSql,
  isInterviewDone,
} from "./interview-done";
import { toInterestEvent } from "./interests";
import { resolveInterviewDayOfContact } from "./interview-day-of-contact";
import { openedOnlyToBeEndedSql } from "./opened-to-end";
import { listWithdrawnSelections } from "./renewed-interest";
import { resolvePairSharingClock } from "./sharing-end";
import {
  agreements,
  candidacies,
  candidacyTransitions,
  type Interest,
  interests,
  interviewSlots,
  jobs,
  messages,
  organizations,
  requisitions,
  threadParticipants,
  threads,
  threadTopics,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The candidate's active and ended lists span companies. Both take the
 * person's ID without a {@link DisclosureContext}. They look up job titles
 * and company names by ID at read time. For terms agreed independently
 * of a job, the agreement identifies the company.
 *
 * The ended list still checks that each candidacy and its requisition
 * belong to the same organization.
 */

/** Timeline message excerpt length (read-time presentation cap, code points). */
const TIMELINE_SNIPPET_MAX_LENGTH = 120;

/** The arms' shared ingredients, resolved once per read. */
interface ArmContext {
  personId: string;
  personToken: string;
  /** The jobs on which the person showed interest again after withdrawing: no ended record speaks for them. */
  renewedJobIds: readonly string[];
}

/** The jobs on which a renewed interest stands for the person. */
async function renewedJobIdsInTx(tx: Transaction, personId: string): Promise<string[]> {
  const selections = await listWithdrawnSelections(tx, { personIds: [personId] });
  return selections.flatMap((selection) => (selection.renewedAt === null ? [] : [selection.jobId]));
}

/** Whether a record speaks for the job: any candidacy of the person on it, unless the interest was renewed. */
function recordSpeaksForJob(arm: ArmContext, jobIdExpr: SQL): SQL {
  return sql`(
    ${jobIdExpr}::text <> ALL(${textArray(arm.renewedJobIds)})
    AND EXISTS (
      SELECT 1 FROM ${candidacies}
      JOIN ${requisitions}
        ON ${requisitions.id} = ${candidacies.requisitionId}
        AND ${requisitions.organizationId} = ${candidacies.organizationId}
      WHERE ${candidacies.personId} = ${arm.personId}
        AND ${requisitions.jobId} = ${jobIdExpr}
    )
  )`;
}

/** The unified row each arm SELECTs (snake_case in SQL, quoted camelCase out). */
interface EngagementRow {
  arm: "candidacy" | "conversation" | "interest";
  /** The seat's job; NULL on the candidacy arm when the seat is the agreed terms (ADR-0229). */
  jobId: string | null;
  /** The seat's agreed terms; NULL on a job seat and on every candidacy-less arm. */
  agreementId: string | null;
  candidacyState: CandidacyState | null;
  threadId: string | null;
  hasFutureConfirmedSlot: boolean;
  hasPastConfirmedSlot: boolean;
  hasPendingResultInput: boolean;
  hasOpenProposal: boolean;
  /** The SQL twin of `cancelledInterviewOf` on the candidacy arm (D-139); constant false elsewhere. */
  hasCancelledInterview: boolean;
  latestEventAtText: string;
  jobTitle: string | null;
  companyName: string | null;
}

/** Latest interest event on the (person, job) pair — one GREATEST leg. */
function latestInterestAt(arm: ArmContext, jobIdExpr: SQL): SQL {
  return sql`(
    SELECT max(${interests.occurredAt}) FROM ${interests}
    WHERE ${interests.personToken} = ${arm.personToken}
      AND ${interests.jobId} = ${jobIdExpr}
  )`;
}

/**
 * The pair's latest chat that has (or had) the job as a topic, where the
 * person participates as `candidate` — one chat per pair, so the topic
 * history is what ties a job to it — with its latest-message probe.
 * LATERAL, so each arm row pays one bounded lookup.
 */
function threadProbe(arm: ArmContext, jobIdExpr: SQL): SQL {
  return sql`
    LEFT JOIN LATERAL (
      SELECT ${threads.id} AS thread_id, latest.created_at AS latest_message_at
      FROM ${threads}
      JOIN ${threadParticipants}
        ON ${threadParticipants.threadId} = ${threads.id}
        AND ${threadParticipants.personId} = ${arm.personId}
        AND ${threadParticipants.role} = 'candidate'
      LEFT JOIN LATERAL (
        SELECT ${messages.createdAt} AS created_at
        FROM ${messages}
        WHERE ${messages.organizationId} = ${threads.organizationId}
          AND ${messages.threadId} = ${threads.id}
        ORDER BY ${messages.createdAt} DESC, ${messages.id} DESC
        LIMIT 1
      ) AS latest ON true
      WHERE EXISTS (
        SELECT 1 FROM ${threadTopics}
        WHERE ${threadTopics.threadId} = ${threads.id}
          AND ${threadTopics.kind} = 'job'
          AND ${threadTopics.ref} = ${jobIdExpr}
      )
      ORDER BY ${threads.createdAt} DESC, ${threads.id} DESC
      LIMIT 1
    ) AS thread ON true`;
}

/** The candidacy arm contains active candidacies with slot facts and an inline greatest key. */
function candidacyArmSelect(arm: ArmContext): SQL {
  return sql`(
    SELECT
      'candidacy' AS arm,
      ${requisitions.jobId} AS job_id,
      ${requisitions.agreementId} AS agreement_id,
      ${candidacies.state} AS candidacy_state,
      COALESCE(thread.thread_id, ${agreements.threadId}) AS thread_id,
      EXISTS (
        SELECT 1 FROM ${interviewSlots}
        WHERE ${interviewSlots.candidacyId} = ${candidacies.id}
          AND ${interviewSlots.status} = 'confirmed'
          AND ${interviewEffectiveEndsAtSql()} > now()
      ) AS has_future_confirmed_slot,
      ${interviewDoneExists(sql`${candidacies.organizationId}`, sql`${candidacies.id}`)} AS has_past_confirmed_slot,
      EXISTS (
        SELECT 1 FROM ${interviewSlots}
        WHERE ${candidacies.state} = ANY(${textArray(PRE_OFFER_CANDIDACY_STATES)})
          AND ${interviewDoneSlotConditions(sql`${candidacies.organizationId}`, sql`${candidacies.id}`)}
          AND ${interviewSlots.candidateVerdict} IS NULL
      ) AS has_pending_result_input,
      EXISTS (
        SELECT 1 FROM ${interviewSlots}
        WHERE ${interviewSlots.candidacyId} = ${candidacies.id}
          AND ${interviewSlots.status} = 'proposed'
          AND ${interviewSlots.candidateResponse} IS NULL
      ) AS has_open_proposal,
      (
        NOT EXISTS (
          SELECT 1 FROM ${interviewSlots}
          WHERE ${interviewSlots.candidacyId} = ${candidacies.id}
            AND ${interviewSlots.status} = 'proposed'
        )
        AND NOT EXISTS (
          SELECT 1 FROM ${interviewSlots}
          WHERE ${interviewSlots.candidacyId} = ${candidacies.id}
            AND ${interviewSlots.status} = 'confirmed'
            AND ${interviewSlots.employerVerdict} IS NULL
        )
        AND COALESCE(
          (
            SELECT ${interviewSlots.status} = 'cancelled'
              AND ${interviewSlots.cancelledAt} IS NOT NULL
              AND ${interviewSlots.cancelledBy} IS NOT NULL
            FROM ${interviewSlots}
            WHERE ${interviewSlots.candidacyId} = ${candidacies.id}
              AND ${interviewSlots.confirmedAt} IS NOT NULL
            ORDER BY ${interviewSlots.confirmedAt} DESC, ${interviewSlots.id} DESC
            LIMIT 1
          ),
          false
        )
      ) AS has_cancelled_interview,
      GREATEST(
        ${candidacies.stateChangedAt},
        thread.latest_message_at,
        (
          SELECT max(GREATEST(
            ${interviewSlots.createdAt},
            ${interviewSlots.respondedAt},
            ${interviewSlots.confirmedAt},
            -- Replacing proposed slots also stamps cancelled_at. Count only
            -- cancellations that appear in the interview history.
            CASE WHEN ${interviewSlots.confirmedAt} IS NOT NULL AND ${interviewSlots.cancelledBy} IS NOT NULL
              THEN ${interviewSlots.cancelledAt} END,
            ${interviewSlots.candidateVerdictAt},
            ${interviewSlots.employerVerdictAt}
          ))
          FROM ${interviewSlots}
          WHERE ${interviewSlots.candidacyId} = ${candidacies.id}
        ),
        ${latestInterestAt(arm, sql`${requisitions.jobId}`)}
      ) AS latest_event_at
    FROM ${candidacies}
    JOIN ${requisitions}
      ON ${requisitions.id} = ${candidacies.requisitionId}
      AND ${requisitions.organizationId} = ${candidacies.organizationId}
    LEFT JOIN ${agreements} ON ${agreements.id} = ${requisitions.agreementId}
    ${threadProbe(arm, sql`${requisitions.jobId}`)}
    WHERE ${candidacies.personId} = ${arm.personId}
      AND ${candidacies.state} = ANY(${textArray(ACTIVE_CANDIDACY_STATES)})
  )`;
}

/**
 * The conversation arm: one row per job the pair's chat has had as a TOPIC
 * (the chat is one per candidate–company; `thread_topics` is what ties a job
 * to it, so a chat that turned from job A to job B yields both engagements
 * on the same thread), deduplicated per job on the latest chat, excluding
 * any job that carries a candidacy for the person in ANY state (applied and
 * ended relations never re-surface here, unless the person showed interest
 * again after withdrawing). The MUTUAL requirement is applied
 * by the caller through the canonical `resolveInterestState` fold — never in
 * SQL. The slot facts are constant `false`: no slot exists on a pair without
 * a candidacy — the room's first proposal opens the selection record, and the
 * pair moves to the candidacy arm with it (ADR-0089).
 */
function conversationArmSelect(arm: ArmContext): SQL {
  const jobIdExpr = sql`${threadTopics.ref}`;
  return sql`(
    SELECT DISTINCT ON (${threadTopics.ref})
      'conversation' AS arm,
      ${threadTopics.ref} AS job_id,
      NULL::uuid AS agreement_id,
      NULL::text AS candidacy_state,
      ${threads.id} AS thread_id,
      false AS has_future_confirmed_slot,
      false AS has_past_confirmed_slot,
      false AS has_pending_result_input,
      false AS has_open_proposal,
      false AS has_cancelled_interview,
      GREATEST(
        ${threadTopics.openedAt},
        latest.created_at,
        ${latestInterestAt(arm, jobIdExpr)}
      ) AS latest_event_at
    FROM ${threadTopics}
    JOIN ${threads}
      ON ${threads.id} = ${threadTopics.threadId}
    JOIN ${threadParticipants}
      ON ${threadParticipants.threadId} = ${threads.id}
      AND ${threadParticipants.personId} = ${arm.personId}
      AND ${threadParticipants.role} = 'candidate'
    LEFT JOIN LATERAL (
      SELECT ${messages.createdAt} AS created_at
      FROM ${messages}
      WHERE ${messages.organizationId} = ${threads.organizationId}
        AND ${messages.threadId} = ${threads.id}
      ORDER BY ${messages.createdAt} DESC, ${messages.id} DESC
      LIMIT 1
    ) AS latest ON true
    WHERE ${threadTopics.kind} = 'job'
      AND NOT ${recordSpeaksForJob(arm, jobIdExpr)}
    ORDER BY ${threadTopics.ref}, ${threads.createdAt} DESC, ${threads.id} DESC, ${threadTopics.openedAt} DESC
  )`;
}

/**
 * The interest-pair arm contains jobs where both directions of the
 * (person, job) pair carry `interests` rows — the mutual NECESSARY condition
 * as an index pre-filter only (`kind` is never inspected: the MUTUAL judgment
 * stays the caller's canonical `resolveInterestState` fold, ADR-0084) — and
 * where NO scout thread exists (a threaded job is the scout arm's holding —
 * the 1-job=1-row invariant holds structurally through NOT EXISTS) and NO
 * candidacy exists in ANY state (the scout arm's same predicate: applied and
 * ended relations never re-surface). Row shape: no candidacy, no thread,
 * quiet slot facts; `latest_event_at` = the pair's latest interest (the only
 * GREATEST leg this arm has).
 */
function interestPairArmSelect(arm: ArmContext): SQL {
  return sql`(
    SELECT
      'interest' AS arm,
      pair.job_id AS job_id,
      NULL::uuid AS agreement_id,
      NULL::text AS candidacy_state,
      NULL::uuid AS thread_id,
      false AS has_future_confirmed_slot,
      false AS has_past_confirmed_slot,
      false AS has_pending_result_input,
      false AS has_open_proposal,
      false AS has_cancelled_interview,
      pair.latest_interest_at AS latest_event_at
    FROM (
      SELECT ${interests.jobId} AS job_id, max(${interests.occurredAt}) AS latest_interest_at
      FROM ${interests}
      WHERE ${interests.personToken} = ${arm.personToken}
      GROUP BY ${interests.jobId}
      HAVING bool_or(${interests.direction} = 'person_to_job')
        AND bool_or(${interests.direction} = 'job_to_person')
    ) AS pair
    WHERE NOT EXISTS (
        SELECT 1 FROM ${threadTopics}
        JOIN ${threadParticipants}
          ON ${threadParticipants.threadId} = ${threadTopics.threadId}
          AND ${threadParticipants.personId} = ${arm.personId}
          AND ${threadParticipants.role} = 'candidate'
        WHERE ${threadTopics.kind} = 'job'
          AND ${threadTopics.ref} = pair.job_id
      )
      AND NOT ${recordSpeaksForJob(arm, sql`pair.job_id`)}
  )`;
}

/** Fold the pair interests per job; return the set of jobs currently MUTUAL. */
async function mutualJobIds(
  tx: Transaction,
  personToken: string,
  jobIds: string[],
): Promise<Set<string>> {
  if (jobIds.length === 0) return new Set();
  const rows = await tx
    .select()
    .from(interests)
    .where(and(eq(interests.personToken, personToken), inArray(interests.jobId, jobIds)));
  const byJob = new Map<string, Interest[]>();
  for (const row of rows) {
    byJob.set(row.jobId, [...(byJob.get(row.jobId) ?? []), row]);
  }
  const mutual = new Set<string>();
  for (const [jobId, jobRows] of byJob) {
    if (resolveInterestState(jobRows.map(toInterestEvent)).mutual) mutual.add(jobId);
  }
  return mutual;
}

/** Narrow a row's state to the facts' active domain (the arm filter guarantees it). */
function toFacts(row: EngagementRow): EngagementFacts {
  return {
    candidacyState: row.candidacyState as ActiveCandidacyState | null,
    hasFutureConfirmedSlot: row.hasFutureConfirmedSlot,
    hasPastConfirmedSlot: row.hasPastConfirmedSlot,
    hasPendingResultInput: row.hasPendingResultInput,
    hasOpenProposal: row.hasOpenProposal,
    hasCancelledInterview: row.hasCancelledInterview,
  };
}

export interface ListEngagementsInput {
  /** The person whose ledger this is (`persons.id` — the session person). */
  personId: string;
}

/**
 * The ledger union-merges all three arms, deduplicates by job, and orders
 * `latest_event_at DESC, job_id ASC`. Scout- and interest-arm rows pass only
 * when the pair currently folds mutual; one fold query covers both arms.
 * A missing/erased person yields `[]`.
 */
export async function listEngagements(
  db: AnyDb,
  input: ListEngagementsInput,
): Promise<Engagement[]> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return [];
    const arm: ArmContext = {
      personId: input.personId,
      personToken,
      renewedJobIds: await renewedJobIdsInTx(tx, input.personId),
    };
    const result = await tx.execute(sql`
      SELECT
        page.arm AS "arm",
        page.job_id AS "jobId",
        page.agreement_id AS "agreementId",
        page.candidacy_state AS "candidacyState",
        page.thread_id AS "threadId",
        page.has_future_confirmed_slot AS "hasFutureConfirmedSlot",
        page.has_past_confirmed_slot AS "hasPastConfirmedSlot",
        page.has_pending_result_input AS "hasPendingResultInput",
        page.has_open_proposal AS "hasOpenProposal",
        page.has_cancelled_interview AS "hasCancelledInterview",
        page.latest_event_at::text AS "latestEventAtText",
        ${jobs.title} AS "jobTitle",
        ${organizations.name} AS "companyName"
      FROM (${candidacyArmSelect(arm)} UNION ALL ${conversationArmSelect(arm)} UNION ALL ${interestPairArmSelect(arm)}) AS page
      LEFT JOIN ${jobs} ON ${jobs.id} = page.job_id
      LEFT JOIN ${agreements} ON ${agreements.id} = page.agreement_id
      LEFT JOIN ${organizations}
        ON ${organizations.id} = COALESCE(${jobs.organizationId}, ${agreements.organizationId})
      ORDER BY page.latest_event_at DESC, page.job_id ASC, page.agreement_id ASC
    `);
    const rows = result.rows as unknown as EngagementRow[];
    // The fold keys on jobs: a candidacy-less arm always names one.
    const mutual = await mutualJobIds(
      tx,
      personToken,
      rows.flatMap((row) => (row.arm !== "candidacy" && row.jobId !== null ? [row.jobId] : [])),
    );
    return rows.flatMap((row) => {
      if (row.arm !== "candidacy" && (row.jobId === null || !mutual.has(row.jobId))) return [];
      const facts = toFacts(row);
      return [
        engagementSchema.parse({
          jobId: row.jobId,
          agreementId: row.agreementId,
          companyName: row.companyName ?? "",
          jobTitle: row.jobTitle,
          // Arm-based, not thread-based (ADR-0142): a non-candidacy row IS a
          // mutual pair (the fold gate above), so it reads via "interest"
          // whether or not the auto-opened conversation exists — thread
          // presence alone implies nothing. Candidacy rows keep the
          // historical derivation (a thread alongside the pipeline = the
          // relation came through a conversation).
          via:
            row.arm === "candidacy"
              ? row.threadId !== null
                ? "conversation"
                : "apply"
              : "interest",
          candidacyState: facts.candidacyState,
          stage: deriveEngagementStage(facts),
          nextActor: deriveNextActor(facts),
          latestEventAt: new Date(row.latestEventAtText),
          threadId: row.threadId,
          hasPendingResultInput: row.hasPendingResultInput,
          hasCancelledInterview: row.hasCancelledInterview,
        }),
      ];
    });
  });
}

export interface ListEndedEngagementsInput {
  /** The person whose ended lane this is (`persons.id` — the session person). */
  personId: string;
}

/**
 * The ended lane contains the person's terminal candidacies (`TERMINAL_CANDIDACY_STATES`), newest ended
 * first (`state_changed_at` DESC — terminal states have no outgoing edges, so the last transition IS the end;
 * `job_id` ASC breaks ties). A SEPARATE read from {@link listEngagements} because its row shape differs. A
 * job whose interest the person renewed after withdrawing is absent here, because the active list holds it. A
 * job can have more than one ended record, and each is its own row. Mutual dissolutions without a candidacy are deliberately absent (v1 non-goal; the decided-records log
 * is their receptacle).
 *
 * Person-scoped and unpaged (ADR-0100 posture): one's own terminal candidacies are bounded; only fetched rows
 * are Zod-parsed. A missing/erased person yields the same empty list — no existence oracle.
 */
export async function listEndedEngagements(
  db: AnyDb,
  input: ListEndedEngagementsInput,
): Promise<EndedEngagement[]> {
  if (!UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
        threadId: agreements.threadId,
        endState: candidacies.state,
        endedAt: candidacies.stateChangedAt,
        jobTitle: jobs.title,
        companyName: organizations.name,
      })
      .from(candidacies)
      .innerJoin(
        requisitions,
        and(
          eq(requisitions.id, candidacies.requisitionId),
          eq(requisitions.organizationId, candidacies.organizationId),
        ),
      )
      // The seat's job or its agreed terms — one of the two is there.
      .leftJoin(jobs, eq(jobs.id, requisitions.jobId))
      .leftJoin(agreements, eq(agreements.id, requisitions.agreementId))
      .leftJoin(
        organizations,
        eq(organizations.id, sql`COALESCE(${jobs.organizationId}, ${agreements.organizationId})`),
      )
      .where(
        and(
          eq(candidacies.personId, input.personId),
          inArray(candidacies.state, [...TERMINAL_CANDIDACY_STATES]),
        ),
      )
      .orderBy(
        desc(candidacies.stateChangedAt),
        asc(requisitions.jobId),
        asc(requisitions.agreementId),
      );
    const renewed = new Set(await renewedJobIdsInTx(tx, input.personId));
    const ended = rows.filter((row) => row.jobId === null || !renewed.has(row.jobId));
    return ended.map((row) =>
      endedEngagementSchema.parse({
        jobId: row.jobId,
        agreementId: row.agreementId,
        threadId: row.threadId,
        companyName: row.companyName ?? "",
        jobTitle: row.jobTitle,
        endState: row.endState,
        endedAt: row.endedAt,
      }),
    );
  });
}

export interface GetEngagementTimelineInput {
  /** The person whose ledger this is (`persons.id` — the session person). */
  personId: string;
  /** The ledger key (`jobs.id`). */
  jobId: string;
}

/**
 * The opened ledger page contains header facets and the event timeline in `(occurredAt ASC, id
 * ASC)`. Readable after the relationship ends — a terminal candidacy, or a scout pair whose mutual dissolved
 * (the person's verb moved off `interested`, or the company's off `offered`) — with `ended: true` and `stage`/`nextActor` null.
 * A job whose selection the person withdrew from and then showed interest in again has not ended and reads as a candidacy-less pair. A scout
 * pair that never ENGAGED (no person-side strong verb yet, i.e. an untriaged scout) is NOT an engagement: it
 * returns `null` and stays on the conversation rooms + the decision queue. A candidacy-less pair — threaded (the
 * mutual-opened conversation, ADR-0142) or threadless (pre-ADR-0142 history) — is an
 * engagement while it currently folds MUTUAL (`via: "interest"`). Otherwise a threaded pair reads as `ended` once
 * the person holds a strong verb on it, a threadless pair when it was ever mutual (`wasPairEverMutual` — the
 * canonical fold over every prefix), and any other pair is `null`. Nonexistent, someone else's, and garbage
 * ids are ONE indistinguishable `null` — no existence oracle.
 */
export async function getEngagementTimeline(
  db: AnyDb,
  input: GetEngagementTimelineInput,
): Promise<EngagementTimeline | null> {
  if (!UUID_PATTERN.test(input.jobId)) return null;
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return null;

    // The job's candidacies for the person (all states) — header = the latest.
    const candidacyRows = await tx
      .select({
        id: candidacies.id,
        state: candidacies.state,
        appliedAt: candidacies.appliedAt,
        createdAt: candidacies.createdAt,
        openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
      })
      .from(candidacies)
      .innerJoin(
        requisitions,
        and(
          eq(requisitions.id, candidacies.requisitionId),
          eq(requisitions.organizationId, candidacies.organizationId),
        ),
      )
      .where(and(eq(candidacies.personId, input.personId), eq(requisitions.jobId, input.jobId)))
      .orderBy(desc(candidacies.appliedAt), desc(candidacies.createdAt));
    // After a renewed interest no record speaks for the job: the withdrawn one
    // stays in the entries and the page reads as the mutual interest it is.
    const renewed = (await renewedJobIdsInTx(tx, input.personId)).includes(
      input.jobId.toLowerCase(),
    );
    const headerCandidacy = renewed ? undefined : candidacyRows[0];
    // The record a selection ran on. One opened only to be ended is no such record: the pair reads
    // as the mutual interest it was, with its end and without a start of selection.
    const ranCandidacy =
      headerCandidacy?.openedOnlyToBeEnded === true ? undefined : headerCandidacy;

    // Job display facets (fallback when the row is gone — capture outlives it).
    const [jobRow] = await tx
      .select({
        title: jobs.title,
        publishedAt: jobs.publishedAt,
        posting: jobs.posting,
        organizationId: jobs.organizationId,
      })
      .from(jobs)
      .where(eq(jobs.id, input.jobId));

    // The chat this job's engagement lives in: the pair's chat that has (or
    // had) the job as a topic — the open one first, else the latest closed
    // record. The pair's chat with a DIFFERENT topic is not evidence of an
    // engagement on this job (a one-sided job beside a mutual stays 404).
    const [threadRow] = await tx
      .select({ id: threads.id, organizationId: threads.organizationId })
      .from(threads)
      .innerJoin(
        threadParticipants,
        and(
          eq(threadParticipants.threadId, threads.id),
          eq(threadParticipants.personId, input.personId),
          eq(threadParticipants.role, "candidate"),
        ),
      )
      .where(
        sql`EXISTS (
          SELECT 1 FROM ${threadTopics}
          WHERE ${threadTopics.threadId} = ${threads.id}
            AND ${threadTopics.kind} = 'job'
            AND ${threadTopics.ref} = ${input.jobId}
        )`,
      )
      .orderBy(sql`${threads.closedAt} IS NULL DESC`, desc(threads.createdAt), desc(threads.id))
      .limit(1);

    // The pair's interest stream — the fold AND the `interest` entries.
    const interestRows = await tx
      .select()
      .from(interests)
      .where(and(eq(interests.personToken, personToken), eq(interests.jobId, input.jobId)))
      .orderBy(asc(interests.occurredAt), asc(interests.id));
    const interestEvents = interestRows.map(toInterestEvent);
    const pairState = resolveInterestState(interestEvents);

    // Ended means a terminal candidacy or dissolved mutual interest, including
    // the threadless, candidacy-less interest-pair branch.
    let ended: boolean;
    if (headerCandidacy !== undefined) {
      ended = (TERMINAL_CANDIDACY_STATES as readonly string[]).includes(headerCandidacy.state);
    } else if (pairState.mutual) {
      ended = false;
    } else if (threadRow !== undefined) {
      if (pairState.personToJob.strong !== undefined) {
        // The person acted (accepted then dissolved, or passed) — a dissolved
        // engagement: readable as ended.
        ended = true;
      } else {
        // No PERSON-side strong verb — an untriaged scout, not an engagement
        // yet (the conversation rooms and the decision queue own it). The employer side's
        // verb alone never makes one: a received scout carries the sender's
        // job_to_person `offered` (a historical row spells it `interested`),
        // and an employer-only `declined` is a relation the person never entered.
        return null;
      }
    } else if (wasPairEverMutual(interestEvents)) {
      // A dissolved, threadless mutual interest remains readable as ended, symmetric with the scout arm. The
      // judgment uses the canonical fold over every prefix, never a SQL reimplementation (ADR-0084).
      ended = true;
    } else {
      // One-sided interest, employer-only verbs, or no relation at all are not engagements and remain
      // indistinguishable from
      // nonexistent/garbage ids (no existence oracle).
      return null;
    }

    // The company is the JOB'S owner. When the job row is gone there is no
    // employer to name — never the reader's anchor.
    const orgRows =
      jobRow === undefined
        ? []
        : await tx
            .select({ name: organizations.name })
            .from(organizations)
            .where(eq(organizations.id, jobRow.organizationId));
    const orgRow = orgRows[0];

    // Slots across ALL the job's candidacies (history rides terminal ones too).
    const slotRows =
      candidacyRows.length === 0
        ? []
        : await tx
            .select()
            .from(interviewSlots)
            .where(
              inArray(
                interviewSlots.candidacyId,
                candidacyRows.map((row) => row.id),
              ),
            )
            .orderBy(asc(interviewSlots.startsAt), asc(interviewSlots.id));

    // Facts → stage/nextActor (active headers only; slots = the header
    // candidacy's — a pair without a candidacy has no slots, the first
    // proposal opens the record).
    const now = Date.now();
    const headerSlots =
      headerCandidacy !== undefined
        ? slotRows.filter((slot) => slot.candidacyId === headerCandidacy.id)
        : [];
    // The LATEST confirmed slot (`headerSlots` is starts_at/id ASC, so the
    // last match — the advance/continue arms' DESC-first rule): several
    // confirmed slots may exist per candidacy (decided past slots are the
    // interviews' record, ADR-0122). A future confirmed slot is always the
    // latest, so the stage correctly returns to `meeting`; with only past
    // slots the result-pair band anchors on the latest completed one.
    const confirmed = [...headerSlots].reverse().find((slot) => slot.status === "confirmed");
    // The cancelled interview the rail speaks of (D-043, D-139): the ONE
    // shared rule (`cancelledInterviewOf` — the employer queue's SQL leg and
    // the company's MCP read apply the same one) over the header candidacy's
    // slots — no candidacy, no slots, no fact.
    const lastCancelled = cancelledInterviewOf(headerSlots, ended);
    const cancelledInterview =
      lastCancelled === null
        ? null
        : {
            startsAt: lastCancelled.startsAt,
            endsAt: lastCancelled.endsAt,
            cancelledBy: lastCancelled.cancelledBy,
            availabilityNote: lastCancelled.candidateAvailabilityNote,
            availabilityRegistered: lastCancelled.candidateAvailabilityRegisteredAt !== null,
          };
    const facts: EngagementFacts = {
      candidacyState:
        headerCandidacy !== undefined && !ended
          ? (headerCandidacy.state as ActiveCandidacyState)
          : null,
      // future ⇔ confirmed ∧ ¬INTERVIEW_DONE and past ⇔ INTERVIEW_DONE: the
      // split keeps `meeting` through the running interview (`confirmed` rows
      // satisfy the predicate's status half, so the row form carries the
      // whole time half — effective end, ends_at-or-default).
      hasFutureConfirmedSlot: confirmed !== undefined && !isInterviewDone(confirmed, new Date(now)),
      hasPastConfirmedSlot: confirmed !== undefined && isInterviewDone(confirmed, new Date(now)),
      // The row form of the shared INTERVIEW_DONE predicate — the
      // person's own continue/withdraw input is still open on the completed
      // slot.
      hasPendingResultInput:
        PRE_OFFER_CANDIDACY_STATES.some((state) => state === headerCandidacy?.state) &&
        confirmed !== undefined &&
        isInterviewDone(confirmed, new Date(now)) &&
        confirmed.candidateVerdict === null,
      hasOpenProposal: headerSlots.some(
        (slot) => slot.status === "proposed" && slot.candidateResponse === null,
      ),
      // The rail's fact, handed to the stage derivation too: the
      // chip and the next box say the same schedule wait the card says.
      hasCancelledInterview: lastCancelled !== null,
    };

    // ── The entry sources ─────────────────────────────────────────────────
    const entries: EngagementTimelineEntry[] = [];

    const transitionRows = await tx
      .select({
        id: candidacyTransitions.id,
        occurredAt: candidacyTransitions.occurredAt,
        toState: candidacyTransitions.toState,
        actorToken: candidacyTransitions.actorToken,
      })
      .from(candidacyTransitions)
      .where(
        and(
          eq(candidacyTransitions.jobId, input.jobId),
          eq(candidacyTransitions.subjectToken, personToken),
        ),
      );
    for (const row of transitionRows) {
      entries.push({
        source: "transition",
        id: row.id,
        occurredAt: row.occurredAt,
        actor: row.actorToken === personToken ? "you" : "their_agent",
        toState: row.toState,
      });
    }

    if (threadRow !== undefined) {
      const messageRows = await tx
        .select({
          id: messages.id,
          createdAt: messages.createdAt,
          senderPersonId: messages.senderPersonId,
          body: messages.body,
        })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, threadRow.organizationId),
            eq(messages.threadId, threadRow.id),
          ),
        );
      for (const row of messageRows) {
        entries.push({
          source: "message",
          id: row.id,
          occurredAt: row.createdAt,
          actor: row.senderPersonId === input.personId ? "you" : "their_agent",
          snippet: truncatePoints(row.body, TIMELINE_SNIPPET_MAX_LENGTH),
        });
      }
    }

    for (const row of interestRows) {
      // Strong verbs only — weak verbs are structurally private (ADR-0084).
      if (!(STRONG_INTEREST_KINDS as readonly string[]).includes(row.kind)) continue;
      entries.push({
        source: "interest",
        id: row.id,
        occurredAt: row.occurredAt,
        actor: row.direction === "person_to_job" ? "you" : "their_agent",
        kind: row.kind as StrongInterestKind,
        direction: row.direction,
      });
    }

    for (const slot of slotRows) {
      const slotFacts = { startsAt: slot.startsAt, endsAt: slot.endsAt };
      entries.push({
        source: "slot",
        id: `${slot.id}:proposed`,
        occurredAt: slot.createdAt,
        actor: "their_agent",
        event: "proposed",
        ...slotFacts,
        response: null,
        cancelledBy: null,
        availabilityNote: null,
      });
      if (slot.respondedAt !== null && slot.candidateResponse !== null) {
        entries.push({
          source: "slot",
          id: `${slot.id}:responded`,
          occurredAt: slot.respondedAt,
          actor: "you",
          event: "responded",
          ...slotFacts,
          response: slot.candidateResponse,
          cancelledBy: null,
          availabilityNote: null,
        });
      }
      // The pair of rows a confirmed interview leaves (product canon §3 8):
      // the confirmation, and — recorded with who and when — its
      // cancellation. A proposed slot's withdrawal leaves no row.
      if (slot.confirmedAt !== null) {
        entries.push({
          source: "slot",
          id: `${slot.id}:confirmed`,
          occurredAt: slot.confirmedAt,
          actor: "their_agent",
          event: "confirmed",
          ...slotFacts,
          response: null,
          cancelledBy: null,
          availabilityNote: null,
        });
        if (slot.cancelledAt !== null && slot.cancelledBy !== null) {
          entries.push({
            source: "slot",
            id: `${slot.id}:cancelled`,
            occurredAt: slot.cancelledAt,
            actor: slot.cancelledBy === "candidate" ? "you" : "their_agent",
            event: "cancelled",
            ...slotFacts,
            response: null,
            cancelledBy: slot.cancelledBy,
            availabilityNote: slot.candidateAvailabilityNote,
          });
        }
      }
    }

    entries.sort(
      (a, b) =>
        a.occurredAt.getTime() - b.occurredAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

    // The pair's sharing clock: the grace end shows only while
    // EVERY engagement of the (person, organization) pair has ended — a
    // partially ended pair carries no grace wording. With the job row gone
    // there is no organization to read the clock against.
    const clock =
      jobRow === undefined
        ? null
        : await resolvePairSharingClock(tx, {
            personId: input.personId,
            personToken,
            organizationId: jobRow.organizationId,
          });

    return engagementTimelineSchema.parse({
      jobId: input.jobId,
      companyName: orgRow?.name ?? "",
      // The shared job-summary fragment uses one field-level-lenient derivation; null means the job
      // row is gone while capture still outlives it.
      job:
        jobRow === undefined
          ? null
          : deriveJobFacts({
              title: jobRow.title,
              posting: jobRow.posting,
              publishedAt: jobRow.publishedAt,
            }),
      // Candidacy-first, thread-second (ADR-0142, the listEngagements rule):
      // a candidacy-less pair reads via "interest" whether or not its
      // auto-opened conversation exists.
      via:
        ranCandidacy !== undefined
          ? threadRow !== undefined
            ? "conversation"
            : "apply"
          : "interest",
      ended,
      shareEndsAt: clock?.allEnded === true ? clock.shareEndsAt : null,
      stage: ended ? null : deriveEngagementStage(facts),
      nextActor: ended ? null : deriveNextActor(facts),
      threadId: threadRow?.id ?? null,
      candidacyId: headerCandidacy?.id ?? null,
      candidacyState: headerCandidacy?.state ?? null,
      appliedAt: ranCandidacy?.appliedAt ?? null,
      confirmedSlot:
        confirmed === undefined
          ? null
          : {
              id: confirmed.id,
              startsAt: confirmed.startsAt,
              endsAt: confirmed.endsAt,
              candidateVerdict: confirmed.candidateVerdict,
              candidateVerdictAt: confirmed.candidateVerdictAt,
              employerVerdict: confirmed.employerVerdict,
              employerVerdictAt: confirmed.employerVerdictAt,
              // The slot's stated contact, else the posting's read now — the
              // ONE resolution (ADR-0217), computed here and nowhere else on
              // this face.
              employerContact: resolveInterviewDayOfContact(confirmed.contact, jobRow?.posting),
            },
      cancelledInterview,
      entries,
    });
  });
}
