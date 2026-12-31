import { createHash } from "node:crypto";
import type { EmailSuppressionReason } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { emailSuppressions } from "./schema";
import type { AnyDb, Transaction } from "./transaction";

/**
 * Email-suppression ledger choke points (ADR-0124): the ONLY writer and the
 * canonical reader of `email_suppressions`. The ledger stores the SHA-256
 * hex of the NORMALIZED address only — never the raw email — so it survives
 * person erasure (`pseudonymous_survivor`) and keeps protecting sender
 * reputation. Normalization is deliberately minimal (trim + lowercase, no
 * plus-alias folding): the hash must match what the provider reported and
 * what the send paths resolve, nothing cleverer.
 */

/** Trim + lowercase — the ONE normalization both writer and readers share. */
export function normalizeEmailForSuppression(email: string): string {
  return email.trim().toLowerCase();
}

/** SHA-256 hex of the normalized address — the ledger's only identity. */
export function hashEmailForSuppression(email: string): string {
  return createHash("sha256").update(normalizeEmailForSuppression(email)).digest("hex");
}

export interface RecordEmailSuppressionInput {
  /** The raw recipient address as reported by the provider event. */
  email: string;
  reason: EmailSuppressionReason;
  /** Which provider reported it (`'resend'` today). */
  source: string;
  eventAt: Date;
}

/**
 * Record one definitive provider verdict (hard bounce / complaint).
 * Upsert on the UNIQUE (email_hash, reason) anchor: Svix-style
 * at-least-once redelivery and repeat bounces collapse onto the existing
 * row, refreshing `last_event_at` — the ledger never grows per event.
 */
export async function recordEmailSuppression(
  db: AnyDb | Transaction,
  input: RecordEmailSuppressionInput,
): Promise<void> {
  await db
    .insert(emailSuppressions)
    .values({
      emailHash: hashEmailForSuppression(input.email),
      reason: input.reason,
      source: input.source,
      lastEventAt: input.eventAt,
    })
    .onConflictDoUpdate({
      target: [emailSuppressions.emailHash, emailSuppressions.reason],
      set: { source: input.source, lastEventAt: input.eventAt },
    });
}

/**
 * Whether ANY suppression row (either reason) exists for the address —
 * the send paths' pre-flight check. Case/whitespace variants of the same
 * address answer identically (the same normalization as the writer).
 */
export async function isEmailSuppressed(db: AnyDb | Transaction, email: string): Promise<boolean> {
  const [row] = await db
    .select({ id: emailSuppressions.id })
    .from(emailSuppressions)
    .where(eq(emailSuppressions.emailHash, hashEmailForSuppression(email)))
    .limit(1);
  return row !== undefined;
}
