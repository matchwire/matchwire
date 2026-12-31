import {
  AlreadyOrgMemberError,
  AlreadyStaffAccountError,
  changeOrgMemberRole,
  createStaffInvitationSealer,
  createStaffInvitationsBulk,
  DuplicatePersonEmailError,
  getDb,
  getOrganization,
  getOrgMembership,
  getSharingRequestStages,
  LastAdminError,
  listOrgMembers,
  listOrgMembersPage,
  listStaffInvitationsPage,
  NotOrgAdminError,
  readStaffInvitationUrlToken,
  OrgMemberNotFoundError,
  removeOrgMember,
  renameOrganization,
  resendStaffInvitation,
  revokeStaffInvitation,
  setSharingRequestStages,
  setStaffTwoFactorRequirement,
  PendingStaffInvitationError,
  replaceStaffInvitation,
  StaffEmailTakenError,
  StaffInvitationNotPendingError,
  type StaffInvitationSealer,
  type StaffInvitationsPageInput,
  StaffInvitationUrlUnavailableError,
} from "@matchwire/db";
import {
  type DisclosureContext,
  type OrgMemberRole,
  orgMemberRoleSchema,
  organizationNameSchema,
  type SharingRequestStages,
  setSharingRequestStagesInputSchema,
  type SupportedLocale,
  UUID_PATTERN,
} from "@matchwire/schema";
import { data } from "react-router";
import { presignPersonAvatarUrls } from "./avatar.server";
import { renderAuthMail } from "./auth/auth-mail-renderer.server";
import { isEmailSuppressedError, isMailerConfigured, sendAuthMail } from "./auth/mailer.server";
import { resolveStaffAuthSecret } from "./auth/staff.server";
import type { OrgActionErrorReason } from "./components/org-action-labels";
import { getInstance } from "./i18n/i18next.server";
import { requireStaffSession, type StaffSession } from "./staff-session.server";

/**
 * Server-side organization settings data access (ADR-0077): React Router
 * loaders/actions call the `@matchwire/db` choke points directly. Typed
 * refusals from the choke points surface as form errors, never 500s.
 */

/** Why the viewer may not operate the org settings surfaces. */
type OrgForbiddenReason =
  /** The organization has an admin, the viewer just is not one — ask them. */
  | "not_admin"
  /** The organization has NO admin at all — the operator bootstrap is the fix. */
  | "no_admin";

// Tampered (non-UUID) hidden-field ids refuse typed, never a raw pg 22P02
// (UUID_PATTERN gates below).

export type OrgAdminGate =
  // The gate is staff-only by construction, so it carries the FULL staff
  // session (authUserId included — SSO provider registration records it).
  | { ok: true; session: StaffSession; context: DisclosureContext }
  // The refusal carries the organization id: the no-admin guidance prints
  // it into the bootstrap command (the id's only display seat).
  | { ok: false; reason: OrgForbiddenReason; organizationId: string };

/**
 * THE admin gate: session + one `getOrgMembership` lookup. A
 * non-admin (member, plain signed-in person, or a memberless organization) gets a
 * typed refusal the routes render as a styled 403 with operator guidance —
 * never an unstyled crash.
 */
export async function requireOrgAdmin(request: Request): Promise<OrgAdminGate> {
  const session = await requireStaffSession(request);
  const context = { organizationId: session.organizationId };
  const membership = await getOrgMembership(getDb(), context, { personId: session.personId });
  if (membership?.role === "admin") {
    return { ok: true, session, context };
  }
  // Guidance keys off the ADMIN set, not mere members: a organization whose only
  // memberships are non-admin (a CLI-seeded `--role member`, say) still has
  // nobody to ask — the bootstrap command is the honest fix.
  const members = await listOrgMembers(getDb(), context);
  const hasAdmin = members.some((member) => member.role === "admin");
  return {
    ok: false,
    reason: hasAdmin ? "not_admin" : "no_admin",
    organizationId: session.organizationId,
  };
}

