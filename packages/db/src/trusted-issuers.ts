import {
  type DisclosureContext,
  type RegistryTrustLevel,
  type RemoveTrustedIssuerInput,
  removeTrustedIssuerInputSchema,
  type TrustedIssuer,
  trustedIssuerSchema,
  type UpsertTrustedIssuerInput,
  upsertTrustedIssuerInputSchema,
} from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import { getOrgMembership } from "./org";
import { trustedIssuers } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The issuer trust registry seam contains the only
 * readers/writers of `trusted_issuers` — whom the organization trusts is an ADMIN
 * decision, so both writers gate on the acting person's
 * `getOrgMembership` role being `admin` (the ONE role-gate lookup,
 * ADR-0091). The registry is a MUTABLE organization preference (the
 * `subscriptions` posture, never capture) with no person data.
 *
 * Deny-by-default is the registry's whole point: `verifyExternalCredential`
 * promotes a credential only when its parsed issuer is listed here, and
 * never fetches keys from an unregistered origin (the SSRF surface and the
 * trust policy collapse into one rule).
 *
 * The registry is a dormant vessel today: no production surface
 * registers an issuer and none presents a credential, so no row can arrive
 * and the feature is structurally off (ADR-0096). The curation surface — an
 * organization settings page for the `admin`, with its MCP mirror — ships
 * together with the presentation tool for the person's AI once the product
 * canon names a scene for external credentials; every such surface, an
 * operator script included, reaches the table only through the two writers
 * below.
 */

/** Why a trust-registry operation was refused. Refusals write NOTHING. */
export type TrustedIssuerRefusalReason =
  /** The acting person is not an `admin` of the organization's organization (non-member, `member`, nonexistent, and cross-organization actors are indistinguishable). */
  | "not_org_admin"
  /** No such issuer registered in the caller's organization (unregistered, cross-organization, and garbage refs are indistinguishable). */
  | "trusted_issuer_not_found";

const REFUSAL_MESSAGES: Record<TrustedIssuerRefusalReason, string> = {
  not_org_admin: "only the organization organization's admins can curate the issuer registry",
  trusted_issuer_not_found: "no such trusted issuer in this organization",
};

/** Stable, non-leaky refusal — safe to surface verbatim. */
export class TrustedIssuerRefusedError extends Error {
  override name = "TrustedIssuerRefusedError";
  constructor(readonly reason: TrustedIssuerRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
  }
}

function refuse(reason: TrustedIssuerRefusalReason): never {
  throw new TrustedIssuerRefusedError(reason);
}

/** Boundary-parsed camelCase mirror of a `trusted_issuers` row. */
function toTrustedIssuer(row: typeof trustedIssuers.$inferSelect): TrustedIssuer {
  return trustedIssuerSchema.parse({
    id: row.id,
    issuerRef: row.issuerRef,
    displayName: row.displayName,
    trustLevel: row.trustLevel,
    createdAt: row.createdAt,
  });
}

/** The actor must hold the `admin` role — anything else is ONE indistinguishable refusal. */
async function requireOrgAdmin(
  tx: Transaction,
  context: DisclosureContext,
  actorPersonId: string,
): Promise<void> {
  const membership = await getOrgMembership(tx, context, { personId: actorPersonId });
  if (membership === null || membership.role !== "admin") refuse("not_org_admin");
}

/**
 * The organization's registered issuers, ordered `created_at ASC, id ASC` (a
 * total order). Reads are NOT admin-gated: the promotion pipeline and a
 * future admin surface share this one lookup. The read writes nothing.
 */
export async function listTrustedIssuers(
  db: AnyDb,
  context: DisclosureContext,
): Promise<TrustedIssuer[]> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select()
      .from(trustedIssuers)
      .where(eq(trustedIssuers.organizationId, context.organizationId))
      .orderBy(asc(trustedIssuers.createdAt), asc(trustedIssuers.id));
    return rows.map(toTrustedIssuer);
  });
}

/**
 * Register (or update) one issuer for the organization — admin-only. UNIQUE
 * `(organization_id, issuer_ref)` gives race-safe upsert semantics: re-registering
 * an issuer updates its `displayName`/`trustLevel` in place (the registered
 * level is what {@link verifyExternalCredential} stamps onto promoted
 * annotations from then on; already-written annotations keep their level —
 * capture is append-only). Refusal: `not_org_admin`, zero writes.
 */
export async function upsertTrustedIssuer(
  db: AnyDb,
  context: DisclosureContext,
  input: UpsertTrustedIssuerInput,
): Promise<TrustedIssuer> {
  const parsed = upsertTrustedIssuerInputSchema.parse(input);
  return await withTransaction(db, async (tx) => {
    await requireOrgAdmin(tx, context, parsed.actorPersonId);
    const [row] = await tx
      .insert(trustedIssuers)
      .values({
        organizationId: context.organizationId,
        issuerRef: parsed.issuerRef,
        displayName: parsed.displayName,
        trustLevel: parsed.trustLevel,
      })
      .onConflictDoUpdate({
        target: [trustedIssuers.organizationId, trustedIssuers.issuerRef],
        set: { displayName: parsed.displayName, trustLevel: parsed.trustLevel },
      })
      .returning();
    if (row === undefined) {
      throw new Error("trusted-issuer upsert returned no row");
    }
    return toTrustedIssuer(row);
  });
}

/**
 * De-register one issuer — admin-only. From that moment the issuer's
 * credentials refuse `untrusted_issuer` again (deny-by-default has no
 * grandfathering for NEW promotions; already-promoted annotations stay —
 * the daily recheck, not de-registration, degrades earned state). Refusals
 * (typed, zero writes): `not_org_admin`, `trusted_issuer_not_found`.
 */
export async function removeTrustedIssuer(
  db: AnyDb,
  context: DisclosureContext,
  input: RemoveTrustedIssuerInput,
): Promise<void> {
  const parsed = removeTrustedIssuerInputSchema.parse(input);
  await withTransaction(db, async (tx) => {
    await requireOrgAdmin(tx, context, parsed.actorPersonId);
    const removed = await tx
      .delete(trustedIssuers)
      .where(
        and(
          eq(trustedIssuers.organizationId, context.organizationId),
          eq(trustedIssuers.issuerRef, parsed.issuerRef),
        ),
      )
      .returning({ id: trustedIssuers.id });
    if (removed.length === 0) refuse("trusted_issuer_not_found");
  });
}

/**
 * The organization's registry entry for one issuer, or `null` — the promotion
 * pipeline's registry gate (checked BEFORE any network fetch). Accepts a
 * live {@link Transaction} so `verifyExternalCredential` can run the
 * gate inside its own transaction.
 */
export async function getTrustedIssuer(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  issuerRef: string,
): Promise<{ trustLevel: RegistryTrustLevel } | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ trustLevel: trustedIssuers.trustLevel })
      .from(trustedIssuers)
      .where(
        and(
          eq(trustedIssuers.organizationId, context.organizationId),
          eq(trustedIssuers.issuerRef, issuerRef),
        ),
      )
      .limit(1);
    return row ?? null;
  });
}
