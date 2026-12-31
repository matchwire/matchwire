import { createHash } from "node:crypto";
import {
  candidateAuthAccounts,
  candidateAuthPasskeys,
  candidateAuthTwoFactors,
  candidateAuthUsers,
  candidateAuthVerifications,
  getDb,
  isEmailSuppressed,
  persons,
} from "@matchwire/db";
import { APIError } from "better-auth/api";
import { and, asc, desc, eq, gt, isNotNull } from "drizzle-orm";
import type { TFunction } from "i18next";
import { getFixedTForRequest } from "../i18n/i18next.server";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import {
  deletePhoneForPerson,
  type ResendPhoneResult,
  resendPhoneForPerson,
  type StartPhoneResult,
  startPhoneForPerson,
  verifyPhoneForPerson,
} from "../phone.server";
import { CANDIDATE_AUTH_BASE_PATH, getCandidateAuth } from "./candidate.server";
import {
  candidateSmsOtpSendState,
  getCandidateSmsChallenge,
  TWO_FACTOR_OTP_IDENTIFIER_PREFIX,
} from "./candidate-two-factor-challenge.server";
import {
  CANDIDATE_SMS_OTP_MAX_SENDS,
  CANDIDATE_SMS_OTP_PERIOD_MS,
  type CandidateSmsTwoFactorFailure,
  collectCandidateTwoFactorSms,
} from "./candidate-two-factor-sms.server";
import {
  collectAuthMailFailure,
  isAuthMailDeliveryError,
  isEmailSuppressedError,
  isMailerConfigured,
} from "./mailer.server";
import { RESET_PASSWORD_IDENTIFIER_PREFIX } from "./password-ban.server";
import { automaticSignIn, completeChallenge } from "./auth-attempt.server";
import { beginAccountOperation } from "./account-operation.server";
import {
  authAnswerAsksSecondFactor,
  authRouterRequest,
  bodylessRequest,
  cookiesOfAuthAnswer,
  countPageAction,
  refusedAuthAnswerAsError,
} from "./request-origin.server";
import type { CountedPageAction } from "./page-action-count.server";
import type { PasskeyRegistration } from "./passkey-registration";
import {
  CANDIDATE_RECENT_VERIFICATION_SECONDS,
  isRecentlyVerified,
  markPasswordVerifiedSession,
} from "./recent-verification.server";
import {
  rewriteTwoFactorRegistration,
  twoFactorStartAsksPassword,
} from "./two-factor-registration.server";
import { runWithSignUpReturnTo } from "./signup-continuation.server";

/**
 * Candidate sign-in/up action helpers: thin wrappers over the
 * better-auth server API that translate its refusals into the stable,
 * non-leaky form messages from the request-localized `auth` catalog.
 */

export type CandidateAuthActionResult =
  | { ok: true; headers: Headers; pendingVerification: boolean; twoFactorPending: boolean }
  | { ok: false; status: number; error: string };

/** The stable refusal shape the second-factor wrappers hand their callers. */
type CandidateRefusal = { ok: false; status: number; error: string };

/** A start refused for an empty password: the sentence belongs under the password field (D-216 (g)). */
type CandidateStartPasswordRefusal = {
  ok: false;
  status: number;
  error: string;
  field: "password";
};

/**
 * Where EVERY emailed verification link lands — the single
 * definition all three issuance points share (sign-up, the sendOnSignIn
 * self-recovery resend, and the explicit resend below). Landing on /signin
 * itself keeps the reader and the destination the same surface: better-auth
 * 302s here bare on success and appends `&error=<CODE>` on failure, so no
 * session gate can bury the code inside a returnTo.
 */
export const EMAIL_VERIFICATION_LANDING = "/signin?verified=1";

/** How long the OTP row parked for better-auth's verify-otp stays valid. */
const PARKED_OTP_TTL_MS = 60_000;

function isClientErrorStatus(status: number) {
  return status >= 400 && status < 500;
}

function refusalBody(error: unknown): { message: string; code: string; status: number } | null {
  if (!(error instanceof APIError)) return null;
  const body = (error.body ?? {}) as { message?: unknown; code?: unknown };
  const status = typeof error.statusCode === "number" ? error.statusCode : 400;
  return {
    message: typeof body.message === "string" ? body.message : "",
    code: typeof body.code === "string" ? body.code : "",
    status: isClientErrorStatus(status) ? status : 400,
  };
}

// Use an explicit namespace prefix (docs/i18n.md conversion recipe 3) and a static literal that i18next-cli can
// extract. `t` is already bound to the request locale. `extraMappings` is checked first so a calling surface can
// add mappings without polluting the shared table.
function refusal(
  t: TFunction,
  error: unknown,
  fallback: string,
  extraMappings: readonly { needle: string; label: string }[] = [],
): CandidateAuthActionResult {
  // Suppressed recipient (ADR-0124): the typed refusal — or its
  // `EMAIL_SUPPRESSED` marker surviving a framework re-wrap — maps to the
  // one catalog message BEFORE the APIError shape check, so a mail-hook
  // throw never falls through to a raw 500.
  if (isEmailSuppressedError(error)) {
    return { ok: false, status: 400, error: t("auth:errors.emailSuppressed") };
  }
  // Transport failure (timeout, refused connection): the mail never left, so
  // the honest answer is a retryable 502 — never a fake "sent" and never a
  // raw 500. Detected on the cause chain for the same re-wrap reason.
  if (isAuthMailDeliveryError(error)) {
    return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
  }
  const body = refusalBody(error);
  if (body === null) throw error; // non-refusal (network/db) → surface as 500
  const haystack = `${body.code} ${body.message}`;
  const mapped = [
    ...extraMappings,
    { needle: "EMAIL_SUPPRESSED", label: t("auth:errors.emailSuppressed") },
    { needle: "PASSWORD_REUSED_ACROSS_REALM", label: t("auth:errors.passwordReused") },
    // Subaddressed ("+"-tagged) email at sign-up, env-gated (ADR-0127).
    { needle: "EMAIL_SUBADDRESS_BANNED", label: t("auth:errors.emailSubaddressBanned") },
    { needle: "USER_ALREADY_EXISTS", label: t("auth:errors.emailTaken") },
    { needle: "already exists", label: t("auth:errors.emailTaken") },
    { needle: "INVALID_EMAIL_OR_PASSWORD", label: t("auth:errors.invalidCredentials") },
    { needle: "invalid email or password", label: t("auth:errors.invalidCredentials") },
    { needle: "PASSWORD_TOO_SHORT", label: t("auth:errors.passwordTooShort") },
    { needle: "password too short", label: t("auth:errors.passwordTooShort") },
    { needle: "EMAIL_NOT_VERIFIED", label: t("auth:errors.emailNotVerified") },
    { needle: "email is not verified", label: t("auth:errors.emailNotVerified") },
  ].find(({ needle }) => haystack.toLowerCase().includes(needle.toLowerCase()));
  return { ok: false, status: body.status, error: mapped?.label ?? fallback };
}

/** The answer of a page action whose count the router has used up. */
function refusedByCount(t: TFunction): CandidateRefusal {
  return { ok: false, status: 429, error: t("auth:errors.rateLimited") };
}

/**
 * Count a page action in the candidate realm's router. `null` lets the
 * action go on. Otherwise the page's answer: 429 when the address has used
 * up its count, and 403 with `refusedSentence`, the action's own sentence
 * for a refusal, when the router refused the request itself.
 */
async function candidateCountRefusal(
  t: TFunction,
  request: Request,
  action: CountedPageAction,
  refusedSentence: string,
): Promise<CandidateRefusal | null> {
  const count = await countPageAction(
    getCandidateAuth(),
    request,
    CANDIDATE_AUTH_BASE_PATH,
    action,
  );
  if (count === "used-up") return refusedByCount(t);
  if (count === "refused") return { ok: false, status: 403, error: refusedSentence };
  return null;
}

