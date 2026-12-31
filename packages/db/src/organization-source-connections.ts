import {
  type DisclosureContext,
  type ImportConnectorProvider,
  importConnectorProviderSchema,
} from "@matchwire/schema";
import { and, asc, eq, exists, inArray, or, type SQL, sql } from "drizzle-orm";
import {
  type ConnectionGrant,
  connectionRowWrite,
  type GrantWrite,
  holdsGrant,
} from "./connection-grant";
import { UUID_PATTERN } from "./ids";
import { holdPersonRow } from "./person-anchor";
import {
  candidateAuthUsers,
  type OrganizationSourceConnection,
  organizations,
  organizationSourceConnections,
  orgMemberships,
  personCalendarConnections,
  staffAuthUsers,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The ONE read/write module for `organization_source_connections` (ADR-0148,
 * registered in `CHOKE_WRITE_PROTECTION`): the organization's outbound OAuth
 * connections to external import sources (Google Drive / Notion).
 *
 * Invariants this module guards:
 * - One connection per (organization, provider) — reconnecting REPLACES the
 *   row (upsert) and clears `invalid_at`; there is never a second account.
 * - Every verb scopes by `context.organizationId` — a cross-organization call
 *   sees nothing and writes nothing. The two verbs of an erasure are the
 *   exception: a person is service-global, so they scope by the person.
 * - A person's erasure ends every Google Drive connection whose account is
 *   proved to be the person's ({@link isOwnDriveAccount}), and nothing else
 *   that happens to a person does. The list a screen shows beforehand
 *   ({@link listOrgSourceConnectionsAtErasure}) and the deletion share that
 *   one predicate, so they cannot disagree.
 * - Token columns never leave through a list projection: UI surfaces read
 *   {@link listOrgSourceConnections}'s token-free view; the full row is for
 *   the server-side OAuth/worker paths only.
 * - The token write of a refresh is serialized per row with `SELECT … FOR UPDATE`
 *   ({@link updateOrgSourceConnectionTokens}) so concurrent workers write in
 *   sequence — Google permits refresh-token reuse, so within one grant
 *   last-write-wins stays consistent.
 * - A refreshed token and the invalid mark land only while the row still
 *   holds the grant the writer judged ({@link holdsGrant}); after a
 *   reconnect replaced it they write nothing.
 * - Every statement that inserts or updates a row runs inside
 *   {@link connectionRowWrite}: its arguments are the tokens and the
 *   server's `detail` quotes the row, so a failure leaves as a
 *   `ConnectionWriteError` that holds neither. The delete takes ids only.
 */

const TABLE = "organization_source_connections";

export interface NewOrgSourceConnection {
  provider: ImportConnectorProvider;
  accessToken: string;
  /** NULL for providers without refresh (Notion). */
  refreshToken?: string | null;
  accessTokenExpiresAt?: Date | null;
  scope?: string | null;
  /** Drive = connected account email, Notion = workspace name. */
  accountLabel: string;
}

/** The token-free slice UI loaders may ship to the client. */
export interface OrgSourceConnectionView {
  provider: ImportConnectorProvider;
  accountLabel: string;
  /** Refresh permanently failed — the card offers reconnection. */
  invalid: boolean;
}

/**
 * Create or replace the organization's connection for one provider.
 * Reconnecting overwrites tokens/label and clears `invalid_at`.
 */
export async function upsertOrgSourceConnection(
  db: AnyDb,
  context: DisclosureContext,
  input: NewOrgSourceConnection,
): Promise<OrganizationSourceConnection> {
  const provider = importConnectorProviderSchema.parse(input.provider);
  const values = {
    accessToken: input.accessToken,
    refreshToken: input.refreshToken ?? null,
    accessTokenExpiresAt: input.accessTokenExpiresAt ?? null,
    scope: input.scope ?? null,
    accountLabel: input.accountLabel,
  };
  const [row] = await connectionRowWrite(TABLE, () =>
    db
      .insert(organizationSourceConnections)
      .values({ organizationId: context.organizationId, provider, ...values })
      .onConflictDoUpdate({
        target: [
          organizationSourceConnections.organizationId,
          organizationSourceConnections.provider,
        ],
        set: { ...values, invalidAt: null, updatedAt: new Date() },
      })
      .returning(),
  );
  if (row === undefined) throw new Error("source connection upsert returned no row");
  return row;
}

/**
 * {@link upsertOrgSourceConnection} for the person who comes back from the
 * provider: it writes only while that person exists, and answers null after
 * their erasure. The person's row is held until the save commits, so an
 * erasure that runs at the same time either finishes first and leaves no
 * person to find here, or waits and then sees the row this call wrote. The
 * person's id is not stored.
 */
export async function connectOrgSource(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
  input: NewOrgSourceConnection,
): Promise<OrganizationSourceConnection | null> {
  return await withTransaction(db, async (tx) => {
    if (!(await holdPersonRow(tx, personId))) return null;
    return await upsertOrgSourceConnection(tx, context, input);
  });
}

/** The full row (tokens included) — server-side OAuth/worker use only, never loader data. */
export async function getOrgSourceConnection(
  db: AnyDb,
  context: DisclosureContext,
  provider: ImportConnectorProvider,
): Promise<OrganizationSourceConnection | null> {
  const [row] = await db
    .select()
    .from(organizationSourceConnections)
    .where(scopePredicate(context, provider))
    .limit(1);
  return row ?? null;
}

/** Token-free view of every connection the organization holds (provider-ordered). */
export async function listOrgSourceConnections(
  db: AnyDb,
  context: DisclosureContext,
): Promise<OrgSourceConnectionView[]> {
  const rows = await db
    .select({
      provider: organizationSourceConnections.provider,
      accountLabel: organizationSourceConnections.accountLabel,
      invalidAt: organizationSourceConnections.invalidAt,
    })
    .from(organizationSourceConnections)
    .where(eq(organizationSourceConnections.organizationId, context.organizationId))
    .orderBy(asc(organizationSourceConnections.provider));
  return rows.map((row) => ({
    provider: row.provider,
    accountLabel: row.accountLabel,
    invalid: row.invalidAt !== null,
  }));
}

/**
 * Delete the connection, returning the deleted row (tokens included) so the
 * caller can best-effort revoke upstream. Null when nothing was connected.
 */
export async function deleteOrgSourceConnection(
  db: AnyDb,
  context: DisclosureContext,
  provider: ImportConnectorProvider,
): Promise<OrganizationSourceConnection | null> {
  const [row] = await db
    .delete(organizationSourceConnections)
    .where(scopePredicate(context, provider))
    .returning();
  return row ?? null;
}

/** One connection as the screen of a person's erasure names it — token-free. */
export interface OrgSourceConnectionAtErasure {
  organizationId: string;
  organizationName: string;
  provider: ImportConnectorProvider;
  accountLabel: string;
}

/**
 * What the person's erasure would do to connections: `ending` holds every
 * connection it deletes, of any organization; `staying` holds each other
 * connection of the organizations where the person has a staff login and is an
 * admin or a member, the two roles that may see and disconnect one. A seat
 * without a login names nothing, because the person has not signed in there and
 * cannot disconnect it. A garbage id sees nothing.
 */
export async function listOrgSourceConnectionsAtErasure(
  db: AnyDb,
  personId: string,
): Promise<{ ending: OrgSourceConnectionAtErasure[]; staying: OrgSourceConnectionAtErasure[] }> {
  if (!UUID_PATTERN.test(personId)) return { ending: [], staying: [] };
  const own = isOwnDriveAccount(db, personId);
  const rows = await db
    .select({
      organizationId: organizations.id,
      organizationName: organizations.name,
      provider: organizationSourceConnections.provider,
      accountLabel: organizationSourceConnections.accountLabel,
      ends: sql<boolean>`${own}`,
    })
    .from(organizationSourceConnections)
    .innerJoin(organizations, eq(organizations.id, organizationSourceConnections.organizationId))
    .leftJoin(
      orgMemberships,
      and(
        eq(orgMemberships.organizationId, organizationSourceConnections.organizationId),
        eq(orgMemberships.personId, personId),
      ),
    )
    .where(
      or(
        own,
        and(
          inArray(orgMemberships.role, ["admin", "member"]),
          hasStaffLoginInConnectionOrganization(db, personId),
        ),
      ),
    )
    .orderBy(
      asc(organizations.name),
      asc(organizations.id),
      asc(organizationSourceConnections.provider),
    );
  const pick = (ends: boolean) =>
    rows
      .filter((row) => row.ends === ends)
      .map(({ organizationId, organizationName, provider, accountLabel }) => ({
        organizationId,
        organizationName,
        provider,
        accountLabel,
      }));
  return { ending: pick(true), staying: pick(false) };
}

/**
 * Erasure sweep edge (`erased_in_sweep`): `deletePerson` calls this before it
 * deletes the person, because the sign-in and calendar rows that prove the
 * addresses go with the person.
 */
export async function deleteOrgSourceConnectionsOfErasedPerson(
  tx: Transaction,
  personId: string,
): Promise<void> {
  await tx.delete(organizationSourceConnections).where(isOwnDriveAccount(tx, personId));
}

/**
 * Refresh-path token write. `SELECT … FOR UPDATE` puts the writes in sequence;
 * two workers can still refresh at the same time. It lands only while
 * the row still holds `judged` — the grant the refresh was asked with; after
 * a reconnect it writes nothing and answers with the row as it is. Fields
 * passed as `undefined` keep their stored value. Null when nothing is
 * connected.
 */
export async function updateOrgSourceConnectionTokens(
  db: AnyDb,
  context: DisclosureContext,
  provider: ImportConnectorProvider,
  judged: ConnectionGrant,
  tokens: {
    accessToken: string;
    accessTokenExpiresAt?: Date | null;
    refreshToken?: string | null;
  },
): Promise<GrantWrite<OrganizationSourceConnection> | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(organizationSourceConnections)
      .where(scopePredicate(context, provider))
      .limit(1)
      .for("update");
    if (row === undefined) return null;
    if (!holdsGrant(row, judged)) return { landed: false, row };
    const [updated] = await connectionRowWrite(TABLE, () =>
      tx
        .update(organizationSourceConnections)
        .set({
          accessToken: tokens.accessToken,
          ...(tokens.accessTokenExpiresAt !== undefined && {
            accessTokenExpiresAt: tokens.accessTokenExpiresAt,
          }),
          ...(tokens.refreshToken !== undefined && { refreshToken: tokens.refreshToken }),
          updatedAt: new Date(),
        })
        .where(eq(organizationSourceConnections.id, row.id))
        .returning(),
    );
    return updated === undefined ? null : { landed: true, row: updated };
  });
}

