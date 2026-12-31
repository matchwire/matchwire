import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationAddressee,
  type NotificationChannel,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { seatOf } from "./candidacies";
import { textArray } from "./candidate-decisions";
import { publishNotification } from "./notifications";
import { candidacies, interviewSlots, persons, requisitions } from "./schema";
import { seatStaffAddressees } from "./seat-staff";
import { type AnyDb, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * Pre-interview reminders for confirmed slots, published by the periodic
 * scan: each attending side (the candidate + the job's owners∪interviewers)
 * is reminded once per slot×window — the delivery ledger's composite dedupe
 * key adds the recipient dimension, so re-scans and worker restarts replay
 * harmlessly. The scan is stateless and its set is naturally bounded (future
 * confirmed slots within the largest window); a slot whose start has passed
 * belongs to the completion scan, never to a late reminder.
 */

/** One reminder point before the slot's start. */
export interface ReminderWindow {
  /** The dedupe-key segment — irreversible once published. */
  label: string;
  /** How long before `starts_at` this point fires. */
  beforeMs: number;
}

/** The reminder points — tune by editing (labels of shipped windows are persisted in dedupe keys). */
export const REMINDER_WINDOWS: readonly ReminderWindow[] = [
  { label: "24h", beforeMs: 24 * 60 * 60 * 1000 },
  { label: "1h", beforeMs: 60 * 60 * 1000 },
];

/** Injectable seams (defaults are the real ones). */
export interface InterviewReminderScanDeps {
  /** The scan's "now" — injectable so tests can pin window boundaries. */
  now?: () => Date;
}

/** One scan's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface InterviewReminderScanResult {
  /** Future confirmed slots inside the largest window. */
  scanned: number;
  /** Deliveries newly written by this run (dedupe-suppressed replays excluded). */
  published: number;
}

/**
 * Scan future confirmed slots and publish `interview_reminder` for every
 * window whose point has been reached — unless the confirmation itself
 * happened inside that window (the confirmation notice just went out; a
 * NULL `confirmed_at` predates the column and counts as before-window).
 * The slot's candidacy must still be active (the first
 * interview lives on an `applied` record, so no single stage is required).
 * Cross-organization by design (the worker's scan
 * connection); every publish re-checks the slot organization-scoped inside one
 * `withTransaction` per slot, so a cancel or terminal transition between
 * scan and publish suppresses the fire.
 */
export async function publishInterviewReminders(
  db: AnyDb,
  deps: InterviewReminderScanDeps = {},
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewReminderScanResult> {
  const now = deps.now?.() ?? new Date();
  const horizonMs = Math.max(...REMINDER_WINDOWS.map((window) => window.beforeMs));
  const horizon = new Date(now.getTime() + horizonMs);

  const rows = await db
    .select({
      organizationId: interviewSlots.organizationId,
      slotId: interviewSlots.id,
      candidacyId: candidacies.id,
      startsAt: interviewSlots.startsAt,
      confirmedAt: interviewSlots.confirmedAt,
      jobId: requisitions.jobId,
      agreementId: requisitions.agreementId,
      subjectToken: persons.subjectToken,
    })
    .from(interviewSlots)
    .innerJoin(candidacies, sql`${candidacies.id} = ${interviewSlots.candidacyId}`)
    .innerJoin(requisitions, sql`${requisitions.id} = ${candidacies.requisitionId}`)
    .innerJoin(persons, sql`${persons.id} = ${candidacies.personId}`)
    .where(
      sql`${interviewSlots.status} = 'confirmed'
        AND ${interviewSlots.startsAt} > ${now}
        AND ${interviewSlots.startsAt} <= ${horizon}
        AND ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})`,
    );

  let published = 0;
  for (const row of rows) {
    const dueWindows = REMINDER_WINDOWS.filter((window) => {
      const fireAt = row.startsAt.getTime() - window.beforeMs;
      if (now.getTime() < fireAt) return false;
      return row.confirmedAt === null || row.confirmedAt.getTime() <= fireAt;
    });
    if (dueWindows.length === 0) continue;
    published += await withTransaction(db, async (tx) => {
      // Re-assert organization-scoped what the scan saw (cancel / terminal
      // transition may have landed in between).
      const [live] = await tx
        .select({ id: interviewSlots.id })
        .from(interviewSlots)
        .where(
          sql`${interviewSlots.id} = ${row.slotId}
            AND ${interviewSlots.organizationId} = ${row.organizationId}
            AND ${interviewSlots.status} = 'confirmed'
            AND ${interviewSlots.startsAt} > ${now}
            AND EXISTS (
              SELECT 1 FROM ${candidacies}
              WHERE ${candidacies.id} = ${interviewSlots.candidacyId}
                AND ${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})
            )`,
        )
        .limit(1);
      if (live === undefined) return 0;
      const seat = seatOf(row);
      const owners = await seatStaffAddressees(tx, row.organizationId, seat, "owner");
      const interviewers = await seatStaffAddressees(tx, row.organizationId, seat, "interviewer");
      // The attending set: the candidate + owners∪interviewers, one delivery
      // per person even when seated in several roles. Each token keeps the
      // side it is addressed as: the candidate first, then the staff who are
      // not already in the list, so a person who is both the candidate and
      // on the staff is addressed once, as the candidate.
      const recipients = new Map<string, NotificationAddressee>([[row.subjectToken, "candidate"]]);
      for (const staff of [...owners, ...interviewers]) {
        if (!recipients.has(staff.subjectToken)) recipients.set(staff.subjectToken, "staff");
      }
      const subject = { kind: "candidacy" as const, ref: row.candidacyId };
      let wrote = 0;
      for (const window of dueWindows) {
        for (const [recipientToken, addressedTo] of recipients) {
          const result = await publishNotification(
            tx,
            {
              schemaVersion: NOTIFICATION_EVENT_VERSION,
              kind: "interview_reminder",
              organizationId: row.organizationId,
              recipientToken,
              addressedTo,
              subject,
              dedupeKey: `interview_reminder:${row.slotId}:${window.label}`,
              // The window's point, not the scan instant — stable across re-scans.
              occurredAt: new Date(row.startsAt.getTime() - window.beforeMs),
            },
            channels,
          );
          if (result.status === "published") wrote += 1;
        }
      }
      return wrote;
    });
  }
  return { scanned: rows.length, published };
}
