import { z } from "zod";
import type { SmsConfig } from "../config";
import type { SendSmsInput, SmsSendResult } from "../types";

/**
 * Plain fetch against the ONE Twilio resource this tap uses — the Messages
 * API, which creates a message and deletes its record (ADR-0213: no SDK while
 * the surface is two calls on one resource). A send's status bands are
 * ADR-0106's: 2xx returns `sent`, 429/408/5xx and network trouble THROW
 * (transient — the caller's retry machinery owns the schedule), any other
 * 4xx returns `failed (permanent)` without throwing.
 */

const TWILIO_TIMEOUT_MS = 10_000;

/**
 * Minimal read of the created-message body — only what the result carries,
 * with every external string bounded (ADR-0153): a message sid is 34 chars.
 */
const createdMessageSchema = z.object({ sid: z.string().max(64) });

/** Minimal read of Twilio's error body; anything unreadable degrades to status only. */
const errorBodySchema = z.object({
  code: z.number().optional(),
  message: z.string().max(1024).optional(),
});

function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408;
}

async function readErrorBody(response: Response): Promise<z.infer<typeof errorBodySchema>> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return {};
  }
  const parsed = errorBodySchema.safeParse(body);
  return parsed.success ? parsed.data : {};
}

async function readErrorDetail(response: Response): Promise<string> {
  const { code, message } = await readErrorBody(response);
  const parts = [
    ...(code === undefined ? [] : [`code ${code}`]),
    ...(message === undefined ? [] : [JSON.stringify(message)]),
  ];
  return parts.length === 0 ? "" : ` (${parts.join(": ")})`;
}

type TwilioConfig = Extract<SmsConfig, { provider: "twilio" }>;

/**
 * Basic auth: the API key pair signs as `SK…:secret`, the account's own
 * token as `AC…:token`; the Account SID in the URL is the same either way.
 */
function authorizationHeader({ accountSid, credential }: TwilioConfig): string {
  const username = credential.kind === "api_key" ? credential.keySid : accountSid;
  const password = credential.kind === "api_key" ? credential.keySecret : credential.authToken;
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

function accountUrl({ accountSid }: TwilioConfig): string {
  return `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(accountSid)}`;
}

export async function sendViaTwilio(
  config: TwilioConfig,
  input: SendSmsInput,
  fetchFn: typeof fetch = fetch,
): Promise<SmsSendResult> {
  const body = new URLSearchParams({ To: input.to, From: config.from, Body: input.body });
  // The delivery-status callback: per message, so the receiver's
  // URL — and the Basic secret in its userinfo — rides every send when the
  // deployment has one, and the key is simply absent otherwise. The URL
  // never appears in a thrown message or a returned detail below.
  if (config.statusCallbackUrl !== null) {
    body.set("StatusCallback", config.statusCallbackUrl);
  }
  const response = await fetchFn(`${accountUrl(config)}/Messages.json`, {
    method: "POST",
    headers: {
      authorization: authorizationHeader(config),
      "content-type": "application/x-www-form-urlencoded",
    },
    body: body.toString(),
    signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS),
    redirect: "error",
  });
  if (response.ok) {
    const payload = createdMessageSchema.parse(await response.json());
    return { status: "sent", provider: "twilio", providerMessageId: payload.sid };
  }
  // A provider message that echoes the StatusCallback value (a rejected
  // callback URL) would carry the Basic secret into a throw, a detail and
  // the ledger's `last_error` — masked before either leaves this function. So
  // is the destination number, which some refusals quote as it was sent.
  const quoted = (await readErrorDetail(response)).split(input.to).join("[number]");
  const detail =
    config.statusCallbackUrl === null
      ? quoted
      : quoted.split(config.statusCallbackUrl).join("[status callback]");
  if (isTransientStatus(response.status)) {
    throw new Error(`transient sms delivery failure: twilio ${response.status}${detail}`);
  }
  return { status: "failed", band: "permanent", detail: `twilio ${response.status}${detail}` };
}

/** A Twilio message sid: `SM` (or `MM`, a message with media) and 32 hexadecimal digits. */
const MESSAGE_SID_PATTERN = /^(?:SM|MM)[0-9a-fA-F]{32}$/;

/**
 * Delete Twilio's record of one message. 204 is the deletion; 404 says the
 * record is already gone, which is what a second attempt sees when the first
 * one's answer was lost. Every other answer throws, a refusal included: 20009
 * (the message is still being processed) passes with time, and a missing
 * permission (401, 403) passes once the operator fixes the key. What is
 * thrown lands in the queue's `last_error` and the error tracker, so it
 * carries the HTTP status and Twilio's error code — never the sid, which
 * opens the record, nor Twilio's own words, which can repeat it.
 */
export async function deleteViaTwilio(
  config: TwilioConfig,
  messageSid: string,
  fetchFn: typeof fetch = fetch,
): Promise<void> {
  if (!MESSAGE_SID_PATTERN.test(messageSid)) {
    throw new Error("sms record deletion failed: the stored id is not a twilio message sid");
  }
  const response = await fetchFn(`${accountUrl(config)}/Messages/${messageSid}.json`, {
    method: "DELETE",
    headers: { authorization: authorizationHeader(config) },
    signal: AbortSignal.timeout(TWILIO_TIMEOUT_MS),
    redirect: "error",
  });
  if (response.status === 204 || response.status === 404) {
    return;
  }
  const { code } = await readErrorBody(response);
  const detail = code === undefined ? "" : ` (code ${code})`;
  throw new Error(`sms record deletion failed: twilio ${response.status}${detail}`);
}