/**
 * Email+password sign-up; auto-signs-in unless email verification gates it.
 * The request goes to the auth library's router, as the password sign-in's
 * does, so the router counts the sign-up by address together with the
 * endpoint's own. When the router refuses, the answer is 429 with the
 * sentence the sign-in link uses, and no account is read or written.
 * Callers with a pre-validated returnTo pass it through
 * `options.verificationCallbackURL` (the same seam `signInCandidate` has) so
 * the SMTP-mode verification link keeps the deep link on its landing, and
 * through `options.returnTo` so the existing-account notice mail — sent by
 * the hook that learns the address is taken — keeps it too.
 */
export async function signUpCandidate(
  request: Request,
  input: { email: string; password: string },
  options: { verificationCallbackURL?: string; returnTo?: string | null } = {},
): Promise<CandidateAuthActionResult> {
  const t = getFixedTForRequest(request);
  // callbackURL: where the SMTP-mode verification link lands after
  // /verify-email — without it the emailed link would end on raw JSON.
  // `name: ""` — better-auth requires the key but accepts the empty
  // string (the magic-link first registration already signs up this
  // way); the display name enters via profile manual input.
  const authRequest = authRouterRequest(request, `${CANDIDATE_AUTH_BASE_PATH}/sign-up/email`, {
    ...input,
    name: "",
    callbackURL: options.verificationCallbackURL ?? EMAIL_VERIFICATION_LANDING,
  });
  // The realm's hook begins the account operation on the request the
  // library hands it, which is this one: one sign-up has one start.
  beginAccountOperation(authRequest, "candidate_created", "signup");
  // Suppressed address pre-flight (ADR-0124): with SMTP on, sign-up hinges
  // on a verification mail that cannot be delivered — refuse up front with
  // the honest message instead of creating an unverifiable account.
  if (isMailerConfigured() && (await isEmailSuppressed(getDb(), input.email))) {
    return { ok: false, status: 400, error: t("auth:errors.emailSuppressed") };
  }
  try {
    // better-auth awaits the verification/notice mail but log-and-drops its
    // rejection, so a dead SMTP would otherwise report "verification sent"
    // with nothing on the way — the collector carries the failure out.
    const { result: answer, mailFailure } = await runWithSignUpReturnTo(
      options.returnTo ?? null,
      () => collectAuthMailFailure(() => getCandidateAuth().handler(authRequest)),
    );
    if (answer.status === 429) return refusedByCount(t);
    if (!answer.ok) throw await refusedAuthAnswerAsError(answer);
    if (mailFailure !== undefined) {
      return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
    }
    const { token } = (await answer.json()) as { token?: string | null };
    // With SMTP-gated verification on, sign-up creates no session yet.
    return {
      ok: true,
      headers: cookiesOfAuthAnswer(answer),
      pendingVerification: token === null,
      // A just-created account cannot have two-factor enabled.
      twoFactorPending: false,
    };
  } catch (error) {
    return refusal(t, error, t("auth:errors.signUpFailed"));
  }
}

/**
 * Email+password sign-in with a password the person typed on `/signin`. The
 * request goes to the auth library's router, as the sign-in link's does, so
 * the router counts the attempt by address together with the endpoint's own.
 * When the router refuses, the answer is 429 with the sentence the sign-in
 * link uses, before any account is read.
 *
 * The body always carries a `callbackURL`: an unverified attempt triggers
 * the `sendOnSignIn` self-recovery resend, and that mail's link would land
 * on better-auth's default `/` without one. Callers with a pre-validated
 * returnTo pass it through `options.verificationCallbackURL` (the /signin
 * action composes it with `withReturnTo`); the success redirect stays the
 * caller's own.
 */
export async function signInCandidate(
  request: Request,
  input: { email: string; password: string },
  options: { verificationCallbackURL?: string } = {},
): Promise<CandidateAuthActionResult> {
  const t = getFixedTForRequest(request);
  try {
    const answer = await getCandidateAuth().handler(
      authRouterRequest(request, `${CANDIDATE_AUTH_BASE_PATH}/sign-in/email`, {
        ...input,
        callbackURL: options.verificationCallbackURL ?? EMAIL_VERIFICATION_LANDING,
      }),
    );
    if (answer.status === 429) {
      return { ok: false, status: 429, error: t("auth:errors.rateLimited") };
    }
    if (!answer.ok) throw await refusedAuthAnswerAsError(answer);
    return {
      ok: true,
      headers: cookiesOfAuthAnswer(answer),
      pendingVerification: false,
      twoFactorPending: authAnswerAsksSecondFactor(await answer.json()),
    };
  } catch (error) {
    return refusal(t, error, t("auth:errors.signInFailed"));
  }
}

/**
 * The sign-in the product makes itself, with the password a person set a
 * moment ago behind a mailed link. Nobody can try a password here, so it
 * calls the server API directly and is not counted: a count could refuse a
 * person who has just set a password.
 */
export async function signInCandidateWithPasswordJustSet(
  request: Request,
  input: { email: string; password: string },
): Promise<CandidateAuthActionResult> {
  const t = getFixedTForRequest(request);
  try {
    const { headers, response } = await getCandidateAuth().api.signInEmail({
      body: { ...input, callbackURL: EMAIL_VERIFICATION_LANDING },
      headers: request.headers,
      request: bodylessRequest(request),
      asResponse: false,
      returnHeaders: true,
    });
    return {
      ok: true,
      headers,
      pendingVerification: false,
      twoFactorPending: authAnswerAsksSecondFactor(response),
    };
  } catch (error) {
    return refusal(t, error, t("auth:errors.signInFailed"));
  }
}

/**
 * Resend the verification mail to a typed address (only reachable when SMTP
 * is configured). better-auth's signed-out answer is uniform by design —
 * `{ status: true }` behind a 500ms constant-time floor whether the address
 * is unregistered, already verified, or pending (the real send happens only
 * for a registered-unverified user) — so this surface adds no existence
 * oracle. The two honest refusals are both registration-independent: the
 * suppression pre-flight (ADR-0124) and a transport failure — never a fake
 * "sent". `options.verificationCallbackURL` carries a pre-validated
 * returnTo-composed landing, exactly like the sign-in/up seams — derived
 * from the typed form alone, never from account state. The router counts
 * the request by address first; a refused one reads nothing and sends no
 * mail.
 */
export async function sendCandidateVerificationEmail(
  request: Request,
  input: { email: string },
  options: { verificationCallbackURL?: string } = {},
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const t = getFixedTForRequest(request);
  const countRefusal = await candidateCountRefusal(
    t,
    request,
    "send-verification-email",
    t("auth:errors.signInFailed"),
  );
  if (countRefusal !== null) return countRefusal;
  if (await isEmailSuppressed(getDb(), input.email)) {
    return { ok: false, status: 400, error: t("auth:errors.emailSuppressed") };
  }
  try {
    // The signed-out path rethrows a send failure after its floor, but ride
    // the collector anyway — one posture for every auth-mail caller.
    const { mailFailure } = await collectAuthMailFailure(() =>
      getCandidateAuth().api.sendVerificationEmail({
        body: {
          email: input.email,
          callbackURL: options.verificationCallbackURL ?? EMAIL_VERIFICATION_LANDING,
        },
        headers: request.headers,
        request: bodylessRequest(request),
        asResponse: false,
      }),
    );
    if (mailFailure !== undefined) {
      return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
    }
    return { ok: true };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.signInFailed"));
    if (result.ok) return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
    return result;
  }
}

/**
 * Whether the person's candidate auth user holds a credential (password)
 * account: a candidate who signed up through an emailed link or a social
 * sign-in holds no password to change — the security tab shows an
 * explanation instead of the form. Password creation for them (better-auth
 * setPassword) is an explicit non-goal.
 */
