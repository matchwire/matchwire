import type { InterviewSlotStatus } from "@matchwire/schema";
import { type SQL, sql } from "drizzle-orm";
import { interviewSlots } from "./schema";

const MINUTE_MS = 60_000;

/**
 * Derive completion from a confirmed slot's end time, using 60 minutes after the start
 * when no end was recorded. Use the same calculation for decisions and notifications. The
 * start is a separate boundary for cancellation.
 */

/**
 * The fallback duration when a confirmed slot carries no `ends_at` (the
 * column is nullable by design — no backfill). The ONE home of the number:
 * both the row form and the SQL fragment derive from it.
 */
export const DEFAULT_INTERVIEW_DURATION_MINUTES = 60;

/** The row facts {@link isInterviewDone} needs — any slot row satisfies it. */
export interface InterviewDoneFacts {
  status: InterviewSlotStatus;
  startsAt: Date;
  endsAt: Date | null;
}

/**
 * The slot's effective end, row form: `ends_at` always wins when present
 * (earlier OR later than the default), otherwise `starts_at` + the default
 * duration.
 */
export function interviewEffectiveEndsAt(
  slot: Pick<InterviewDoneFacts, "startsAt" | "endsAt">,
): Date {
  return (
    slot.endsAt ??
    new Date(slot.startsAt.getTime() + DEFAULT_INTERVIEW_DURATION_MINUTES * MINUTE_MS)
  );
}

/**
 * Pure row-level form of the predicate, for writers that already hold the
 * slot row (the verdict verbs' refusal check): this slot IS a completed
 * interview iff it is `confirmed` and its effective end has passed.
 */
export function isInterviewDone(slot: InterviewDoneFacts, now: Date = new Date()): boolean {
  return slot.status === "confirmed" && interviewEffectiveEndsAt(slot).getTime() <= now.getTime();
}

/**
 * Pure row-level form of INTERVIEW_STARTED: this slot is a
 * confirmed interview whose start has passed — the instant itself counts
 * as started (`<=`, the same boundary the proposed-slot sweep and the
 * pipeline's "past slot" chip read). A proposed or cancelled slot is never
 * "started", whatever its clock. The cancel choke, the MCP tool and the
 * employer loaders compose this one predicate; no screen compares
 * `startsAt` with its own clock.
 */
export function isInterviewStarted(
  slot: Pick<InterviewDoneFacts, "status" | "startsAt">,
  now: Date = new Date(),
): boolean {
  return slot.status === "confirmed" && slot.startsAt.getTime() <= now.getTime();
}

/**
 * The slot's effective end as a SQL fragment — {@link interviewEffectiveEndsAt}'s
 * SQL twin, correlated to the `interview_slots` row in scope. The shared
 * building block for every SQL spelling of "done" (effective end passed) and
 * the ledger's "future" (effective end still ahead) alike.
 */
export function interviewEffectiveEndsAtSql(): SQL {
  return sql`COALESCE(${interviewSlots.endsAt}, ${interviewSlots.startsAt} + make_interval(mins => ${DEFAULT_INTERVIEW_DURATION_MINUTES}))`;
}

/**
 * The predicate's slot-LOCAL half (status + time) as a SQL fragment — no
 * organization/candidacy scoping, for callers that scope by their own joins
 * (the periodic completion scan). `nowExpr` defaults to the database's
 * `now()`; a periodic scan passes its bound `now` for a stable boundary.
 */
export function interviewDoneSlotPredicate(nowExpr: SQL = sql`now()`): SQL {
  return sql`${interviewSlots.status} = 'confirmed'
      AND ${interviewEffectiveEndsAtSql()} <= ${nowExpr}`;
}

/**
 * The predicate's slot-row conditions as a SQL fragment, correlated to a
 * candidacy expression — the building block for EXISTS probes and LATERAL
 * joins alike. `candidacyIdExpr` is the caller's column expression (e.g.
 * `${candidacies.id}`).
 *
 * `organizationId` takes a bound literal (a staff read narrowing to its own
 * organization) OR a column expression such as `sql`${candidacies.organizationId}``
 * (a candidate read, where the candidacy row itself carries the counterpart
 * — the `conversionNudgeConditions` shape). It stays a required argument
 * rather than being dropped as redundant so a staff caller can never widen
 * by omission.
 */
export function interviewDoneSlotConditions(
  organizationId: string | SQL,
  candidacyIdExpr: SQL,
  nowExpr: SQL = sql`now()`,
): SQL {
  return sql`${interviewSlots.organizationId} = ${organizationId}
      AND ${interviewSlots.candidacyId} = ${candidacyIdExpr}
      AND ${interviewDoneSlotPredicate(nowExpr)}`;
}

/** `INTERVIEW_DONE(candidacy)` as an EXISTS probe (the engagement ledger's leg). */
export function interviewDoneExists(organizationId: string | SQL, candidacyIdExpr: SQL): SQL {
  return sql`EXISTS (
    SELECT 1 FROM ${interviewSlots}
    WHERE ${interviewDoneSlotConditions(organizationId, candidacyIdExpr)}
  )`;
}
