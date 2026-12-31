import { createHmac, timingSafeEqual } from "node:crypto";
import type { EmailSuppressionReason } from "@matchwire/schema";
import { z } from "zod";

const SECOND_MS = 1000;

/**
 * Resend inbound-webhook seam (ADR-0124): the hand-rolled
 * Svix-compatible signature verifier, and the event classifier the inbound
 * receiver composes. All pure functions — side effects (ledger write,
 * Sentry capture, logging) stay in the receiver, whose Sentry SDK is
 * app-specific. Lives beside the suppression ledger choke
 * (`email-suppression.ts`) and the outbound `webhook-transport.ts`
 * precedent (ADR-0106) applied to the INBOUND direction: `node:crypto`
 * only, constant-time compare, property tests + an independently computed
 * reference vector pin the scheme.
 *
 * Svix scheme: the secret is `whsec_<base64 key>`; the signed content is
 * `"{svix-id}.{svix-timestamp}.{rawBody}"`; the `svix-signature` header
 * carries one or more space-separated `v1,<base64 MAC>` entries (scheme
 * rotation runs old and new side by side — ANY match accepts).
 */

/** ±5 minutes — the replay window Svix consumers conventionally enforce. */
export const RESEND_WEBHOOK_REPLAY_WINDOW_SEC = 5 * 60;

/** Whether `timestampSec` (unix seconds) is within ±window of `nowMs`. */
export function isWithinReplayWindow(timestampSec: number, nowMs: number): boolean {
  if (!Number.isFinite(timestampSec)) return false;
  return Math.abs(nowMs / SECOND_MS - timestampSec) <= RESEND_WEBHOOK_REPLAY_WINDOW_SEC;
}

export interface SvixSignatureInput {
  /** The endpoint's signing secret (`whsec_<base64>`; bare base64 tolerated). */
  secret: string;
  /** The `svix-id` header. */
  id: string;
  /** The `svix-timestamp` header (unix seconds, as sent). */
  timestamp: string;
  /** The RAW request body — byte-exact, never re-serialized JSON. */
  payload: string;
  /** The `svix-signature` header (space-separated `v1,<base64>` entries). */
  signatureHeader: string;
}

/**
 * Verify one Svix-style signature: recompute
 * `HMAC-SHA256(base64decode(secret), "{id}.{timestamp}.{payload}")` and
 * accept when ANY `v1` entry matches constant-time. Pure and deterministic;
 * the replay window is the caller's separate check.
 */
export function verifySvixSignature(input: SvixSignatureInput): boolean {
  const encodedKey = input.secret.startsWith("whsec_")
    ? input.secret.slice("whsec_".length)
    : input.secret;
  const key = Buffer.from(encodedKey, "base64");
  if (key.length === 0) return false;
  const expected = createHmac("sha256", key)
    .update(`${input.id}.${input.timestamp}.${input.payload}`)
    .digest();
  for (const entry of input.signatureHeader.split(/\s+/)) {
    const [version, mac] = entry.split(",", 2);
    if (version !== "v1" || mac === undefined) continue;
    const provided = Buffer.from(mac, "base64");
    if (provided.length === expected.length && timingSafeEqual(provided, expected)) return true;
  }
  return false;
}

/**
 * The MINIMAL slices of a Resend event the receiver acts on. The envelope
 * pins only `type` + `created_at`; each type then narrows `data` to just the
 * fields it reads. Everything else is deliberately unparsed: schema drift in
 * fields we do not read must never turn into refused (endlessly redelivered)
 * events.
 */
const resendEventEnvelopeSchema = z.object({
  type: z.string(),
  created_at: z.string().optional(),
  data: z.unknown().optional(),
});

const suppressionDataSchema = z
  .object({
    to: z.union([z.array(z.string()), z.string()]).optional(),
    bounce: z.object({ type: z.string().optional() }).optional(),
  })
  .optional();

const failureDataSchema = z.object({
  email_id: z.string().optional(),
  failed: z.object({ reason: z.string().optional() }).optional(),
});

/** What the receiver should do with one signature-verified event. */
export type ResendEventVerdict =
  /** A definitive verdict: record every recipient under `reason`. */
  | { kind: "record"; reason: EmailSuppressionReason; recipients: string[]; occurredAt: Date }
  /** `email.failed`: escalate to Sentry (provider enum reason only) + ack. */
  | { kind: "failure"; reason: string; emailId?: string }
  /** Not a suppression fact (soft bounce, delay, unknown type): log + ack. */
  | { kind: "ignore"; detail: string }
  /** A known type missing the fields we need: warn + ack (never refuse). */
  | { kind: "malformed"; detail: string };

/**
 * Classify one PARSED event body. Only the definitive verdicts suppress:
 * a Permanent bounce (`hard_bounce`) or a complaint (`complaint`).
 * `email.failed` becomes a failure verdict on ANY data shape — reason
 * `"unknown"` when the payload is missing/unreadable, because refusing it
 * would only summon redelivery while the alert goes dark.
 * Transient/Undetermined bounces, delays, sends, and unknown future types
 * are acked untouched — the soft-bounce policy (ADR-0124) leaves retries
 * with the delivery machinery.
 */
export function classifyResendEvent(body: unknown): ResendEventVerdict {
  const envelope = resendEventEnvelopeSchema.safeParse(body);
  if (!envelope.success) {
    return { kind: "malformed", detail: "event shape unrecognized (missing/invalid type)" };
  }
  const { type } = envelope.data;
  if (type === "email.failed") {
    const failed = failureDataSchema.safeParse(envelope.data.data);
    return {
      kind: "failure",
      reason: (failed.success ? failed.data.failed?.reason : undefined) ?? "unknown",
      emailId: failed.success ? failed.data.email_id : undefined,
    };
  }
  if (type !== "email.bounced" && type !== "email.complained") {
    // JSON.stringify: payload-controlled value — escaped, never raw, in logs.
    return { kind: "ignore", detail: `unhandled event type (${JSON.stringify(type)})` };
  }
  const slice = suppressionDataSchema.safeParse(envelope.data.data);
  if (!slice.success) {
    return { kind: "malformed", detail: `${type} data shape unrecognized` };
  }
  const data = slice.data;
  const to = data?.to;
  const toAddresses = to === undefined ? [] : Array.isArray(to) ? to : [to];
  const recipients = toAddresses.filter((address) => address.trim() !== "");
  const createdAt =
    envelope.data.created_at === undefined ? NaN : Date.parse(envelope.data.created_at);
  const occurredAt = Number.isNaN(createdAt) ? new Date() : new Date(createdAt);
  if (type === "email.bounced") {
    const bounceType = data?.bounce?.type;
    if (bounceType !== "Permanent") {
      // JSON.stringify: the value is payload-controlled — keep it one
      // escaped token so a crafted string cannot forge log lines.
      return {
        kind: "ignore",
        detail: `non-permanent bounce (${JSON.stringify(bounceType ?? "unknown")})`,
      };
    }
    if (recipients.length === 0) {
      return { kind: "malformed", detail: "email.bounced without data.to" };
    }
    return { kind: "record", reason: "hard_bounce", recipients, occurredAt };
  }
  if (recipients.length === 0) {
    return { kind: "malformed", detail: "email.complained without data.to" };
  }
  return { kind: "record", reason: "complaint", recipients, occurredAt };
}
