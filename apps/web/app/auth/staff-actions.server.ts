import {
  acceptStaffInvitation,
  createPurposeSealer,
  getDb,
  hashInvitationToken,
  type Sealer,
  StaffInvitationInvalidError,
  staffAuthAccounts,
  staffAuthPasskeys,
  staffAuthTwoFactors,
  staffAuthUsers,
} from "@matchwire/db";
import { orgSigninRefusalTextPoint } from "@matchwire/edition";
import * as Sentry from "@sentry/react-router";
import { APIError } from "better-auth/api";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import type { TFunction } from "i18next";
import { webFragmentText } from "../edition-web-fragment.server";
import { logServerError } from "../error-log.server";
import { getFixedTForRequest } from "../i18n/i18next.server";
import { resolvePersistentLocale } from "../i18n/locale";
import { isAuthMailDeliveryError } from "./mailer.server";
import { passwordReusedInRealm } from "./password-ban.server";
import {
  markPasswordVerifiedSession,
  STAFF_RECENT_VERIFICATION_SECONDS,
} from "./recent-verification.server";
import { completeChallenge } from "./auth-attempt.server";
import { beginAccountOperation } from "./account-operation.server";
import {
  authAnswerAsksSecondFactor,
  authRouterRequest,
  bodylessRequest,
  cookiesOfAuthAnswer,
  countPageAction,
  refusedAuthAnswerAsError,
} from "./request-origin.server";
import {
  getStaffAuth,
  resolveStaffAuthSecret,
  STAFF_AUTH_BASE_PATH,
  STAFF_TWO_FACTOR_ISSUER,
} from "./staff.server";
import {
  rewriteTwoFactorRegistration,
  totpAuthUri,
  twoFactorStartAsksPassword,
} from "./two-factor-registration.server";

/**
 * Staff sign-in / invitation-acceptance / 2FA / passkey action helpers
 * Thin wrappers over the staff instance translate refusals into stable form
 * messages through the request-localized `auth` catalog. The TOTP sign-in
 * dance and the
 * plugin-added endpoints are typed through narrow views (the plugins are
 * always present on this instance, but the widened options type erases
 * their endpoint inference).
 */

type StaffRefusal = { ok: false; status: number; error: string };

function isClientErrorStatus(status: number) {
  return status >= 400 && status < 500;
}

// Use an explicit namespace prefix (docs/i18n.md conversion recipe 3). `t` is already bound to the request
// locale. `extraMappings` is checked first so calling surfaces can add mappings (for example, change-password's
// "current password is incorrect") without polluting the shared table. A refusal the staff session-issuance
// choke RELAYED from the edition module (`relayed`, ./staff-sso-enforcement.server.ts) carries a code only the
// module knows: the text point `org-signin.refusal` is asked for the reader's sentence before the table, and
// the table and the fallback stand in when the build has no fragment there or the fragment has no words for
// the code. The core's own refusals never reach the point — a module cannot reword what the core says.
function refusal(
  t: TFunction,
  error: unknown,
  fallback: string,
  extraMappings: readonly { needle: string; label: string }[] = [],
): StaffRefusal {
  // Transport failure (timeout, refused connection) on a staff auth mail:
  // the mail never left, so the honest answer is a retryable 502 — never a
  // fake "sent". Detected on the cause chain (frameworks re-wrap).
  if (isAuthMailDeliveryError(error)) {
    return { ok: false, status: 502, error: t("auth:errors.mailFailed") };
  }
  if (!(error instanceof APIError)) throw error;
  const body = (error.body ?? {}) as { message?: unknown; code?: unknown; relayed?: unknown };
  const status = typeof error.statusCode === "number" ? error.statusCode : 400;
  if (body.relayed === true && typeof body.code === "string" && body.code !== "") {
    const sentence = webFragmentText(orgSigninRefusalTextPoint, { code: body.code, t });
    if (sentence !== null) {
      return { ok: false, status: isClientErrorStatus(status) ? status : 400, error: sentence };
    }
    // No words for the code: the relayed code joins the haystack below like
    // any other, so a module's code that happens to contain a needle would
    // read as that needle's label. The module's codes are its own words, and
    // the real module's fragment has words for every code it relays.
  }
  // Lowercase the entire haystack. Previously the code remained uppercase, so a code-only
  // `PASSWORD_REUSED_ACROSS_REALM` refusal fell through to the fallback.
  const haystack = `${typeof body.code === "string" ? body.code : ""} ${
    typeof body.message === "string" ? body.message : ""
  }`.toLowerCase();
  const mapped = [
    ...extraMappings,
    { needle: "password_reused_across_realm", label: t("auth:errors.passwordReused") },
    { needle: "invalid email or password", label: t("auth:errors.invalidCredentials") },
    { needle: "invalid_email_or_password", label: t("auth:errors.invalidCredentials") },
    { needle: "invalid password", label: t("auth:errors.invalidCredentials") },
    { needle: "password too short", label: t("auth:errors.passwordTooShort") },
    { needle: "invalid two factor", label: t("auth:errors.totpInvalid") },
    { needle: "invalid code", label: t("auth:errors.totpInvalid") },
    { needle: "otp", label: t("auth:errors.totpInvalid") },
  ].find(({ needle }) => haystack.includes(needle));
  return {
    ok: false,
    status: isClientErrorStatus(status) ? status : 400,
    error: mapped?.label ?? fallback,
  };
}

