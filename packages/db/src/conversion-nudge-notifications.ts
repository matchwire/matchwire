import { NOTIFICATION_EVENT_VERSION, type NotificationChannel } from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { seatOf } from "./candidacies";
import { conversionNudgeConditions } from "./decision-queue";
import { publishNotification } from "./notifications";
import { candidacies, requisitions } from "./schema";
import { seatStaffAddressees } from "./seat-staff";
import { type AnyDb, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * The periodic scan publishes `candidacy_advance_pending` for a candidacy
 * in `offered` or `accepted` once it reaches the threshold and no confirmed
 * interview awaits the employer's verdict. The scan uses
 * `conversionNudgeConditions` without a lookback window so a later run
 * can still find a candidacy that qualified during an outage.
 *
 * Both this scan and the interview completion scan call `seatStaffAddressees`
 * with the owner role. That selects the job's owners or the staff to whom
 * the agreement routes. The queue requires an assigned job owner through
 * `ownerRouting`. Staff can receive a notice for agreed terms even though
 * the selection appears in nobody's queue.
 *
 * The delivery ledger deduplicates `advance:<candidacyId>:<state>` per
 * recipient and channel. A rescan skips deliveries already recorded for that
 * state. A later stall in `accepted` has its own key. The completion scan uses
 * `advance:<slotId>` for an interview before an offer.
 */

/** One scan's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface ConversionNudgeScanResult {
  /** Stalled offered/accepted candidacies in the supply set at scan time. */
  scanned: number;
  /** Deliveries newly written by this run (dedupe-suppressed replays excluded). */
  published: number;
}

/**
 * Scan across organizations. For each row, recheck eligibility in its
 * organization and publish to the seat's staff in the same transaction.
 */
export async function publishConversionNudgeNotifications(
  db: AnyDb,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<ConversionNudgeScanResult> {
  const now = new Date();

  const rows = await db
    .select({
      organizationId: candidacies.organizationId,
      candidacyId: candidacies.id,
      state: candidacies.state,
      stateChangedAt: candidacies.stateChangedAt,
      jobId: requisitions.jobId,
      agreementId: requisitions.agreementId,
    })
    .from(candidacies)
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .where(conversionNudgeConditions(sql`${candidacies.organizationId}`, sql`${now}::timestamptz`));

  let published = 0;
  for (const row of rows) {
    published += await withTransaction(db, async (tx) => {
      // Re-assert the shared predicate organization-scoped (the decision may have
      // been recorded between scan and publish).
      const [live] = await tx
        .select({ id: candidacies.id })
        .from(candidacies)
        .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
        .where(
          sql`${candidacies.id} = ${row.candidacyId}
            AND ${candidacies.organizationId} = ${row.organizationId}
            AND ${conversionNudgeConditions(sql`${row.organizationId}`, sql`${now}::timestamptz`)}`,
        )
        .limit(1);
      if (live === undefined) return 0;
      const owners = await seatStaffAddressees(tx, row.organizationId, seatOf(row), "owner");
      let wrote = 0;
      for (const owner of owners) {
        const result = await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "candidacy_advance_pending",
            organizationId: row.organizationId,
            recipientToken: owner.subjectToken,
            addressedTo: "staff",
            subject: { kind: "candidacy", ref: row.candidacyId },
            dedupeKey: `advance:${row.candidacyId}:${row.state}`,
            occurredAt: row.stateChangedAt,
          },
          channels,
        );
        if (result.status === "published") wrote += 1;
      }
      return wrote;
    });
  }
  return { scanned: rows.length, published };
}