export async function hasCandidateCredential(personId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: candidateAuthAccounts.id })
    .from(candidateAuthAccounts)
    .innerJoin(candidateAuthUsers, eq(candidateAuthAccounts.userId, candidateAuthUsers.id))
    .where(
      and(
        eq(candidateAuthUsers.personId, personId),
        eq(candidateAuthAccounts.providerId, "credential"),
        isNotNull(candidateAuthAccounts.password),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Whether a two-factor start by this request's session asks for the
 * password (docs/decisions/0273): true for a password holder who is not
 * let through by the one rule the start's write reads, false for a person
 * with no password. Both start faces draw the field by it, and the start
 * itself refuses an empty password by it.
 */
export async function candidateTwoFactorStartAsksPassword(request: Request): Promise<boolean> {
  return twoFactorStartAsksPassword(getCandidateAuth(), request, {
    withinSeconds: CANDIDATE_RECENT_VERIFICATION_SECONDS,
    allowPasswordless: true,
  });
}

/**
 * How a passkey registration by this request's session stands
 * (docs/decisions/0273): `ready` when the session was verified a moment ago —
 * the same rule and length the realm's before-hook refuses a registration by
 * — otherwise `password` for a password holder and `signInAgain` for a
 * person with no password.
 */
export async function candidatePasskeyRegistration(
  request: Request,
  personId: string,
): Promise<PasskeyRegistration> {
  const session = await getCandidateAuth().api.getSession({ headers: request.headers });
  // `lastVerifiedAt` is the realm's additional field, which the widened type omits.
  const verified = session?.session as { lastVerifiedAt?: unknown } | undefined;
  if (isRecentlyVerified(verified, CANDIDATE_RECENT_VERIFICATION_SECONDS)) return "ready";
  return (await hasCandidateCredential(personId)) ? "password" : "signInAgain";
}

/** A refusal of the passkey section's password, bound to its field when the password is what failed. */
type CandidatePasskeyPasswordRefusal = CandidateRefusal & { field?: "passkeyPassword" };

/**
 * The passkey section's password (docs/decisions/0273): a password holder
 * whose session is no longer recent types the current password, and an
 * accepted one sets the session's last-verified time, so the registration
 * that follows is let through. A person with no password has nothing to
 * type; an empty or wrong password is refused under the field and leaves the
 * time alone. No new session is made.
 */
export async function confirmCandidatePasskeyPassword(
  request: Request,
  input: { password: string; personId: string },
): Promise<{ ok: true } | CandidatePasskeyPasswordRefusal> {
  const t = getFixedTForRequest(request);
  if (!(await hasCandidateCredential(input.personId))) {
    return { ok: false, status: 400, error: t("common:error.invalidSubmission") };
  }
  if (input.password === "") {
    return {
      ok: false,
      status: 400,
      error: t("auth:errors.passwordRequired"),
      field: "passkeyPassword",
    };
  }
  try {
    await getCandidateAuth().api.verifyPassword({
      body: { password: input.password },
      headers: request.headers,
    });
  } catch (error) {
    // A wrong password is the field's own refusal; any other refusal is the
    // section's failure sentence, and anything that is not a refusal (the
    // database, the network) surfaces as a 500.
    const body = refusalBody(error);
    if (body === null) throw error;
    if (body.code === "INVALID_PASSWORD") {
      return {
        ok: false,
        status: 400,
        error: t("auth:errors.currentPasswordInvalid"),
        field: "passkeyPassword",
      };
    }
    return { ok: false, status: body.status, error: t("auth:security.passkeyAddFailed") };
  }
  await markPasswordVerifiedSession(getCandidateAuth(), { request: request.headers });
  return { ok: true };
}

/**
 * Whether deleting the phone number from the account tab asks for the
 * password (docs/decisions/0273, decision 8; D-015): the number is the
 * channel the second factor's codes go to, so deleting it turns two-factor
 * off, and turning two-factor off asks a password holder even when the
 * session is recent. Read from the account alone; the tab draws the field by
 * it and the delete refuses an empty password by it.
 */
export async function candidatePhoneDeleteAsksPassword(personId: string): Promise<boolean> {
  const [twoFactorOn, holdsPassword] = await Promise.all([
    isCandidateTwoFactorEnabled(personId),
    hasCandidateCredential(personId),
  ]);
  return twoFactorOn && holdsPassword;
}

/** A refusal of the phone delete, bound to the confirm's password field when the password is what failed. */
type CandidatePhoneDeleteRefusal = CandidateRefusal & { field?: "password" };

/**
 * The account tab's phone delete: asked by
 * {@link candidatePhoneDeleteAsksPassword}, an empty password is refused under
 * the field and a wrong one too, and nothing is deleted. A password that is
 * sent by a password holder is checked even when the delete does not ask, so
 * what a person types is never silently ignored. The delete itself is the one
 * transaction that also turns two-factor off; an accepted password sets the
 * session's last-verified time. No new session is made.
 */
export async function deleteCandidatePhone(
  request: Request,
  input: { personId: string; password: string },
): Promise<{ ok: true } | CandidatePhoneDeleteRefusal> {
  const t = getFixedTForRequest(request);
  const asks = await candidatePhoneDeleteAsksPassword(input.personId);
  if (asks && input.password === "") {
    return { ok: false, status: 400, error: t("auth:errors.passwordRequired"), field: "password" };
  }
  const checks = input.password !== "" && (asks || (await hasCandidateCredential(input.personId)));
  if (checks) {
    try {
      await getCandidateAuth().api.verifyPassword({
        body: { password: input.password },
        headers: request.headers,
      });
    } catch (error) {
      // A wrong password is the field's own refusal; any other refusal is the
      // row's failure sentence, and anything that is not a refusal (the
      // database, the network) surfaces as a 500.
      const body = refusalBody(error);
      if (body === null) throw error;
      if (body.code === "INVALID_PASSWORD") {
        return {
          ok: false,
          status: 400,
          error: t("auth:errors.currentPasswordInvalid"),
          field: "password",
        };
      }
      return { ok: false, status: 400, error: t("auth:errors.totpDisableFailed") };
    }
  }
  await deletePhoneForPerson(input.personId);
  if (checks) await markPasswordVerifiedSession(getCandidateAuth(), { request: request.headers });
  return { ok: true };
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
}

/**
 * Self-service password change: the candidate-realm twin of
 * `changeStaffPassword` — `revokeOtherSessions` fixed true (the current session is rotated; the
 * returned headers MUST reach the browser), and ADR-0098's cross-realm ban
 * refusal mapped to the stable message. The router counts the request by
 * address before this action reads an account or checks a field. The page
 * has read the caller's own session by then and refused an empty field.
 */
export async function changeCandidatePassword(
  request: Request,
  input: ChangePasswordInput,
): Promise<{ ok: true; headers: Headers } | { ok: false; status: number; error: string }> {
  const t = getFixedTForRequest(request);
  const countRefusal = await candidateCountRefusal(
    t,
    request,
    "change-password",
    t("auth:errors.passwordChangeFailed"),
  );
  if (countRefusal !== null) return countRefusal;
  if (input.currentPassword === "" || input.newPassword === "") {
    return { ok: false, status: 400, error: t("auth:errors.passwordFieldsRequired") };
  }
  if (input.newPassword === input.currentPassword) {
    // Same-password "change" is a no-op better-auth would accept — refuse
    // (mirrors the staff helper; keeps the two realms' behavior identical).
    return { ok: false, status: 400, error: t("auth:errors.passwordSameAsCurrent") };
  }
  try {
    const { headers } = await getCandidateAuth().api.changePassword({
      body: {
        currentPassword: input.currentPassword,
        newPassword: input.newPassword,
        revokeOtherSessions: true,
      },
      headers: request.headers,
      request: bodylessRequest(request),
      asResponse: false,
      returnHeaders: true,
    });
    return { ok: true, headers };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.passwordChangeFailed"), [
      // better-auth's INVALID_PASSWORD (wrong currentPassword) — targeted
      // copy; the shared table's message mentions an email field this form
      // does not have.
      { needle: "INVALID_PASSWORD", label: t("auth:errors.currentPasswordInvalid") },
    ]);
    if (result.ok) return { ok: false, status: 400, error: t("auth:errors.passwordChangeFailed") };
    return result;
  }
}

