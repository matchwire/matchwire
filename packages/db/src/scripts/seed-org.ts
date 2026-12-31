import { parseArgs } from "node:util";
import { closeDb, getDb, organizations } from "../index";
import { getOrCreateOrganizationByName } from "./org-resolution";

/**
 * Development and e2e organization seeding: the
 * product path NEVER auto-creates a organization — organizations come from
 * self-serve sign-up or from an operator script (such as this one,
 * `bootstrap-admin` or `seed-acceptance`). This script is the minimal documented
 * seed path for `just dev` and the e2e harness:
 *
 *   DATABASE_URL=… pnpm --filter @matchwire/db seed-org [-- --name <name>]
 *
 * Idempotent by name: re-running with the same name reuses the existing row.
 *
 * `--if-empty` seeds only when `organizations` has no rows at all;
 * any existing row, whatever its name, makes the run a no-op. The hosted
 * preDeploy runs this unconditionally on every deploy — as the last step of
 * the root `railway:predeploy` script, which `railway/backend.json` calls as
 * one shell-free command (ADR-0088) — and that is what guarantees hosted
 * installs always hold ≥ 1 organization: the premise behind refusing
 * candidate sign-up on a zero-organization install (a registered candidate
 * must always be able to establish a session).
 */

async function main(): Promise<void> {
  // pnpm forwards the `--` separator verbatim; drop it so the options parse.
  const args = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--"));
  const { values } = parseArgs({
    args,
    options: { name: { type: "string" }, "if-empty": { type: "boolean" } },
  });
  const name = values.name ?? "matchwire dev";
  const db = getDb();
  try {
    if (values["if-empty"] === true) {
      const [existing] = await db
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .limit(1);
      if (existing !== undefined) {
        console.log(
          `organizations already populated ("${existing.name}": ${existing.id}); skipping seed`,
        );
        return;
      }
    }
    // Intentional opt-out: dev/preview seeds keep staff 2FA off so
    // TOTP-less staff sessions (e2e, VRT, Railway previews) work without
    // registration friction. Production onboarding never goes through this
    // script (bootstrap-admin / invitations / SSO-JIT inherit the secure
    // default) — explicit here so the value reads as a decision, not the
    // column default.
    const org = await getOrCreateOrganizationByName(db, name, { requireStaffTwoFactor: false });
    if (org.created) console.log(`seeded organization "${name}": ${org.id}`);
    else console.log(`organization "${name}" already seeded: ${org.id}`);
  } finally {
    await closeDb();
  }
}

await main();
