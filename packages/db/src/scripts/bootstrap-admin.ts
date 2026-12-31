import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { hashPassword } from "better-auth/crypto";
import {
  addOrgMember,
  AlreadyOrgMemberError,
  changeOrgMemberRole,
  closeDb,
  getDb,
  getOrgMembership,
  mintStaffCredentialAccount,
  OrgMemberNotFoundError,
} from "../index";
import { resolveBootstrapOrganization } from "./org-resolution";

/**
 * First staff-account bootstrap (ADR-0098): the staff auth realm
 * is invite-only, and invitations are created by an org admin — who must
 * therefore exist first. This script runs from the operator's terminal:
 * organization (created when none exists; with several, `--org-name` selects
 * the target explicitly), person, admin membership, and the staff auth
 * account (initial password printed ONCE). After this, staff onboarding is self-serve via /org/members
 * invitations; role management stays grant-member.
 *
 * The staff credential pair is minted through org.ts's
 * `mintStaffCredentialAccount` compose verb — the occupations CLI posture
 * (the owner module owns the write mapping; this script never inserts
 * staff_auth_* directly). better-auth's runtime lives in the web app and is
 * unavailable here, so the verb writes the adapter-managed tables in one DB
 * transaction; the password hash uses the same better-auth scrypt
 * (`better-auth/crypto`), so /org/signin verifies it. The generated
 * password is 96-bit random — the cross-realm reuse ban cannot trip on it
 * by construction. The verb writes a login only for a person on the roster:
 * a membership removed between the two steps below ends this script with no
 * account and exit code 1.
 */

const USAGE =
  "usage: pnpm --filter @matchwire/db bootstrap-admin -- " +
  "--email <email> [--name <display name>] [--org-name <name>]";

const INITIAL_PASSWORD_BYTES = 12;

function printStaffAccountReady(email: string, organizationId: string, password: string) {
  console.log("");
  console.log(`staff account ready: ${email} (organization ${organizationId})`);
  console.log(`initial password (shown ONCE — change it after first sign-in):`);
  console.log(`  ${password}`);
  console.log("sign in at /org/signin");
  // Two-step forced onboarding: organizations default to
  // requireStaffTwoFactor = true, so after the forced password change the
  // staff gate walks this account through TOTP registration on
  // /org/onboarding before any company surface opens.
  console.log(
    "first sign-in is a two-step onboarding: change the password, then register TOTP " +
      "(staff two-factor is enforced by default; both happen on /org/onboarding)",
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const { values } = parseArgs({
    args,
    options: {
      email: { type: "string" },
      name: { type: "string" },
      "org-name": { type: "string" },
    },
  });
  const email = values.email?.trim().toLowerCase();
  if (!email?.includes("@")) {
    console.error(USAGE);
    process.exitCode = 1;
    return;
  }
  const name = values.name ?? email.split("@")[0] ?? email;
  const db = getDb();
  try {
    // Organization selection at any organization count: zero rows creates one
    // (an operator terminal action, never the product path), a sole row is
    // the default, several rows require an exact --org-name — an implicit
    // default would issue an admin into an unintended organization.
    const resolved = await resolveBootstrapOrganization(db, {
      name: values["org-name"],
      defaultName: "matchwire dev",
    });
    if (!resolved.ok) {
      console.error("several organizations exist — pick one with --org-name <name> (exact match):");
      for (const org of resolved.organizations) console.error(`  ${org.name} (${org.id})`);
      process.exitCode = 1;
      return;
    }
    const organizationId = resolved.id;
    if (resolved.created) console.log(`organization created: ${organizationId}`);
    const context = { organizationId };

    let personId: string;
    try {
      const added = await addOrgMember(db, context, { email, name, role: "admin" });
      personId = added.personId;
      console.log(`person ${personId}${added.personCreated ? " (created)" : ""}, role admin`);
    } catch (error) {
      if (!(error instanceof AlreadyOrgMemberError)) throw error;
      personId = error.personId;
      const membership = await getOrgMembership(db, context, { personId });
      if (membership?.role !== "admin") {
        await changeOrgMemberRole(db, context, { personId, role: "admin" });
        console.log(`person ${personId}: existing membership upgraded to admin`);
      } else {
        console.log(`person ${personId}: already an admin`);
      }
    }

    // Staff auth account through the org.ts compose verb. The verb's
    // internal existence check makes "never overwrite a password on
    // re-bootstrap" structural: an existing account returns created: false
    // with zero writes, and this script refuses (password resets go through
    // the web flows, never a re-bootstrap).
    const password = randomBytes(INITIAL_PASSWORD_BYTES).toString("base64url");
    // requirePasswordChange: the initial password is printed to
    // the terminal (shell history / logs) — the staff gate forces a change
    // at first sign-in before any company surface opens.
    let minted: Awaited<ReturnType<typeof mintStaffCredentialAccount>>;
    try {
      minted = await mintStaffCredentialAccount(db, {
        organizationId,
        personId,
        name,
        email,
        passwordHash: await hashPassword(password),
        requirePasswordChange: true,
      });
    } catch (error) {
      if (!(error instanceof OrgMemberNotFoundError)) throw error;
      console.error(
        `${email} was removed from the organization while this ran — no staff account was created`,
      );
      process.exitCode = 1;
      return;
    }
    if (!minted.created) {
      console.error(
        `a staff account already exists for ${email} — sign in at /org/signin ` +
          "(bootstrap-admin never resets passwords)",
      );
      process.exitCode = 1;
      return;
    }

    printStaffAccountReady(email, organizationId, password);
  } finally {
    await closeDb();
  }
}

await main();