/**
 * Mark the connection dead — only while the row still holds `judged`, the
 * grant the verdict was about; after a reconnect it marks nothing and
 * answers with the row as it is. Idempotent: the FIRST failure's stamp is
 * preserved, later calls return the row unchanged. Null when nothing is
 * connected.
 */
export async function markOrgSourceConnectionInvalid(
  db: AnyDb,
  context: DisclosureContext,
  provider: ImportConnectorProvider,
  judged: ConnectionGrant,
): Promise<GrantWrite<OrganizationSourceConnection> | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(organizationSourceConnections)
      .where(scopePredicate(context, provider))
      .limit(1)
      .for("update");
    if (row === undefined) return null;
    if (!holdsGrant(row, judged)) return { landed: false, row };
    if (row.invalidAt !== null) return { landed: true, row };
    const [marked] = await connectionRowWrite(TABLE, () =>
      tx
        .update(organizationSourceConnections)
        .set({ invalidAt: new Date(), updatedAt: new Date() })
        .where(eq(organizationSourceConnections.id, row.id))
        .returning(),
    );
    return marked === undefined ? null : { landed: true, row: marked };
  });
}

/**
 * Whether a connection is a Google Drive account whose address is proved to be
 * the person's. A verified candidate sign-in address counts for every
 * organization. What the person holds as staff, the verified sign-in address
 * and the Google address of a calendar they connected, counts only for an
 * organization where they have a staff login now. That login is vouched for by
 * its own organization alone, so it proves nothing to another one.
 * `persons.email` never counts, because a person can type any address there.
 * Notion labels name a workspace and never match.
 */
