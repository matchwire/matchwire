import { confirmBearerKeyPublicationAuthority } from "@matchwire/edition";
import { hasApiScope } from "@matchwire/schema";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { getOrgMembership } from "./org";
import { orgMemberships, persons, staffAuthOauthAccessTokens, staffAuthUsers } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

const anchors = { organizationId: z.uuid(), personId: z.uuid() };
const referenceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...anchors, kind: z.literal("ui"), userId: z.uuid() }),
  z.strictObject({ ...anchors, kind: z.literal("api"), credentialId: z.uuid() }),
  z.strictObject({
    ...anchors,
    kind: z.literal("oauth"),
    credentialId: z.uuid(),
    userId: z.uuid(),
    clientId: z.string().min(1).max(2048),
  }),
]);

/**
 * Trusted session/resolver references only: possession of these IDs is NOT
 * authentication. Keep this type inside server code, never in request schemas.
 */
export type JobExternalPublicationReference = z.infer<typeof referenceSchema>;
export type JobExternalPublicationAttribution = Readonly<
  | { kind: "ui"; subjectToken: string }
  | { kind: "api"; subjectToken: string; credentialId: string }
  | { kind: "oauth"; subjectToken: string; credentialId: string; clientId: string }
>;
export class JobExternalPublicationAuthorityError extends Error {
  readonly reason = "authority_refused";
  constructor() {
    super("External publication authority refused");
    this.name = "JobExternalPublicationAuthorityError";
  }
}
export interface JobExternalPublicationAuthorityContext {
  tx: Transaction;
  viewer: Readonly<{ side: "staff"; personId: string | null }>;
  attribution: JobExternalPublicationAttribution;
  /** Call after the writer's own waits, before writing; valid only inside this callback. */
  assertFresh: () => Promise<void>;
}

/**
 * Retain current full-staff authority through the writer's transaction.
 * Person → membership → user → credential agrees with erasure/offboarding.
 * SHARE conflicts with both authority updates and deletes; no client lock is
 * acquired after a token. Nested use keeps locks until the OUTER commit.
 * The callback must await its work and keep tx inside its lifetime.
 *
 * The `api` arm's credential is the edition's: the key store lives
 * in the EE module, so this choke asks `confirmBearerKeyPublicationAuthority`
 * — the reference's ids, the person's token and this transaction — and the
 * module checks its row through the transaction (live, `posting:write`,
 * bound to that person or unbound), never on a second connection. Community
 * registers nothing and no key publishes. The key's row is read without a
 * lock, which is the one residue of the move: a revocation that commits
 * between the answer and the write goes unseen, milliseconds wide, where the
 * UI and OAuth arms hold their rows FOR SHARE to the outer commit.
 */
export async function withJobExternalPublicationAuthority<T>(
  db: AnyDb | Transaction,
  reference: JobExternalPublicationReference,
  callback: (context: JobExternalPublicationAuthorityContext) => Promise<T>,
): Promise<T> {
  const parsed = referenceSchema.safeParse(reference);
  if (!parsed.success) throw new JobExternalPublicationAuthorityError();
  const ref = parsed.data;
  return withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, ref.personId))
      .for("share");
    if (!person) throw new JobExternalPublicationAuthorityError();
    const [seat] = await tx
      .select({ id: orgMemberships.id })
      .from(orgMemberships)
      .where(
        and(
          eq(orgMemberships.organizationId, ref.organizationId),
          eq(orgMemberships.personId, ref.personId),
        ),
      )
      .for("share");
    if (!seat) throw new JobExternalPublicationAuthorityError();
    const membership = await getOrgMembership(
      tx,
      { organizationId: ref.organizationId },
      { personId: ref.personId },
    );
    if (!membership || membership.role === "evaluator")
      throw new JobExternalPublicationAuthorityError();
    if (ref.kind !== "api") {
      const [user] = await tx
        .select({ id: staffAuthUsers.id })
        .from(staffAuthUsers)
        .where(
          and(
            eq(staffAuthUsers.id, ref.userId),
            eq(staffAuthUsers.organizationId, ref.organizationId),
            eq(staffAuthUsers.personId, ref.personId),
          ),
        )
        .for("share");
      if (!user) throw new JobExternalPublicationAuthorityError();
    }
    let viewerPersonId: string | null = ref.personId;
    let freshness: SQL | undefined;
    let attribution: JobExternalPublicationAttribution;
    if (ref.kind === "api") {
      const authority = await confirmBearerKeyPublicationAuthority({
        credentialId: ref.credentialId,
        organizationId: ref.organizationId,
        personId: ref.personId,
        subjectToken: person.subjectToken,
        db: tx,
      });
      if (authority === null) throw new JobExternalPublicationAuthorityError();
      viewerPersonId = authority.viewerPersonId;
      attribution = {
        kind: "api",
        subjectToken: person.subjectToken,
        credentialId: ref.credentialId,
      };
    } else if (ref.kind === "oauth") {
      const [token] = await tx
        .select({ scopes: staffAuthOauthAccessTokens.scopes })
        .from(staffAuthOauthAccessTokens)
        .where(
          and(
            eq(staffAuthOauthAccessTokens.id, ref.credentialId),
            eq(staffAuthOauthAccessTokens.userId, ref.userId),
            eq(staffAuthOauthAccessTokens.clientId, ref.clientId),
          ),
        )
        .for("share");
      if (
        !token ||
        !hasApiScope(
          token.scopes.filter((scope) => scope !== ""),
          "posting:write",
        )
      ) {
        throw new JobExternalPublicationAuthorityError();
      }
      // The resolver's own gate, re-read under the lock: unrevoked and
      // inside its window (the 1.7 store marks revocation on the row).
      freshness = sql`SELECT 1 FROM ${staffAuthOauthAccessTokens}
        WHERE ${staffAuthOauthAccessTokens.id} = ${ref.credentialId}
        AND ${staffAuthOauthAccessTokens.revoked} IS NULL
        AND ${staffAuthOauthAccessTokens.expiresAt} > clock_timestamp()`;
      attribution = {
        kind: "oauth",
        subjectToken: person.subjectToken,
        credentialId: ref.credentialId,
        clientId: ref.clientId,
      };
    } else {
      attribution = { kind: "ui", subjectToken: person.subjectToken };
    }
    let active = true;
    const assertFresh = async () => {
      if (!active || (freshness && (await tx.execute(freshness)).rows.length !== 1))
        throw new JobExternalPublicationAuthorityError();
    };
    try {
      await assertFresh();
      const result = await callback(
        Object.freeze({
          tx,
          viewer: Object.freeze({ side: "staff" as const, personId: viewerPersonId }),
          attribution: Object.freeze(attribution),
          assertFresh,
        }),
      );
      await assertFresh();
      return result;
    } finally {
      active = false;
    }
  });
}
