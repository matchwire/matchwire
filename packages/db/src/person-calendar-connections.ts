import { type CalendarConnectorProvider, calendarConnectorProviderSchema } from "@matchwire/schema";
import { and, asc, eq } from "drizzle-orm";
import {
  type ConnectionGrant,
  connectionRowWrite,
  type GrantWrite,
  holdsGrant,
} from "./connection-grant";
import { UUID_PATTERN } from "./ids";
import { findPerson } from "./person-lookup";
import { type PersonCalendarConnection, personCalendarConnections } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The ONE read/write module for `person_calendar_connections` (ADR-0169,
 * registered in `CHOKE_WRITE_PROTECTION`): the candidate's own calendar
 * accounts, connected for free/busy display only.
 *
 * Invariants this module guards:
 * - Connections are PERSON-scoped and multi-account: one row per
 *   (person, provider, external account) — reconnecting the same account
 *   REPLACES the row (upsert) and clears `invalid_at`.
 * - Every verb scopes by `personId` — another person's connection id is a
 *   null no-op, indistinguishable from a nonexistent one.
 * - Token columns never leave through a list projection: UI surfaces read
 *   {@link listPersonCalendarConnections}'s token-free view; the full rows
 *   ({@link listPersonCalendarConnectionRows}) are for the server-side
 *   OAuth/free-busy paths only and must never reach loader data.
 * - The token write of a refresh is serialized per row with `SELECT … FOR UPDATE`
 *   ({@link updatePersonCalendarConnectionTokens}) and,
 *   like the invalid mark, lands only while the row still holds the grant the
 *   writer judged; after a reconnect replaced it they write nothing.
 * - Every statement that inserts or updates a row runs inside
 *   {@link connectionRowWrite}: its arguments are the tokens and the
 *   server's `detail` quotes the row, so a failure leaves as a
 *   `ConnectionWriteError` that holds neither. The delete takes ids only.
 * - Busy intervals are never written anywhere — this module stores grants,
 *   not calendar data, and nothing here touches `availability_slots`.
 */

const TABLE = "person_calendar_connections";

export type CalendarConnectionRefusalReason = "person_not_found";

/** One indistinguishable refusal for invisible persons (garbage id included) — no existence oracle. */
export class CalendarConnectionRefusedError extends Error {
  override name = "CalendarConnectionRefusedError";
  constructor(
    readonly reason: CalendarConnectionRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

export interface NewPersonCalendarConnection {
  personId: string;
  provider: CalendarConnectorProvider;
  /** The provider's stable account id (Google's `sub`) — the multi-account axis. */
  externalAccountId: string;
  /** Display-only; refreshed on every reconnect (provider emails can change). */
  accountEmail: string;
  accessToken: string;
  /** NULL when the provider withheld one — the row still saves. */
  refreshToken?: string | null;
  accessTokenExpiresAt?: Date | null;
  scope?: string | null;
}

/** The token-free slice UI loaders may ship to the client. */
export interface PersonCalendarConnectionView {
  id: string;
  provider: CalendarConnectorProvider;
  accountEmail: string;
  /** Refresh permanently failed — the settings row offers reconnection. */
  invalid: boolean;
}

/**
 * Create or replace one (person, provider, external account) connection.
 * Reconnecting the same account overwrites tokens/email and clears
 * `invalid_at`; a different account adds a second row.
 */
export async function upsertPersonCalendarConnection(
  db: AnyDb,
  input: NewPersonCalendarConnection,
): Promise<PersonCalendarConnection> {
  const provider = calendarConnectorProviderSchema.parse(input.provider);
  const values = {
    accountEmail: input.accountEmail,
    accessToken: input.accessToken,
    refreshToken: input.refreshToken ?? null,
    accessTokenExpiresAt: input.accessTokenExpiresAt ?? null,
    scope: input.scope ?? null,
  };
  return await withTransaction(db, async (tx) => {
    await requireVisiblePerson(tx, input.personId);
    const [row] = await connectionRowWrite(TABLE, () =>
      tx
        .insert(personCalendarConnections)
        .values({
          personId: input.personId,
          provider,
          externalAccountId: input.externalAccountId,
          ...values,
        })
        .onConflictDoUpdate({
          target: [
            personCalendarConnections.personId,
            personCalendarConnections.provider,
            personCalendarConnections.externalAccountId,
          ],
          set: { ...values, invalidAt: null, updatedAt: new Date() },
        })
        .returning(),
    );
    if (row === undefined) throw new Error("calendar connection upsert returned no row");
    return row;
  });
}

/**
 * Token-free view of every connection the person holds, connection order.
 * The ONLY shape a UI surface may read; a garbage/unknown person sees `[]`.
 */
export async function listPersonCalendarConnections(
  db: AnyDb,
  personId: string,
): Promise<PersonCalendarConnectionView[]> {
  if (!UUID_PATTERN.test(personId)) return [];
  const rows = await db
    .select({
      id: personCalendarConnections.id,
      provider: personCalendarConnections.provider,
      accountEmail: personCalendarConnections.accountEmail,
      invalidAt: personCalendarConnections.invalidAt,
    })
    .from(personCalendarConnections)
    .where(eq(personCalendarConnections.personId, personId))
    .orderBy(asc(personCalendarConnections.createdAt), asc(personCalendarConnections.id));
  return rows.map((row) => ({
    id: row.id,
    provider: row.provider,
    accountEmail: row.accountEmail,
    invalid: row.invalidAt !== null,
  }));
}

/**
 * Full rows (tokens included), connection order — the server-side
 * free-busy/OAuth paths only, NEVER loader data.
 */
export async function listPersonCalendarConnectionRows(
  db: AnyDb,
  personId: string,
): Promise<PersonCalendarConnection[]> {
  if (!UUID_PATTERN.test(personId)) return [];
  return await db
    .select()
    .from(personCalendarConnections)
    .where(eq(personCalendarConnections.personId, personId))
    .orderBy(asc(personCalendarConnections.createdAt), asc(personCalendarConnections.id));
}

/**
 * Delete one connection, returning the deleted row (tokens included) so the
 * caller can best-effort revoke upstream. Another person's / nonexistent /
 * garbage id is a null no-op.
 */
export async function deletePersonCalendarConnection(
  db: AnyDb,
  input: { personId: string; connectionId: string },
): Promise<PersonCalendarConnection | null> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.connectionId)) return null;
  const [row] = await db
    .delete(personCalendarConnections)
    .where(scopePredicate(input.personId, input.connectionId))
    .returning();
  return row ?? null;
}

