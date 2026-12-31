import { type Database, getOrgMembership, staffAuthUsers } from "@matchwire/db";
import { getExtension, hasExtension, staffNonSsoSessionGateSlot } from "@matchwire/edition";
import { APIError } from "better-auth/api";
import { eq } from "drizzle-orm";

/**
 * The ONE place a non-SSO staff session can be refused, called from the
 * staff realm's `session.create.before` hook for every session issued
 * OUTSIDE an SSO callback scope. All non-SSO paths (password, passkey,
 * TOTP/backup-code continuation, credential-management rotations) converge
 * on session issuance, so nothing needs a per-endpoint path list — and a
 * refusal can only fire AFTER the caller's own credential verified, so no
 * pre-verification existence oracle is added.
 *
 * The core holds the CALL ORDER and nothing else; whether an organization
 * wants its staff signed in through its identity provider only — the policy,
 * its table, its code — is the loaded module's to know
 * (`staffNonSsoSessionGateSlot`, docs/decisions/0037). Each later step can
 * only refuse what survived the earlier ones, so the module can never lock
 * an admin out:
 *
 * 1. Community (no gate registered): pass, zero reads — observable
 *    behavior is exactly the pre-EE realm.
 * 2. `admin`: pass without asking. The escape hatch is this core call
 *    order — no module code path can reach an admin's sign-in. It is the
 *    admin's alone: a login whose person has no roster row in the
 *    organization is not one of its members, let alone its admin, and is
 *    asked about like a member.
 * 3. The one question, with the organization alone. A "no" aborts the
 *    issuance with a typed FORBIDDEN (no session row, no cookie) whose
 *    `code` is the module's word verbatim and whose `relayed` mark says so
 *    to the refusal mapping (./staff-actions.server.ts), which asks the web
 *    fragment point `org-signin.refusal` for the reader's sentence.
 */
export async function assertNonSsoStaffSessionAllowed(db: Database, userId: string): Promise<void> {
  if (!hasExtension(staffNonSsoSessionGateSlot)) return;
  const [staffUser] = await db
    .select({
      personId: staffAuthUsers.personId,
      organizationId: staffAuthUsers.organizationId,
    })
    .from(staffAuthUsers)
    .where(eq(staffAuthUsers.id, userId))
    .limit(1);
  // No user row: the session INSERT's own FK refuses it — nothing to gate.
  if (staffUser === undefined) return;
  const membership = await getOrgMembership(
    db,
    { organizationId: staffUser.organizationId },
    { personId: staffUser.personId },
  );
  if (membership?.role === "admin") return;
  const answer = await getExtension(staffNonSsoSessionGateSlot).allowNonSsoIssuance({
    organizationId: staffUser.organizationId,
  });
  if (answer.allowed) return;
  throw new APIError("FORBIDDEN", {
    message: "this organization does not issue staff sessions outside its identity provider",
    code: answer.refusal.code,
    relayed: true,
  });
}