/**
 * The full-staff gate, `requireOrgAdmin`'s sibling (one session resolve +
 * ONE `getOrgMembership` lookup, ADR-0091): admin and member pass; a
 * session without an `org_memberships` row and an `evaluator`-role member
 * each get a typed 403 through `throw data(...)` (the shared shell
 * ErrorBoundary renders it styled). The membership requirement matches the
 * roster-consulting write seams (ADR-0185): a state those seams refuse
 * never renders an actionable staff screen. The org-permission-coverage
 * sweep pins each route surface to this gate or `requireOrgAdmin`. Link
 * hiding in the shell nav is NOT access control; the gate is (ADR-0091
 * posture).
 *
 * `options.session` forwards a session the caller already resolved
 * (realm-branch probes) so the gate does not repeat the auth round-trip.
 */
export async function requireFullStaff(
  request: Request,
  context: Parameters<typeof getInstance>[0],
  options: { session?: StaffSession | null } = {},
): Promise<StaffSession> {
  const session = await requireStaffSession(request, { session: options.session });
  const membership = await getOrgMembership(
    getDb(),
    { organizationId: session.organizationId },
    { personId: session.personId },
  );
  if (membership === null) {
    const { t } = getInstance(context);
    throw data(t("org:forbidden.notOrgMember"), { status: 403 });
  }
  if (membership.role === "evaluator") {
    const { t } = getInstance(context);
    throw data(t("org:forbidden.evaluatorRestricted"), { status: 403 });
  }
  return session;
}

export type OrgActionResult = { ok: true } | { error: OrgActionErrorReason };

/** Preserve the choke points' typed refusals as closed machine reasons. */
export function orgActionErrorFrom(error: unknown): { error: OrgActionErrorReason } | undefined {
  if (error instanceof AlreadyOrgMemberError) {
    return { error: "already_member" };
  }
  if (error instanceof LastAdminError) {
    return { error: "last_admin" };
  }
  if (error instanceof OrgMemberNotFoundError) {
    return { error: "member_not_found" };
  }
  if (error instanceof DuplicatePersonEmailError) {
    return { error: "duplicate_person_email" };
  }
  return undefined;
}

export function orgActionErrorOrThrow(error: unknown): { error: OrgActionErrorReason } {
  const mapped = orgActionErrorFrom(error);
  if (mapped !== undefined) return mapped;
  throw error;
}

export async function loadOrgProfile(
  context: DisclosureContext,
): Promise<{ id: string; name: string; requireStaffTwoFactor: boolean }> {
  return await getOrganization(getDb(), context);
}

export async function renameOrg(
  context: DisclosureContext,
  input: { name: string },
): Promise<OrgActionResult> {
  // Pre-validate with the same gate the choke point parses (reject = no write).
  if (!organizationNameSchema.safeParse(input.name).success) {
    return { error: "organization_name_required" };
  }
  await renameOrganization(getDb(), context, input);
  return { ok: true };
}

/** The stages at which matchwire asks for the name and for contact details (ADR-0163). */
export async function loadSharingRequestStages(
  context: DisclosureContext,
): Promise<SharingRequestStages> {
  return await getSharingRequestStages(getDb(), context);
}

/**
 * One row's change of {@link loadSharingRequestStages}: the item and its
 * stage as the form posts them, an empty stage for "no stage". A value
 * outside the item's list is refused before the write, and the writer checks
 * for itself that the actor is an administrator of this organization, so a
 * membership that changed after the route's gate is refused all the same.
 */
export async function saveSharingRequestStage(
  context: DisclosureContext,
  input: { item: string; stage: string },
  actorPersonId: string,
): Promise<{ ok: true } | { error: "invalid_request_stage" | "admin_only" }> {
  const stage = input.stage === "" ? null : input.stage;
  const parsed = setSharingRequestStagesInputSchema.safeParse(
    input.item === "name"
      ? { nameStage: stage }
      : input.item === "contact"
        ? { contactStage: stage }
        : { unknownItem: stage },
  );
  if (!parsed.success) return { error: "invalid_request_stage" };
  try {
    await setSharingRequestStages(getDb(), context, parsed.data, actorPersonId);
  } catch (error) {
    if (error instanceof NotOrgAdminError) return { error: "admin_only" };
    throw error;
  }
  return { ok: true };
}

export interface OrgMemberItem {
  personId: string;
  name: string;
  email: string | null;
  role: OrgMemberRole;
  since: string;
}

