import { companyNameInputSchema, companyNameKey } from "@matchwire/schema";
import { and, asc, eq, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { type OrganizationKnownName, organizationKnownNames, organizations } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * An additional name can match in search and identify the organization when a candidate
 * adds a refusal. Search can show which name matched without exposing the refusal.
 * Changing this list must not rematch existing refusals. Registration and rename can
 * resolve them later. Keep the list bounded to limit the cost of scans (ADR-0203).
 */

/** Declarations per organization — a schema-side bound on every matching probe. */
export const ORGANIZATION_KNOWN_NAME_MAX_COUNT = 10;

/** How {@link addOrganizationKnownName} folded the declaration. Only `limit` refuses. */
export type AddOrganizationKnownNameResult =
  /** A new declaration row was written. */
  | { outcome: "added"; row: OrganizationKnownName }
  /** The spelling key already declared — no write, the existing row returned. */
  | { outcome: "already"; row: OrganizationKnownName }
  /** The spelling key IS the official name's — nothing to declare, no write. */
  | { outcome: "official" }
  /** The organization already carries the cap — refused, no write. */
  | { outcome: "limit" };

/** The organization's declarations in declaration order (created_at, id). */
export async function listOrganizationKnownNames(
  db: AnyDb,
  { organizationId }: { organizationId: string },
): Promise<OrganizationKnownName[]> {
  return await db
    .select()
    .from(organizationKnownNames)
    .where(eq(organizationKnownNames.organizationId, organizationId))
    .orderBy(asc(organizationKnownNames.createdAt), asc(organizationKnownNames.id));
}

/**
 * Declare one known name. The name crosses {@link companyNameInputSchema}
 * first (trim, non-empty, ADR-0153 SHORT tier — reject throws, no write).
 * Folding is by spelling key (`companyNameKey` — the same fold the unique
 * index and the refusal backstop use): a key already declared is a no-op
 * returning the existing row, the official name's own key is a no-op with
 * nothing to return, and a set already at the cap refuses. The org row is
 * locked for the count so two concurrent adds cannot race past the cap; the
 * key unique makes the same-spelling race safe (the loser re-reads the
 * winner).
 */
export async function addOrganizationKnownName(
  db: AnyDb,
  input: { organizationId: string; name: string },
): Promise<AddOrganizationKnownNameResult> {
  const name = companyNameInputSchema.parse(input.name);
  const key = companyNameKey(name);
  return await withTransaction(db, async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId))
      .limit(1)
      .for("update");
    if (org === undefined) {
      throw new Error("the context's organization has no organizations row");
    }
    if (companyNameKey(org.name) === key) return { outcome: "official" };
    const rows = await listOrganizationKnownNames(tx, { organizationId: org.id });
    const already = rows.find((row) => companyNameKey(row.name) === key);
    if (already !== undefined) return { outcome: "already", row: already };
    if (rows.length >= ORGANIZATION_KNOWN_NAME_MAX_COUNT) return { outcome: "limit" };
    const [inserted] = await tx
      .insert(organizationKnownNames)
      .values({ organizationId: org.id, name })
      .onConflictDoNothing()
      .returning();
    if (inserted !== undefined) return { outcome: "added", row: inserted };
    const [winner] = await tx
      .select()
      .from(organizationKnownNames)
      .where(
        and(
          eq(organizationKnownNames.organizationId, org.id),
          sql`mw_company_name_key(${organizationKnownNames.name}) = ${key}`,
        ),
      )
      .limit(1);
    if (winner === undefined) {
      // Unreachable outside a torn race with a concurrent remove; fail loud.
      throw new Error("known-name add lost a remove race — retry");
    }
    return { outcome: "already", row: winner };
  });
}

/**
 * Remove one declaration by row id, scoped to the organization's own rows.
 * Idempotent: a foreign, missing, or malformed id is a no-op returning null
 * (no existence oracle). Removal is non-retroactive — rows already bound
 * through this name stay bound (the binding recorded its own moment).
 */
export async function removeOrganizationKnownName(
  db: AnyDb,
  input: { organizationId: string; knownNameId: string },
): Promise<OrganizationKnownName | null> {
  if (!UUID_PATTERN.test(input.knownNameId)) return null;
  const [removed] = await db
    .delete(organizationKnownNames)
    .where(
      and(
        eq(organizationKnownNames.id, input.knownNameId),
        eq(organizationKnownNames.organizationId, input.organizationId),
      ),
    )
    .returning();
  return removed ?? null;
}