/**
 * Plugin endpoints, narrowly typed (present by construction — the twoFactor
 * and passkey plugins are unconditional on this instance, but the widened
 * options type erases their endpoint inference; the staff realm's pattern).
 * `password` is optional end-to-end: `allowPasswordless: true` lets
 * better-auth skip the re-entry only for accounts with no credential.
 */
interface CandidatePluginApi {
  sendTwoFactorOTP: (input: {
    body: Record<string, never>;
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers; response: unknown }>;
  verifyTwoFactorOTP: (input: {
    body: { code: string };
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers; response: unknown }>;
  verifyBackupCode: (input: {
    body: { code: string };
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers; response: unknown }>;
  disableTwoFactor: (input: {
    body: { password?: string };
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers; response: unknown }>;
  viewBackupCodes: (input: {
    body: { userId: string };
  }) => Promise<{ status: boolean; backupCodes: string[] }>;
  deletePasskey: (input: { body: { id: string }; headers: Headers }) => Promise<unknown>;
}

const pluginApi = () => getCandidateAuth().api as unknown as CandidatePluginApi;

/** The enrolled backup codes, or none when unavailable. Never throws. */
async function readCandidateBackupCodes(personId: string | undefined): Promise<string[]> {
  if (personId === undefined) return [];
  try {
    const [row] = await getDb()
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId))
      .limit(1);
    if (row === undefined) return [];
    const { backupCodes } = await pluginApi().viewBackupCodes({ body: { userId: row.id } });
    return backupCodes;
  } catch {
    return [];
  }
}

/**
 * Turn 2FA off (credential holders re-confirm their password). Rotates the
 * session too; the new session keeps the old one's last-verified time, and a
 * password that was accepted sets it to now.
 */
export async function disableCandidateTwoFactor(
  request: Request,
  input: { password?: string },
): Promise<{ ok: true; headers: Headers } | CandidateRefusal> {
  const t = getFixedTForRequest(request);
  try {
    const { headers } = await pluginApi().disableTwoFactor({
      body:
        input.password === undefined || input.password === "" ? {} : { password: input.password },
      headers: request.headers,
      returnHeaders: true,
    });
    // A password holder typed the password and it was accepted: the session
    // this answer's cookie names was verified just now. A person without a
    // password typed nothing that was checked, and keeps the time carried
    // over from the session that was replaced.
    await markPasswordVerifiedSession(getCandidateAuth(), { response: headers });
    return { ok: true, headers };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.totpDisableFailed"));
    if (result.ok) return { ok: false, status: 400, error: t("auth:errors.totpDisableFailed") };
    return result;
  }
}

/**
 * The sign-in challenge is for a person who is not signed in yet: the
 * sign-in page sends a signed-in person away before it draws one. The
 * library's verify-otp, send-otp and backup-code verify prefer a signed-in
 * session over the pending cookie, and its verify-otp then turns two-factor
 * on for that session without reading the registration row, so a request
 * carrying both would turn the session's two-factor on around the start
 * (docs/decisions/0273, decision 9). The challenge verbs refuse such a
 * request with their own uniform answer.
 */
async function isSignedInCandidate(request: Request): Promise<boolean> {
  return (await candidateSmsEnrollKey(request)) !== null;
}

/**
 * Complete the 2FA step with a one-time backup code. Deliberately NOT the
 * shared refusal mapper: better-auth distinguishes invalid / consumed /
 * not-enrolled by status and code, and mirroring any of that would hand a
 * prober an existence oracle. Every APIError collapses to ONE generic
 * message with a FIXED 400 (staff-identical posture).
 */
export async function verifyCandidateBackupCode(
  request: Request,
  input: { code: string },
): Promise<{ ok: true; headers: Headers } | CandidateRefusal> {
  const t = getFixedTForRequest(request);
  if (await isSignedInCandidate(request)) {
    return { ok: false, status: 400, error: t("auth:errors.backupCodeInvalid") };
  }
  try {
    const { headers } = await completeChallenge(request, () =>
      pluginApi().verifyBackupCode({
        body: { code: input.code },
        headers: request.headers,
        returnHeaders: true,
      }),
    );
    return { ok: true, headers };
  } catch (error) {
    if (!(error instanceof APIError)) throw error;
    return { ok: false, status: 400, error: t("auth:errors.backupCodeInvalid") };
  }
}

/**
 * SMS-OTP refusal mapping. Expiry and attempt exhaustion are
 * surfaced with their own copy — on the challenge lane the pending cookie
 * already proves 2FA exists, so naming them opens no oracle; a missing or
 * forged pending cookie stays on the uniform invalid-code message.
 */
const smsOtpRefusalMappings = (t: TFunction) => [
  { needle: "OTP_HAS_EXPIRED", label: t("auth:errors.smsCodeExpired") },
  { needle: "otp has expired", label: t("auth:errors.smsCodeExpired") },
  { needle: "TOO_MANY_ATTEMPTS", label: t("auth:errors.smsTooManyAttempts") },
  { needle: "too many attempts", label: t("auth:errors.smsTooManyAttempts") },
  { needle: "TEMPORARILY_LOCKED", label: t("auth:errors.twoFactorLocked") },
  { needle: "temporarily locked", label: t("auth:errors.twoFactorLocked") },
  { needle: "invalid two factor", label: t("auth:errors.smsCodeInvalid") },
  { needle: "invalid code", label: t("auth:errors.smsCodeInvalid") },
  { needle: "otp", label: t("auth:errors.smsCodeInvalid") },
];

/** HTTP status per SMS send failure: caps 429, delivery faults 502, else 400. */
function smsSendFailureStatus(failure: CandidateSmsTwoFactorFailure | "resend_exhausted"): number {
  if (failure === "daily_limit_exceeded" || failure === "resend_exhausted") return 429;
  if (failure === "send_transient" || failure === "send_permanent") return 502;
  return 400;
}

/** Translated refusal for one send-failure code; `reason` keeps the code. */
function smsSendRefusal(
  t: TFunction,
  failure: CandidateSmsTwoFactorFailure | "resend_exhausted",
): CandidateSmsSendRefusal {
  return {
    ok: false,
    status: smsSendFailureStatus(failure),
    // The code doubles as the catalog key (the phone lane's idiom).
    error: t(`auth:twoFactorSms.error.${failure}`),
    reason: failure,
  };
}

/** A refused SMS send: translated copy plus the machine-readable code. */
export type CandidateSmsSendRefusal = {
  ok: false;
  status: number;
  error: string;
  reason: CandidateSmsTwoFactorFailure | "resend_exhausted";
};

/** The signed-in session's better-auth OTP key, or null when signed out. */
async function candidateSmsEnrollKey(request: Request): Promise<string | null> {
  const session = await getCandidateAuth().api.getSession({ headers: request.headers });
  if (session === null) return null;
  return `${session.user.id}!${session.session.id}`;
}

/**
 * The start pass (docs/decisions/0273, decision 9): the steps after the
 * start of SMS registration — the number, a resend, the activation — answer
 * only the session that passed the start, for this long after it. The start
 * is where the password, a recent verification or the absence of a password
 * is checked; nothing after it checks again, and the library's verify-otp
 * turns two-factor on for any signed-in session without reading the
 * registration row. The registration row alone cannot stand in: it is one
 * per account and outlives a start that was left (skip, a closed dialog,
 * another device). Thirty minutes is the staff setup seal's length: the
 * first code's ten minutes and its resends fit inside it.
 */
const CANDIDATE_SMS_ENROLL_START_PASS_MS = 30 * 60_000;

/**
 * The pass lives in the realm's verification table under this prefix plus
 * the SMS code rows' own `<userId>!<sessionId>` key; its value is the id of
 * the registration row the start wrote, so a start from another session,
 * which replaces that row, ends this session's pass.
 */
export const CANDIDATE_SMS_ENROLL_START_PASS_PREFIX = "sms-enroll-start:";

/** The refusal of a step whose session has not passed the start. */
export type CandidateSmsEnrollNotStarted = {
  ok: false;
  status: 403;
  error: string;
  /** The face that answers: the start face, never a phone stage. */
  twoFactorStage: "start";
};

function smsEnrollNotStarted(t: TFunction): CandidateSmsEnrollNotStarted {
  return {
    ok: false,
    status: 403,
    error: t("common:error.invalidSubmission"),
    twoFactorStage: "start",
  };
}

/**
 * Write this session's start pass, naming the registration row the start
 * just wrote. Starting again replaces the pass. False when there is no
 * session or no row — the start then fails instead of going on.
 */
async function writeCandidateSmsEnrollStartPass(request: Request): Promise<boolean> {
  const key = await candidateSmsEnrollKey(request);
  if (key === null) return false;
  const userId = key.slice(0, key.indexOf("!"));
  const db = getDb();
  const [registration] = await db
    .select({ id: candidateAuthTwoFactors.id })
    .from(candidateAuthTwoFactors)
    .where(eq(candidateAuthTwoFactors.userId, userId))
    .limit(1);
  if (registration === undefined) return false;
  const identifier = `${CANDIDATE_SMS_ENROLL_START_PASS_PREFIX}${key}`;
  await db.transaction(async (tx) => {
    await tx
      .delete(candidateAuthVerifications)
      .where(eq(candidateAuthVerifications.identifier, identifier));
    await tx.insert(candidateAuthVerifications).values({
      identifier,
      value: registration.id,
      expiresAt: new Date(Date.now() + CANDIDATE_SMS_ENROLL_START_PASS_MS),
    });
  });
  return true;
}

/**
 * The one reading of the start pass: this session holds an unexpired pass,
 * the pass names the account's one registration row, and two-factor is off.
 * Every step after the start asks this before it sends or writes anything.
 */
async function hasPassedCandidateSmsEnrollStart(request: Request): Promise<boolean> {
  const key = await candidateSmsEnrollKey(request);
  if (key === null) return false;
  const userId = key.slice(0, key.indexOf("!"));
  const db = getDb();
  const [pass] = await db
    .select({ registrationId: candidateAuthVerifications.value })
    .from(candidateAuthVerifications)
    .where(
      and(
        eq(
          candidateAuthVerifications.identifier,
          `${CANDIDATE_SMS_ENROLL_START_PASS_PREFIX}${key}`,
        ),
        gt(candidateAuthVerifications.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(candidateAuthVerifications.createdAt))
    .limit(1);
  if (pass === undefined) return false;
  const account = await db
    .select({
      enabled: candidateAuthUsers.twoFactorEnabled,
      registrationId: candidateAuthTwoFactors.id,
    })
    .from(candidateAuthUsers)
    .leftJoin(candidateAuthTwoFactors, eq(candidateAuthTwoFactors.userId, candidateAuthUsers.id))
    .where(eq(candidateAuthUsers.id, userId));
  // Exactly one row: two registration rows (starts that raced) name no one
  // row, and the next start replaces both.
  const [only] = account;
  return (
    account.length === 1 &&
    only !== undefined &&
    only.enabled !== true &&
    only.registrationId === pass.registrationId
  );
}

/**
 * Begin SMS 2FA registration. The enrollment writes the
 * second-factor row and mints the one-time backup codes (withheld here —
 * they ride the ACTIVATION response); with a verified number on
 * file the liveness code goes out immediately (D-018 — the number is about
 * to become a lock, so try the key first), otherwise the caller renders the
 * input stage and the code rides the phone-verification lane.
 */
export async function startCandidateSmsTwoFactor(
  request: Request,
  input: {
    password?: string;
    /**
     * Whether the sent form carried a password field at all. It only picks
     * the sentence of a refusal for an empty password; whether the password
     * is asked is the session's to decide.
     */
    passwordFieldSent?: boolean;
    personId: string;
  },
): Promise<
  | { ok: true; stage: "code"; phone: string; expiresAt: string }
  | { ok: true; stage: "input" }
  | CandidateSmsSendRefusal
  | CandidateRefusal
  | CandidateStartPasswordRefusal
  | CandidateSmsEnrollNotStarted
> {
  const t = getFixedTForRequest(request);
  // A person whose two-factor is on has nothing to start: starting over
  // would replace the registration row and void the backup codes they hold,
  // with or without a password (docs/decisions/0273).
  if (await isCandidateTwoFactorEnabled(input.personId)) {
    return { ok: false, status: 400, error: t("common:error.invalidSubmission") };
  }
  // The password is asked by the session's own state, never by the face that
  // sent: a face drawn while the session was recent may send after it is not.
  if (
    (input.password === undefined || input.password === "") &&
    (await candidateTwoFactorStartAsksPassword(request))
  ) {
    return {
      ok: false,
      status: 400,
      field: "password",
      error:
        input.passwordFieldSent === true
          ? t("auth:errors.passwordRequired")
          : t("auth:errors.passwordRecheckNeeded"),
    };
  }
  try {
    // The registration row 1.6's enable wrote (secret never disclosed,
    // backup codes withheld, `verified: false`), written here since 1.7
    // (two-factor-registration.server.ts says why); verify-otp keeps the
    // `twoFactorEnabled` flip.
    await rewriteTwoFactorRegistration(getCandidateAuth(), request, {
      password: input.password,
      allowPasswordless: true,
      // A person not yet registered, verified a moment ago, is not asked
      // for the password again.
      skipPasswordWithinSeconds: CANDIDATE_RECENT_VERIFICATION_SECONDS,
    });
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.totpEnableFailed"));
    if (result.ok) return { ok: false, status: 400, error: t("auth:errors.totpEnableFailed") };
    return result;
  }
  // Before the registered number's code goes out: that send is a step after
  // the start and reads the pass like the others.
  if (!(await writeCandidateSmsEnrollStartPass(request))) {
    return { ok: false, status: 400, error: t("auth:errors.totpEnableFailed") };
  }
  const [person] = await getDb()
    .select({ phone: persons.phone })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (person?.phone == null) {
    return { ok: true, stage: "input" };
  }
  const sent = await sendCandidateSmsEnrollCode(request);
  if (!sent.ok) return sent;
  return { ok: true, stage: "code", phone: person.phone, expiresAt: sent.expiresAt };
}

/**
 * Send (or resend) the enrollment liveness code to the registered number.
 * The per-enrollment send cap mirrors the phone lane's resend calibration;
 * the send-otp endpoint itself swallows delivery refusals, so the collector
 * carries them out (R8 — never a silent nothing-arrived).
 */
export async function sendCandidateSmsEnrollCode(
  request: Request,
): Promise<
  | { ok: true; expiresAt: string }
  | CandidateSmsSendRefusal
  | CandidateRefusal
  | CandidateSmsEnrollNotStarted
> {
  const t = getFixedTForRequest(request);
  if (!(await hasPassedCandidateSmsEnrollStart(request))) return smsEnrollNotStarted(t);
  const key = await candidateSmsEnrollKey(request);
  if (key === null) {
    return { ok: false, status: 401, error: t("auth:errors.smsCodeInvalid") };
  }
  const sendState = await candidateSmsOtpSendState(key);
  if (sendState.sends >= CANDIDATE_SMS_OTP_MAX_SENDS) {
    return smsSendRefusal(t, "resend_exhausted");
  }
  try {
    const { smsFailure } = await collectCandidateTwoFactorSms(() =>
      pluginApi().sendTwoFactorOTP({ body: {}, headers: request.headers, returnHeaders: true }),
    );
    if (smsFailure !== undefined) return smsSendRefusal(t, smsFailure);
    // The window end is the OTP row's own expiry (the value verification
    // enforces); the local clock is only the no-row fallback.
    const after = await candidateSmsOtpSendState(key);
    return {
      ok: true,
      expiresAt:
        after.expiresAt ?? new Date(Date.now() + CANDIDATE_SMS_OTP_PERIOD_MS).toISOString(),
    };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.smsCodeInvalid"), smsOtpRefusalMappings(t));
    if (result.ok) return { ok: false, status: 400, error: t("auth:errors.smsCodeInvalid") };
    return result;
  }
}

/**
 * Complete SMS 2FA registration with the code sent to the REGISTERED number
 * (the D-018 liveness lane). better-auth's verify-otp flips twoFactorEnabled
 * and ROTATES the session — the returned headers MUST reach the browser.
 * The backup codes minted at start ride back here, once (D-021).
 */
export async function activateCandidateSmsTwoFactor(
  request: Request,
  input: { code: string; personId: string },
): Promise<
  | { ok: true; headers: Headers; backupCodes: string[] }
  | CandidateRefusal
  | CandidateSmsEnrollNotStarted
> {
  const t = getFixedTForRequest(request);
  if (!(await hasPassedCandidateSmsEnrollStart(request))) return smsEnrollNotStarted(t);
  return await verifyCandidateSmsEnrollCode(request, t, input);
}

/** verify-otp for an enrollment whose session the caller has already checked. */
async function verifyCandidateSmsEnrollCode(
  request: Request,
  t: TFunction,
  input: { code: string; personId: string },
): Promise<{ ok: true; headers: Headers; backupCodes: string[] } | CandidateRefusal> {
  try {
    const { headers } = await pluginApi().verifyTwoFactorOTP({
      body: { code: input.code },
      headers: request.headers,
      returnHeaders: true,
    });
    return { ok: true, headers, backupCodes: await readCandidateBackupCodes(input.personId) };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.smsCodeInvalid"), smsOtpRefusalMappings(t));
    if (result.ok) return { ok: false, status: 400, error: t("auth:errors.smsCodeInvalid") };
    return result;
  }
}

/**
 * One confirmation verifies the new number and activates the second factor. The auth
 * library completes activation and rotates the session. If activation fails after phone
 * verification, allow another attempt through the registered-number flow.
 */
export async function activateCandidateSmsTwoFactorWithNewNumber(
  request: Request,
  input: { code: string; personId: string },
): Promise<
  | { ok: true; headers: Headers; backupCodes: string[] }
  | CandidateRefusal
  | CandidateSmsEnrollNotStarted
> {
  const t = getFixedTForRequest(request);
  // Before the phone code is consumed: a pending request opened from the
  // account tab also routes here, and the person never started.
  if (!(await hasPassedCandidateSmsEnrollStart(request))) return smsEnrollNotStarted(t);
  const phoneResult = await verifyPhoneForPerson({ personId: input.personId, code: input.code });
  if (!phoneResult.ok) {
    const label =
      phoneResult.error === "attempts_exhausted"
        ? t("auth:errors.smsTooManyAttempts")
        : phoneResult.error === "expired" || phoneResult.error === "no_active_request"
          ? t("auth:errors.smsCodeExpired")
          : t("auth:errors.smsCodeInvalid");
    return { ok: false, status: 400, error: label };
  }
  const key = await candidateSmsEnrollKey(request);
  if (key === null) {
    return { ok: false, status: 401, error: t("auth:errors.smsCodeInvalid") };
  }
  const code = input.code.trim();
  const hashed = createHash("sha256").update(code).digest("base64url");
  await getDb()
    .insert(candidateAuthVerifications)
    .values({
      identifier: `${TWO_FACTOR_OTP_IDENTIFIER_PREFIX}${key}`,
      value: `${hashed}:0`,
      expiresAt: new Date(Date.now() + PARKED_OTP_TTL_MS),
    });
  return await verifyCandidateSmsEnrollCode(request, t, { code, personId: input.personId });
}

/**
 * Send the code to a number typed on the enrollment's input stage: the
 * phone-verification lane, for a session that passed the start only.
 */
export async function startCandidateSmsEnrollPhone(
  request: Request,
  input: { personId: string; callingCode: string; nationalNumber: string; contactUse: boolean },
): Promise<StartPhoneResult | CandidateSmsEnrollNotStarted> {
  if (!(await hasPassedCandidateSmsEnrollStart(request))) {
    return smsEnrollNotStarted(getFixedTForRequest(request));
  }
  return await startPhoneForPerson(input);
}

/** Resend the input stage's code, for a session that passed the start only. */
export async function resendCandidateSmsEnrollPhone(
  request: Request,
  personId: string,
): Promise<ResendPhoneResult | CandidateSmsEnrollNotStarted> {
  if (!(await hasPassedCandidateSmsEnrollStart(request))) {
    return smsEnrollNotStarted(getFixedTForRequest(request));
  }
  return await resendPhoneForPerson(personId);
}

/** The settings tab's server-derived enrollment resume view. */
export interface CandidateSmsEnrollmentView {
  stage: "code";
  sentTo: string;
  expiresAt: string;
}

/**
 * The in-flight SMS enrollment behind this session, or null. Server-derived
 * so a reload during the code stage lands back ON the code stage (the phone
 * row's posture): an enrollment is this session's start pass (the steps
 * after the start answer nothing else), and its open code window is either
 * the phone-verification pending request (input lane) or an unexpired OTP
 * send (registered-number lane). With no pass or no open window the tab
 * falls back to the start face (D-026 — the start guards every fresh start).
 */
export async function getCandidateSmsEnrollment(
  request: Request,
  input: {
    personId: string;
    phone: string | null;
    pending: { phone: string; expiresAt: string } | null;
  },
): Promise<CandidateSmsEnrollmentView | null> {
  if (!(await hasPassedCandidateSmsEnrollStart(request))) return null;
  if (input.pending !== null) {
    return { stage: "code", sentTo: input.pending.phone, expiresAt: input.pending.expiresAt };
  }
  if (input.phone !== null) {
    const key = await candidateSmsEnrollKey(request);
    if (key === null) return null;
    const state = await candidateSmsOtpSendState(key);
    if (state.sends > 0 && state.expiresAt !== null) {
      return { stage: "code", sentTo: input.phone, expiresAt: state.expiresAt };
    }
  }
  return null;
}

/**
 * Send the sign-in challenge code. `onlyIfAbsent` is the
 * arrival send's idempotence: the challenge surface fires it on landing, and
 * an open code window means a reload — nothing is sent. An explicit resend
 * passes false and pays the per-challenge cap.
 */
export async function sendCandidateSmsChallengeCode(
  request: Request,
  options: { onlyIfAbsent?: boolean } = {},
): Promise<
  { ok: true; sent: boolean; expiresAt: string } | CandidateSmsSendRefusal | CandidateRefusal
> {
  const t = getFixedTForRequest(request);
  const challenge = (await isSignedInCandidate(request))
    ? null
    : await getCandidateSmsChallenge(request);
  if (challenge === null) {
    return { ok: false, status: 401, error: t("auth:errors.smsCodeInvalid") };
  }
  if (challenge.phone === null) {
    return smsSendRefusal(t, "no_phone");
  }
  if (options.onlyIfAbsent === true && challenge.sends > 0) {
    return {
      ok: true,
      sent: false,
      expiresAt:
        challenge.expiresAt ?? new Date(Date.now() + CANDIDATE_SMS_OTP_PERIOD_MS).toISOString(),
    };
  }
  if (challenge.sends >= CANDIDATE_SMS_OTP_MAX_SENDS) {
    return smsSendRefusal(t, "resend_exhausted");
  }
  try {
    const { smsFailure } = await collectCandidateTwoFactorSms(() =>
      pluginApi().sendTwoFactorOTP({ body: {}, headers: request.headers, returnHeaders: true }),
    );
    if (smsFailure !== undefined) return smsSendRefusal(t, smsFailure);
    // The window end is the OTP row's own expiry (the value verification
    // enforces); the local clock is only the no-row fallback.
    const after = await candidateSmsOtpSendState(challenge.pendingId);
    return {
      ok: true,
      sent: true,
      expiresAt:
        after.expiresAt ?? new Date(Date.now() + CANDIDATE_SMS_OTP_PERIOD_MS).toISOString(),
    };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.smsCodeInvalid"), smsOtpRefusalMappings(t));
    if (result.ok) return { ok: false, status: 401, error: t("auth:errors.smsCodeInvalid") };
    return result;
  }
}

/**
 * Complete the sign-in SMS challenge (the signed two_factor cookie rides the
 * request); the session is issued only here. A request WITHOUT the pending
 * cookie gets better-auth's uniform 401 mapped to the same fixed message —
 * no pending-state oracle.
 */
export async function verifyCandidateSmsChallenge(
  request: Request,
  input: { code: string },
): Promise<{ ok: true; headers: Headers } | CandidateRefusal> {
  const t = getFixedTForRequest(request);
  if (await isSignedInCandidate(request)) {
    return { ok: false, status: 401, error: t("auth:errors.smsCodeInvalid") };
  }
  try {
    const { headers } = await completeChallenge(request, () =>
      pluginApi().verifyTwoFactorOTP({
        body: { code: input.code },
        headers: request.headers,
        returnHeaders: true,
      }),
    );
    return { ok: true, headers };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.smsCodeInvalid"), smsOtpRefusalMappings(t));
    if (result.ok) return { ok: false, status: 401, error: t("auth:errors.smsCodeInvalid") };
    return result;
  }
}

export interface CandidatePasskeyItem {
  id: string;
  name: string | null;
  createdAt: string | null;
}

/**
 * The session person's registered passkeys (read-only list for the settings
 * security tab). Keyed by personId — the candidate session's anchor — and
 * resolved through the auth user it owns. In registration order, oldest
 * first and ties by row id: every passkey is registered without a name, so
 * a row is told apart by the registration time drawn beneath it, and the
 * order is the one those times read in.
 */
export async function listCandidatePasskeys(personId: string): Promise<CandidatePasskeyItem[]> {
  const rows = await getDb()
    .select({
      id: candidateAuthPasskeys.id,
      name: candidateAuthPasskeys.name,
      createdAt: candidateAuthPasskeys.createdAt,
    })
    .from(candidateAuthPasskeys)
    .innerJoin(candidateAuthUsers, eq(candidateAuthPasskeys.userId, candidateAuthUsers.id))
    .where(eq(candidateAuthUsers.personId, personId))
    .orderBy(asc(candidateAuthPasskeys.createdAt), asc(candidateAuthPasskeys.id));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt?.toISOString() ?? null,
  }));
}

export async function isCandidateTwoFactorEnabled(personId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ twoFactorEnabled: candidateAuthUsers.twoFactorEnabled })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.personId, personId))
    .limit(1);
  return row?.twoFactorEnabled === true;
}

