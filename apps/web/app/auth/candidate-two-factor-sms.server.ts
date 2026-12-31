import { AsyncLocalStorage } from "node:async_hooks";
import { candidateAuthUsers, createSmsSpendStore, type Database, persons } from "@matchwire/db";
import { supportedLocaleSchema } from "@matchwire/schema";
import { type SendSmsInput, sendSms } from "@matchwire/sms";
import { eq } from "drizzle-orm";
import { getFixedTForLocale } from "../i18n/i18next.server";
import { recordCodeSendReceipt } from "../sms-code-send-receipt.server";

/**
 * SMS delivery for the candidate second factor (D-017): the
 * `sendOTP` seat of better-auth's twoFactor OTP adapter. The plugin hands it
 * only `{ user, otp }`, so this module resolves the person anchor and the
 * verified number itself, renders the body in the person's stored locale
 * (ADR-0164; the wording is this feature's own — ADR-0213), and sends
 * through the one tap with `purpose: "two_factor"` (its first consumer).
 *
 * better-auth's `/two-factor/send-otp` swallows a rejected send (it logs and
 * still answers `{ status: true }`), so a refusal would die silently inside
 * the plugin. The AsyncLocalStorage collector below carries it out to the
 * calling verb instead — the `collectAuthMailFailure` posture
 * (mailer.server.ts), because a silent refusal is how "the code never
 * arrives" becomes a support ticket instead of an on-screen message.
 */

/**
 * Whether the SMS second factor can operate at all — re-exported here so
 * consuming surfaces (the sign-in challenge loader) need no direct
 * `@matchwire/sms` import of their own: this module is the declared writer
 * through that client (non-db-erasure-coverage), and a config READ belongs
 * beside the send it gates.
 */
export { isSmsConfigured as isCandidateSmsAvailable } from "@matchwire/sms";

/** The OTP window better-auth enforces (minutes — its `period` unit). */
export const CANDIDATE_SMS_OTP_PERIOD_MINUTES = 10;
export const CANDIDATE_SMS_OTP_PERIOD_MS = CANDIDATE_SMS_OTP_PERIOD_MINUTES * 60 * 1000;

/** Keep the attempt limit consistent with phone verification. */
export const CANDIDATE_SMS_OTP_MAX_ATTEMPTS = 5;

/**
 * Sends per challenge/enrollment: 1 initial + 3 resends (the phone
 * verification lane's `PHONE_VERIFICATION_MAX_RESENDS` calibration; the
 * person-level daily cap in `@matchwire/sms` stays the floor under it).
 */
export const CANDIDATE_SMS_OTP_MAX_SENDS = 4;

/**
 * Why a send produced no SMS: the phone lane's vocabulary (`PhoneSendErrorCode`) plus
 * `no_phone` — a 2FA-enabled account without a
 * verified number (possible only through the cutover migration's edge or a
 * deleted number racing a challenge).
 */
export type CandidateSmsTwoFactorFailure =
  | "sms_unconfigured"
  | "invalid_phone"
  | "country_not_allowed"
  | "daily_limit_exceeded"
  | "send_transient"
  | "send_permanent"
  | "no_phone";

const smsOutcomeScope = new AsyncLocalStorage<{
  failure: CandidateSmsTwoFactorFailure | undefined;
}>();

/**
 * Run a better-auth call whose plugin may invoke {@link sendCandidateTwoFactorSms};
 * the send outcome rides the scope out (`smsFailure === undefined` = sent).
 */
export async function collectCandidateTwoFactorSms<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; smsFailure: CandidateSmsTwoFactorFailure | undefined }> {
  const scope: { failure: CandidateSmsTwoFactorFailure | undefined } = { failure: undefined };
  const result = await smsOutcomeScope.run(scope, fn);
  return { result, smsFailure: scope.failure };
}

function recordSmsFailure(code: CandidateSmsTwoFactorFailure): void {
  const scope = smsOutcomeScope.getStore();
  if (scope !== undefined) scope.failure = code;
}

function renderTwoFactorSmsBody(locale: string, code: string): string {
  const parsed = supportedLocaleSchema.safeParse(locale);
  const t = getFixedTForLocale(parsed.success ? parsed.data : "en");
  // Full literal key — i18next-cli extracts statically.
  return t("auth:twoFactorSms.body", { code });
}

/** Test seam (the `PhoneServiceDeps` pattern — production uses the tap). */
export interface CandidateTwoFactorSmsDeps {
  send?: typeof sendSms;
}

/**
 * The `otpOptions.sendOTP` body. Never throws: the plugin would only log a
 * rejection, so every outcome is reported through the collector scope and
 * the endpoint's `{ status: true }` is corrected by the calling verb.
 */
export async function sendCandidateTwoFactorSms(
  db: Database,
  userId: string,
  otp: string,
  deps: CandidateTwoFactorSmsDeps = {},
): Promise<void> {
  const [row] = await db
    .select({ personId: candidateAuthUsers.personId, phone: persons.phone, locale: persons.locale })
    .from(candidateAuthUsers)
    .innerJoin(persons, eq(candidateAuthUsers.personId, persons.id))
    .where(eq(candidateAuthUsers.id, userId))
    .limit(1);
  if (row === undefined || row.phone === null) {
    recordSmsFailure("no_phone");
    return;
  }
  const input: SendSmsInput = {
    to: row.phone,
    body: renderTwoFactorSmsBody(row.locale, otp),
    purpose: "two_factor",
    personId: row.personId,
  };
  try {
    const result = await (deps.send ?? sendSms)(input, {
      store: createSmsSpendStore(db),
      onSendFailure: (error, context) => {
        console.warn("two-factor: sms delivery failed", context, error);
      },
    });
    if (result.status === "refused") {
      const failureCode =
        result.reason === "not_configured"
          ? "sms_unconfigured"
          : result.reason === "invalid_to"
            ? "invalid_phone"
            : result.reason;
      recordSmsFailure(failureCode);
      return;
    }
    if (result.status === "failed") {
      recordSmsFailure("send_permanent");
      return;
    }
    if (result.providerMessageId !== undefined) {
      // The receipt's failure is not a send failure: the code is on its way.
      await recordCodeSendReceipt(() => db, {
        personId: row.personId,
        purpose: "two_factor",
        providerMessageId: result.providerMessageId,
      });
    }
  } catch (error) {
    // Transient band (network, timeout, 5xx/429) — retryable, and said so.
    console.warn("two-factor: transient sms delivery failure", error);
    recordSmsFailure("send_transient");
  }
}
