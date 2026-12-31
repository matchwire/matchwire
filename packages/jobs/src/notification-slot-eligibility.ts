import { interviewSlotNudgeCandidacySql, interviewSlots, type Transaction } from "@matchwire/db";
import { and, eq, sql } from "drizzle-orm";

/**
 * The send-time re-read of the interview slot a queued notification is
 * about — the one home of the question "is this still worth sending?" for
 * every channel that reaches a person directly (mail, SMS, push).
 *
 * A reminder or a nudge is queued when its window opens; by the time the
 * worker makes the attempt (a busy queue, a retry) the interview may have
 * been cancelled, answered, confirmed or begun. Those channels land in
 * front of the person with no chance to read current state first, so each
 * asks here immediately before it sends and drops the send when the slot
 * has left the state the notification is about. The notification row
 * itself stays in the person's in-app list, and the channels that copy that
 * row (the list, webhooks) do not ask.
 */

/** The kinds whose outbound send depends on the slot's current state. */
export const SLOT_TIMED_KINDS = [
  "interview_reminder",
  "interview_slot_response_nudge",
  "interview_slot_confirmation_nudge",
] as const;
export type SlotTimedKind = (typeof SLOT_TIMED_KINDS)[number];

export function isSlotTimedKind(kind: string): kind is SlotTimedKind {
  return (SLOT_TIMED_KINDS as readonly string[]).includes(kind);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The slot id a slot-timed delivery references, carried by its dedupe key
 * (`<kind>:<slotId>:<windowLabel>` — the reminder and both nudges share the
 * shape). The delivery row itself stays payload-free.
 */
function slotIdOf(dedupeKey: string | null): string | null {
  const slotId = dedupeKey?.split(":")[1];
  return slotId !== undefined && UUID_PATTERN.test(slotId) ? slotId : null;
}

/**
 * The state a slot must still be in for its notification to be worth
 * sending: a reminder is about a confirmed interview that has not begun; a
 * response nudge about a proposal nobody answered; a confirmation nudge
 * about an accepted proposal the employer can still confirm.
 */
function slotEligibilityFor(kind: SlotTimedKind) {
  switch (kind) {
    case "interview_reminder":
      return and(eq(interviewSlots.status, "confirmed"), sql`${interviewSlots.startsAt} > now()`);
    case "interview_slot_response_nudge":
      return and(
        eq(interviewSlots.status, "proposed"),
        sql`${interviewSlots.candidateResponse} IS NULL`,
        interviewSlotNudgeCandidacySql(kind),
        sql`${interviewSlots.startsAt} > now()`,
      );
    case "interview_slot_confirmation_nudge":
      return and(
        eq(interviewSlots.status, "proposed"),
        sql`${interviewSlots.candidateResponse} = 'accepted'`,
        interviewSlotNudgeCandidacySql(kind),
        sql`${interviewSlots.startsAt} > now()`,
      );
  }
}

/**
 * The start of the slot a slot-timed notification is about, when the slot
 * is still in the state that notification needs — otherwise `null`, and the
 * caller records {@link slotSkipReason} as a permanent skip and sends
 * nothing. A dedupe key that carries no slot id is `null` too (fail
 * closed).
 *
 * The slot id alone anchors the read: the job payload's organization is the
 * interim oldest-organization seam and would miss every other organization.
 */
export async function readEligibleSlotStart(
  tx: Transaction,
  kind: SlotTimedKind,
  dedupeKey: string | null,
): Promise<Date | null> {
  const slotId = slotIdOf(dedupeKey);
  if (slotId === null) return null;
  const [slot] = await tx
    .select({ startsAt: interviewSlots.startsAt })
    .from(interviewSlots)
    .where(and(eq(interviewSlots.id, slotId), slotEligibilityFor(kind)))
    .limit(1);
  return slot?.startsAt ?? null;
}

/** The `last_error` every channel records when {@link readEligibleSlotStart} answers `null`. */
export function slotSkipReason(kind: SlotTimedKind): string {
  return `slot for ${kind} is unresolvable or no longer in its eligible state`;
}
