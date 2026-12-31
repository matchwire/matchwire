import {
  classifyResendEvent,
  getDb,
  isWithinReplayWindow,
  recordEmailSuppression,
  verifySvixSignature,
} from "@matchwire/db";
import * as Sentry from "@sentry/node";
import type { RequestHandler } from "express";

/**
 * Resend delivery-event receiver (ADR-0124): `POST /webhooks/resend`. The
 * pure pieces — replay window, Svix-compatible HMAC verification, event
 * classification — come from `@matchwire/db`; this handler owns the side
 * effects (suppression-ledger write, Sentry capture, logging). Signature
 * verification MUST see the exact request bytes, so the route is mounted with
 * `express.raw` as the only reader of its body.
 *
 * Response contract: 404 (unconfigured — `MW_RESEND_WEBHOOK_SECRET` unset
 * keeps the surface dark, no probe surface on a self-host), 413 (oversized,
 * via the raw parser's limit), 401 (missing/invalid signature or stale
 * timestamp — nothing written), 400 (valid signature, non-JSON body), 200
 * for EVERY verified JSON event — including soft bounces, unknown types,
 * and known types with missing fields (logged, unrecorded): refusing those
 * would only summon Svix's at-least-once redelivery storm, never fix the
 * payload. A ledger-write failure is 500 so the redelivery machinery
 * retries a transient database outage.
 *
 * Authentication is the signature itself — no bearer credential and no rate
 * limiter: verification is one cheap constant-time HMAC with no DB lookup,
 * and Svix retries would amplify a limiter's false 429s.
 */

/** Event byte limit — Resend events are small; this is abuse headroom. */
export const MAX_RESEND_EVENT_BYTES = 1024 * 1024;

/** Express handler for `POST /webhooks/resend`; `req.body` is the raw Buffer. */
export function createResendWebhookHandler(): RequestHandler {
  return async (req, res) => {
    // Read the secret per request (not at construction): the gate answers
    // for the env the process has NOW, and tests can stub it per case.
    const secret = process.env.MW_RESEND_WEBHOOK_SECRET;
    if (secret === undefined || secret === "") {
      res.status(404).json({ error: "not found" });
      return;
    }
    const rawBytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const payload = rawBytes.toString("utf8");
    const id = req.get("svix-id");
    const timestamp = req.get("svix-timestamp");
    const signatureHeader = req.get("svix-signature");
    const hasMissingSvixHeader =
      id === undefined || timestamp === undefined || signatureHeader === undefined;
    if (hasMissingSvixHeader) {
      res.status(401).json({ error: "invalid signature" });
      return;
    }
    if (!isWithinReplayWindow(Number(timestamp), Date.now())) {
      res.status(401).json({ error: "invalid signature" });
      return;
    }
    if (!verifySvixSignature({ secret, id, timestamp, payload, signatureHeader })) {
      res.status(401).json({ error: "invalid signature" });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(payload);
    } catch {
      res.status(400).json({ error: "invalid payload" });
      return;
    }
    const verdict = classifyResendEvent(body);
    if (verdict.kind === "record") {
      try {
        const db = getDb();
        for (const email of verdict.recipients) {
          await recordEmailSuppression(db, {
            email,
            reason: verdict.reason,
            source: "resend",
            eventAt: verdict.occurredAt,
          });
        }
      } catch {
        // Express 4 does not route an async rejection; answer 500 here so a
        // transient ledger failure gets Svix's redelivery instead of a hang.
        res.status(500).json({ error: "internal" });
        return;
      }
    } else if (verdict.kind === "failure") {
      // The reason is a provider enum (e.g. `reached_daily_quota`) — never
      // recipient/subject content — so the message can carry it and group
      // events per reason. Same tag vocabulary as `email-send-failure.ts`.
      Sentry.captureMessage(`resend email.failed: ${verdict.reason}`, {
        level: "error",
        tags: {
          mail_path: "provider_webhook",
          mail_quota_suspect: /quota/i.test(verdict.reason),
        },
        contexts: {
          resend_email: {
            ...(verdict.emailId !== undefined && { id: verdict.emailId }),
            reason: verdict.reason,
          },
        },
      });
    } else if (verdict.kind === "malformed") {
      // Known type, missing fields: a schema drift to investigate — but ack,
      // or the sender redelivers the same unusable payload forever.
      console.warn(`POST /webhooks/resend: ${verdict.detail}`);
    } else {
      console.info(`POST /webhooks/resend: ignored — ${verdict.detail}`);
    }
    res.status(200).json({ received: true });
  };
}
