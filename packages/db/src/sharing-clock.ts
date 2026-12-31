import { and, eq, isNotNull, sql } from "drizzle-orm";
import { consentRecords, materialConsentRecords, threadParticipants, threads } from "./schema";
import type { Transaction } from "./transaction";

/**
 * The sharing-end clock's EPOCH BOUNDARY read — a read-only helper
 * with no writer, so no `CHOKE_WRITE_PROTECTION` registration (the
 * `candidate-decisions.ts` posture, ADR-0101).
 *
 * A pair's last clock closure is the greatest instant any closure leg wrote:
 * the clock-written `withdrawn` consent row, the clock-written
 * `company_withdrawn` material rows, or the rooms' `closed_at`. Legs are
 * independent because a closure only writes what the pair actually held — a
 * pair with no full grant leaves no consent row, a threadless pair leaves no
 * `closed_at` — so the boundary is whichever record the closure DID leave.
 * `null` = the clock never closed this pair, and pre-clock history stays
 * fully counted (a pair the clock closed NOTHING for has no boundary by
 * construction: with no grant, no share, and no room, there was nothing a
 * new epoch needs to re-arm).
 */
export async function pairSharingClockClosedAt(
  tx: Transaction,
  input: { personId: string; personToken: string; granteeOrganizationId: string },
): Promise<Date | null> {
  const [consentLeg] = await tx
    .select({ closedAt: sql<Date | null>`max(${consentRecords.occurredAt})` })
    .from(consentRecords)
    .where(
      and(
        eq(consentRecords.personToken, input.personToken),
        eq(consentRecords.granteeOrganizationId, input.granteeOrganizationId),
        isNotNull(consentRecords.endTrigger),
      ),
    );
  const [materialLeg] = await tx
    .select({ closedAt: sql<Date | null>`max(${materialConsentRecords.occurredAt})` })
    .from(materialConsentRecords)
    .where(
      and(
        eq(materialConsentRecords.personToken, input.personToken),
        eq(materialConsentRecords.granteeOrganizationId, input.granteeOrganizationId),
        isNotNull(materialConsentRecords.endTrigger),
      ),
    );
  const [threadLeg] = await tx
    .select({ closedAt: sql<Date | null>`max(${threads.closedAt})` })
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
      and(eq(threads.organizationId, input.granteeOrganizationId), isNotNull(threads.closedAt)),
    );
  const instants = [consentLeg?.closedAt, materialLeg?.closedAt, threadLeg?.closedAt]
    .filter((value): value is Date => value != null)
    .map((value) => (value instanceof Date ? value : new Date(value)));
  if (instants.length === 0) return null;
  return new Date(Math.max(...instants.map((value) => value.getTime())));
}