export async function loadOrgMembers(context: DisclosureContext): Promise<OrgMemberItem[]> {
  const entries = await listOrgMembers(getDb(), context);
  return entries.map((entry) => ({
    personId: entry.personId,
    name: entry.name,
    email: entry.email,
    role: entry.role,
    since: entry.createdAt.toISOString(),
  }));
}

/** A members-table row: the seat plus its chip avatar. */
interface OrgMemberRowItem extends OrgMemberItem {
  /** Presigned display-raster URL (`presignPersonAvatarUrls`) or null — the initials chip. */
  avatarUrl: string | null;
}

export interface OrgMembersPageData {
  rows: OrgMemberRowItem[];
  /** Filter-applied total (the pager's N). */
  total: number;
  /** Filter-independent member total (the tab label's N). */
  memberCount: number;
  /** Filter-independent admin count — the last-admin row derivation input. */
  adminCount: number;
}

/** The members-tab page at `offset` (the numbered pager's `(page - 1) × limit`). */
export async function loadOrgMembersPage(
  context: DisclosureContext,
  input: { q?: string; role?: OrgMemberRole; offset?: number; limit: number },
): Promise<OrgMembersPageData> {
  const page = await listOrgMembersPage(getDb(), context, input);
  const avatarUrls = await presignPersonAvatarUrls(page.rows.map((entry) => entry.personId));
  return {
    rows: page.rows.map((entry) => ({
      personId: entry.personId,
      name: entry.name,
      email: entry.email,
      role: entry.role,
      since: entry.createdAt.toISOString(),
      avatarUrl: avatarUrls.get(entry.personId) ?? null,
    })),
    total: page.total,
    memberCount: page.memberCount,
    adminCount: page.adminCount,
  };
}

interface StaffInvitationPageItem {
  invitationId: string;
  email: string;
  role: OrgMemberRole;
  /** ISO instant the invitation was issued (the invitation date column). */
  invitedAt: string;
  /** Whether the row's menu offers "copy invitation URL" (a seal is stored and the row is in date, ADR-0245). */
  copyable: boolean;
  /** ISO instant the invitation stops accepting (the expiry column). Resending extends expiry but the invitation date stays fixed. */
  expiresAt: string;
  /** Past `expiresAt` on the DB's clock — the row wears the expired chip (never judged in the browser). */
  expired: boolean;
}

export interface StaffInvitationsPageData {
  rows: StaffInvitationPageItem[];
  /** Rows matching the tab's search/filter (the pager's N). */
  total: number;
  /** Pending total regardless of search/filter (the tab label's N). */
  pendingCount: number;
}

/**
 * The invites-tab page — PENDING invitations only, narrowed by the
 * tab's own `q`/`role` when the invites tab is the selected one.
 */
export async function loadStaffInvitationsPage(
  context: DisclosureContext,
  input: StaffInvitationsPageInput,
): Promise<StaffInvitationsPageData> {
  const page = await listStaffInvitationsPage(getDb(), context, input);
  return {
    rows: page.rows.map((entry) => ({
      invitationId: entry.invitationId,
      email: entry.email,
      role: entry.role,
      invitedAt: entry.createdAt.toISOString(),
      copyable: entry.copyable,
      expiresAt: entry.expiresAt.toISOString(),
      expired: entry.expired,
    })),
    total: page.total,
    pendingCount: page.pendingCount,
  };
}

export async function changeMemberRole(
  context: DisclosureContext,
  input: { personId: string; role: string },
): Promise<OrgActionResult> {
  if (!UUID_PATTERN.test(input.personId)) {
    return { error: "member_not_found" };
  }
  if (!orgMemberRoleSchema.safeParse(input.role).success) {
    return { error: "invalid_role" };
  }
  try {
    await changeOrgMemberRole(getDb(), context, input);
  } catch (error) {
    return orgActionErrorOrThrow(error);
  }
  return { ok: true };
}

