import { createHash, timingSafeEqual } from "node:crypto";

/**
 * The backend and sender must agree on the callback path, credentials and status order.
 * Verifying Twilio signatures would require the account's Auth Token, which the app never
 * receives. Use the deployment's own Basic credential in the callback URL and compare it
 * in constant time.
 */

/** The receiver's route; the sender builds the callback URL from it. */
export const SMS_STATUS_CALLBACK_PATH = "/webhooks/twilio/sms-status";

/** The fixed Basic username; the deployment's secret is the password. */
export const SMS_STATUS_CALLBACK_USERNAME = "matchwire";

/**
 * Twilio's outbound message statuses this ledger records, in lifecycle
 * order. `accepted`/`scheduled` (Messaging Service pre-queue states),
 * `read`/`canceled` (other channels) and the inbound pair
 * `receiving`/`received` are outside the vocabulary and acknowledged
 * without a write.
 */
export const SMS_PROVIDER_STATUSES = [
  "queued",
  "sending",
  "sent",
  "delivered",
  "undelivered",
  "failed",
] as const;
export type SmsProviderStatus = (typeof SMS_PROVIDER_STATUSES)[number];

/**
 * The monotone ranking the ledger writes by: a status is recorded only when
 * it outranks the one already stored, so duplicates (same rank) and
 * out-of-order arrivals (Twilio documents no ordering guarantee) never move
 * the row backwards, and the three terminal states share one rank so the
 * first to arrive stays.
 */
const SMS_PROVIDER_STATUS_RANK: Readonly<Record<SmsProviderStatus, number>> = {
  queued: 1,
  sending: 2,
  sent: 3,
  delivered: 4,
  undelivered: 4,
  failed: 4,
};

export function smsProviderStatusRank(status: SmsProviderStatus): number {
  return SMS_PROVIDER_STATUS_RANK[status];
}

function isSmsProviderStatus(value: string): value is SmsProviderStatus {
  return (SMS_PROVIDER_STATUSES as readonly string[]).includes(value);
}

/** A message sid is 34 chars; a status a short word — bounded reads (ADR-0153). */
const MESSAGE_SID_MAX_LENGTH = 64;
const MESSAGE_STATUS_MAX_LENGTH = 32;

/**
 * Twilio error codes are plain positive integers (e.g. 30007); the bound
 * keeps the value inside a Postgres `integer` (ADR-0153's bounded read), so
 * a forged eleven-digit code is dropped rather than failing the write.
 */
const INTEGER_PATTERN = /^\d{1,9}$/;

export type TwilioStatusCallback =
  /** A status this ledger records, with the provider's error code on failure. */
  | { kind: "status"; messageSid: string; status: SmsProviderStatus; errorCode?: number }
  /** A well-formed callback whose status is outside the recorded vocabulary. */
  | { kind: "ignored"; messageSid: string; status: string };

/**
 * Read only the message ID, status and optional numeric error code. Phone numbers and
 * message content must stay out of the delivery ledger.
 */
export function parseTwilioStatusCallback(form: URLSearchParams): TwilioStatusCallback | null {
  const messageSid = form.get("MessageSid");
  const status = form.get("MessageStatus");
  if (
    messageSid === null ||
    messageSid === "" ||
    messageSid.length > MESSAGE_SID_MAX_LENGTH ||
    status === null ||
    status === "" ||
    status.length > MESSAGE_STATUS_MAX_LENGTH
  ) {
    return null;
  }
  if (!isSmsProviderStatus(status)) {
    return { kind: "ignored", messageSid, status };
  }
  const rawCode = form.get("ErrorCode");
  const errorCode =
    rawCode !== null && INTEGER_PATTERN.test(rawCode) ? Number.parseInt(rawCode, 10) : undefined;
  return {
    kind: "status",
    messageSid,
    status,
    ...(errorCode !== undefined && { errorCode }),
  };
}

/** Timing-safe over digests so unequal lengths compare without throwing. */
function credentialsMatch(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Does the request's `Authorization` header carry the callback credential
 * — `Basic base64("matchwire:<secret>")`? Missing header, another scheme,
 * a malformed payload, the wrong username or the wrong secret all answer
 * `false`, never throw; an empty secret authorizes nothing (the receiver
 * treats it as unconfigured before ever asking).
 */
export function isStatusCallbackAuthorized(
  authorizationHeader: string | undefined | null,
  secret: string,
): boolean {
  if (secret === "" || authorizationHeader === undefined || authorizationHeader === null) {
    return false;
  }
  const [scheme, payload, ...rest] = authorizationHeader.split(" ");
  if (scheme?.toLowerCase() !== "basic" || payload === undefined || rest.length > 0) {
    return false;
  }
  const presented = Buffer.from(payload, "base64").toString("utf8");
  return credentialsMatch(presented, `${SMS_STATUS_CALLBACK_USERNAME}:${secret}`);
}
