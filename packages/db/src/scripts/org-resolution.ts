import { asc, eq } from "drizzle-orm";
import type { AnyDb } from "../transaction";
import { organizations } from "../schema";

/**
 * Shared name → organization resolution for the operator scripts
 * (`bootstrap-admin`, `seed-acceptance`, `seed-org`) — the only writers of
 * `organizations` besides the product's self-serve signup path (the
 * `createOrganization` choke in `../org.ts`, reached through
 * `completeOrgSignup` — ADR-0120). Extracted so
 * the branching (create / sole default / explicit selection) is testable
 * against a real database instead of living inline in each script.
 */

/** One organization row as the scripts print it. */
interface OrgRow {
  id: string;
  name: string;
}

/** Every organization, oldest first (deterministic listing for rosters). */
async function listOrganizationsOldestFirst(db: AnyDb): Promise<OrgRow[]> {
  return await db
    .select({ id: organizations.id, name: organizations.name })
    .from(organizations)
    .orderBy(asc(organizations.createdAt), asc(organizations.id));
}

/**
 * Exact-name get-or-create (idempotent by name; the seed posture): the named
 * row is reused whatever else exists — other organizations are legitimate
 * neighbors, never an error. `values` only applies on creation; an existing
 * row keeps its settings.
 */
export async function getOrCreateOrganizationByName(
  db: AnyDb,
  name: string,
  values: { requireStaffTwoFactor?: boolean } = {},
): Promise<{ id: string; created: boolean }> {
  const [existing] = await db
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.name, name))
    .limit(1);
  if (existing !== undefined) return { id: existing.id, created: false };
  const [created] = await db
    .insert(organizations)
    .values({ name, ...values })
    .returning({ id: organizations.id });
  if (created === undefined) throw new Error("organization insert returned no row");
  return { id: created.id, created: true };
}

export type BootstrapOrgResolution =
  | { ok: true; id: string; created: boolean }
  | {
      /** No unambiguous target: several organizations and no (matching) name. */
      ok: false;
      organizations: OrgRow[];
    };

/**
 * Operator-CLI organization selection (`bootstrap-admin` semantics),
 * deterministic at any organization count:
 *
 * - zero rows: create one named `name` (or `defaultName`) — an operator
 *   terminal action, never the product path;
 * - one row: that organization, whatever its name (the historical default);
 * - several rows: `name` MUST select one exactly — a missing or unmatched
 *   name returns the roster instead, so the caller can print it and exit
 *   nonzero rather than guess (an implicit default would issue an admin
 *   into an unintended organization).
 */
export async function resolveBootstrapOrganization(
  db: AnyDb,
  input: { name?: string; defaultName: string },
): Promise<BootstrapOrgResolution> {
  const orgs = await listOrganizationsOldestFirst(db);
  const sole = orgs[0];
  if (sole === undefined) {
    const created = await getOrCreateOrganizationByName(db, input.name ?? input.defaultName);
    return { ok: true, id: created.id, created: created.created };
  }
  if (orgs.length === 1) return { ok: true, id: sole.id, created: false };
  const named = input.name === undefined ? undefined : orgs.find((org) => org.name === input.name);
  if (named === undefined) return { ok: false, organizations: orgs };
  return { ok: true, id: named.id, created: false };
}
