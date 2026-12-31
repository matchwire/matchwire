import type { IntentViewerScope } from "@matchwire/schema";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { candidateRefusals, orgMemberships } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Build the cross-organization viewer scope inside the caller's transaction (ADR-0117).
 * Use the same employer and exclusion sets on every surface. A candidate's refusal blocks
 * the pair from matching. Also hide the candidate's intent wherever the company can still
 * see that pair, including an open room or interest panel.
 */

/**
 * Resolve the `cross_organization` viewer scope for ONE surfaced person inside the
 * CALLER's transaction, so call sites never hand-assemble the sets (ADR-0117):
 *
 * - `employerOrgIds` = the orgs where the person holds an `org_memberships`
 *   row — structural employment facts only, never the free-text `work[]`
 *   names. Persons are service-global (one row per human), so memberships
 *   name every employing org directly; verified employment is to extend this.
 * - `deniedOrgIds` = the orgs the person excluded from matching
 *   (active `candidate_refusals` rows): the unified entity supplies
 *   the deny set, so a designated org loses the intent fields on every
 *   surviving cross-organization surface (rooms in progress included).
 *
 * Both reads ride the caller's transaction WITHOUT an organization predicate — the
 * person is service-global; this is the same access geometry as the surface's own
 * token-based person fetch. {@link resolveIntentViewerScopes} does the same for a list.
 */
export async function resolveIntentViewerScope(
  tx: Transaction,
  input: { personId: string; viewerOrgId: string },
): Promise<IntentViewerScope> {
  const memberships = await tx
    .select({ organizationId: orgMemberships.organizationId })
    .from(orgMemberships)
    .where(eq(orgMemberships.personId, input.personId));
  // BOUND rows only: a name-only refusal (`refused_org_id` NULL)
  // names no org to deny — it enters no scope until it binds.
  const refusals = await tx
    .select({ deniedOrgId: sql<string>`${candidateRefusals.refusedOrgId}` })
    .from(candidateRefusals)
    .where(
      and(
        eq(candidateRefusals.personId, input.personId),
        isNotNull(candidateRefusals.refusedOrgId),
        isNull(candidateRefusals.revokedAt),
      ),
    );
  return {
    kind: "cross_organization",
    viewerOrgId: input.viewerOrgId,
    employerOrgIds: [...new Set(memberships.map((row) => row.organizationId))],
    deniedOrgIds: [...new Set(refusals.map((row) => row.deniedOrgId))],
  };
}

/**
 * The batch keyed-read slice for {@link resolveIntentViewerScopes} — the same
 * ADR-0100 bound the org-membership keyed lookup uses; the resolver slices
 * internally so a surfaced set larger than one slice still resolves in
 * O(set / slice) queries, never per-row.
 */
const INTENT_SCOPE_RESOLVE_MAX_IDS = 500;

/**
 * For each batch of person IDs, read memberships and active refusals that
 * name a known organization. Neither query filters by the viewer's organization,
 * and no row policy narrows the results (ADR-0070).
 *
 * Each requested person gets a scope with the viewer's organization, even
 * when both lists are empty. Use the scope to decide what to show on each
 * row, keeping refusals out of counts, ordering and pagination.
 */
export async function resolveIntentViewerScopes(
  db: AnyDb | Transaction,
  input: { personIds: readonly string[]; viewerOrgId: string },
): Promise<Map<string, IntentViewerScope>> {
  const uniqueIds = [...new Set(input.personIds)];
  const scopes = new Map<string, IntentViewerScope>();
  if (uniqueIds.length === 0) return scopes;
  const employersByPersonId = new Map<string, Set<string>>();
  const deniedByPersonId = new Map<string, Set<string>>();
  await withTransaction(db, async (tx) => {
    for (let i = 0; i < uniqueIds.length; i += INTENT_SCOPE_RESOLVE_MAX_IDS) {
      const slice = uniqueIds.slice(i, i + INTENT_SCOPE_RESOLVE_MAX_IDS);
      const memberships = await tx
        .select({
          personId: orgMemberships.personId,
          organizationId: orgMemberships.organizationId,
        })
        .from(orgMemberships)
        .where(inArray(orgMemberships.personId, slice));
      for (const row of memberships) {
        const set = employersByPersonId.get(row.personId) ?? new Set<string>();
        set.add(row.organizationId);
        employersByPersonId.set(row.personId, set);
      }
      // Only bound refusals can exclude a known organization.
      const refusals = await tx
        .select({
          personId: candidateRefusals.personId,
          deniedOrgId: sql<string>`${candidateRefusals.refusedOrgId}`,
        })
        .from(candidateRefusals)
        .where(
          and(
            inArray(candidateRefusals.personId, slice),
            isNotNull(candidateRefusals.refusedOrgId),
            isNull(candidateRefusals.revokedAt),
          ),
        );
      for (const row of refusals) {
        const set = deniedByPersonId.get(row.personId) ?? new Set<string>();
        set.add(row.deniedOrgId);
        deniedByPersonId.set(row.personId, set);
      }
    }
  });
  for (const personId of uniqueIds) {
    scopes.set(personId, {
      kind: "cross_organization",
      viewerOrgId: input.viewerOrgId,
      employerOrgIds: [...(employersByPersonId.get(personId) ?? [])],
      deniedOrgIds: [...(deniedByPersonId.get(personId) ?? [])],
    });
  }
  return scopes;
}

/**
 * Fail-loud accessor over {@link resolveIntentViewerScopes}'s map: surfaces
 * look up scopes for exactly the ids they resolved (the resolver guarantees
 * an entry per requested id), so a missing entry is a broken contract to
 * throw on — never a person to fail open (or silently intent-less) on.
 */
export function intentViewerScopeOf(
  scopes: ReadonlyMap<string, IntentViewerScope>,
  personId: string,
): IntentViewerScope {
  const scope = scopes.get(personId);
  if (scope === undefined) {
    throw new Error(
      "intent viewer scope missing for a surfaced person — resolve the surfaced set first",
    );
  }
  return scope;
}
