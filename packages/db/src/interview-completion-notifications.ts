import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationAddressee,
  type NotificationChannel,
  PRE_OFFER_CANDIDACY_STATES,
} from "@matchwire/schema";
import { eq, sql } from "drizzle-orm";
import { seatOf } from "./seat";
import { textArray } from "./candidate-decisions";
import { interviewEvaluationAddresseesByJob } from "./decision-queue";
import { fileInterviewEvaluationRequest } from "./evaluation-requests";
import { interviewDoneSlotConditions, interviewDoneSlotPredicate } from "./interview-done";
import { publishNotification } from "./notifications";
import { candidacies, interviewSlots, persons, requisitions } from "./schema";
import { seatStaffAddressees } from "./seat-staff";
import { type AnyDb, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * Scan confirmed interviews whose effective end has passed. A slot qualifies
 * while its candidacy is in `PRE_OFFER_CANDIDACY_STATES` and either side
 * still owes a verdict. The scan has no lookback window. It checks completion
 * and the pre-offer state again in the transaction for each slot.
 *
 * - The candidate and the seat's owners receive `interview_completed`
 *   with the key `interview_completed:<slotId>`.
 * - Only the seat's owners receive `candidacy_advance_pending`, and only
 *   while the slot lacks an employer verdict. The ledger deduplicates
 *   `advance:<slotId>` per recipient and channel.
 *   `publishConversionNudgeNotifications`
 *   publishes the same kind for stalled offers and acceptances with a
 *   separate key, `advance:<candidacyId>:<state>`.
 * - `fileInterviewEvaluationRequest` files one request per interview and
 *   evaluator. On a job, `interviewEvaluationAddresseesByJob` includes both
 *   owners and interviewers. On agreed terms, `seatStaffAddressees` selects
 *   interviewers for the job at the time of agreement, or none without a job.
 *
 * Both scans call `seatStaffAddressees` with the owner role for advance
 * notices. It selects the job's owners or the staff to whom the agreement
 * routes. The queue uses `ownerRouting` and requires an assigned job owner.
 * A selection on agreed terms can therefore notify staff without a queue row.
 *
 * On entry to `offered` or `accepted`, `transitionCandidacyCore` in
 * `candidacies.ts` records `passed` for every completed, confirmed slot
 * that still lacks an employer verdict. Existing verdicts stand.
 */

/** Injectable seams (defaults are the real ones). */
export interface InterviewCompletionScanDeps {
  /** The scan's "now" — injectable so tests can pin completion boundaries. */
  now?: () => Date;
}

/** One scan's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface InterviewCompletionScanResult {
  /** Completed, still-open interview pairs on pre-offer candidacies. */
  scanned: number;
  /** Deliveries newly written by this run (dedupe-suppressed replays excluded). */
  published: number;
  /** Interview evaluation requests newly filed by this run (rescans file nothing). */
  filed: number;
}

/**
 * Scan for completed interviews on pre-offer candidacies and publish the
 * completion + advance-pending events per the module contract above.
 * Cross-organization by design (the worker's scan connection); every publish
 * runs inside one `withTransaction` per pair.
 */