/**
 * Refresh-path token write. `SELECT … FOR UPDATE` puts the writes in sequence;
 * two readers can still refresh at the same time. It lands only while
 * the row still holds `judged` — the grant the refresh
 * was asked with; after a reconnect it writes nothing and answers with the
 * row as it is. Fields passed as `undefined` keep their stored value. Null
 * when the connection is not the person's.
 */
export async function updatePersonCalendarConnectionTokens(
  db: AnyDb,
  input: {
    personId: string;
    connectionId: string;
    judged: ConnectionGrant;
    tokens: {
      accessToken: string;
      accessTokenExpiresAt?: Date | null;
      refreshToken?: string | null;
    };
  },
): Promise<GrantWrite<PersonCalendarConnection> | null> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.connectionId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(personCalendarConnections)
      .where(scopePredicate(input.personId, input.connectionId))
      .limit(1)
      .for("update");
    if (row === undefined) return null;
    if (!holdsGrant(row, input.judged)) return { landed: false, row };
    const [updated] = await connectionRowWrite(TABLE, () =>
      tx
        .update(personCalendarConnections)
        .set({
          accessToken: input.tokens.accessToken,
          ...(input.tokens.accessTokenExpiresAt !== undefined && {
            accessTokenExpiresAt: input.tokens.accessTokenExpiresAt,
          }),
          ...(input.tokens.refreshToken !== undefined && {
            refreshToken: input.tokens.refreshToken,
          }),
          updatedAt: new Date(),
        })
        .where(eq(personCalendarConnections.id, row.id))
        .returning(),
    );
    return updated === undefined ? null : { landed: true, row: updated };
  });
}

/**
 * Mark one connection dead — only while the row still holds `judged`, the
 * grant the verdict was about; after a reconnect it marks nothing and
 * answers with the row as it is. Idempotent: the FIRST failure's stamp is
 * preserved, later calls return the row unchanged. Null when the connection
 * is not the person's.
 */
export async function markPersonCalendarConnectionInvalid(
  db: AnyDb,
  input: { personId: string; connectionId: string; judged: ConnectionGrant },
): Promise<GrantWrite<PersonCalendarConnection> | null> {
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.connectionId)) return null;
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select()
      .from(personCalendarConnections)
      .where(scopePredicate(input.personId, input.connectionId))
      .limit(1)
      .for("update");
    if (row === undefined) return null;
    if (!holdsGrant(row, input.judged)) return { landed: false, row };
    if (row.invalidAt !== null) return { landed: true, row };
    const [marked] = await connectionRowWrite(TABLE, () =>
      tx
        .update(personCalendarConnections)
        .set({ invalidAt: new Date(), updatedAt: new Date() })
        .where(eq(personCalendarConnections.id, row.id))
        .returning(),
    );
    return marked === undefined ? null : { landed: true, row: marked };
  });
}

async function requireVisiblePerson(tx: Transaction, personId: string): Promise<void> {
  if ((await findPerson(tx, personId)) === undefined) {
    throw new CalendarConnectionRefusedError("person_not_found", "no such person");
  }
}

function scopePredicate(personId: string, connectionId: string) {
  return and(
    eq(personCalendarConnections.personId, personId),
    eq(personCalendarConnections.id, connectionId),
  );
}
