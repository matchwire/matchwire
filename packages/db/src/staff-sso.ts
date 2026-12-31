import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { findOrCreatePersonByEmail } from "./person-anchor";
import { orgMemberships } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * JIT provisioning for a tenant-IdP SSO sign-in (ADR-0098): the audited
 * membership writer behind {@link provisionStaffSsoFirstSignIn}, which the
 * verified-callback path calls, mirroring
 * `acceptStaffInvitation` — person find-or-create plus a `role=member`
 * membership grant in ONE transaction. The caller (the staff realm's
 * user-create hook) has already verified the IdP response; the staff AUTH
 * ACCOUNT is created by better-auth after this commits, and the realm
 * confirms the roster row again right after that write
 * (`keepStaffLoginOnlyWithRosterRow`): a person removed in between keeps no
 * login. A re-run for the same email is idempotent (both writes are
 * find-or-create shaped).
 *
 * An existing membership always wins (`onConflictDoNothing`): JIT never
 * changes a role someone already holds — an admin's first SSO sign-in must
 * not demote them to member.
 */
export interface ProvisionedStaffSsoIdentity {
  organizationId: string;
  personId: string;
  personCreated: boolean;
  membershipCreated: boolean;
}

/** Rolls {@link provisionStaffSsoFirstSignIn} back; never leaves the module. */
class SeatRequired extends Error {}

/**
 * The first sign-in of an address through an organization's identity provider
 * (ADR-0098): {@link provisionStaffSsoIdentity} for a person who is new to the
 * service or who already holds a seat in the organization, and a refusal with
 * nothing written for a person who is in the service without a seat there.
 * That person joins by invitation. The test and the writes are one
 * transaction: the refusal is its rollback, so a person created by another
 * writer at the same moment is judged as what the transaction found.
 */
export async function provisionStaffSsoFirstSignIn(
  db: AnyDb,
  input: { organizationId: string; email: string; name: string },
): Promise<({ ok: true } & ProvisionedStaffSsoIdentity) | { ok: false; reason: "seat_required" }> {
  try {
    return await withTransaction(db, async (tx) => {
      const provisioned = await provisionStaffSsoIdentity(tx, input);
      if (!provisioned.personCreated && provisioned.membershipCreated) throw new SeatRequired();
      return { ok: true as const, ...provisioned };
    });
  } catch (error) {
    if (error instanceof SeatRequired) return { ok: false, reason: "seat_required" };
    throw error;
  }
}

export async function provisionStaffSsoIdentity(
  db: AnyDb,
  input: { organizationId: string; email: string; name: string },
): Promise<ProvisionedStaffSsoIdentity> {
  // better-auth lowercases emails before user creation; normalize here too so
  // the persons unique(email) probe can never miss on case.
  const email = input.email.trim().toLowerCase();
  const name = input.name.trim() === "" ? email : input.name.trim();
  return await withTransaction(db, async (tx) => {
    const person = await findOrCreatePersonByEmail(tx, email, {
      resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } },
    });
    const personId = person.personId;

    const granted = await tx
      .insert(orgMemberships)
      .values({ organizationId: input.organizationId, personId, role: "member" })
      .onConflictDoNothing()
      .returning({ personId: orgMemberships.personId });

    return {
      organizationId: input.organizationId,
      personId,
      personCreated: person.created,
      membershipCreated: granted.length > 0,
    };
  });
}
