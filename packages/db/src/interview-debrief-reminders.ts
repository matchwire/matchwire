import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  PRE_OFFER_CANDIDACY_STATES,
} from "@matchwire/schema";
import { type SQL, sql } from "drizzle-orm";
import { textArray } from "./candidate-decisions";
import { interviewDoneSlotConditions, interviewEffectiveEndsAtSql } from "./interview-done";
import { stampInterviewDebriefReminder } from "./interview-slots";
import { publishNotification } from "./notifications";
import { candidacies, interviewSlots, persons } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * Ask the candidate again one day after the interview's effective end
 * and once more two days later. Candidates receive one fewer
 * reminder than evaluators to avoid pressuring them to decide.
 * The retry limit lets the scan omit a lookback window.
 */
export const INTERVIEW_DEBRIEF_REMINDER_INITIAL_DAYS = 1;
/** Days between re-asks after the first — see {@link INTERVIEW_DEBRIEF_REMINDER_INITIAL_DAYS}. */
export const INTERVIEW_DEBRIEF_REMINDER_REPEAT_DAYS = 2;
/** Upper bound on re-asks per slot — see {@link INTERVIEW_DEBRIEF_REMINDER_INITIAL_DAYS}. */
export const INTERVIEW_DEBRIEF_REMINDER_MAX_COUNT = 2;

const DAY_MS = 24 * 3_600_000;

/** Injectable seams (defaults are the real ones). */
export interface InterviewDebriefReminderScanDeps {
  /** The scan's "now" — injectable so tests can pin the cadence. */
  now?: () => Date;
}

/** One scan's observable outcome — the caller's log line reads it. */
export interface InterviewDebriefReminderScanResult {
  /** Seats due a re-ask at scan time. */
  scanned: number;
  /** Deliveries newly written by this run (dedupe-suppressed replays excluded). */
  published: number;
}

/**
 * The column bindings the cadence predicate reads. One home for the CASE
 * logic; the scan binds the LATERAL's `done.*` aliases, the in-transaction
 * re-check binds the `interview_slots` columns — same predicate, verbatim.
 */
interface DebriefCadenceColumns {
  reminderCount: SQL;
  lastRemindedAt: SQL;
  effectiveEndsAt: SQL;
}

/**
 * The re-ask-due predicate over one seat slot's fold columns: under the
 * retry bound and past its next-re-ask instant (effective end + initial for
 * the first, last re-ask + repeat for the rest).
 */
function debriefReminderCadenceSql(now: Date, cols: DebriefCadenceColumns): SQL {
  return sql`${cols.reminderCount} < ${INTERVIEW_DEBRIEF_REMINDER_MAX_COUNT}
    AND CASE
      WHEN ${cols.reminderCount} = 0
        THEN ${cols.effectiveEndsAt} <= ${now.toISOString()}::timestamptz - make_interval(days => ${INTERVIEW_DEBRIEF_REMINDER_INITIAL_DAYS})
      ELSE ${cols.lastRemindedAt} <= ${now.toISOString()}::timestamptz - make_interval(days => ${INTERVIEW_DEBRIEF_REMINDER_REPEAT_DAYS})
    END`;
}

/**
 * The seat's LATERAL — the `continueArmCore` spelling verbatim:
 * the candidacy's LATEST completed slot (shared INTERVIEW_DONE conditions)
 * with NO candidate verdict yet, `starts_at DESC, id DESC` so a second
 * interview's new slot takes the seat over — and with it a fresh count.
 * The cadence deliberately stays OUTSIDE: filtering inside would let a
 * capped latest slot resurrect an older one as the seat.
 */
function latestUnverdictedDoneSlotLateral(now: Date): SQL {
  return sql`(
    SELECT
      ${interviewSlots.id} AS slot_id,
      ${interviewSlots.debriefReminderCount} AS reminder_count,
      ${interviewSlots.debriefLastRemindedAt} AS last_reminded_at,
      ${interviewEffectiveEndsAtSql()} AS effective_ends_at
    FROM ${interviewSlots}
    WHERE ${interviewDoneSlotConditions(sql`${candidacies.organizationId}`, sql`${candidacies.id}`, sql`${now}`)}
      AND ${interviewSlots.candidateVerdict} IS NULL
    ORDER BY ${interviewSlots.startsAt} DESC, ${interviewSlots.id} DESC
    LIMIT 1
  )`;
}

/**
 * The periodic fire point: a candidate who answers the continue
 * decision with SILENCE would otherwise never be asked again — the decision
 * card carries two verbs and no "later", so silence IS "later", and this
 * stateless scan is its receiver. Per still-open continue seat (the
 * `continueArmCore` seat: a pre-offer candidacy's latest completed,
 * candidate-unverdicted slot — `PRE_OFFER_CANDIDACY_STATES`, so the first
 * interview on an `applied` record is a seat too) past its cadence
 * instant, it re-pins the
 * CANDIDATE — and only the candidate: the hiring side already carries
 * `candidacy_advance_pending` and the evaluation reminders over the same
 * moment — with an `interview_debrief_reminder`.
 *
 * Per due seat, one `withTransaction`: re-assert the slot-local due facts
 * under `FOR UPDATE` (a recorded verdict, cancellation, or concurrent stamp
 * between scan and publish makes the row silently drop out), re-assert the
 * SEAT (the candidacy still pre-offer, this slot still its latest
 * unverdicted completed one), publish with dedupe key
 * `interview_debrief_reminder:<slotId>:<ordinal>` (ordinal =
 * `debrief_reminder_count` + 1 — the slot-relative cadence makes a window
 * label meaningless, while the ordinal folds a rescan and a concurrent
 * worker onto the same key), then stamp the fold columns through the
 * `interview_slots` choke owner in the SAME transaction — the permanent
 * ledger is `notification_deliveries` (ADR-0068) and the two columns are
 * its read-side fold, so they never disagree. A `deduplicated` answer is a
 * concurrent worker's earlier send: skip WITHOUT stamping (their
 * transaction stamps). `occurredAt` is the threshold instant the re-ask
 * answers, not the scan tick. Cross-organization by design (a scan
 * connection, not a viewer's); the write lives behind
 * `stampInterviewDebriefReminder` because ADR-0101 admits no other
 * `interview_slots` writer.
 */
