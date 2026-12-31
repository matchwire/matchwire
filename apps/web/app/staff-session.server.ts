import { getDb, organizations } from "@matchwire/db";
import { UUID_PATTERN } from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { redirect } from "react-router";
import { pendingLegalRevision } from "./auth/legal-revision.server";
import {
  legalNoticeLocation,
  signInLocation,
  staffOnboardingLocation,
} from "./auth/return-to.server";
import { getStaffAuth } from "./auth/staff.server";

/**
 * Staff-realm session (ADR-0098): the second, disjoint session,
 * `mw-staff.session_token`, 12-hour absolute expiry, invite-only accounts.
 * Same `{ personId, organizationId }` shape as the candidate session so employer
 * loaders can swap gates without touching their domain reads.
 * No repair path here: a staff user without its person anchor cannot exist
 * (invite-only creation supplies it; the DB enforces NOT NULL) — anything
 * malformed is simply signed out.
 */

export interface StaffSession {
  personId: string;
  organizationId: string;
  /** better-auth user id — passkey/2FA management keys off it. */
  authUserId: string;
  email: string;
  twoFactorEnabled: boolean;
  /**
   * This SESSION was established by a tenant-IdP SSO callback — it
   * satisfies the organization two-factor gate (MFA delegated to the IdP's
   * policy). Per session, not per user: a linked account's password
   * sign-in still meets the TOTP requirement.
   */
  ssoAuthenticated: boolean;
  /** Whether a bootstrap-admin account still uses its initial password. */
  requirePasswordChange: boolean;
}

/** Resolve the staff session; anything invalid = signed out. */
export async function getStaffSession(request: Request): Promise<StaffSession | null> {
  const result = await getStaffAuth().api.getSession({ headers: request.headers });
  if (result === null) return null;
  const user = result.user as { id: string; email: string } & Record<string, unknown>;
  const sessionRow = result.session as Record<string, unknown>;
  const { personId, organizationId } = user;
  const isMalformedSession =
    typeof personId !== "string" ||
    !UUID_PATTERN.test(personId) ||
    typeof organizationId !== "string" ||
    !UUID_PATTERN.test(organizationId);
  if (isMalformedSession) {
    return null;
  }
  return {
    personId,
    organizationId,
    authUserId: user.id,
    email: user.email,
    twoFactorEnabled: user.twoFactorEnabled === true,
    ssoAuthenticated:
      typeof sessionRow.ssoProviderId === "string" && sessionRow.ssoProviderId !== "",
    requirePasswordChange: user.requirePasswordChange === true,
  };
}

/**
 * Staff gate, in order: no staff session → `/org/signin`; then the
 * legal-consent gate (ADR-0201 / ADR-0202) — with any configured legal
 * document stale for this person (never accepted: every freshly created
 * account, an IdP-provisioned one, one older than the ledger; or
 * revised since their last acceptance) — redirects to the shell-less
 * `/org/legal-notice`; then the two account-state gates — the forced
 * first-password change on bootstrap-admin accounts, and the organization
 * two-factor requirement for a TOTP-less non-SSO session — both redirect
 * to `/org/onboarding` (shell-less, outside the staff layout: while a gate
 * holds, no staff navigation exists to click). The interrupted GET rides
 * along as `returnTo`, so completing (or, for an admin, waiving) the
 * requirement resumes the original destination.
 *
 * The legal gate stands FIRST so that consent precedes any account setup
 * (the candidate realm's first-session choke, generalised over the realms):
 * a person with no ledger row, or a stale one, meets the consent face before
 * the setup face, and the destination's own gate walks them to
 * `/org/onboarding` afterwards when a setup step is still due.
 * `/org/legal-notice` therefore passes all three skip flags (it IS the legal
 * gate's completion surface, and it must render before any setup) while
 * `/org/onboarding` skips only the two account-state gates (it IS theirs)
 * and keeps the legal gate live — a person who has not consented is sent
 * to the consent face from the setup face, never the other way round, so
 * no redirect loop exists. Sign-out never runs this gate. Unconfigured
 * deployments skip the legal check before any DB read; configured ones pay
 * one ledger read per call — the shape the two-factor gate's per-request
 * organization read already established.
 *
 * A caller that already resolved the session (realm-branch loaders probe
 * with `getStaffSession` first) passes it as `options.session` so the gate
 * does not repeat the auth round-trip; the gates still run in full.
 */
export async function requireStaffSession(
  request: Request,
  options: {
    skipTwoFactorGate?: boolean;
    skipPasswordChangeGate?: boolean;
    skipLegalGate?: boolean;
    session?: StaffSession | null;
  } = {},
): Promise<StaffSession> {
  const session = options.session !== undefined ? options.session : await getStaffSession(request);
  if (session === null) throw redirect(signInLocation("staff", request));
  if (options.skipLegalGate !== true && (await pendingLegalRevision(session.personId)) !== null) {
    throw redirect(legalNoticeLocation("staff", request));
  }
  if (options.skipPasswordChangeGate !== true && session.requirePasswordChange) {
    throw redirect(staffOnboardingLocation(request));
  }
  if (
    options.skipTwoFactorGate !== true &&
    !session.twoFactorEnabled &&
    // An IdP-authenticated session already passed the organization's own MFA
    // policy at the IdP — the TOTP requirement is delegated, not skipped.
    !session.ssoAuthenticated
  ) {
    const [org] = await getDb()
      .select({ required: organizations.requireStaffTwoFactor })
      .from(organizations)
      .where(eq(organizations.id, session.organizationId))
      .limit(1);
    if (org?.required === true) throw redirect(staffOnboardingLocation(request));
  }
  return session;
}

/** Revoke the staff session without touching the candidate session. */
export async function signOutStaffHeaders(request: Request): Promise<Headers> {
  try {
    const { headers } = await getStaffAuth().api.signOut({
      headers: request.headers,
      returnHeaders: true,
    });
    return headers;
  } catch {
    return new Headers();
  }
}