/** Remove one of the session user's passkeys (better-auth checks ownership). */
export async function deleteCandidatePasskey(
  request: Request,
  input: { id: string },
): Promise<{ ok: true } | CandidateRefusal> {
  const t = getFixedTForRequest(request);
  try {
    await pluginApi().deletePasskey({ body: { id: input.id }, headers: request.headers });
    return { ok: true };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.passkeyDeleteFailed"));
    if (result.ok) return { ok: false, status: 400, error: t("auth:errors.passkeyDeleteFailed") };
    return result;
  }
}

/**
 * Request a password-reset mail (only reachable when SMTP is configured).
 * Success is reported for unknown emails too — no existence oracle here:
 * outside the two registration-independent refusals (the suppression
 * pre-flight and a transport failure), the response never varies with
 * account existence. `options.redirectTo` carries a pre-validated
 * returnTo-composed landing for the mailed link, derived from the typed
 * form alone — the same seam as the other three send surfaces. The router
 * counts the request by address first; a refused one reads nothing and
 * sends no mail.
 */
export async function requestCandidatePasswordReset(
  request: Request,
  input: { email: string },
  options: { redirectTo?: string } = {},
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const t = getFixedTForRequest(request);
  const countRefusal = await candidateCountRefusal(
    t,
    request,
    "request-password-reset",
    t("auth:errors.passwordResetRequestRejected"),
  );
  if (countRefusal !== null) return countRefusal;
  // Suppressed address pre-flight (ADR-0124): registration-independent, so
  // registered and unregistered addresses refuse identically — without it
  // only a registered user's send would die on the mail hook.
  if (await isEmailSuppressed(getDb(), input.email)) {
    return { ok: false, status: 400, error: t("auth:errors.emailSuppressed") };
  }
  try {
    // Same swallowed-rejection posture as sign-up: better-auth answers 200
    // even when the reset mail died on the transport — collect the failure.
    const { mailFailure } = await collectAuthMailFailure(() =>
      getCandidateAuth().api.requestPasswordReset({
        body: { email: input.email, redirectTo: options.redirectTo ?? "/reset-password" },
        headers: request.headers,
        request: bodylessRequest(request),
        asResponse: false,
      }),
    );
    if (mailFailure !== undefined) {
      return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
    }
    return { ok: true };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.passwordResetRequestFailed"));
    if (result.ok) return { ok: true };
    if (result.status === 403) {
      return { ...result, error: t("auth:errors.passwordResetRequestRejected") };
    }
    return result;
  }
}

