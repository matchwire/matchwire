import { resolveSmsConfig, resolveSmsDailyLimit, type SmsEnv } from "./config";
import {
  isDestinationAllowed,
  resolveAllowedCallingCodes,
  SMS_ALLOWED_COUNTRIES_ENV,
} from "./country";
import { sendViaLog } from "./drivers/log";
import { sendViaTwilio } from "./drivers/twilio";
import type { SendSmsInput, SmsFailureContext, SmsSendResult, SmsSpendStore } from "./types";

/** `+` then up to 15 digits, first digit never 0 (E.164 number form). */
const E164_PATTERN = /^\+[1-9]\d{1,14}$/;

export interface SendSmsDeps {
  /** The per-person daily counter — `@matchwire/db`'s `sms_spend_ledger` in production. */
  store: SmsSpendStore;
  /** Read at call time, never at module load, so tests can stub per case. */
  env?: SmsEnv;
  now?: Date;
  /** Injectable for driver tests; production uses the global. */
  fetchFn?: typeof fetch;
  /**
   * Observation seam for PERMANENT send failures (the tracker binding lives
   * with the caller — this package never imports one). Refusals return, and
   * transient trouble throws to the caller anyway, so neither passes here.
   */
  onSendFailure?: (error: unknown, context: SmsFailureContext) => void;
}

/**
 * The one tap every SMS leaves through. The guardrails — destination-country
 * allowlist and per-person daily cap — live INSIDE the tap, in front of the
 * driver, so swapping providers never removes them. Every attempt that
 * reaches a driver is charged to the counter whether it succeeds or not:
 * failed attempts still bill at the provider.
 */
export async function sendSms(input: SendSmsInput, deps: SendSmsDeps): Promise<SmsSendResult> {
  const env = deps.env ?? process.env;
  const now = deps.now ?? new Date();

  const config = resolveSmsConfig(env);
  if (config === null) {
    return { status: "refused", reason: "not_configured" };
  }
  if (!E164_PATTERN.test(input.to)) {
    return { status: "refused", reason: "invalid_to" };
  }
  const allowedCallingCodes = resolveAllowedCallingCodes(env[SMS_ALLOWED_COUNTRIES_ENV]);
  if (!isDestinationAllowed(input.to, allowedCallingCodes)) {
    return { status: "refused", reason: "country_not_allowed" };
  }
  const dailyLimit = resolveSmsDailyLimit(env);
  if (dailyLimit === 0) {
    // The deliberate stop-all switch never reaches the store (the LLM
    // kill-switch stance): refusing must stay possible with the ledger down.
    return { status: "refused", reason: "daily_limit_exceeded" };
  }
  if ((await deps.store.attemptsForDay(input.personId, now)) >= dailyLimit) {
    return { status: "refused", reason: "daily_limit_exceeded" };
  }

  const context: SmsFailureContext = {
    personId: input.personId,
    purpose: input.purpose,
    provider: config.provider,
  };
  // Attempt-based charging, BEFORE the driver runs: a failing or throwing
  // send has still spent provider-side money, and charging first means a
  // ledger failure can only refuse a send — it can never turn a message the
  // provider already accepted into a caller-side retry (a double send).
  await deps.store.recordAttempt(input.personId, now);
  const result =
    config.provider === "log"
      ? sendViaLog(input)
      : await sendViaTwilio(config, input, deps.fetchFn ?? fetch);
  if (result.status === "failed") {
    try {
      deps.onSendFailure?.(new Error(`sms send failed permanently: ${result.detail}`), context);
    } catch {
      // A throwing observer must not turn a recorded-permanent outcome into a retry.
    }
  }
  return result;
}