export async function publishInterviewDebriefReminders(
  db: AnyDb,
  deps: InterviewDebriefReminderScanDeps = {},
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewDebriefReminderScanResult> {
  const now = deps.now?.() ?? new Date();

  const result = await db.execute(sql`
    SELECT
      ${candidacies.id} AS "candidacyId",
      ${candidacies.organizationId} AS "organizationId",
      done.slot_id AS "slotId",
      ${persons.subjectToken} AS "subjectToken"
    FROM ${candidacies}
    JOIN ${persons} ON ${persons.id} = ${candidacies.personId}
    JOIN LATERAL ${latestUnverdictedDoneSlotLateral(now)} AS done ON true
    WHERE ${candidacies.state} = ANY(${textArray(PRE_OFFER_CANDIDACY_STATES)})
      AND ${debriefReminderCadenceSql(now, {
        reminderCount: sql`done.reminder_count`,
        lastRemindedAt: sql`done.last_reminded_at`,
        effectiveEndsAt: sql`done.effective_ends_at`,
      })}
  `);
  const rows = result.rows as unknown as {
    candidacyId: string;
    organizationId: string;
    slotId: string;
    subjectToken: string;
  }[];

  let published = 0;
  for (const row of rows) {
    published += await withTransaction(db, async (tx) => {
      // Lock the seat slot and re-assert the slot-local due facts.
      const lockResult = await tx.execute(sql`
        SELECT
          ${interviewSlots.debriefReminderCount} AS "reminderCount",
          ${interviewSlots.debriefLastRemindedAt}::text AS "lastRemindedAtText",
          ${interviewEffectiveEndsAtSql()}::text AS "effectiveEndsAtText"
        FROM ${interviewSlots}
        WHERE ${interviewSlots.id} = ${row.slotId}
          AND ${interviewSlots.organizationId} = ${row.organizationId}
          AND ${interviewSlots.candidateVerdict} IS NULL
          AND ${interviewDoneSlotConditions(row.organizationId, sql`${interviewSlots.candidacyId}`, sql`${now}`)}
          AND ${debriefReminderCadenceSql(now, {
            reminderCount: sql`${interviewSlots.debriefReminderCount}`,
            lastRemindedAt: sql`${interviewSlots.debriefLastRemindedAt}`,
            effectiveEndsAt: interviewEffectiveEndsAtSql(),
          })}
        FOR UPDATE
      `);
      const [live] = lockResult.rows as unknown as {
        reminderCount: number;
        lastRemindedAtText: string | null;
        effectiveEndsAtText: string;
      }[];
      if (live === undefined) return 0;
      // Re-assert the SEAT: still a pre-offer candidacy, and this slot is
      // still its latest unverdicted completed one (a newer completed
      // interview moves the seat — and the count — to its own slot).
      const seatResult = await tx.execute(sql`
        SELECT done.slot_id AS "slotId"
        FROM ${candidacies}
        JOIN LATERAL ${latestUnverdictedDoneSlotLateral(now)} AS done ON true
        WHERE ${candidacies.id} = ${row.candidacyId}
          AND ${candidacies.organizationId} = ${row.organizationId}
          AND ${candidacies.state} = ANY(${textArray(PRE_OFFER_CANDIDACY_STATES)})
      `);
      const seat = seatResult.rows as unknown as { slotId: string }[];
      if (seat[0]?.slotId !== row.slotId) return 0;
      const ordinal = live.reminderCount + 1;
      // The threshold instant this re-ask answers — not the scan tick.
      const occurredAt =
        live.reminderCount === 0 || live.lastRemindedAtText === null
          ? new Date(
              new Date(live.effectiveEndsAtText).getTime() +
                INTERVIEW_DEBRIEF_REMINDER_INITIAL_DAYS * DAY_MS,
            )
          : new Date(
              new Date(live.lastRemindedAtText).getTime() +
                INTERVIEW_DEBRIEF_REMINDER_REPEAT_DAYS * DAY_MS,
            );
      const publishResult = await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: "interview_debrief_reminder",
          organizationId: row.organizationId,
          recipientToken: row.subjectToken,
          addressedTo: "candidate",
          subject: { kind: "candidacy", ref: row.candidacyId },
          dedupeKey: `interview_debrief_reminder:${row.slotId}:${ordinal}`,
          occurredAt,
        },
        channels,
      );
      if (publishResult.status !== "published") return 0;
      await stampInterviewDebriefReminder(tx, {
        organizationId: row.organizationId,
        slotId: row.slotId,
        ordinal,
        remindedAt: now,
      });
      return 1;
    });
  }
  return { scanned: rows.length, published };
}
