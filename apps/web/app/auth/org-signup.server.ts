import { automaticSignIn } from "./auth-attempt.server";
import { beginAccountOperation, linkApplication } from "./account-operation.server";
import {
  createMemoryRateLimiter,
  createRateLimiter,
  isCacheEnabled,
  type RateLimiter,
  RateLimitStoreError,
} from "@matchwire/cache";
import {
  completeOrgSignup,
  createOrgSignupRequest,
  getDb,
  OrgSignupEmailInUseError,
  OrgSignupInvalidTokenError,
  peekOrgSignupRequest,
} from "@matchwire/db";
import type { SupportedLocale } from "@matchwire/schema";
import { getFixedTForRequest } from "../i18n/i18next.server";
import { renderAuthMail } from "./auth-mail-renderer.server";
import { isEmailSubaddressBanEnabled, isSubaddressedEmail } from "./email-subaddress.server";
import { isMailerConfigured, type MailerEnv, sendAuthMail } from "./mailer.server";
import { passwordReusedInRealm, personIdByEmail } from "./password-ban.server";
import { signInStaffWithPasswordJustSet } from "./staff-actions.server";
import { getStaffAuth } from "./staff.server";

/**
 * Self-serve org signup web orchestration (ADR-0120): the
 * feature gate, the always-on rate limits, and the two action cores behind
 * `/org/signup` (application → verification mail) and
 * `/org/signup/verify` (password set → one-transaction issuance → official
 * sign-in). The DB writes live in `@matchwire/db`'s org-signup choke; this
 * module owns everything that needs the web runtime (mail, better-auth,
 * request locale). The request-local display locale may include an external
 * one-shot URL hint; the pending ledger receives the separately resolved
 * durable locale so navigation cannot become stored recipient state.
 */

export interface OrgSignupEnv extends MailerEnv {
  MW_ORG_SELF_SIGNUP?: string;
}

/**
 * Structural gate (spec R1): the strict `"true"` comparison
 * (`isTelemetryRecordIOEnabled` precedent) AND a configured mailer —
 * signup without a verification mail cannot exist, so an SMTP-less deploy
 * keeps the route a 404 even when the flag is set. Default OFF.
 */
export function isOrgSelfSignupEnabled(env: OrgSignupEnv = process.env): boolean {
  return env.MW_ORG_SELF_SIGNUP === "true" && isMailerConfigured(env);
}

/**
 * Client address for the abuse limiter: the one the server left in
 * `X-Forwarded-For` (`server-client-address.ts`, ADR-0280). Requests without a
 * known address share the ONE `"direct"` bucket — strictly tighter than
 * per-address, never looser.
 */
function clientAddressOf(request: Request): string {
  return request.headers.get("x-forwarded-for") ?? "direct";
}

/** Gate 1 approved values (spec R4): application 5/h/IP, completion 30/h/IP. */
const APPLY_LIMIT = { requests: 5, window: "1 h" } as const;
const COMPLETE_LIMIT = { requests: 30, window: "1 h" } as const;

let applyLimiter: RateLimiter | undefined;
let completeLimiter: RateLimiter | undefined;

/**
 * ALWAYS-ON defense (spec R4): Redis configured → shared sliding window;
 * otherwise the in-process fallback — never fail-open (deliberately NOT the
 * soft-skip shape of the web AI-endpoint limiters). A store that cannot
 * count refuses the request, and so does one that does not answer in time
 * (ADR-0268).
 */
function orgSignupApplyLimiter(): RateLimiter {
  applyLimiter ??= isCacheEnabled()
    ? createRateLimiter({ ...APPLY_LIMIT, prefix: "mw:rl:org-signup" })
    : createMemoryRateLimiter(APPLY_LIMIT);
  return applyLimiter;
}

function orgSignupCompleteLimiter(): RateLimiter {
  completeLimiter ??= isCacheEnabled()
    ? createRateLimiter({ ...COMPLETE_LIMIT, prefix: "mw:rl:org-signup-verify" })
    : createMemoryRateLimiter(COMPLETE_LIMIT);
  return completeLimiter;
}

/**
 * Whether the caller is within `limiter`'s count. The shared limiter throws
 * when its store cannot count, and answers "allowed" when it stopped waiting
 * for its store: that second answer is not a count, and is thrown here as
 * the same kind of error, so both end the request before anything is sent
 * or issued.
 */
async function withinOrgSignupLimit(limiter: RateLimiter, request: Request): Promise<boolean> {
  const answer = await limiter.limit(clientAddressOf(request));
  if (answer.reason === "timeout")
    throw new RateLimitStoreError("rate limit store failed: timeout");
  return answer.success;
}

/** Test seam: drop the in-process limiter state between cases. */
export function resetOrgSignupRateLimiters(): void {
  applyLimiter = undefined;
  completeLimiter = undefined;
}

/** Verification-mail delivery failure — retryable, distinct from a dead DB. */
class OrgSignupMailError extends Error {
  override name = "OrgSignupMailError";
}

export type ApplyOrgSignupResult =
  | { outcome: "sent"; email: string }
  | { outcome: "email_in_use" }
  | { outcome: "refused"; status: number; error: string };

/**
 * The `/org/signup` application core: rate limit → the choke commits the
 * ledger row and then mails, holding no transaction while the mail is on
 * its way (a failed send takes the row back — spec OQ4, the self-hosted
 * SMTP misconfiguration must not be silent), with the existing-staff email
 * answered as guidance, not a ledger row (PRD journey 2).
 */