export async function removeMember(
  context: DisclosureContext,
  input: { personId: string },
): Promise<OrgActionResult> {
  if (!UUID_PATTERN.test(input.personId)) {
    return { error: "member_not_found" };
  }
  try {
    await removeOrgMember(getDb(), context, input);
  } catch (error) {
    return orgActionErrorOrThrow(error);
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Staff invitations grant membership at acceptance, never at invitation.
// ---------------------------------------------------------------------------

/**
 * The seal the invitation chokes write and read the URL token with
 * (ADR-0245), derived ONCE per process from the staff realm's own secret —
 * no second secret is deployed, and `@matchwire/db` reads no environment.
 * Dev falls back to the realm's fixed dev secret and production refuses to
 * boot without one, so this tier has no "no key" state: the only degraded
 * rows are those written without a seal or under a since-rotated root, and
 * both answer "re-send" at the copy.
 */
let invitationSealerCache: StaffInvitationSealer | undefined;
function invitationSealer(): StaffInvitationSealer {
  invitationSealerCache ??= createStaffInvitationSealer(resolveStaffAuthSecret(process.env));
  return invitationSealerCache;
}

/**
 * The invitation URL's origin: behind a TLS-terminating proxy the request
 * origin can read http:// — BETTER_AUTH_URL (the documented public-origin
 * pin) wins when set. One rule for the mailed URL and the copied one, so
 * the two are the same string.
 */
export function inviteUrlOrigin(
  requestOrigin: string,
  env: { BETTER_AUTH_URL?: string } = process.env,
): string {
  return env.BETTER_AUTH_URL ? new URL(env.BETTER_AUTH_URL).origin : requestOrigin;
}

/**
 * The ONE invitation URL — the mailed one and the copied one are this
 * string. The token rides the query (`/org/invite?token=`), never the path:
 * the hosting platform's edge HTTP log keeps every request's path, and a
 * token in it stays there for as long as that log is kept (ADR-0247).
 */
export function invitationUrl(requestOrigin: string, token: string): string {
  return `${inviteUrlOrigin(requestOrigin)}/org/invite?token=${encodeURIComponent(token)}`;
}

/** One delivered invitation: the address plus the mail outcome (the URL is the mail's alone). */
interface InviteDelivery {
  email: string;
  mailed: boolean;
  /** The mail was refused by the suppression ledger (ADR-0124) — the
   * route surfaces `auth:errors.emailSuppressed`; the invitation stands. */
  mailSuppressed: boolean;
}

/**
 * Build a freshly minted token's URL and (mailer configured) send the
 * invitation mail — the ONE delivery leg the bulk and resend surfaces
 * share. The URL leaves here only inside the mail: the page shows no URL
 * (ADR-0245), and the admin copies the same one later from the row's menu
 * (`readInvitationUrl`). Mail is best-effort; a suppression refusal
 * (ADR-0124) is still surfaced so the admin knows the address cannot
 * receive mail.
 */
async function deliverInvitation(
  created: { token: string; email: string },
  input: { origin: string; compositionLocale: SupportedLocale; orgName: string | null },
): Promise<InviteDelivery> {
  const inviteUrl = invitationUrl(input.origin, created.token);
  let mailed = false;
  let mailSuppressed = false;
  if (input.orgName !== null) {
    try {
      const mail = renderAuthMail("staff_invitation", {
        locale: input.compositionLocale,
        url: inviteUrl,
        orgName: input.orgName,
      });
      await sendAuthMail({ to: created.email, ...mail });
      mailed = true;
    } catch (error) {
      mailSuppressed = isEmailSuppressedError(error);
    }
  }
  return { email: created.email, mailed, mailSuppressed };
}

/**
 * The organization name for invitation mails (ADR-0164: the name is the
 * invitation's trust anchor — a stranger must see who invited them before
 * opening the link), or `null` when no mailer is configured (= send no
 * mail).
 */
async function invitationMailOrgName(context: DisclosureContext): Promise<string | null> {
  if (!isMailerConfigured()) return null;
  const { name } = await getOrganization(getDb(), context);
  return name;
}

/**
 * The standing pending invitation a refused entry collided with, plus the
 * role the refused entry asked for — the route tells the two apart (same
 * role: point at the row's resend; another role: offer the replacement).
 */
export interface PendingInviteCollision {
  invitationId: string;
  role: OrgMemberRole;
  requestedRole: OrgMemberRole;
}

export interface BulkInviteResult {
  ok: true;
  /** Created invitations with their mail outcomes, in input order. */
  created: InviteDelivery[];
  /** Refused entries, echoing the input address (partial success); `pending` rides `invitation_pending` only. */
  failures: { email: string; reason: OrgActionErrorReason; pending?: PendingInviteCollision }[];
}

/**
 * Bulk staff invitation with partial success: valid entries are created
 * (and mailed when SMTP is configured), refused ones come back with their
 * address. The caller gates the batch size (≤ STAFF_INVITATION_BULK_MAX)
 * and non-emptiness; the choke's own RangeError stays the backstop.
 */
export async function inviteStaffBulk(
  context: DisclosureContext,
  input: {
    entries: ReadonlyArray<{ email: string; role: string }>;
    invitedByPersonId: string;
    origin: string;
    compositionLocale: SupportedLocale;
  },
): Promise<BulkInviteResult> {
  const { created, failures } = await createStaffInvitationsBulk(getDb(), context, {
    entries: input.entries,
    invitedByPersonId: input.invitedByPersonId,
    sealer: invitationSealer(),
  });
  const orgName = created.length > 0 ? await invitationMailOrgName(context) : null;
  const deliveries: InviteDelivery[] = [];
  for (const invitation of created) {
    deliveries.push(
      await deliverInvitation(invitation, {
        origin: input.origin,
        compositionLocale: input.compositionLocale,
        orgName,
      }),
    );
  }
  // The choke echoes the input address verbatim, so the refused entry's own
  // role is read back from the batch by that address (a repeated address was
  // folded to its first line — the first match is the line that ran).
  const requestedRoleOf = (email: string): OrgMemberRole | undefined => {
    const role = input.entries.find((entry) => entry.email === email)?.role;
    const parsed = orgMemberRoleSchema.safeParse(role);
    return parsed.success ? parsed.data : undefined;
  };
  return {
    ok: true,
    created: deliveries,
    failures: failures.map((failure) => {
      if (failure.reason === "invitation_pending") {
        const requestedRole = requestedRoleOf(failure.email) ?? failure.pending.role;
        return {
          email: failure.email,
          reason: "invitation_pending" as const,
          pending: { ...failure.pending, requestedRole },
        };
      }
      return {
        email: failure.email,
        reason:
          failure.reason === "invalid_entry" ? ("invalid_invitation" as const) : failure.reason,
      };
    }),
  };
}

/** The two refusals every verb that issues an invitation URL shares: the address already signs in. */
type InviteeHasStaffLoginReason = "staff_account_exists" | "staff_email_taken";

function inviteeHasStaffLoginFrom(
  error: unknown,
): { error: InviteeHasStaffLoginReason } | undefined {
  if (error instanceof AlreadyStaffAccountError) return { error: "staff_account_exists" };
  if (error instanceof StaffEmailTakenError) return { error: "staff_email_taken" };
  return undefined;
}

export type ResendInvitationResult =
  | { ok: true; delivery: InviteDelivery }
  | { error: "invitation_not_pending" | InviteeHasStaffLoginReason };

/**
 * Re-issue a pending invitation (new token + fresh TTL + a fresh seal — the
 * old URL dies, deliberately: re-sending is a different verb from copying)
 * and deliver the NEW URL by mail when SMTP is configured; the admin copies
 * it from the row afterwards. An address that has come to hold a staff login
 * since the invitation went out is refused with its own reason, and no mail
 * goes out.
 */
export async function resendStaffInvitationMail(
  context: DisclosureContext,
  input: { invitationId: string; origin: string; compositionLocale: SupportedLocale },
): Promise<ResendInvitationResult> {
  let resent: Awaited<ReturnType<typeof resendStaffInvitation>>;
  try {
    resent = await resendStaffInvitation(getDb(), context, {
      invitationId: input.invitationId,
      sealer: invitationSealer(),
    });
  } catch (error) {
    if (error instanceof StaffInvitationNotPendingError) {
      return { error: "invitation_not_pending" };
    }
    const hasLogin = inviteeHasStaffLoginFrom(error);
    if (hasLogin !== undefined) return hasLogin;
    throw error;
  }
  const delivery = await deliverInvitation(resent, {
    origin: input.origin,
    compositionLocale: input.compositionLocale,
    orgName: await invitationMailOrgName(context),
  });
  return { ok: true, delivery };
}

export type ReplaceInvitationResult =
  | { ok: true; delivery: InviteDelivery }
  | {
      error:
        | "invitation_not_pending"
        | "invalid_role"
        | InviteeHasStaffLoginReason
        | "invitation_pending";
    };

/**
 * Replace a pending invitation with one for another role (the band's
 * change and reinvite, D-219): the choke deletes the old row and issues a
 * new one for the same address — new token, fresh seal, today's invitation
 * date, this admin as the inviter — and the NEW URL goes out by mail when
 * SMTP is configured. The old URL dies with its row. The refusals the
 * shared insert can still raise (an account appeared, here or in another
 * organization, or another admin re-invited the address in the gap) come
 * back as their own reasons.
 */
export async function replaceStaffInvitationMail(
  context: DisclosureContext,
  input: {
    invitationId: string;
    role: string;
    invitedByPersonId: string;
    origin: string;
    compositionLocale: SupportedLocale;
  },
): Promise<ReplaceInvitationResult> {
  if (!orgMemberRoleSchema.safeParse(input.role).success) {
    return { error: "invalid_role" };
  }
  let replaced: Awaited<ReturnType<typeof replaceStaffInvitation>>;
  try {
    replaced = await replaceStaffInvitation(getDb(), context, {
      invitationId: input.invitationId,
      role: input.role,
      invitedByPersonId: input.invitedByPersonId,
      sealer: invitationSealer(),
    });
  } catch (error) {
    if (error instanceof StaffInvitationNotPendingError) {
      return { error: "invitation_not_pending" };
    }
    const hasLogin = inviteeHasStaffLoginFrom(error);
    if (hasLogin !== undefined) return hasLogin;
    if (error instanceof PendingStaffInvitationError) {
      return { error: "invitation_pending" };
    }
    throw error;
  }
  const delivery = await deliverInvitation(replaced, {
    origin: input.origin,
    compositionLocale: input.compositionLocale,
    orgName: await invitationMailOrgName(context),
  });
  return { ok: true, delivery };
}

export type InvitationUrlResult =
  | { ok: true; inviteUrl: string }
  | { error: "invitation_not_pending" | "invitation_url_unavailable" };

/**
 * The row's "copy invitation URL" (ADR-0245): the SAME URL the invitation
 * was issued with, for as long as it is pending and in date — read from the
 * seal at the moment of copying, never carried in loader data. A row that
 * is no longer pending (accepted, revoked, expired, another organization's,
 * unknown) and a row whose seal cannot be read (written before the seal
 * existed, or under a since-rotated root) are the two typed refusals.
 */
export async function readInvitationUrl(
  context: DisclosureContext,
  input: { invitationId: string; origin: string },
): Promise<InvitationUrlResult> {
  try {
    const { token } = await readStaffInvitationUrlToken(getDb(), context, {
      invitationId: input.invitationId,
      sealer: invitationSealer(),
    });
    return { ok: true, inviteUrl: invitationUrl(input.origin, token) };
  } catch (error) {
    if (error instanceof StaffInvitationNotPendingError) {
      return { error: "invitation_not_pending" };
    }
    if (error instanceof StaffInvitationUrlUnavailableError) {
      return { error: "invitation_url_unavailable" };
    }
    throw error;
  }
}

/** Revoke (physically delete) a pending invitation — its URL then falls to the standing stable refusal. */
export async function revokeInvitation(
  context: DisclosureContext,
  input: { invitationId: string },
): Promise<{ ok: true } | { error: "invitation_not_pending" }> {
  try {
    await revokeStaffInvitation(getDb(), context, { invitationId: input.invitationId });
  } catch (error) {
    if (error instanceof StaffInvitationNotPendingError) {
      return { error: "invitation_not_pending" };
    }
    throw error;
  }
  return { ok: true };
}

/** Organization 2FA policy toggle (admin gate is the route's job). */
export async function setStaffTwoFactorPolicy(
  context: DisclosureContext,
  input: { required: boolean },
): Promise<OrgActionResult> {
  await setStaffTwoFactorRequirement(getDb(), context, input);
  return { ok: true };
}
