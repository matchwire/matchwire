import { parseArgs } from "node:util";
import { ORG_MEMBER_ROLES, orgMemberRoleSchema } from "@matchwire/schema";
import { addOrgMember, AlreadyOrgMemberError, closeDb, getDb, getOrgMembership } from "../index";

/**
 * The org-membership bootstrap: seed the
 * FIRST admin from the operator's terminal — first-sign-in auto-admin was
 * rejected because it can grant privilege silently under a race. After this, all
 * member management is self-serve in the org settings UI. Idempotent: an
 * existing member is reported, not an error.
 */

const USAGE =
  "usage: pnpm --filter @matchwire/db grant-member -- " +
  "--organization <organizations.id> --email <email> [--name <display name>] [--role admin|member]";

async function main(): Promise<void> {
  // pnpm forwards the `--` separator verbatim; drop it.
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const { values } = parseArgs({
    args,
    options: {
      organization: { type: "string" },
      email: { type: "string" },
      name: { type: "string" },
      role: { type: "string" },
    },
  });
  const role = values.role ?? "admin";
  if (!values.organization || !values.email || !orgMemberRoleSchema.safeParse(role).success) {
    console.error(USAGE);
    console.error(`  --role must be one of: ${ORG_MEMBER_ROLES.join(", ")} (default: admin)`);
    process.exitCode = 1;
    return;
  }
  const context = { organizationId: values.organization };
  try {
    const result = await addOrgMember(getDb(), context, {
      email: values.email,
      // Dev-grade display-name default: the email's local part.
      name: values.name ?? values.email.split("@")[0] ?? values.email,
      role,
    });
    console.log(
      `org membership active: ${values.email} is ${result.role} (organization ${values.organization})`,
    );
    console.log(`  person: ${result.personId}${result.personCreated ? " (created)" : ""}`);
    if (result.personCreated) {
      console.log(
        "  note: search indexing is enqueued by the app paths; this bootstrap person " +
          "gets indexed on their next profile save.",
      );
    }
    console.log("");
    console.log("this person can now sign in with that email and manage the org settings UI");
  } catch (error) {
    if (error instanceof AlreadyOrgMemberError) {
      const membership = await getOrgMembership(getDb(), context, { personId: error.personId });
      console.log(
        `already a member: ${values.email} has role ${membership?.role ?? "(unknown)"} ` +
          `(organization ${values.organization}) — nothing changed`,
      );
      return;
    }
    throw error;
  } finally {
    await closeDb();
  }
}

await main();