export async function applyOrgSignup(
  request: Request,
  input: {
    companyName: string;
    founderName: string;
    email: string;
    locale: SupportedLocale;
    persistentLocale: SupportedLocale;
  },
): Promise<ApplyOrgSignupResult> {
  const t = getFixedTForRequest(request);
  const operation = beginAccountOperation(request, "organization_created", "signup");
  if (!(await withinOrgSignupLimit(orgSignupApplyLimiter(), request))) {
    return { outcome: "refused", status: 429, error: t("auth:orgSignup.rateLimited") };
  }
  // Env-gated subaddress ban (ADR-0127): refused at the application step —
  // where the email identity is chosen — before any ledger row or mail.
  if (isEmailSubaddressBanEnabled() && isSubaddressedEmail(input.email)) {
    return { outcome: "refused", status: 400, error: t("auth:errors.emailSubaddressBanned") };
  }
  // BETTER_AUTH_URL (the documented public-origin pin) wins over the
  // request origin behind a TLS-terminating proxy (the inviteStaff posture).
  const origin = process.env.BETTER_AUTH_URL
    ? new URL(process.env.BETTER_AUTH_URL).origin
    : new URL(request.url).origin;
  try {
    const created = await createOrgSignupRequest(
      getDb(),
      {
        companyName: input.companyName,
        founderName: input.founderName,
        email: input.email,
        locale: input.persistentLocale,
      },
      async ({ token, email, requestId, appliedAt }) => {
        // Confirmation can win even when delivery later reports a timeout.
        if (operation) linkApplication(operation, { requestId, appliedAt });
        const url = `${origin}/org/signup/verify?token=${encodeURIComponent(token)}`;
        const mail = renderAuthMail("org_signup_verification", {
          locale: input.locale,
          url,
          companyName: input.companyName,
        });
        try {
          await sendAuthMail({ to: email, ...mail });
        } catch (cause) {
          throw new OrgSignupMailError("verification mail delivery failed", { cause });
        }
      },
    );
    return { outcome: "sent", email: created.email };
  } catch (error) {
    if (error instanceof OrgSignupEmailInUseError) return { outcome: "email_in_use" };
    if (error instanceof OrgSignupMailError) {
      return { outcome: "refused", status: 502, error: t("auth:orgSignup.mailFailed") };
    }
    const isInvalidInput =
      error !== null && typeof error === "object" && (error as Error).name === "ZodError";
    if (isInvalidInput) {
      return { outcome: "refused", status: 400, error: t("auth:errors.invalidInput") };
    }
    throw error;
  }
}

export type CompleteOrgSignupResult =
  | { outcome: "issued"; headers: Headers }
  | { outcome: "issued_signin_failed" }
  | { outcome: "refused"; status: number; error: string };

/**
 * The `/org/signup/verify` completion core: rate limit → password policy →
 * ONE stable refusal for any dead token → the cross-realm password-reuse
 * check the direct-INSERT issuance bypasses (spec R3 — better-auth's ban
 * hook only covers its own HTTP paths) → hash via the staff instance's own
 * `ctx.password.hash` → one-transaction issuance → official `signInEmail`
 * auto sign-in. A failed auto sign-in falls back to `/org/signin` with the
 * account already issued.
 */
export async function completeOrgSignupSubmission(
  request: Request,
  input: {
    token: string;
    password: string;
    passwordConfirm: string;
  },
): Promise<CompleteOrgSignupResult> {
  const t = getFixedTForRequest(request);
  if (!(await withinOrgSignupLimit(orgSignupCompleteLimiter(), request))) {
    return { outcome: "refused", status: 429, error: t("auth:orgSignup.rateLimited") };
  }
  if (input.password.length < 8) {
    return { outcome: "refused", status: 400, error: t("auth:errors.passwordTooShort") };
  }
  if (input.password !== input.passwordConfirm) {
    return { outcome: "refused", status: 400, error: t("auth:errors.passwordConfirmMismatch") };
  }
  const db = getDb();
  const pending = await peekOrgSignupRequest(db, { token: input.token });
  if (pending === null) {
    return { outcome: "refused", status: 400, error: t("auth:orgSignup.invalid") };
  }
  // The founder may already be a candidate here (the shared persons
  // anchor): the same-password refusal must hold on this path too.
  const personId = await personIdByEmail(db, pending.email);
  if (
    personId !== null &&
    (await passwordReusedInRealm(db, "candidate", personId, input.password))
  ) {
    return { outcome: "refused", status: 400, error: t("auth:errors.passwordReused") };
  }
  const ctx = await getStaffAuth().$context;
  const operation = beginAccountOperation(request, "organization_created");
  const passwordHash = await ctx.password.hash(input.password);
  let email: string;
  try {
    // The issuance commits in the data layer, which then announces the new
    // organization to the edition's after-commit hooks; what an edition does
    // for it lives behind that seam, and the completion here does not wait on
    // or read any of it.
    const completed = await completeOrgSignup(db, { token: input.token, passwordHash, operation });
    email = completed.email;
  } catch (error) {
    if (error instanceof OrgSignupInvalidTokenError) {
      return { outcome: "refused", status: 400, error: t("auth:orgSignup.invalid") };
    }
    throw error;
  }
  // No legal-acceptance record here (ADR-0201): creation asks for no
  // consent, and the founder's first gated GET holds them at
  // /org/legal-notice, whose ceremony is the ledger's one writer.
  // Official sign-in path — the plaintext is in hand exactly here, so no
  // better-auth-internal session minting is needed (spec Design notes).
  const signedIn = await automaticSignIn(() =>
    signInStaffWithPasswordJustSet(request, { email, password: input.password }),
  );
  if (!signedIn.ok) return { outcome: "issued_signin_failed" };
  return { outcome: "issued", headers: signedIn.headers };
}