export async function publishInterviewCompletionNotifications(
  db: AnyDb,
  deps: InterviewCompletionScanDeps = {},
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewCompletionScanResult> {
  const now = deps.now?.() ?? new Date();

  // The open-pair predicate bounds the row set (completed ∧ pre-offer ∧
  // a verdict side still missing); the shared INTERVIEW_DONE slot conditions
  // are re-asserted organization-scoped at publish time.
  const rows = await db
    .select({
      organizationId: interviewSlots.organizationId,
      slotId: interviewSlots.id,
      // Non-null by construction: the candidacies INNER JOIN keys on it.
      candidacyId: sql<string>`${interviewSlots.candidacyId}`,
      candidatePersonId: candidacies.personId,
      startsAt: interviewSlots.startsAt,
      employerVerdictAt: interviewSlots.employerVerdictAt,
      employerVerdict: interviewSlots.employerVerdict,
      jobId: requisitions.jobId,
      agreementId: requisitions.agreementId,
      subjectToken: persons.subjectToken,
    })
    .from(interviewSlots)
    .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .innerJoin(persons, eq(persons.id, candidacies.personId))
    .where(
      sql`${interviewDoneSlotPredicate(sql`${now}`)}
        AND ${candidacies.state} = ANY(${textArray(PRE_OFFER_CANDIDACY_STATES)})
        AND (${interviewSlots.candidateVerdict} IS NULL OR ${interviewSlots.employerVerdict} IS NULL)`,
    );

  let published = 0;
  let filed = 0;
  for (const row of rows) {
    const wrote = await withTransaction(db, async (tx) => {
      // Re-assert the shared predicate organization-scoped (the slot may have been
      // cancelled or the candidacy moved between the scan and this publish).
      const [live] = await tx
        .select({ id: interviewSlots.id, employerVerdict: interviewSlots.employerVerdict })
        .from(interviewSlots)
        .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
        .where(
          sql`${interviewDoneSlotConditions(row.organizationId, sql`${candidacies.id}`)}
            AND ${interviewSlots.id} = ${row.slotId}
            AND ${candidacies.state} = ANY(${textArray(PRE_OFFER_CANDIDACY_STATES)})`,
        )
        .limit(1);
      if (live === undefined) return { published: 0, filed: 0 };
      const context = { organizationId: row.organizationId };
      const owners = await seatStaffAddressees(tx, row.organizationId, seatOf(row), "owner");
      let publishedHere = 0;
      let filedHere = 0;
      const completedEvent = (recipientToken: string, addressedTo: NotificationAddressee) => ({
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        kind: "interview_completed" as const,
        organizationId: row.organizationId,
        recipientToken,
        addressedTo,
        subject: { kind: "candidacy" as const, ref: row.candidacyId },
        dedupeKey: `interview_completed:${row.slotId}`,
        occurredAt: row.startsAt,
      });
      const candidateResult = await publishNotification(
        tx,
        completedEvent(row.subjectToken, "candidate"),
        channels,
      );
      if (candidateResult.status === "published") publishedHere += 1;
      for (const owner of owners) {
        const ownerResult = await publishNotification(
          tx,
          completedEvent(owner.subjectToken, "staff"),
          channels,
        );
        if (ownerResult.status === "published") publishedHere += 1;
        if (live.employerVerdict === null) {
          const advanceResult = await publishNotification(
            tx,
            {
              schemaVersion: NOTIFICATION_EVENT_VERSION,
              kind: "candidacy_advance_pending",
              organizationId: row.organizationId,
              recipientToken: owner.subjectToken,
              addressedTo: "staff",
              subject: { kind: "candidacy", ref: row.candidacyId },
              dedupeKey: `advance:${row.slotId}`,
              occurredAt: row.startsAt,
            },
            channels,
          );
          if (advanceResult.status === "published") publishedHere += 1;
        }
      }
      // The attendees' evaluation requests (owners and interviewers) — one per person, idempotent
      // per (interview, evaluator). On a job seat the attendee set is the
      // job's owner∪interviewer; on the agreed terms (ADR-0229) it is the
      // seat's interviewer set — the interviewers of the job the chat last
      // had as a topic, empty for a pair that never had one, so nothing is
      // filed to nobody.
      const seat = seatOf(row);
      const attendees =
        seat.kind === "job"
          ? ((await interviewEvaluationAddresseesByJob(tx, row.organizationId, [seat.jobId])).get(
              seat.jobId,
            ) ?? [])
          : await seatStaffAddressees(tx, row.organizationId, seat, "interviewer");
      for (const attendee of attendees) {
        const result = await fileInterviewEvaluationRequest(
          tx,
          context,
          {
            seat,
            interviewSlotId: row.slotId,
            evaluatorPersonId: attendee.personId,
            personId: row.candidatePersonId,
          },
          channels,
        );
        if (result.filed) filedHere += 1;
      }
      return { published: publishedHere, filed: filedHere };
    });
    published += wrote.published;
    filed += wrote.filed;
  }
  return { scanned: rows.length, published, filed };
}
