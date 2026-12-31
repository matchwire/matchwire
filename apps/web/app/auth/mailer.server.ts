import { AsyncLocalStorage } from "node:async_hooks";
import { getDb, isEmailSuppressed, maskEmailAddresses } from "@matchwire/db";
import * as Sentry from "@sentry/react-router";
import { createTransport, type Transporter } from "nodemailer";

/**
 * SMTP seam for auth mail (ADR-0098). Self-host works WITHOUT
 * SMTP: when `MW_SMTP_URL`/`MW_SMTP_FROM` are unset, `isMailerConfigured()`
 * is false and the auth instances simply do not register the flows that
 * need mail (magic link, email verification, password reset) — email +
 * password alone carries every feature. Setting both envs activates them.
 *
 * Suppression (ADR-0124): every auth mail passes the email-suppression
 * ledger pre-flight — a hard-bounced or complaining address refuses with a
 * typed {@link EmailSuppressedError} BEFORE any SMTP submission, and the
 * calling surfaces convert it to the `auth:errors.emailSuppressed` catalog
 * message (never a silent drop, never a raw 500).
 *
 * Receipt (ADR-0247): an accepted submission writes one line on stdout with
 * the Message-ID and the SMTP server's last reply, so an operator can find
 * the provider's record of a mail that never arrived. The recipient is not
 * on that line.
 */

export interface AuthMail {
  to: string;
  subject: string;
  text: string;
  /** Optional lightweight HTML part derived from `text`; sent as multipart. */
  html?: string;
}

export interface MailerEnv {
  MW_SMTP_URL?: string;
  MW_SMTP_FROM?: string;
}

/** Both envs set ⇒ mail-dependent auth flows are active. */
export function isMailerConfigured(env: MailerEnv = process.env): boolean {
  return Boolean(env.MW_SMTP_URL) && Boolean(env.MW_SMTP_FROM);
}

/**
 * SMTP timeout defaults, keyed by nodemailer's option names. Nodemailer's
 * own defaults leave a hung connection open for up to 10 minutes; a sign-in
 * form must fail within seconds instead.
 */
export const SMTP_TIMEOUT_DEFAULTS_MS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 15_000,
  dnsTimeout: 10_000,
} as const;

/**
 * Append the timeout defaults as URL query parameters. The URL is the only
 * reliable carrier: `createTransport({ url, ...options })` silently drops
 * every option next to `url`, while `parseConnectionUrl` maps query
 * parameters onto transport options with nodemailer's own auth/TLS
 * interpretation. An operator-supplied parameter of the same name wins.
 */
export function withSmtpTimeouts(url: string): string {
  const parsed = new URL(url);
  for (const [option, ms] of Object.entries(SMTP_TIMEOUT_DEFAULTS_MS)) {
    if (!parsed.searchParams.has(option)) parsed.searchParams.set(option, String(ms));
  }
  return parsed.toString();
}

let cachedTransporter: Transporter | undefined;
let cachedUrl: string | undefined;

function transporterFor(url: string): Transporter {
  const urlWithTimeouts = withSmtpTimeouts(url);
  if (cachedTransporter === undefined || cachedUrl !== urlWithTimeouts) {
    cachedTransporter = createTransport(urlWithTimeouts);
    cachedUrl = urlWithTimeouts;
  }
  return cachedTransporter;
}

/** The mail sender the auth instances receive (`SendAuthMail` seam). */
export type SendAuthMail = (mail: AuthMail) => Promise<void>;

/**
 * SMTP failure tags for Sentry. The provider's over-quota reply shape is
 * undocumented, so no `responseCode` filtering — every failure is captured
 * and quota suspicion is only a tag (`response`/`message` matching /quota/i).
 */
function smtpFailureTags(error: unknown): Record<string, string | number | boolean> {
  const { responseCode, response, message } = error as {
    responseCode?: unknown;
    response?: unknown;
    message?: unknown;
  };
  return {
    mail_quota_suspect: /quota/i.test(`${response ?? ""} ${message ?? ""}`),
    ...(typeof responseCode === "number" && { smtp_response_code: responseCode }),
  };
}

const MAX_CAUSE_CHAIN_DEPTH = 8;

/**
 * Typed refusal for a recipient on the email suppression ledger
 * (ADR-0124). The message carries the stable `EMAIL_SUPPRESSED` marker so
 * the refusal stays mappable even when a framework re-wraps the error.
 */
export class EmailSuppressedError extends Error {
  readonly to: string;
  constructor(to: string) {
    super("EMAIL_SUPPRESSED: recipient address is on the email suppression ledger");
    this.name = "EmailSuppressedError";
    this.to = to;
  }
}

/**
 * Whether `error` — or anything on its (bounded) `cause` chain — is the
 * suppression refusal. Matches the class AND the `EMAIL_SUPPRESSED` marker:
 * better-auth re-wraps hook errors, and the marker survives re-wrapping.
 */
export function isEmailSuppressedError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current instanceof Error; depth += 1) {
    if (current instanceof EmailSuppressedError || current.message.includes("EMAIL_SUPPRESSED"))
      return true;
    current = current.cause;
  }
  return false;
}

/**
 * The words of a transport failure. A host with several addresses that all
 * refuse the connection fails as an `AggregateError` with an empty message:
 * its members say why.
 */
function failureText(failure: unknown): string {
  if (failure instanceof AggregateError && failure.message === "") {
    return failure.errors.map(failureText).join("; ");
  }
  return failure instanceof Error ? failure.message : String(failure);
}

/**
 * What an auth mail's failure says, as an error of its own: the transport
 * error's name and its words with every address masked. The auth library and
 * the error writer print a `cause`, so nothing else of the transport's error —
 * the reply, the recipient lists, the stack — is on it.
 */
