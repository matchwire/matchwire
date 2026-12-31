import { and, asc, eq, sql } from "drizzle-orm";
import { candidateAuthUsers, organizations, orgMemberships } from "./schema";
import type { AnyDb } from "./transaction";

/**
 * Guidance reads for the STAFF realm's self-erasure door. The
 * erasure choke point stays `erasePerson` — `hasCandidateAccount` decides
 * whether the staff settings data tab draws the erasure row (and the wire
 * double-checks before writing), `listSoleAdminOrganizations` names the
 * organizations on a refusal; the server-side transaction remains the
 * authority (ADR-0091).
 */

/**
 * Whether the person holds a CANDIDATE-realm account. The canonical
 * "org-only" predicate is this row's ABSENCE: a staff member's person always
 * carries a `resume` (invitation acceptance creates a candidate profile), so
 * profile presence cannot distinguish the realms — only
 * `candidate_auth_users` can. Callers pass a session-derived person id;
 * a garbage id is the caller's bug, not a case this read absorbs.
 */
export async function hasCandidateAccount(db: AnyDb, personId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: candidateAuthUsers.id })
    .from(candidateAuthUsers)
    .where(eq(candidateAuthUsers.personId, personId))
    .limit(1);
  return row !== undefined;
}

export interface SoleAdminOrganization {
  organizationId: string;
  name: string;
}

/**
 * Every organization where the person is the SOLE admin — the set whose
 * non-emptiness blocks self-erasure. `erasePerson` guards the last-admin
 * invariant in EVERY organization where the person holds an admin membership
 * (the person is service-global), so this read sweeps the same range, wider
 * than the session organization alone. Named so the refusal can tell the
 * person WHERE to hand over first. Plain read, no locks, taken after the
 * refusal: it is guidance — `erasePerson`'s `FOR UPDATE` guard stays the
 * authority.
 */
export async function listSoleAdminOrganizations(
  db: AnyDb,
  personId: string,
): Promise<SoleAdminOrganization[]> {
  return await db
    .select({ organizationId: organizations.id, name: organizations.name })
    .from(orgMemberships)
    .innerJoin(organizations, eq(orgMemberships.organizationId, organizations.id))
    .where(
      and(
        eq(orgMemberships.personId, personId),
        eq(orgMemberships.role, "admin"),
        sql`(select count(*) from ${orgMemberships} as sole_admin_probe where sole_admin_probe.organization_id = ${orgMemberships.organizationId} and sole_admin_probe.role = 'admin') = 1`,
      ),
    )
    .orderBy(asc(organizations.name));
}
