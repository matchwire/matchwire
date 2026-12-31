import {
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { asc, sql } from "drizzle-orm";
import { seatOf } from "./candidacies";
import { textArray } from "./candidate-decisions";
import { publishNotification } from "./notifications";
import { candidacies, interviewSlots, persons, requisitions } from "./schema";
import { seatStaffAddressees } from "./seat-staff";
import { type AnyDb, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * Notify candidates about unanswered slots and owners about accepted slots awaiting
 * confirmation. Pick the earliest deadline per candidacy and window. Include the slot in
 * the deduplication key so the next deadline can still trigger a reminder. Skip recent
 * proposals and acceptances because a notice just went out. Leave expired slots to the
 * sweep.
 */

/** One nudge point before the slot's start. */
export interface NudgeWindow {
  /** The dedupe-key segment — irreversible once published. */
  label: string;
  /** How long before `starts_at` this point fires. */
  beforeMs: number;
}

/** The nudge points — tune by editing (labels of shipped windows are persisted in dedupe keys). */
export const NUDGE_WINDOWS: readonly NudgeWindow[] = [
  { label: "24h", beforeMs: 24 * 60 * 60 * 1000 },
];

/** Injectable seams (defaults are the real ones). */
export interface InterviewSlotNudgeScanDeps {
  /** The scan's "now" — injectable so tests can pin window boundaries. */
  now?: () => Date;
}

/** One scan's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface InterviewSlotNudgeScanResult {
  /** Decision units with an in-window eligible slot, across both arms × windows. */
  scanned: number;
  /** Deliveries newly written by this run (dedupe-suppressed replays excluded). */
  published: number;
}

type NudgeKind = "interview_slot_response_nudge" | "interview_slot_confirmation_nudge";

/** One decision unit's earliest in-window slot, resolved by a supply query. */
interface NudgeRow {
  organizationId: string;
  slotId: string;
  startsAt: Date;
  /** The candidacy ref — the decision unit. */
  candidacyId: string;
  /** The seat's axis — one of the two is set (`seatOf`). */
  jobId: string | null;
  agreementId: string | null;
  /** The candidate's opaque token (response nudges) — null on confirmation rows. */
  subjectToken: string | null;
}

/** Non-terminal candidacy gate, matching the queue arms' predicate. */
const activeCandidacy = () =>
  sql`${candidacies.state} <> ALL(${textArray(TERMINAL_CANDIDACY_STATES)})`;

/** No UNDECIDED confirmed slot on the candidacy (`scheduleArmCore`'s exclusion). */
const noUndecidedConfirmed = sql`NOT EXISTS (
  SELECT 1 FROM ${interviewSlots} AS confirmed
  WHERE confirmed.organization_id = ${candidacies.organizationId}
    AND confirmed.candidacy_id = ${candidacies.id}
    AND confirmed.status = 'confirmed'
    AND confirmed.employer_verdict IS NULL
)`;

/** Both publication and delivery check the candidacy of the proposed slot. */
export function interviewSlotNudgeCandidacySql(kind: NudgeKind) {
  return sql`EXISTS (
    SELECT 1 FROM ${candidacies}
    WHERE ${candidacies.id} = ${interviewSlots.candidacyId}
      AND ${candidacies.organizationId} = ${interviewSlots.organizationId}
      AND ${activeCandidacy()}
      ${kind === "interview_slot_confirmation_nudge" ? sql`AND ${noUndecidedConfirmed}` : sql``}
  )`;
}

/** In-window freshness: future, inside the window, and stable since before its point. */
function windowBounds(now: Date, horizon: Date, freshnessColumn: ReturnType<typeof sql>) {
  return sql`${interviewSlots.startsAt} > ${now}
    AND ${interviewSlots.startsAt} <= ${horizon}
    AND ${freshnessColumn} <= ${interviewSlots.startsAt} - (${horizon.getTime() - now.getTime()}::double precision * interval '1 millisecond')`;
}

/**
 * Scan both nudge arms for one window and publish per the module contract.
 * Cross-organization by design (the worker's scan connection); every publish
 * re-checks the slot organization-scoped inside one `withTransaction` per
 * decision unit, so a response, confirmation, cancel, or terminal transition
 * between scan and publish suppresses the fire.
 */
export async function publishInterviewSlotNudges(
  db: AnyDb,
  deps: InterviewSlotNudgeScanDeps = {},
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<InterviewSlotNudgeScanResult> {
  const now = deps.now?.() ?? new Date();
  let scanned = 0;
  let published = 0;
  for (const window of NUDGE_WINDOWS) {
    const horizon = new Date(now.getTime() + window.beforeMs);

    // Response arm: `slotArmCore`'s supply (unresponded proposed future
    // slot, non-terminal candidacy), earliest per candidacy.
    const responseCandidacy: NudgeRow[] = await db
      .selectDistinctOn([interviewSlots.candidacyId], {
        organizationId: interviewSlots.organizationId,
        slotId: interviewSlots.id,
        startsAt: interviewSlots.startsAt,
        candidacyId: candidacies.id,
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
        subjectToken: persons.subjectToken,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, sql`${candidacies.id} = ${interviewSlots.candidacyId}`)
      .innerJoin(requisitions, sql`${requisitions.id} = ${candidacies.requisitionId}`)
      .innerJoin(persons, sql`${persons.id} = ${candidacies.personId}`)
      .where(
        sql`${interviewSlots.status} = 'proposed'
          AND ${interviewSlots.candidateResponse} IS NULL
          AND ${activeCandidacy()}
          AND ${windowBounds(now, horizon, sql`${interviewSlots.createdAt}`)}`,
      )
      .orderBy(interviewSlots.candidacyId, asc(interviewSlots.startsAt), asc(interviewSlots.id));

    // Confirmation arm: `scheduleArmCore`'s supply (accepted proposed future
    // slot, non-terminal candidacy, no undecided confirmed), earliest per
    // candidacy. Freshness keys off `responded_at` — an acceptance inside the
    // window just notified the owners.
    const confirmationCandidacy: NudgeRow[] = await db
      .selectDistinctOn([interviewSlots.candidacyId], {
        organizationId: interviewSlots.organizationId,
        slotId: interviewSlots.id,
        startsAt: interviewSlots.startsAt,
        candidacyId: candidacies.id,
        jobId: requisitions.jobId,
        agreementId: requisitions.agreementId,
        subjectToken: sql<string | null>`NULL::uuid`,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, sql`${candidacies.id} = ${interviewSlots.candidacyId}`)
      .innerJoin(requisitions, sql`${requisitions.id} = ${candidacies.requisitionId}`)
      .where(
        sql`${interviewSlots.status} = 'proposed'
          AND ${interviewSlots.candidateResponse} = 'accepted'
          AND ${activeCandidacy()}
          AND ${noUndecidedConfirmed}
          AND ${windowBounds(now, horizon, sql`${interviewSlots.respondedAt}`)}`,
      )
      .orderBy(interviewSlots.candidacyId, asc(interviewSlots.startsAt), asc(interviewSlots.id));

    const legs: readonly (readonly [NudgeKind, readonly NudgeRow[]])[] = [
      ["interview_slot_response_nudge", responseCandidacy],
      ["interview_slot_confirmation_nudge", confirmationCandidacy],
    ];
    for (const [kind, rows] of legs) {
      scanned += rows.length;
      for (const row of rows) {
        published += await publishNudge(db, kind, row, window, now, channels);
      }
    }
  }
  return { scanned, published };
}

/** Re-check one slot organization-scoped, then publish its nudge to the arm's recipients. */
async function publishNudge(
  db: AnyDb,
  kind: NudgeKind,
  row: NudgeRow,
  window: NudgeWindow,
  now: Date,
  channels: readonly NotificationChannel[],
): Promise<number> {
  return await withTransaction(db, async (tx) => {
    // Re-assert organization-scoped what the scan saw: still proposed, still
    // in the arm's response state, still future, candidacy gate intact (a
    // response, confirmation, cancel, or terminal transition may have landed
    // in between).
    const isCandidateArm = kind === "interview_slot_response_nudge";
    const responseState = isCandidateArm
      ? sql`${interviewSlots.candidateResponse} IS NULL`
      : sql`${interviewSlots.candidateResponse} = 'accepted'`;
    const [live] = await tx
      .select({ id: interviewSlots.id })
      .from(interviewSlots)
      .where(
        sql`${interviewSlots.id} = ${row.slotId}
          AND ${interviewSlots.organizationId} = ${row.organizationId}
          AND ${interviewSlots.status} = 'proposed'
          AND ${responseState}
          AND ${interviewSlots.startsAt} > ${now}
          AND ${interviewSlotNudgeCandidacySql(kind)}`,
      )
      .limit(1);
    if (live === undefined) return 0;
    const recipients = isCandidateArm
      ? row.subjectToken === null
        ? []
        : [row.subjectToken]
      : (await seatStaffAddressees(tx, row.organizationId, seatOf(row), "owner")).map(
          (staff) => staff.subjectToken,
        );
    const subject = { kind: "candidacy" as const, ref: row.candidacyId };
    let wrote = 0;
    for (const recipientToken of [...new Set(recipients)]) {
      const result = await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind,
          organizationId: row.organizationId,
          recipientToken,
          addressedTo: isCandidateArm ? "candidate" : "staff",
          subject,
          dedupeKey: `${kind}:${row.slotId}:${window.label}`,
          // The window's point, not the scan instant — stable across re-scans.
          occurredAt: new Date(row.startsAt.getTime() - window.beforeMs),
        },
        channels,
      );
      if (result.status === "published") wrote += 1;
    }
    return wrote;
  });
}