/**
 * Whether a reset token still opens the password form: the verification row
 * the request wrote (the password-ban hook's pinned `reset-password:<token>`
 * idiom) exists and has not expired. A read, never a consumption — the page's
 * GET peeks like the invitation page's (D-213): a mail scanner's prefetch
 * spends nothing, and the completion below re-judges the same token.
 */
export async function peekCandidatePasswordReset(token: string): Promise<boolean> {
  const ctx = await getCandidateAuth().$context;
  const verification = await ctx.internalAdapter.findVerificationValue(
    `${RESET_PASSWORD_IDENTIFIER_PREFIX}${token}`,
  );
  return verification !== null && verification !== undefined && verification.expiresAt > new Date();
}

/** The reset completion's outcome for the route action. */
export type CandidateResetCompletion =
  /** Password written AND the official sign-in minted the only session. */
  | { ok: true; signedIn: true; twoFactorPending: boolean; headers: Headers }
  /** Password written, but no session — the caller lands on /signin. */
  | { ok: true; signedIn: false }
  | { ok: false; invalidToken: boolean; status: number; error: string };

/**
 * Complete a password reset with the emailed token, then sign the person in
 * through the official password path: the reset mail proved inbox
 * ownership and the plaintext is in hand, so a manual re-login would add a
 * hop with zero security gain. Order: ① resolve the user BEFORE the
 * one-shot consumption (the password-ban hook's pinned
 * `reset-password:<token>` idiom; a failed resolution falls through to ②'s
 * uniform refusal — no existence oracle) ② official resetPassword
 * (verify/consume/write + revokeSessionsOnPasswordReset deletes every
 * existing session) ③ flip an unverified email to verified (the reset link
 * is the same inbox proof as a verify link; without it
 * requireEmailVerification would refuse ④) ④ official signInEmail — riding
 * the twoFactor hooks, so a 2FA account answers with the pending step
 * instead of a session (mail possession never bypasses the second factor).
 * Before all of it the router counts the request by address; a request it
 * refuses, by count or for itself, looks no token up and keeps the password
 * form.
 */
