/**
 * matchwire SMS delivery — the ONE tap every outbound SMS leaves through
 * (ADR-0213). Swappable driver selected by MW_SMS_PROVIDER (`twilio` = plain
 * fetch against the Messages API, `log` = the development driver that prints
 * instead of sending); toll-fraud guardrails (destination-country allowlist,
 * per-person daily cap) live inside the tap and survive a driver swap. Unset
 * env = the capability is quietly absent (`isSmsConfigured()` = false, sends
 * refuse without throwing). `deleteSmsRecord` takes back what a send left at
 * the provider: its record of one message. Database-free: the daily counter is injected as
 * an `SmsSpendStore` (implemented by `@matchwire/db`'s `sms_spend_ledger`).
 */
export {
  isSmsConfigured,
  SMS_STATUS_CALLBACK_SECRET_ENV,
  type SmsEnv,
} from "./config";
export {
  resolveAllowedCountries,
  SMS_ALLOWED_COUNTRIES_ENV,
} from "./country";
export { deleteSmsRecord } from "./delete-record";
export { sendSms } from "./send";
export {
  isStatusCallbackAuthorized,
  parseTwilioStatusCallback,
  SMS_PROVIDER_STATUSES,
  SMS_STATUS_CALLBACK_PATH,
  type SmsProviderStatus,
  smsProviderStatusRank,
} from "./status-callback";
export type {
  SendSmsInput,
  SmsPurpose,
  SmsSendResult,
  SmsSpendStore,
} from "./types";
