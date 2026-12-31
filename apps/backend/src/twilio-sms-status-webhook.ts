import { getDb, recordSmsProviderStatus } from "@matchwire/db";
import {
  isStatusCallbackAuthorized,
  parseTwilioStatusCallback,
  SMS_STATUS_CALLBACK_PATH,
  SMS_STATUS_CALLBACK_SECRET_ENV,
} from "@matchwire/sms";
import type { RequestHandler } from "express";

/**
 * Authenticate callbacks before looking up messages. The app lacks the account token
 * needed to verify Twilio signatures. Acknowledge unknown, duplicate and out-of-order
 * updates without revealing which messages exist. A ledger error returns 500 and may
 * leave the old status in place. Keep phone numbers and request bodies out of logs and
 * error reports.
 */

/** Event byte limit — a Twilio status callback is a few hundred bytes; this is abuse headroom. */
export const MAX_TWILIO_STATUS_EVENT_BYTES = 16 * 1024;

const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";

/** The log prefix every line of this receiver carries. */
const LOG_PREFIX = `POST ${SMS_STATUS_CALLBACK_PATH}:`;

/** Express handler for `POST /webhooks/twilio/sms-status`; `req.body` is the raw Buffer. */
export function createTwilioSmsStatusWebhookHandler(): RequestHandler {
  return async (req, res) => {
    // Read the secret per request (not at construction): the gate answers
    // for the env the process has NOW, and tests can stub it per case.
    const secret = process.env[SMS_STATUS_CALLBACK_SECRET_ENV];
    if (secret === undefined || secret === "") {
      res.status(404).json({ error: "not found" });
      return;
    }
    if (!isStatusCallbackAuthorized(req.get("authorization"), secret)) {
      res
        .status(401)
        .set("WWW-Authenticate", 'Basic realm="matchwire twilio"')
        .json({ error: "unauthorized" });
      return;
    }
    if (!req.is(FORM_CONTENT_TYPE)) {
      res.status(400).json({ error: "invalid payload" });
      return;
    }
    const formBytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    const payload = formBytes.toString("utf8");
    const callback = parseTwilioStatusCallback(new URLSearchParams(payload));
    if (callback === null) {
      res.status(400).json({ error: "invalid payload" });
      return;
    }
    // Both values are bounded reads of the form and JSON-quoted so an
    // externally supplied string cannot forge or break the line.
    const subject = `sid=${JSON.stringify(callback.messageSid)} status=${JSON.stringify(callback.status)}`;
    if (callback.kind === "ignored") {
      console.info(`${LOG_PREFIX} ignored — ${subject}`);
      res.status(200).json({ received: true });
      return;
    }
    let outcome: Awaited<ReturnType<typeof recordSmsProviderStatus>>;
    try {
      outcome = await recordSmsProviderStatus(getDb(), {
        providerMessageId: callback.messageSid,
        status: callback.status,
        ...(callback.errorCode !== undefined && { errorCode: callback.errorCode }),
        at: new Date(),
      });
    } catch (error) {
      // Express 4 does not route an async rejection; answer 500 here so the
      // caller sees a verdict instead of a hang. Twilio does not retry a
      // 500, so leave a trace: the error's name and the sid/status, never
      // the body (the message could quote the query).
      console.error(
        `${LOG_PREFIX} ledger write failed (${error instanceof Error ? error.name : "Error"}) — ${subject}`,
      );
      res.status(500).json({ error: "internal" });
      return;
    }
    if (!outcome.applied && outcome.reason === "unknown") {
      // A sid neither ledger holds — a send the receipt INSERT lost, a
      // callback that outran it by milliseconds, or a recipient erased
      // since: acknowledged, unrecorded.
      console.info(`${LOG_PREFIX} unknown — ${subject}`);
    } else if (
      outcome.applied &&
      (callback.status === "failed" || callback.status === "undelivered")
    ) {
      console.warn(
        `${LOG_PREFIX} ${subject}${callback.errorCode === undefined ? "" : ` code=${callback.errorCode}`}`,
      );
    }
    res.status(200).json({ received: true });
  };
}