export async function completeCandidatePasswordReset(
  request: Request,
  input: { newPassword: string; token: string },
): Promise<CandidateResetCompletion> {
  const t = getFixedTForRequest(request);
  const countRefusal = await candidateCountRefusal(
    t,
    request,
    "reset-password",
    t("auth:errors.passwordChangeFailed"),
  );
  if (countRefusal !== null) return { ...countRefusal, invalidToken: false };
  const ctx = await getCandidateAuth().$context;
  const verification = await ctx.internalAdapter.findVerificationValue(
    `${RESET_PASSWORD_IDENTIFIER_PREFIX}${input.token}`,
  );
  const userId = verification?.value;
  const user =
    typeof userId === "string" && userId !== ""
      ? await ctx.internalAdapter.findUserById(userId)
      : null;
  try {
    await getCandidateAuth().api.resetPassword({
      body: { newPassword: input.newPassword, token: input.token },
      headers: request.headers,
      request: bodylessRequest(request),
      asResponse: false,
    });
  } catch (error) {
    const body = refusalBody(error);
    if (body === null) throw error;
    // Token-caused refusals (tampered, expired, consumed) carry a marker so
    // the surface can merge into the re-request state instead of re-showing
    // a dead password form; password-shape refusals keep the form.
    if (`${body.code} ${body.message}`.toLowerCase().includes("token")) {
      return {
        ok: false,
        invalidToken: true,
        status: 400,
        error: t("auth:errors.resetInvalidToken"),
      };
    }
    const result = refusal(t, error, t("auth:errors.passwordChangeFailed"));
    if (result.ok) {
      return {
        ok: false,
        invalidToken: false,
        status: 400,
        error: t("auth:errors.passwordChangeFailed"),
      };
    }
    return { ok: false, invalidToken: false, status: result.status, error: result.error };
  }
  // From here the password IS changed — every branch below must read as
  // success (the sign-in is a consequence, never a second verdict).
  if (user === null) return { ok: true, signedIn: false };
  if (user.emailVerified === false) {
    await getDb()
      .update(candidateAuthUsers)
      .set({ emailVerified: true })
      .where(eq(candidateAuthUsers.id, user.id));
  }
  const signedIn = await automaticSignIn(() =>
    signInCandidateWithPasswordJustSet(request, {
      email: user.email,
      password: input.newPassword,
    }),
  );
  if (!signedIn.ok) return { ok: true, signedIn: false };
  return {
    ok: true,
    signedIn: true,
    twoFactorPending: signedIn.twoFactorPending,
    headers: signedIn.headers,
  };
}