function isOwnDriveAccount(db: AnyDb | Transaction, personId: string): SQL {
  const label = sql`lower(${organizationSourceConnections.accountLabel})`;
  const candidateAddresses = db
    .select({ address: sql<string>`lower(${candidateAuthUsers.email})` })
    .from(candidateAuthUsers)
    .where(
      and(eq(candidateAuthUsers.personId, personId), eq(candidateAuthUsers.emailVerified, true)),
    );
  const calendarAddresses = db
    .select({ address: sql<string>`lower(${personCalendarConnections.accountEmail})` })
    .from(personCalendarConnections)
    .where(
      and(
        eq(personCalendarConnections.personId, personId),
        eq(personCalendarConnections.provider, "google_calendar"),
      ),
    );
  const provedAsStaff = hasStaffLoginInConnectionOrganization(
    db,
    personId,
    or(
      and(eq(staffAuthUsers.emailVerified, true), sql`lower(${staffAuthUsers.email}) = ${label}`),
      sql`${label} IN ${calendarAddresses}`,
    ),
  );
  return sql`(${organizationSourceConnections.provider} = 'google_drive' AND (${label} IN ${candidateAddresses} OR ${provedAsStaff}))`;
}

/** Whether the person has a staff login in the connection's organization, and one that meets `condition`. */
function hasStaffLoginInConnectionOrganization(
  db: AnyDb | Transaction,
  personId: string,
  condition?: SQL,
): SQL {
  return exists(
    db
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(
        and(
          eq(staffAuthUsers.personId, personId),
          eq(staffAuthUsers.organizationId, organizationSourceConnections.organizationId),
          condition,
        ),
      ),
  );
}

function scopePredicate(context: DisclosureContext, provider: ImportConnectorProvider) {
  return and(
    eq(organizationSourceConnections.organizationId, context.organizationId),
    eq(organizationSourceConnections.provider, importConnectorProviderSchema.parse(provider)),
  );
}