function deliveryFailureCause(failure: unknown): Error {
  const cause = new Error(maskEmailAddresses(failureText(failure)));
  if (failure instanceof Error) cause.name = failure.name;
  return cause;
}

/**
 * Typed failure for an auth mail the SMTP transport could not deliver
 * (connection refusal, timeout, quota refusal — the reason rides `cause`, as
 * {@link deliveryFailureCause} words it). The message carries the stable
 * `AUTH_MAIL_DELIVERY_FAILED` marker so the failure stays mappable when a
 * framework re-wraps the error.
 */
export class AuthMailDeliveryError extends Error {
  constructor(failure: unknown) {
    super("AUTH_MAIL_DELIVERY_FAILED: the auth mail could not be handed to SMTP", {
      cause: deliveryFailureCause(failure),
    });
    this.name = "AuthMailDeliveryError";
  }
}

/**
 * Whether `error` — or anything on its (bounded) `cause` chain — is the
 * delivery failure. Same shape as {@link isEmailSuppressedError}: class AND
 * marker, because better-auth re-wraps hook errors.
 */
export function isAuthMailDeliveryError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_CHAIN_DEPTH && current instanceof Error; depth += 1) {
    if (
      current instanceof AuthMailDeliveryError ||
      current.message.includes("AUTH_MAIL_DELIVERY_FAILED")
    )
      return true;
    current = current.cause;
  }
  return false;
}

const mailFailureScope = new AsyncLocalStorage<{ failure: AuthMailDeliveryError | undefined }>();

/**
 * Run `fn` and report any auth-mail delivery failure raised inside it,
 * even one better-auth swallowed: several send paths (sign-up verification,
 * password-reset request) await the mail hook but log-and-drop its
 * rejection, so the throw alone can never reach the calling action. The
 * scope carries the failure out; `fn`'s own result and exceptions pass
 * through unchanged.
 */
export async function collectAuthMailFailure<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; mailFailure: AuthMailDeliveryError | undefined }> {
  const scope: { failure: AuthMailDeliveryError | undefined } = { failure: undefined };
  const result = await mailFailureScope.run(scope, fn);
  return { result, mailFailure: scope.failure };
}

const RECEIPT_RESPONSE_MAX_LENGTH = 200;

/** One line, whatever the server sent: control characters and line breaks become a space. */
function onOneLine(value: string): string {
  return value.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
}

/** A non-empty string field of the transport's result, or `undefined`. */
function textField(info: unknown, field: "messageId" | "response"): string | undefined {
  if (typeof info !== "object" || info === null) return undefined;
  const value = (info as Record<string, unknown>)[field];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * The stdout line for an accepted auth mail (ADR-0247). The Message-ID is
 * nodemailer's own (a random id at the sender's domain) and is written as it
 * is; the reply is the server's text, which may quote the recipient, so every
 * address shape in it is masked before it is cut. A missing value is `-`.
 * Never throws: a result this cannot read still leaves the line, with `-`.
 */
function authMailReceiptLine(info: unknown): string {
  let messageId = "-";
  let response = "-";
  try {
    const rawMessageId = textField(info, "messageId");
    if (rawMessageId !== undefined) messageId = onOneLine(rawMessageId) || "-";
    const rawResponse = textField(info, "response");
    if (rawResponse !== undefined) {
      response = `"${onOneLine(maskEmailAddresses(rawResponse)).slice(0, RECEIPT_RESPONSE_MAX_LENGTH)}"`;
    }
  } catch {
    response = "-";
  }
  return `auth mail accepted: message_id=${messageId} response=${response}`;
}

/** The suppression pre-flight seam (tests inject; production reads the ledger). */
export type IsEmailSuppressed = (email: string) => Promise<boolean>;

/**
 * Send one auth mail over the configured SMTP transport. Callers only exist
 * behind `isMailerConfigured()` gates, so an unset env here is a wiring bug.
 * A suppressed recipient throws {@link EmailSuppressedError} before any
 * SMTP submission (ADR-0124) — a refusal, not a transport failure, so it is
 * never captured to Sentry. A real transport failure IS captured (auth mail
 * failing silently is how a quota exhaustion goes unnoticed) and rethrown
 * as {@link AuthMailDeliveryError} with its reason, addresses masked, on
 * `cause` — calling surfaces map it to the `auth:errors.mailFailed` catalog message.
 * An accepted submission writes {@link authMailReceiptLine} on stdout; a
 * refusal and a failure write no such line.
 */
export async function sendAuthMail(
  mail: AuthMail,
  env: MailerEnv = process.env,
  isSuppressed: IsEmailSuppressed = (email) => isEmailSuppressed(getDb(), email),
): Promise<void> {
  const url = env.MW_SMTP_URL;
  const from = env.MW_SMTP_FROM;
  const isMailerUnconfigured = url === undefined || url === "" || from === undefined || from === "";
  if (isMailerUnconfigured) {
    throw new Error("sendAuthMail called without MW_SMTP_URL/MW_SMTP_FROM configured");
  }
  if (await isSuppressed(mail.to)) {
    throw new EmailSuppressedError(mail.to);
  }
  let info: unknown;
  try {
    info = await transporterFor(url).sendMail({ from, ...mail });
  } catch (error) {
    Sentry.captureException(error, {
      tags: { mail_path: "auth", ...smtpFailureTags(error) },
    });
    const failure = new AuthMailDeliveryError(error);
    const scope = mailFailureScope.getStore();
    if (scope !== undefined) scope.failure = failure;
    throw failure;
  }
  console.log(authMailReceiptLine(info));
}
