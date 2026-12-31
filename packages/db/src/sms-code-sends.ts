import type { SmsPurpose } from "@matchwire/sms";
import { smsCodeSends } from "./schema";
import type { AnyDb } from "./transaction";

/**
 * The ONE inserter of `sms_code_sends` (ADR-0101 registration) — the
 * per-send receipt of a verification or two-factor code SMS.
 * The sender calls this the moment the tap accepted the message and came
 * back with the provider's message id; the delivery-status receiver later
 * writes the carrier's verdict onto the row through `sms-delivery.ts`'s
 * `recordSmsProviderStatus`, the same write it applies to
 * `sms_deliveries`. This module takes only a TYPE from `@matchwire/sms`
 * (a value import would make it a writer through the SMS client in the
 * non-db-erasure census).
 */

/** The code-carrying purposes this ledger records — a `reminder` send has its `sms_deliveries` row instead. */
export type SmsCodeSendPurpose = Exclude<SmsPurpose, "reminder">;

export interface RecordSmsCodeSendInput {
  personId: string;
  purpose: SmsCodeSendPurpose;
  /** The provider's message id (Twilio `SM…`) — the callback's correlation key. */
  providerMessageId: string;
}

/**
 * Record one accepted code send. Keyed by the provider's message id, which
 * is unique across the provider, so a second call with the same sid (a
 * retried caller) lands on the conflict and changes nothing.
 */
export async function recordSmsCodeSend(db: AnyDb, input: RecordSmsCodeSendInput): Promise<void> {
  await db
    .insert(smsCodeSends)
    .values({
      personId: input.personId,
      purpose: input.purpose,
      providerMessageId: input.providerMessageId,
    })
    .onConflictDoNothing({ target: smsCodeSends.providerMessageId });
}