/** The candidate realm's OAuth allow list — /signin intents are bound to it. */
export const CANDIDATE_SOCIAL_PROVIDERS = ["google", "facebook", "linkedin"] as const;
export type CandidateSocialProvider = (typeof CANDIDATE_SOCIAL_PROVIDERS)[number];

/**
 * Start the OAuth dance for an allow-listed provider (only reachable when
 * its env pair is set). `errorCallbackURL` returns callback failures (link
 * refusals, missing email) to /signin, which maps the `?error=` code to
 * catalog copy — never better-auth's bare error page. Both URLs may carry a
 * pre-validated returnTo (the caller holds the sanitizer); defaults match
 * the plain sign-in.
 */
export async function signInCandidateSocial(
  request: Request,
  provider: CandidateSocialProvider,
  options: { callbackURL?: string; errorCallbackURL?: string } = {},
): Promise<
  { ok: true; url: string; headers: Headers } | { ok: false; status: number; error: string }
> {
  const t = getFixedTForRequest(request);
  try {
    const { headers, response } = await getCandidateAuth().api.signInSocial({
      body: {
        provider,
        callbackURL: options.callbackURL ?? CANDIDATE_HOME_HREF,
        errorCallbackURL: options.errorCallbackURL ?? "/signin",
      },
      headers: request.headers,
      request: bodylessRequest(request),
      asResponse: false,
      returnHeaders: true,
    });
    if (typeof response.url !== "string" || response.url === "") {
      return { ok: false, status: 400, error: t("auth:errors.signInFailed") };
    }
    return { ok: true, url: response.url, headers };
  } catch (error) {
    const result = refusal(t, error, t("auth:errors.signInFailed"));
    if (result.ok) return { ok: false, status: 400, error: t("auth:errors.signInFailed") };
    return result;
  }
}

function isClientErrorResponse(response: Response) {
  return response.status >= 400 && response.status < 500;
}

/**
 * Request a magic-link mail (only reachable when SMTP is configured). The
 * optional URLs are where the verified link lands: `callbackURL` for an
 * existing user, `newUserCallbackURL` for a first-time address (the verify
 * creates the account and signs it in, so the explicit new-account landing
 * says so — ADR-0161), and `errorCallbackURL` for a failed verify (expired /
 * consumed / tampered all collapse to `?error=INVALID_TOKEN`). Callers pass
 * pre-validated returnTo compositions; better-auth re-checks each against
 * trustedOrigins. All three derive from the typed form alone — account
 * state never shapes the send.
 */
export async function sendCandidateMagicLink(
  request: Request,
  input: {
    email: string;
    callbackURL?: string;
    newUserCallbackURL?: string;
    errorCallbackURL?: string;
  },
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const t = getFixedTForRequest(request);
  // Suppressed address pre-flight (ADR-0124): the magic link IS a mail —
  // tell the person up front instead of letting the send silently die.
  // (The ledger is registration-independent, so this reveals nothing about
  // whether the address has an account.)
  if (await isEmailSuppressed(getDb(), input.email)) {
    return { ok: false, status: 400, error: t("auth:errors.emailSuppressed") };
  }
  const authRequest = authRouterRequest(request, `${CANDIDATE_AUTH_BASE_PATH}/sign-in/magic-link`, {
    email: input.email,
    callbackURL: input.callbackURL ?? CANDIDATE_HOME_HREF,
    // Optional keys ride only when provided — the plugin falls back to
    // callbackURL for an absent one, keeping today's behavior for
    // callers that never pass them.
    ...(input.newUserCallbackURL !== undefined
      ? { newUserCallbackURL: input.newUserCallbackURL }
      : {}),
    ...(input.errorCallbackURL !== undefined ? { errorCallbackURL: input.errorCallbackURL } : {}),
  });
  // The plugin limiter is an onRequest hook, so this send must ride the HTTP
  // handler rather than the direct API. An SMTP failure reaches this action
  // two ways and both are the honest retryable 502, never a synthetic
  // success: the async-local seam carries a failure the plugin swallowed,
  // and since 1.7 a failure the plugin let through leaves the handler as the
  // thrown error itself (`onAPIError.throw`).
  let outcome: Awaited<ReturnType<typeof collectAuthMailFailure<Response>>>;
  try {
    outcome = await collectAuthMailFailure(() => getCandidateAuth().handler(authRequest));
  } catch (error) {
    if (isAuthMailDeliveryError(error)) {
      return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
    }
    throw error;
  }
  const { result: response, mailFailure } = outcome;
  if (mailFailure !== undefined) {
    return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
  }
  if (response.status === 429) {
    return { ok: false, status: 429, error: t("auth:errors.rateLimited") };
  }
  if (response.ok) return { ok: true };
  if (isClientErrorResponse(response)) {
    return { ok: false, status: response.status, error: t("auth:errors.signInFailed") };
  }
  throw new Error(`candidate magic-link handler failed with status ${response.status}`);
}