/**
 * better-auth's INVALID_PASSWORD on a hand that asks for the password ALONE
 * (password change, starting or re-running TOTP registration, turning TOTP
 * off). The shared table's "invalid email or password" copy would mention an
 * email field these forms do not have; it stays for sign-in.
 */
function currentPasswordMappings(t: TFunction): { needle: string; label: string }[] {
  return [
    { needle: "invalid_password", label: t("auth:errors.currentPasswordInvalid") },
    { needle: "invalid password", label: t("auth:errors.currentPasswordInvalid") },
  ];
}

/** Plugin endpoints, narrowly typed (present by construction). */
interface StaffPluginApi {
  verifyTOTP: (input: {
    body: { code: string; trustDevice?: boolean };
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers; response: unknown }>;
  verifyBackupCode: (input: {
    body: { code: string };
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers; response: unknown }>;
  disableTwoFactor: (input: {
    body: { password: string };
    headers: Headers;
    returnHeaders: true;
  }) => Promise<{ headers: Headers; response: unknown }>;
  viewBackupCodes: (input: {
    body: { userId: string };
  }) => Promise<{ status: boolean; backupCodes: string[] }>;
  generateBackupCodes: (input: {
    body: { password: string };
    headers: Headers;
  }) => Promise<{ status: boolean; backupCodes: string[] }>;
  deletePasskey: (input: { body: { id: string }; headers: Headers }) => Promise<unknown>;
}

const pluginApi = () => getStaffAuth().api as unknown as StaffPluginApi;

export type StaffSignInResult =
  | { ok: true; headers: Headers; twoFactorPending: boolean }
  | StaffRefusal;

/**
 * Email+password sign-in with a password the person typed on `/org/signin`;
 * may hand back the TOTP step instead of a session. The request goes to the
 * auth library's router, so the router counts the attempt by address
 * together with the endpoint's own, and its origin check runs as on every
 * request it takes. When the router refuses, the answer is 429 with the
 * sentence the candidate sign-in link uses, before any account is read.
 */
export async function signInStaff(
  request: Request,
  input: { email: string; password: string },
): Promise<StaffSignInResult> {
  const t = getFixedTForRequest(request);
  try {
    const answer = await getStaffAuth().handler(
      authRouterRequest(request, `${STAFF_AUTH_BASE_PATH}/sign-in/email`, {
        email: input.email,
        password: input.password,
      }),
    );
    if (answer.status === 429) {
      return { ok: false, status: 429, error: t("auth:errors.rateLimited") };
    }
    if (!answer.ok) throw await refusedAuthAnswerAsError(answer);
    return {
      ok: true,
      headers: cookiesOfAuthAnswer(answer),
      twoFactorPending: authAnswerAsksSecondFactor(await answer.json()),
    };
  } catch (error) {
    return refusal(t, error, t("auth:errors.signInFailed"));
  }
}

/**
 * The sign-in the product makes itself, with the password a person set a
 * moment ago behind a mailed link (an organization sign-up, an accepted
 * invitation). Nobody can try a password here, so it calls the server API
 * directly and is not counted: a count could refuse a person who has just
 * set a password.
 */
export async function signInStaffWithPasswordJustSet(
  request: Request,
  input: { email: string; password: string },
): Promise<StaffSignInResult> {
  const t = getFixedTForRequest(request);
  try {
    const { headers, response } = await getStaffAuth().api.signInEmail({
      body: { email: input.email, password: input.password },
      headers: request.headers,
      // Forward the request itself so better-auth's form CSRF check
      // (Origin vs trusted origins) actually RUNS on this direct call —
      // without `request` the middleware returns early. Same-origin browser
      // posts pass via requestOriginTrust; cross-site Origins 403.
      request: bodylessRequest(request),
      // A present `request` flips better-auth's asResponse DEFAULT to true,
      // which swallows APIError refusals into a Response (wrong password
      // reads as ok) and ignores returnHeaders — keep the thrown-error
      // seam explicit, same as every candidate-realm call.
      asResponse: false,
      returnHeaders: true,
    });
    return { ok: true, headers, twoFactorPending: authAnswerAsksSecondFactor(response) };
  } catch (error) {
    return refusal(t, error, t("auth:errors.signInFailed"));
  }
}

/** Complete the TOTP step (the signed two_factor cookie rides the request). */
export async function verifyStaffTotp(
  request: Request,
  input: { code: string },
): Promise<{ ok: true; headers: Headers } | StaffRefusal> {
  const t = getFixedTForRequest(request);
  try {
    const { headers } = await completeChallenge(request, () =>
      pluginApi().verifyTOTP({
        body: { code: input.code },
        headers: request.headers,
        returnHeaders: true,
      }),
    );
    return { ok: true, headers };
  } catch (error) {
    return refusal(t, error, t("auth:errors.totpInvalid"));
  }
}

/**
 * Complete the 2FA step with a one-time backup code. Mirrors
 * verifyStaffTotp — the signed two_factor cookie rides the request headers,
 * success headers carry the new session cookie, and better-auth consumes the
 * code (reuse refuses). Deliberately NOT the shared refusal mapper: better-auth
 * distinguishes invalid / consumed / not-enrolled by status and code, and
 * mirroring any of that would hand a prober an existence oracle. Every
 * APIError collapses to ONE generic message with a FIXED 400 (§7/§11 posture,
 * same as errors.totpInvalid).
 */
export async function verifyStaffBackupCode(
  request: Request,
  input: { code: string },
): Promise<{ ok: true; headers: Headers } | StaffRefusal> {
  const t = getFixedTForRequest(request);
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
 * Whether the staff auth user holds a password: a `credential` account with
 * a stored password, the same test the two-factor start reads
 * (`readStartGround`). A staff member created by their first single sign-on
 * holds none, so the security tab and `/org/onboarding` draw a sentence in
 * place of the password change form and the two-factor start.
 * Setting a password for them is not offered.
 */
export async function hasStaffCredential(authUserId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: staffAuthAccounts.id })
    .from(staffAuthAccounts)
    .where(
      and(
        eq(staffAuthAccounts.userId, authUserId),
        eq(staffAuthAccounts.providerId, "credential"),
        isNotNull(staffAuthAccounts.password),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * Whether a two-factor start by this request's session asks for the
 * password (docs/decisions/0273), by the one test the start's write reads:
 * true for a password holder who is not let through and for a person with
 * no password, whom the staff realm never registers without one. A password
 * holder's start faces draw the field by it, and the start itself refuses an
 * empty password by it; a person with no password is shown no start at all
 * (`hasStaffCredential`), since no password they type would pass.
 */
export async function staffTwoFactorStartAsksPassword(request: Request): Promise<boolean> {
  return twoFactorStartAsksPassword(getStaffAuth(), request, {
    withinSeconds: STAFF_RECENT_VERIFICATION_SECONDS,
    allowPasswordless: false,
  });
}

/**
 * Begin TOTP registration: returns the otpauth URI + the one-time backup
 * codes generated with it. Which of the two a surface renders is the
 * surface's own ruling — the settings pages withhold the codes until
 * activation succeeds and re-read them then (`viewBackupCodes`), while the
 * gate surface shows them here because its activation redirects away.
 *
 * The start and the re-registration are this one call; the session's own
 * state tells them apart, never the face that sent. An empty password the
 * start asks for is refused under the field: `passwordFieldSent` says
 * whether the form drew the field (a field-less face sends
 * `passwordField=absent`), and picks the sentence only.
 */
export async function enableStaffTwoFactor(
  request: Request,
  input: { password: string; passwordFieldSent?: boolean },
): Promise<
  | { ok: true; totpUri: string; backupCodes: string[]; headers: Headers }
  | StaffRefusal
  | (StaffRefusal & { field: "password" })
> {
  const t = getFixedTForRequest(request);
  // A face drawn while the session was recent may send after it is not:
  // that send is asked for the password, never let through.
  if (input.password === "" && (await staffTwoFactorStartAsksPassword(request))) {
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
    // The registration is written here rather than by the plugin's enable
    // (two-factor-registration.server.ts says why): a new row with a new
    // secret and new codes, `verified` carried over, no session change.
    const registration = await rewriteTwoFactorRegistration(getStaffAuth(), request, {
      password: input.password,
      allowPasswordless: false,
      // A first registration by a person verified a moment ago is not asked
      // for the password again; a re-registration always is.
      skipPasswordWithinSeconds: STAFF_RECENT_VERIFICATION_SECONDS,
    });
    return {
      ok: true,
      totpUri: totpAuthUri({
        issuer: STAFF_TWO_FACTOR_ISSUER,
        account: registration.email,
        secret: registration.secret,
      }),
      backupCodes: registration.backupCodes,
      headers: new Headers(),
    };
  } catch (error) {
    return refusal(t, error, t("auth:errors.totpEnableFailed"), currentPasswordMappings(t));
  }
}

/**
 * Verify the first code — flips twoFactorEnabled on. better-auth ROTATES the
 * session here (new token, old one deleted): the returned headers MUST reach
 * the browser or the next request rides a dead cookie.
 *
 * With `authUserId` the backup codes generated at enrollment come back too,
 * so a surface can hold them until registration actually succeeded. The read
 * is server-only and does not rotate them; a failure to read them never
 * fails the activation (the codes exist either way, and reporting success as
 * an error would be the worse lie).
 *
 * A refusal says whether the CODE was what failed (`codeRejected`): the
 * stored secret is untouched by a wrong code, so the surface keeps the same
 * registration on screen. Any other refusal (no registration in progress)
 * leaves nothing to retry against.
 */
export async function verifyStaffTwoFactorSetup(
  request: Request,
  input: { code: string; authUserId?: string },
): Promise<
  { ok: true; headers: Headers; backupCodes: string[] } | (StaffRefusal & { codeRejected: boolean })
> {
  const t = getFixedTForRequest(request);
  try {
    const { headers } = await pluginApi().verifyTOTP({
      body: { code: input.code },
      headers: request.headers,
      returnHeaders: true,
    });
    return { ok: true, headers, backupCodes: await readStaffBackupCodes(input.authUserId) };
  } catch (error) {
    const refused = refusal(t, error, t("auth:errors.totpInvalid"));
    const code =
      error instanceof APIError ? (error.body as { code?: unknown } | undefined)?.code : null;
    return { ...refused, codeRejected: code === "INVALID_CODE" };
  }
}

/** HKDF purpose label of the registration seal (ADR-0245): its own key under the realm's root. */
const SETUP_SEAL_PURPOSE = "matchwire/staff-two-factor-setup/v1";
/** Registration is a minutes-long task; an older seal sends the person back to the password step. */
const SETUP_SEAL_TTL_MS = 30 * 60 * 1000;
/** Refused before any decryption work: a seal this product mints stays far below it. */
const SETUP_SEAL_MAX_LENGTH = 8192;

let setupSealerCache: Sealer | undefined;
function setupSealer(): Sealer {
  setupSealerCache ??= createPurposeSealer(resolveStaffAuthSecret(process.env), SETUP_SEAL_PURPOSE);
  return setupSealerCache;
}

/** The id of the account's stored TOTP registration, or null when none is in progress. */
async function staffTwoFactorRegistrationId(authUserId: string): Promise<string | null> {
  const [row] = await getDb()
    .select({ id: staffAuthTwoFactors.id })
    .from(staffAuthTwoFactors)
    .where(eq(staffAuthTwoFactors.userId, authUserId))
    .limit(1);
  return row?.id ?? null;
}

/**
 * Seal the registration material a surface just drew (the otpauth URI, and
 * the backup codes where the surface shows them before activation) so the
 * verification form can carry it and a rejected code can redraw the SAME
 * registration. The form must carry something — these pages are drawn from a
 * POST response, with or without JavaScript — but never the secret itself:
 * a request body is not a place for one (bodies travel through proxies,
 * logs and request telemetry). So the carrier is opaque: the repository's
 * seal (ADR-0245) under a key derived for this one purpose from the staff
 * realm's secret, bound to this account, to the stored registration row
 * (starting over replaces the row, which voids every earlier seal) and to a
 * short lifetime.
 *
 * Null when there is nothing to bind to — or when sealing itself fails: the
 * registration has ALREADY been written by then, and a page without a
 * carrier (a rejected code falls back to the password step, as before this
 * existed) is better than no page for a secret that is already live.
 *
 * Residue, stated: within its lifetime the seal still opens after the code
 * was accepted (activation does not replace the row). Whoever holds both a
 * live session of this account and the seal can be shown, once more, what
 * the registration page showed — nothing the page had not already shown.
 */
export async function sealStaffTwoFactorSetup(
  authUserId: string,
  setup: { totpUri: string; backupCodes: string[] },
  now: number = Date.now(),
): Promise<string | null> {
  try {
    const registrationId = await staffTwoFactorRegistrationId(authUserId);
    if (registrationId === null) return null;
    return setupSealer().seal(
      JSON.stringify({
        authUserId,
        registrationId,
        expiresAt: now + SETUP_SEAL_TTL_MS,
        totpUri: setup.totpUri,
        backupCodes: setup.backupCodes,
      }),
    );
  } catch (error) {
    // Fail-soft, never silent: a carrier that stops being minted would
    // quietly bring back "a wrong code restarts registration".
    Sentry.captureException(error, { tags: { staff_two_factor: "setup_seal" } });
    return null;
  }
}

/**
 * Open a seal the verification form carried. Yields the material only when
 * the seal is this purpose's own, minted for THIS account, still fresh, and
 * still about the registration that is stored right now — anything else
 * (absent, tampered, sealed for another purpose, another account's, expired,
 * or left behind by a registration that was since restarted) is null, and
 * the surface falls back to the password step. The server reads no secret
 * from storage for this: better-auth keeps the pending URI behind the
 * password (`getTOTPURI`), and the answer here is only what the page had
 * already been shown. The code is always verified against the stored secret,
 * never against the seal.
 */
export async function openStaffTwoFactorSetup(
  authUserId: string,
  seal: FormDataEntryValue | null,
  now: number = Date.now(),
): Promise<{ totpUri: string; backupCodes: string[] } | null> {
  if (typeof seal !== "string" || seal === "" || seal.length > SETUP_SEAL_MAX_LENGTH) return null;
  let opened: unknown;
  try {
    const plaintext = setupSealer().open(seal);
    if (plaintext === null) return null;
    opened = JSON.parse(plaintext);
  } catch {
    return null;
  }
  if (typeof opened !== "object" || opened === null) return null;
  const {
    authUserId: sealedFor,
    registrationId,
    expiresAt,
    totpUri,
    backupCodes,
  } = opened as Record<string, unknown>;
  if (sealedFor !== authUserId) return null;
  if (typeof expiresAt !== "number" || expiresAt <= now) return null;
  if (typeof totpUri !== "string" || !Array.isArray(backupCodes)) return null;
  if (!backupCodes.every((code): code is string => typeof code === "string")) return null;
  if (registrationId !== (await staffTwoFactorRegistrationId(authUserId))) return null;
  return { totpUri, backupCodes };
}

/** The enrolled backup codes, or none when unavailable. Never throws. */
async function readStaffBackupCodes(authUserId: string | undefined): Promise<string[]> {
  if (authUserId === undefined) return [];
  try {
    const { backupCodes } = await pluginApi().viewBackupCodes({ body: { userId: authUserId } });
    return backupCodes;
  } catch {
    return [];
  }
}

/**
 * How many backup codes the account still holds — the length of the decrypted
 * array, which is the only ledger better-auth keeps (a used code is removed
 * from the array, never marked). The codes themselves stay inside: the caller
 * gets a number. Null when the count cannot be read — no registration row,
 * a column that no longer decrypts or parses, or the endpoint throwing — and
 * the face answers that by drawing no count at all, which is different from
 * "0" (the person has used them all). The failure is written as a record,
 * never the error object itself (ADR-0247); the record carries no code.
 */
export async function countStaffBackupCodes(authUserId: string): Promise<number | null> {
  try {
    const { backupCodes } = await pluginApi().viewBackupCodes({ body: { userId: authUserId } });
    return Array.isArray(backupCodes) ? backupCodes.length : null;
  } catch (error) {
    logServerError(error);
    return null;
  }
}

/**
 * Replace the account's backup codes with a fresh set (password
 * re-confirmation, the same as disable and enrollment). better-auth writes
 * the new encrypted set over the one column, so every earlier unused code is
 * dead at once, and hands the plaintext back ONCE — the only moment the new
 * codes are ever rendered. Unlike disable and activation this endpoint does
 * not rotate the session: there are no headers to carry. An account without
 * TOTP is refused by the endpoint (the face never offers the hand there).
 */
export async function reissueStaffBackupCodes(
  request: Request,
  input: { password: string },
): Promise<{ ok: true; backupCodes: string[] } | StaffRefusal> {
  const t = getFixedTForRequest(request);
  try {
    const { backupCodes } = await pluginApi().generateBackupCodes({
      body: { password: input.password },
      headers: request.headers,
    });
    // The password was accepted: this session was verified just now.
    await markPasswordVerifiedSession(getStaffAuth(), { request: request.headers });
    return { ok: true, backupCodes };
  } catch (error) {
    return refusal(t, error, t("auth:errors.backupCodesReissueFailed"), currentPasswordMappings(t));
  }
}

/** Turn TOTP off (password re-confirmation). Rotates the session too. */
export async function disableStaffTwoFactor(
  request: Request,
  input: { password: string },
): Promise<{ ok: true; headers: Headers } | StaffRefusal> {
  const t = getFixedTForRequest(request);
  try {
    const { headers } = await pluginApi().disableTwoFactor({
      body: { password: input.password },
      headers: request.headers,
      returnHeaders: true,
    });
    // The password was accepted: the session this answer's cookie names was
    // verified just now (the replacement only carried the old time over).
    await markPasswordVerifiedSession(getStaffAuth(), { response: headers });
    return { ok: true, headers };
  } catch (error) {
    return refusal(t, error, t("auth:errors.totpDisableFailed"), currentPasswordMappings(t));
  }
}

export interface ChangePasswordInput {
  currentPassword: string;
  newPassword: string;
  /**
   * Present only when the SURFACE carries a retype field: `/org/onboarding`
   * does (the terminal-printed initial password is being replaced, possibly
   * with no reset-mail path — the retype is the one lockout guard); the
   * settings modal's security tab does not (the candidate tab's exact face). When present it
   * is checked BEFORE any server call.
   */
  confirmPassword?: string;
}

/**
 * Self-service password change: better-auth's
 * changePassword with `revokeOtherSessions` fixed true (a password change
 * is a credential-hygiene action; leaving other sessions alive defeats it).
 * The CURRENT session is rotated — the returned headers MUST reach the
 * browser. ADR-0098's cross-realm ban hook already covers /change-password;
 * its refusal maps to the stable message here. A successful change also
 * clears `require_password_change` — the direct drizzle UPDATE
 * mirrors bootstrap-admin's direct write (better-auth's user-update API is
 * unsuited to an `input: false` field), releasing the forced-first-change
 * gate. The router counts the request by address before this action reads
 * an account or checks a field, in one count for every page that changes a
 * staff password. The page has read the caller's own session by then and
 * refused an empty field.
 */
export async function changeStaffPassword(
  request: Request,
  input: ChangePasswordInput,
): Promise<{ ok: true; headers: Headers } | StaffRefusal> {
  const t = getFixedTForRequest(request);
  const count = await countPageAction(
    getStaffAuth(),
    request,
    STAFF_AUTH_BASE_PATH,
    "change-password",
  );
  if (count === "used-up") return { ok: false, status: 429, error: t("auth:errors.rateLimited") };
  // The router refused the request itself: the page's own sentence, at 403.
  if (count === "refused") {
    return { ok: false, status: 403, error: t("auth:errors.passwordChangeFailed") };
  }
  const hasEmptyPasswordField =
    input.currentPassword === "" || input.newPassword === "" || input.confirmPassword === "";
  if (hasEmptyPasswordField) {
    return { ok: false, status: 400, error: t("auth:errors.passwordFieldsRequired") };
  }
  if (input.confirmPassword !== undefined && input.newPassword !== input.confirmPassword) {
    return { ok: false, status: 400, error: t("auth:errors.passwordConfirmMismatch") };
  }
  if (input.newPassword === input.currentPassword) {
    // A "change" to the same password is a no-op better-auth would accept —
    // and it would release the forced-first-change gate while the
    // terminal-printed initial password stays live. Refuse it outright.
    return { ok: false, status: 400, error: t("auth:errors.passwordSameAsCurrent") };
  }
  try {
    const session = await getStaffAuth().api.getSession({ headers: request.headers });
    const { headers } = await getStaffAuth().api.changePassword({
      body: {
        currentPassword: input.currentPassword,
        newPassword: input.newPassword,
        revokeOtherSessions: true,
      },
      headers: request.headers,
      returnHeaders: true,
    });
    if (session !== null) {
      await getDb()
        .update(staffAuthUsers)
        .set({ requirePasswordChange: false })
        .where(eq(staffAuthUsers.id, session.user.id));
    }
    return { ok: true, headers };
  } catch (error) {
    return refusal(t, error, t("auth:errors.passwordChangeFailed"), currentPasswordMappings(t));
  }
}

export interface StaffPasskeyItem {
  id: string;
  name: string | null;
  createdAt: string | null;
}

/**
 * The session user's registered passkeys (read-only list for /org/security).
 * In registration order, oldest first and ties by row id — the candidate
 * list's rule, for the same reason: the rows carry their registration time,
 * and the order is the one those times read in.
 */
export async function listStaffPasskeys(authUserId: string): Promise<StaffPasskeyItem[]> {
  const rows = await getDb()
    .select({
      id: staffAuthPasskeys.id,
      name: staffAuthPasskeys.name,
      createdAt: staffAuthPasskeys.createdAt,
    })
    .from(staffAuthPasskeys)
    .where(eq(staffAuthPasskeys.userId, authUserId))
    .orderBy(asc(staffAuthPasskeys.createdAt), asc(staffAuthPasskeys.id));
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    createdAt: row.createdAt?.toISOString() ?? null,
  }));
}

/** Remove one of the session user's passkeys (ownership checked upstream). */
export async function deleteStaffPasskey(
  request: Request,
  input: { id: string },
): Promise<{ ok: true } | StaffRefusal> {
  const t = getFixedTForRequest(request);
  try {
    await pluginApi().deletePasskey({ body: { id: input.id }, headers: request.headers });
    return { ok: true };
  } catch (error) {
    return refusal(t, error, t("auth:errors.passkeyDeleteFailed"));
  }
}

export type AcceptInvitationResult =
  | { ok: true; email: string }
  | { ok: false; status: number; error: string };

/**
 * Pre-auth throttle for the acceptance surface: the reuse
 * pre-check below distinguishes "same as your candidate password" from
 * success, so a TOKEN HOLDER could probe candidate passwords through it —
 * and better-auth's limiter covers only `/api/org-auth/*`, never this
 * React Router action. Fixed window per token, counted in this process's
 * memory.
 */
const ACCEPTANCE_ATTEMPT_LIMIT = 10;
const ACCEPTANCE_WINDOW_MS = 10 * 60 * 1000;
const ACCEPTANCE_ATTEMPTS_MAX_ENTRIES = 10_000;
const acceptanceAttempts = new Map<string, { count: number; resetAt: number }>();

/** True = this attempt exceeds the per-token window (attempt is counted). */
export function throttleAcceptanceAttempt(token: string, now = Date.now()): boolean {
  const key = hashInvitationToken(token);
  const entry = acceptanceAttempts.get(key);
  if (entry === undefined || entry.resetAt <= now) {
    if (acceptanceAttempts.size > ACCEPTANCE_ATTEMPTS_MAX_ENTRIES) acceptanceAttempts.clear(); // growth guard
    acceptanceAttempts.set(key, { count: 1, resetAt: now + ACCEPTANCE_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > ACCEPTANCE_ATTEMPT_LIMIT;
}

/** The acceptance's own password refusal, thrown inside the choke point's transaction. */
class AcceptancePasswordReusedError extends Error {
  override name = "AcceptancePasswordReusedError";
}

/**
 * The invitation acceptance: the choke point writes the person, the
 * membership, the consumed token and the staff login with its credential
 * account in ONE transaction, and this action supplies the two things only
 * the auth realm knows — the candidate-realm password reuse refusal and the
 * hash. Both run inside that transaction and on its connection, so a refused
 * password leaves the invitation unused and the invitee submits the same link
 * again with another one. The login is never written through the auth
 * library here: the library commits each write on its own and could not hold
 * the roster row across them.
 */
export async function acceptInvitation(
  request: Request,
  input: {
    token: string;
    name: string;
    password: string;
  },
): Promise<AcceptInvitationResult> {
  const t = getFixedTForRequest(request);
  const db = getDb();
  const operation =
    input.token && input.name.trim() && input.password.length >= 8
      ? beginAccountOperation(request, "staff_invited", "signup")
      : undefined;
  if (throttleAcceptanceAttempt(input.token)) {
    // Same stable refusal as a dead token: a throttled prober learns nothing.
    return { ok: false, status: 429, error: t("auth:invitation.invalid") };
  }
  if (input.password.length < 8) {
    return { ok: false, status: 400, error: t("auth:errors.passwordTooShort") };
  }
  const ctx = await getStaffAuth().$context;
  let accepted: Awaited<ReturnType<typeof acceptStaffInvitation>>;
  try {
    // A person this acceptance creates starts with THIS request's durable
    // locale signals (cookie > X-Facebook-Locale > Accept-Language > en,
    // ADR-0164), the same seed as candidate sign-up; an existing person keeps
    // their own setting.
    //
    // No legal-acceptance record here (ADR-0201): creation asks for no
    // consent, and the accepted person's first gated GET after sign-in holds
    // them at /org/legal-notice, whose ceremony is the ledger's one writer.
    accepted = await acceptStaffInvitation(db, {
      operation,
      token: input.token,
      name: input.name,
      locale: resolvePersistentLocale(request),
      passwordHash: async (personId, tx) => {
        // The invitee may already be a candidate here, so enforce
        // same-password refusal.
        if (await passwordReusedInRealm(tx, "candidate", personId, input.password)) {
          throw new AcceptancePasswordReusedError();
        }
        return await ctx.password.hash(input.password);
      },
    });
  } catch (error) {
    if (error instanceof StaffInvitationInvalidError) {
      return { ok: false, status: 400, error: t("auth:invitation.invalid") };
    }
    if (error instanceof AcceptancePasswordReusedError) {
      return { ok: false, status: 400, error: t("auth:errors.passwordReused") };
    }
    throw error;
  }

  // A created person's reindex + rules enqueues ride the choke point's own
  // transaction, so nothing is paired here.
  return { ok: true, email: accepted.email };
}
