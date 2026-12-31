import { type Database, type RecordSmsCodeSendInput, recordSmsCodeSend } from "@matchwire/db";

/**
 * The receipt of an accepted verification / two-factor code send: one row in `sms_code_sends`
 * keyed by the provider's message
 * id, so the delivery-status callback has a row to write the carrier's
 * verdict onto. Shared by the phone-verification lane (`phone.server.ts`)
 * and the second-factor sender (`auth/candidate-two-factor-sms.server.ts`).
 *
 * The message is already on its way when this runs, so a failed INSERT
 * must not throw back into the caller: `startPhoneVerification` would read
 * it as a failed delivery, take the request back and leave a code the
 * person cannot verify, and in the 2FA lane it would read as a send
 * failure. Warned with
 * the person and purpose only — never the number, the sid or the body, and
 * not the error's message either (a constraint detail can quote the
 * inserted values).
 */
export async function recordCodeSendReceipt(
  db: () => Database,
  input: RecordSmsCodeSendInput,
): Promise<void> {
  try {
    await recordSmsCodeSend(db(), input);
  } catch (error) {
    console.warn(
      `sms: code send receipt not recorded (${error instanceof Error ? error.name : "Error"})`,
      { personId: input.personId, purpose: input.purpose },
    );
  }
}
