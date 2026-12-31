import { assertFetchableUrl } from "@matchwire/vc";
import { and, asc, eq, isNull } from "drizzle-orm";
import { pushSubscriptions } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The Web Push subscription seam contains the only writers of
 * `push_subscriptions` (registered in `CHOKE_WRITE_PROTECTION` together
 * with the delivery-outcome module that flips `disabled_at`). A
 * subscription is a mutable, erasable device registration (the
 * `subscriptions` posture, ADR-0068) — registered ONLY by the person's own
 * explicit panel action, never automatically, removable the
 * same way, and auto-disabled when the push service answers a definitive
 * 410/404.
 */

export interface RegisterPushSubscriptionInput {
  personId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userAgent?: string;
}

/**
 * Register (or re-register) one browser: upsert on the UNIQUE `endpoint` —
 * the same browser re-subscribing updates keys/owner in place, clears
 * `disabled_at` (re-registration IS the recovery from expiry), and never
 * grows a second row. The endpoint is CANDIDATE-supplied outbound-URL
 * material, so it passes the same SSRF guard as every other user-supplied
 * URL write (ADR-0106: `assertFetchableUrl` — https-only, no private/
 * loopback address literals) BEFORE any transaction opens; the worker
 * re-guards at send time (`deliver-push.ts`).
 */
export async function registerPushSubscription(
  db: AnyDb,
  input: RegisterPushSubscriptionInput,
): Promise<{ id: string }> {
  // May throw UrlGuardError — deliberately BEFORE any transaction opens.
  assertFetchableUrl(input.endpoint);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .insert(pushSubscriptions)
      .values({
        personId: input.personId,
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        userAgent: input.userAgent ?? null,
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          // The full owner axis moves with the re-registration (a browser
          // re-registered from another account is taken over, never
          // left dangling on the old owner).
          personId: input.personId,
          p256dh: input.p256dh,
          auth: input.auth,
          userAgent: input.userAgent ?? null,
          disabledAt: null,
          updatedAt: new Date(),
        },
      })
      .returning({ id: pushSubscriptions.id });
    if (row === undefined) {
      // Structurally unreachable (upsert always returns) — fail loud.
      throw new Error("push subscription upsert returned no row");
    }
    return row;
  });
}

/**
 * Remove one browser's subscription by endpoint, scoped to the person —
 * idempotent (a foreign/unknown endpoint is a silent no-op, no existence
 * oracle).
 */
export async function removePushSubscription(
  db: AnyDb,
  input: { personId: string; endpoint: string },
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await tx
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.personId, input.personId),
          eq(pushSubscriptions.endpoint, input.endpoint),
        ),
      );
  });
}

/** One subscription as the settings panel lists it (no key material). */
export interface PushSubscriptionListEntry {
  id: string;
  endpoint: string;
  userAgent: string | null;
  createdAt: Date;
  lastUsedAt: Date | null;
  disabledAt: Date | null;
}

/** The person's registered browsers, oldest first (panel projection — keys never leave). */
export async function listPushSubscriptionsForPerson(
  db: AnyDb,
  personId: string,
): Promise<PushSubscriptionListEntry[]> {
  return await withTransaction(db, async (tx) => {
    return await tx
      .select({
        id: pushSubscriptions.id,
        endpoint: pushSubscriptions.endpoint,
        userAgent: pushSubscriptions.userAgent,
        createdAt: pushSubscriptions.createdAt,
        lastUsedAt: pushSubscriptions.lastUsedAt,
        disabledAt: pushSubscriptions.disabledAt,
      })
      .from(pushSubscriptions)
      .where(eq(pushSubscriptions.personId, personId))
      .orderBy(asc(pushSubscriptions.createdAt), asc(pushSubscriptions.id));
  });
}

/**
 * True iff the person has ≥1 active (not disabled) subscription —
 * `participates` input. Person-scoped with no organization axis: a browser
 * registration belongs to the person across every employer that ever notified
 * them, and the candidate-face callers have no organization to narrow by.
 */
export async function hasActivePushSubscription(
  tx: Transaction,
  personId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(and(eq(pushSubscriptions.personId, personId), isNull(pushSubscriptions.disabledAt)))
    .limit(1);
  return row !== undefined;
}
