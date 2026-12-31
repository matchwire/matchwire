import { createHmac } from "node:crypto";

/**
 * The webhook transport vocabulary both axes share (ADR-0106): the signing
 * header and function below, the auto-disable breaker's threshold and the
 * outcome classification a delivery task hands the attempt writers. The job
 * axis's writers are the EE module's,
 * the person axis's are `./person-webhook-delivery.ts`; both read the same
 * threshold so the two breakers trip alike, and the consumer docs' numbers
 * are read from this one file.
 */

/** Consecutive permanent failures that trip the auto-disable breaker. */
export const WEBHOOK_AUTO_DISABLE_THRESHOLD = 10;

/** What one HTTP attempt concluded — the worker's classification (ADR-0106). */
export type WebhookAttemptOutcome =
  /** 2xx: delivered — the endpoint's breaker resets. */
  | { kind: "succeeded"; statusCode: number }
  /** 5xx/429/408/network error with retries left: recorded, then the job re-throws. */
  | { kind: "transient"; statusCode?: number; error: string }
  /** Permanent 4xx, exhausted retries, or a send-time guard refusal: counts toward auto-disable. */
  | { kind: "permanent"; statusCode?: number; error: string }
  /** The endpoint was inactive, auto-disabled or no longer subscribed to the kind at execution time. */
  | { kind: "skipped_disabled" };

/**
 * Webhook payload signing (ADR-0106) uses the Stripe-shaped
 * `t=<unix>,v1=<hex>` header value, where `v1` is
 * `HMAC-SHA256(secret, "<t>.<body>")`. Pure and deterministic — the worker
 * signs with the endpoint's stored `mw_whsec_*` secret; consumers verify by
 * recomputing the MAC over the SAME `<t>.<body>` string and comparing
 * constant-time, rejecting timestamps outside their replay window (5
 * minutes recommended — see the consumer docs and ADR-0106).
 */

/** The signature header carried on every delivery. */
export const WEBHOOK_SIGNATURE_HEADER = "Matchwire-Signature";

/**
 * Sign one webhook body: `t=<timestampSec>,v1=<hex(HMAC-SHA256(secret,
 * "<timestampSec>.<body>"))>`. `timestampSec` is unix SECONDS (a
 * non-integer or negative value is a caller bug — RangeError).
 */
export function signWebhookPayload(secret: string, timestampSec: number, body: string): string {
  if (!Number.isInteger(timestampSec) || timestampSec < 0) {
    throw new RangeError("timestampSec must be a non-negative integer (unix seconds)");
  }
  if (secret.length === 0) {
    throw new RangeError("secret must be non-empty");
  }
  const mac = createHmac("sha256", secret).update(`${timestampSec}.${body}`).digest("hex");
  return `t=${timestampSec},v1=${mac}`;
}
