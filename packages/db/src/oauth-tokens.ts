import { staffMembershipId } from "./org";
import { createHash } from "node:crypto";
import type { DisclosureContext } from "@matchwire/schema";
import { aliasedTable, and, eq, exists, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import type { ResolvedCredential } from "./credential-identity";
import { deletePersonWebhookEndpointsRegisteredByClient } from "./person-webhook-endpoints";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClientAssertions,
  candidateAuthOauthClients,
  candidateAuthOauthConsents,
  candidateAuthOauthRefreshTokens,
  candidateAuthUsers,
  persons,
  staffAuthOauthAccessTokens,
  staffAuthOauthClientAssertions,
  staffAuthOauthClients,
  staffAuthOauthConsents,
  staffAuthOauthRefreshTokens,
  staffAuthUsers,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * How long a token row that no read can answer from — an access or refresh
 * token whose window closed, or that was revoked — stays before the daily
 * `oauth:token_purge` cron deletes it: 7 days, the same
 * forensic-grace value the other two daily purges use for their consumed
 * rows (`ORG_SIGNUP_CONSUMED_RETENTION_MS`,
 * `PHONE_VERIFICATION_CONSUMED_RETENTION_MS`). For a token the grace buys
 * audit-log cross-reference, nothing more. The row of a used client assertion
 * waits as long after `expires_at` for another reason: while the auth library
 * still accepts the assertion, the row is what refuses its second use. The
 * process that checks the assertion and the one that purges have their own
 * clocks, so a row must not go at the second it expires.
 */
export const OAUTH_TOKEN_EXPIRED_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The stored form of an MCP OAuth token: `@better-auth/mcp` mounts
 * the authorization server with `storeTokens: "hashed"`, whose hasher is
 * SHA-256 of the issued secret, base64url without padding
 * (`@better-auth/oauth-provider`'s `defaultHasher`, the same hasher the
 * candidate realm's hashed magic-link store uses). The resolvers below hash
 * the presented token and match the `token` column, so the row never holds
 * the secret a client carries — a stolen database dump mints nothing.
 * `oauth-tokens.integration.test.ts` pins this against a known vector so an
 * upstream hasher change surfaces as a red test, not as every connection
 * silently failing to resolve.
 */
export function hashOAuthToken(secret: string): string {
  return createHash("sha256").update(secret, "utf8").digest("base64url");
}

/**
 * MCP OAuth access-token resolution — the SECOND audited
 * pre-identity read beside `resolveApiCredential` (ADR-0073's "any future
 * pre-identity read must reuse it or earn its own ADR" clause, honored by
 * that ADR's in-place revision). Resolves an opaque candidate-realm OAuth
 * 2.1 access token (minted by `@better-auth/mcp` through the consent flow)
 * to the same shape Bearer keys resolve to, so `resolveViewerContext` lands
 * both paths on ONE `ResolvedViewer`.
 *
 * The row is matched by the SHA-256 of the presented token; it must be
 * unrevoked and inside its window, and its client must not be disabled. The
 * session a token was issued under (`session_id`) does NOT gate the read:
 * neither a sign-out, which deletes the session row, nor a session that
 * merely expired (the staff realm's 12-hour absolute session, whose row
 * stays until the browser's next visit lazily deletes it) may end the
 * MCP connection. Only a revocation does. A token minted before the session
 * expired goes on naming it, so an introspection-style session check would
 * cut the token off at the 12-hour mark; it instead keeps its own hour, and
 * the connection lives on through its `offline_access` refresh token.
 *
 * Oracle-free by construction: unknown, expired and revoked tokens are the
 * same `null`. Every resolved token is
 * person-bound (`user_id NOT NULL` → `candidate_auth_users.person_id NOT
 * NULL`), and it resolves with NO organization: a candidate belongs to none
 * (ADR-0070), so there is nothing here to derive and nothing to snapshot.
 * Resolution therefore never reads `organizations` or `threads`, and an
 * install with zero employers in it authenticates the candidate face
 * normally.
 *
 * A plain transactional read, deliberately NOT SECURITY DEFINER: the RLS
 * isolation that justified `resolve_api_credential`'s function form was
 * retired by ADR-0070.
 */
export async function resolveOAuthAccessToken(
  db: AnyDb,
  token: string,
  includePrincipal = false,
): Promise<ResolvedCredential | null> {
  if (token === "") return null;
  return withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        personId: candidateAuthUsers.personId,
        ...(includePrincipal
          ? { issuedAt: candidateAuthOauthAccessTokens.createdAt, accountId: candidateAuthUsers.id }
          : {}),
        subjectToken: persons.subjectToken,
        scopes: candidateAuthOauthAccessTokens.scopes,
        clientId: candidateAuthOauthAccessTokens.clientId,
        accessTokenId: candidateAuthOauthAccessTokens.id,
      })
      .from(candidateAuthOauthAccessTokens)
      .innerJoin(
        candidateAuthUsers,
        eq(candidateAuthOauthAccessTokens.userId, candidateAuthUsers.id),
      )
      .innerJoin(persons, eq(candidateAuthUsers.personId, persons.id))
      .innerJoin(
        candidateAuthOauthClients,
        eq(candidateAuthOauthAccessTokens.clientId, candidateAuthOauthClients.clientId),
      )
      .where(
        and(
          eq(candidateAuthOauthAccessTokens.token, hashOAuthToken(token)),
          isNull(candidateAuthOauthAccessTokens.revoked),
          gt(candidateAuthOauthAccessTokens.expiresAt, sql`now()`),
          eq(candidateAuthOauthClients.disabled, false),
        ),
      )
      .limit(1);
    if (row === undefined) return null;
    return {
      subjectToken: row.subjectToken,
      ...(row.accountId &&
        row.issuedAt && {
          issuedAt: row.issuedAt.toISOString(),
          mcpPrincipal: {
            realm: "candidate" as const,
            personId: row.personId,
            accountId: row.accountId,
          },
        }),
      // Scope grants verbatim from consent; OIDC scopes ride along inertly —
      // `hasApiScope` never matches them.
      scopes: row.scopes.filter((scope) => scope !== ""),
      personId: row.personId,
      // A candidate's token carries no employer-side attribution (ADR-0080
      // records the staff seat and the api key; the candidate face has neither).
      identity: null,
      // The connection itself, for the one write that belongs to it: a
      // delivery endpoint records the client that registered it (ADR-0106).
      oauthClientId: row.clientId,
      oauthAccessTokenId: row.accessTokenId,
      // This store only ever mints candidate-realm tokens (the ADR-0098
      // consent flow), so the face is a literal of the path (ADR-0170).
      realm: "candidate",
    };
  });
}

/**
 * STAFF MCP OAuth access-token resolution — the candidate
 * resolver's employer-realm twin, and the THIRD literal-realm path ADR-0170
 * reserved: this store only ever mints staff-realm tokens (the consent flow behind
 * `/api/org-auth`), so the face is a literal of the
 * path, never a column. Unlike the candidate twin the resolution CARRIES an
 * organization: `staff_auth_users` holds both anchors NOT NULL — the persons
 * identity AND the organization seat — so `organizationId` and the persona
 * binding are both facts of the account row, with no membership join to
 * re-derive them. The same gate as the candidate twin: hash match,
 * unrevoked, inside its window, client enabled — and no session gate, so
 * neither a sign-out nor the end of the 12-hour absolute session drops a
 * connection.
 *
 * Oracle-free by the same construction: unknown, expired, revoked and empty
 * tokens are the SAME `null`.
 */
export async function resolveStaffOAuthAccessToken(
  db: AnyDb,
  token: string,
  includePrincipal = false,
): Promise<ResolvedCredential | null> {
  if (token === "") return null;
  return withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        credentialId: staffAuthOauthAccessTokens.id,
        ...(includePrincipal
          ? { issuedAt: staffAuthOauthAccessTokens.createdAt, membershipId: staffMembershipId }
          : {}),
        userId: staffAuthOauthAccessTokens.userId,
        clientId: staffAuthOauthAccessTokens.clientId,
        organizationId: staffAuthUsers.organizationId,
        personId: staffAuthUsers.personId,
        subjectToken: persons.subjectToken,
        scopes: staffAuthOauthAccessTokens.scopes,
      })
      .from(staffAuthOauthAccessTokens)
      .innerJoin(staffAuthUsers, eq(staffAuthOauthAccessTokens.userId, staffAuthUsers.id))
      .innerJoin(persons, eq(staffAuthUsers.personId, persons.id))
      .innerJoin(
        staffAuthOauthClients,
        eq(staffAuthOauthAccessTokens.clientId, staffAuthOauthClients.clientId),
      )
      .where(
        and(
          eq(staffAuthOauthAccessTokens.token, hashOAuthToken(token)),
          isNull(staffAuthOauthAccessTokens.revoked),
          gt(staffAuthOauthAccessTokens.expiresAt, sql`now()`),
          eq(staffAuthOauthClients.disabled, false),
        ),
      )
      .limit(1);
    if (row === undefined) return null;
    return {
      organizationId: row.organizationId,
      ...(row.membershipId &&
        row.issuedAt &&
        row.userId && {
          issuedAt: row.issuedAt.toISOString(),
          mcpPrincipal: {
            realm: "staff" as const,
            organizationId: row.organizationId,
            membershipId: row.membershipId,
            personId: row.personId,
            accountId: row.userId,
          },
        }),
      // The token row, its user and its client — the oauth arm of a write's
      // attribution (ADR-0080), read here where the row is already joined.
      identity: {
        kind: "oauth",
        credentialId: row.credentialId,
        userId: row.userId,
        clientId: row.clientId,
      },
      subjectToken: row.subjectToken,
      // Scope grants verbatim from consent; OIDC scopes ride along inertly —
      // `hasApiScope` never matches them.
      scopes: row.scopes.filter((scope) => scope !== ""),
      personId: row.personId,
      realm: "employer",
    };
  });
}

// Keep even a live token with an empty grant revocable. The lateral left
// join preserves its date and the aggregate skips its null placeholder.
const liveScopes = sql<string[]>`coalesce(jsonb_agg(distinct permission order by permission)
  filter (where permission is not null and permission <> ''), '[]'::jsonb)`;

export interface PersonOAuthConnection {
  /** The client's public identifier — the revoke handle (no row id leaves the panel). */
  clientId: string;
  /** DCR-registered client name; null when the client registered without one. */
  clientName: string | null;
  /** When the connection was first authorized (oldest token row). */
  connectedAt: Date;
  disabled: boolean;
  scopes: string[];
}

/**
 * The person's LIVE OAuth connections, one row per client (token rows
 * accumulate across refreshes — the panel shows connections, not tokens).
 * "Live" = at least one access token OR one refresh token that is unrevoked
 * and inside its window (a connection whose hour-long access token has
 * lapsed is still re-openable through its refresh token); revoked (stamped)
 * connections and fully-expired residue simply don't appear. `connectedAt`
 * is the oldest live row across both tables. Permissions are derived from these same rows, never the last consent.
 */
export async function listOAuthConnectionsForPerson(
  db: AnyDb,
  personId: string,
): Promise<PersonOAuthConnection[]> {
  return withTransaction(db, async (tx) => {
    const live = liveCandidateTokenRows(tx).as("live");
    return await tx
      .select({
        clientId: live.clientId,
        clientName: candidateAuthOauthClients.name,
        disabled: candidateAuthOauthClients.disabled,
        scopes: liveScopes,
        // mapWith applies the column's timestamptz decoder — a bare sql<>
        // aggregate would come back as the driver's raw string.
        connectedAt: sql`min(${live.createdAt})`.mapWith(candidateAuthOauthAccessTokens.createdAt),
      })
      .from(live)
      .leftJoin(sql`lateral unnest(${live.scopes}) as grant_line(permission)`, sql`true`)
      .innerJoin(candidateAuthUsers, eq(live.userId, candidateAuthUsers.id))
      .innerJoin(candidateAuthOauthClients, eq(live.clientId, candidateAuthOauthClients.clientId))
      .where(eq(candidateAuthUsers.personId, personId))
      .groupBy(live.clientId, candidateAuthOauthClients.name, candidateAuthOauthClients.disabled)
      .orderBy(sql`min(${live.createdAt})`);
  });
}

/**
 * The candidate realm's live token rows — access and refresh alike — as one
 * `(client_id, user_id, created_at, scopes)` relation: the input every connection
 * list aggregates over (LIVE before the aggregate, so residue never counts).
 */
function liveCandidateTokenRows(tx: AnyDb) {
  return tx
    .select({
      clientId: candidateAuthOauthAccessTokens.clientId,
      userId: candidateAuthOauthAccessTokens.userId,
      createdAt: candidateAuthOauthAccessTokens.createdAt,
      scopes: candidateAuthOauthAccessTokens.scopes,
    })
    .from(candidateAuthOauthAccessTokens)
    .where(
      and(
        isNull(candidateAuthOauthAccessTokens.revoked),
        gt(candidateAuthOauthAccessTokens.expiresAt, sql`now()`),
      ),
    )
    .unionAll(
      tx
        .select({
          clientId: candidateAuthOauthRefreshTokens.clientId,
          userId: candidateAuthOauthRefreshTokens.userId,
          createdAt: candidateAuthOauthRefreshTokens.createdAt,
          scopes: candidateAuthOauthRefreshTokens.scopes,
        })
        .from(candidateAuthOauthRefreshTokens)
        .where(
          and(
            isNull(candidateAuthOauthRefreshTokens.revoked),
            gt(candidateAuthOauthRefreshTokens.expiresAt, sql`now()`),
          ),
        ),
    );
}

/** {@link liveCandidateTokenRows}'s staff-realm twin. */
function liveStaffTokenRows(tx: AnyDb) {
  return tx
    .select({
      clientId: staffAuthOauthAccessTokens.clientId,
      userId: staffAuthOauthAccessTokens.userId,
      createdAt: staffAuthOauthAccessTokens.createdAt,
      scopes: staffAuthOauthAccessTokens.scopes,
    })
    .from(staffAuthOauthAccessTokens)
    .where(
      and(
        isNull(staffAuthOauthAccessTokens.revoked),
        gt(staffAuthOauthAccessTokens.expiresAt, sql`now()`),
      ),
    )
    .unionAll(
      tx
        .select({
          clientId: staffAuthOauthRefreshTokens.clientId,
          userId: staffAuthOauthRefreshTokens.userId,
          createdAt: staffAuthOauthRefreshTokens.createdAt,
          scopes: staffAuthOauthRefreshTokens.scopes,
        })
        .from(staffAuthOauthRefreshTokens)
        .where(
          and(
            isNull(staffAuthOauthRefreshTokens.revoked),
            gt(staffAuthOauthRefreshTokens.expiresAt, sql`now()`),
          ),
        ),
    );
}

/**
 * Revoke one OAuth connection: stamp `revoked = now()` on EVERY access-token
 * row and refresh-token row the person holds for the client that is not
 * stamped yet (the plugin keeps rotated refresh tokens for their replay
 * window, so a partial stamp would leave a live path), and delete the
 * consent row(s) for the pair — all in ONE transaction. Person-scoped and
 * idempotent — an unknown client, someone else's connection and an
 * already-revoked connection are the same silent no-op (no existence
 * oracle), and a stamp already present is never overwritten: the first
 * revocation instant is the audit fact.
 *
 * A stamp, not a DELETE: it is the same `revoked` mark the
 * authorization server writes on refresh rotation, so a panel-revoked row
 * reads as every other closed row does — every product read filters
 * `revoked IS NULL`, so revocation is as immediate as a delete
 * (per-request row lookup, no session to invalidate, ADR-0048/0073) — and
 * dies the same way: `purgeExpiredOAuthTokens` sweeps it after the 7-day
 * forensic grace. Until then the row's id stays resolvable for the audit
 * read a staff write's attribution points at (`credentialId`, ADR-0080); a
 * delete would dangle it at once. The consent row carries no attribution
 * and is the plugin's own in-place record of the grant, so it goes, and a
 * reconnection starts on a fresh authorization screen.
 *
 * The delivery endpoints that this client registered for this person go in
 * the same transaction (ADR-0106): an endpoint is a standing channel the app
 * set up under the consent that the person now withdraws. Stamping the
 * access token first waits for any registration that holds it for share.
 * The separate delete then sees the endpoint it committed. A failed delete
 * rolls the stamps back, so the revocation never commits with the client's
 * endpoints left behind. Only this act deletes them: a connection that
 * lapses, or that the client ends itself, leaves its endpoints in place.
 */
export async function revokeOAuthConnectionForPerson(
  db: AnyDb,
  personId: string,
  clientId: string,
): Promise<{ endpointsDeleted: number }> {
  return await withTransaction(db, async (tx) => {
    const userIds = tx
      .select({ id: candidateAuthUsers.id })
      .from(candidateAuthUsers)
      .where(eq(candidateAuthUsers.personId, personId));
    await tx
      .update(candidateAuthOauthAccessTokens)
      .set({ revoked: sql`now()` })
      .where(
        and(
          eq(candidateAuthOauthAccessTokens.clientId, clientId),
          inArray(candidateAuthOauthAccessTokens.userId, userIds),
          isNull(candidateAuthOauthAccessTokens.revoked),
        ),
      );
    await tx
      .update(candidateAuthOauthRefreshTokens)
      .set({ revoked: sql`now()` })
      .where(
        and(
          eq(candidateAuthOauthRefreshTokens.clientId, clientId),
          inArray(candidateAuthOauthRefreshTokens.userId, userIds),
          isNull(candidateAuthOauthRefreshTokens.revoked),
        ),
      );
    await tx
      .delete(candidateAuthOauthConsents)
      .where(
        and(
          eq(candidateAuthOauthConsents.clientId, clientId),
          inArray(candidateAuthOauthConsents.userId, userIds),
        ),
      );
    // Delete endpoints even when the account or its tokens have already gone.
    const endpointsDeleted = await deletePersonWebhookEndpointsRegisteredByClient(
      tx,
      personId,
      clientId,
    );
    return { endpointsDeleted };
  });
}

/**
 * Whether the refresh token a client presents holds `offline_access`. The web
 * app asks before it puts that scope back into a refresh that names fewer
 * scopes, because the authorization server refuses a scope that the token does
 * not hold. An unknown token is `false`, and the server answers it. The read
 * decides nothing about the token's validity.
 */
export async function refreshTokenHoldsOfflineAccess(
  db: AnyDb,
  realm: "candidate" | "staff",
  token: string,
): Promise<boolean> {
  const stored = hashOAuthToken(token);
  const [row] =
    realm === "candidate"
      ? await db
          .select({ scopes: candidateAuthOauthRefreshTokens.scopes })
          .from(candidateAuthOauthRefreshTokens)
          .where(eq(candidateAuthOauthRefreshTokens.token, stored))
          .limit(1)
      : await db
          .select({ scopes: staffAuthOauthRefreshTokens.scopes })
          .from(staffAuthOauthRefreshTokens)
          .where(eq(staffAuthOauthRefreshTokens.token, stored))
          .limit(1);
  return row?.scopes.includes("offline_access") ?? false;
}

/** One STAFF OAuth connection as the organization connections panel projects it. */
export interface OrgOAuthConnection extends PersonOAuthConnection {
  /** The connected member's persona (`staff_auth_users.person_id`). */
  personId: string;
  /** The member's canonical display name (`persons.name`, the `listApiCredentials` source). */
  personName: string | null;
}

/**
 * Generous bound on the organization OAuth-connection list (ADR-0100 posture:
 * no uncapped scans; the `API_CREDENTIAL_LIST_LIMIT` sibling).
 */
export const OAUTH_CONNECTION_LIST_LIMIT = 200;

/**
 * The organization's LIVE staff OAuth connections, one row per
 * (member, client) pair — {@link listOAuthConnectionsForPerson}'s
 * employer-realm twin, with the same LIVE definition (an unrevoked access OR
 * refresh token inside its window), the same one-row-per-client aggregation
 * across refreshes, and the same live grants. The
 * member's name rides `persons.name` — the persona's canonical name, not the
 * auth row's copy. `filter.personId` narrows to one member's own rows so a
 * non-admin wire never carries anyone else's authorization state.
 */
export async function listOAuthConnectionsForOrganization(
  db: AnyDb,
  context: DisclosureContext,
  filter: { personId?: string } = {},
): Promise<OrgOAuthConnection[]> {
  return withTransaction(db, async (tx) => {
    const live = liveStaffTokenRows(tx).as("live");
    return await tx
      .select({
        personId: staffAuthUsers.personId,
        personName: persons.name,
        clientId: live.clientId,
        clientName: staffAuthOauthClients.name,
        disabled: staffAuthOauthClients.disabled,
        scopes: liveScopes,
        // mapWith applies the column's timestamptz decoder — a bare sql<>
        // aggregate would come back as the driver's raw string.
        connectedAt: sql`min(${live.createdAt})`.mapWith(staffAuthOauthAccessTokens.createdAt),
      })
      .from(live)
      .leftJoin(sql`lateral unnest(${live.scopes}) as grant_line(permission)`, sql`true`)
      .innerJoin(staffAuthUsers, eq(live.userId, staffAuthUsers.id))
      .innerJoin(staffAuthOauthClients, eq(live.clientId, staffAuthOauthClients.clientId))
      .leftJoin(persons, eq(staffAuthUsers.personId, persons.id))
      .where(
        and(
          eq(staffAuthUsers.organizationId, context.organizationId),
          filter.personId === undefined ? undefined : eq(staffAuthUsers.personId, filter.personId),
        ),
      )
      .groupBy(
        staffAuthUsers.personId,
        persons.name,
        live.clientId,
        staffAuthOauthClients.name,
        staffAuthOauthClients.disabled,
      )
      .orderBy(sql`min(${live.createdAt})`)
      .limit(OAUTH_CONNECTION_LIST_LIMIT);
  });
}

/**
 * Revoke one member's OAuth connection on the organization's authority —
 * {@link revokeOAuthConnectionForPerson}'s employer-realm twin, the same
 * write: stamp `revoked = now()` on EVERY unstamped access-token and
 * refresh-token row the member holds for the client (rotated refresh tokens
 * stay alive for their replay window in the plugin's model, so a partial
 * stamp would leave a live path; the client row is untouched) and delete the
 * pair's consent row(s), in one transaction. Organization-scoped and
 * idempotent — a cross-organization member, an unknown person, an unknown
 * client and an already-revoked connection are the same silent no-op (no
 * existence oracle), and an existing stamp is never overwritten. The stamped
 * row keeps the `credentialId` an attributed staff write points at
 * (ADR-0080) resolvable through the purge's 7-day grace. Revocation is
 * immediate on the next request: resolution is per-request row lookup
 * (ADR-0048/0073).
 */
export async function revokeOAuthConnectionForOrgMember(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string; clientId: string },
): Promise<void> {
  await withTransaction(db, async (tx) => {
    const users = await tx
      .select({ id: staffAuthUsers.id })
      .from(staffAuthUsers)
      .where(
        and(
          eq(staffAuthUsers.organizationId, context.organizationId),
          eq(staffAuthUsers.personId, input.personId),
        ),
      );
    if (users.length === 0) return;
    const userIds = users.map((user) => user.id);
    await tx
      .update(staffAuthOauthAccessTokens)
      .set({ revoked: sql`now()` })
      .where(
        and(
          eq(staffAuthOauthAccessTokens.clientId, input.clientId),
          inArray(staffAuthOauthAccessTokens.userId, userIds),
          isNull(staffAuthOauthAccessTokens.revoked),
        ),
      );
    await tx
      .update(staffAuthOauthRefreshTokens)
      .set({ revoked: sql`now()` })
      .where(
        and(
          eq(staffAuthOauthRefreshTokens.clientId, input.clientId),
          inArray(staffAuthOauthRefreshTokens.userId, userIds),
          isNull(staffAuthOauthRefreshTokens.revoked),
        ),
      );
    await tx
      .delete(staffAuthOauthConsents)
      .where(
        and(
          eq(staffAuthOauthConsents.clientId, input.clientId),
          inArray(staffAuthOauthConsents.userId, userIds),
        ),
      );
  });
}

/** What one `purgeExpiredOAuthTokens` run deleted, per realm and per table. */
export interface OAuthTokenPurgeResult {
  candidateTokensDeleted: number;
  staffTokensDeleted: number;
  candidateConsentsDeleted: number;
  staffConsentsDeleted: number;
  candidateAssertionsDeleted: number;
  staffAssertionsDeleted: number;
}

/**
 * The daily `oauth:token_purge` cron's choke function: in ONE
 * transaction, DELETE from both realms' `*_auth_oauth_refresh_tokens` and
 * `*_auth_oauth_access_tokens` every row that closed — its window ended, or
 * it was revoked (a rotated refresh token by the rotation, a panel-revoked
 * connection's tokens by the revoke chokes above) — more than
 * {@link OAUTH_TOKEN_EXPIRED_RETENTION_MS} before `now`, then fold both
 * realms' `*_auth_oauth_consents` down to the NEWEST row per
 * `(client_id, user_id)`. The plugin updates one consent row per pair in
 * place since 1.7, so the fold is an idempotent guard over the rows an
 * earlier version left, never the hot path. Last, both realms'
 * `*_auth_oauth_client_assertions` lose every row whose assertion expired
 * before the same cutoff. The plugin inserts these rows and never deletes one;
 * why the realms accept signed assertions is in ADR-0098.
 *
 * Why these rows and no others: the plugin's code exchange and refresh
 * grant only ever CREATE token rows (a refresh grant revokes the old
 * refresh token and mints a new pair), so a connection accrues rows for as
 * long as it lives. Every product read is window-gated AND revocation-gated
 * — `resolveOAuthAccessToken` / `resolveStaffOAuthAccessToken` need an
 * unrevoked token inside its window, the two connection lists an unrevoked
 * access OR refresh token inside its window — so a closed row is in nobody's
 * answer, and deleting it changes no read: the lists filter LIVE rows
 * BEFORE they aggregate, so even `connectedAt` (`min(created_at)`) never
 * counted the residue and does not move when it goes. An access token
 * chained to a refresh token (`refresh_id`) also leaves when its refresh row
 * does (the FK cascades). The cutoff is computed from the injected `now`
 * (never SQL `now()`) so tests own the clock — the `purgeExpiredOrgSignups`
 * posture. The per-realm counts are the access-token rows the statement
 * itself deleted, cascaded rows excluded. Newest-consent ties on
 * `created_at` break on `id`, so the fold is total and the second run is
 * the empty set (idempotent).
 *
 * The auth tables are not capture (`capture-layer` excludes the
 * `*_auth_*` children), so ADR-0114's DETACH-never-DELETE does not apply;
 * this module is their sole registered choke-write owner (ADR-0186), and
 * this purge is the ONE owner of a token row's final delete — the revoke
 * chokes above only stamp, so every closed row gets the same grace before
 * it goes.
 */
export async function purgeExpiredOAuthTokens(
  db: AnyDb,
  options: { now?: Date } = {},
): Promise<OAuthTokenPurgeResult> {
  const now = options.now ?? new Date();
  const cutoff = new Date(now.getTime() - OAUTH_TOKEN_EXPIRED_RETENTION_MS);
  return await withTransaction(db, async (tx) => {
    await tx
      .delete(candidateAuthOauthRefreshTokens)
      .where(
        or(
          lt(candidateAuthOauthRefreshTokens.expiresAt, cutoff),
          lt(candidateAuthOauthRefreshTokens.revoked, cutoff),
        ),
      );
    await tx
      .delete(staffAuthOauthRefreshTokens)
      .where(
        or(
          lt(staffAuthOauthRefreshTokens.expiresAt, cutoff),
          lt(staffAuthOauthRefreshTokens.revoked, cutoff),
        ),
      );
    const candidateTokens = await tx
      .delete(candidateAuthOauthAccessTokens)
      .where(
        or(
          lt(candidateAuthOauthAccessTokens.expiresAt, cutoff),
          lt(candidateAuthOauthAccessTokens.revoked, cutoff),
        ),
      )
      .returning({ id: candidateAuthOauthAccessTokens.id });
    const staffTokens = await tx
      .delete(staffAuthOauthAccessTokens)
      .where(
        or(
          lt(staffAuthOauthAccessTokens.expiresAt, cutoff),
          lt(staffAuthOauthAccessTokens.revoked, cutoff),
        ),
      )
      .returning({ id: staffAuthOauthAccessTokens.id });
    // A consent row is superseded when the SAME (client, user) pair holds a
    // newer one: newer by created_at, or by id when created_at ties.
    const newerCandidate = aliasedTable(candidateAuthOauthConsents, "newer");
    const candidateConsents = await tx
      .delete(candidateAuthOauthConsents)
      .where(
        exists(
          tx
            .select({ one: sql`1` })
            .from(newerCandidate)
            .where(
              and(
                eq(newerCandidate.clientId, candidateAuthOauthConsents.clientId),
                eq(newerCandidate.userId, candidateAuthOauthConsents.userId),
                or(
                  gt(newerCandidate.createdAt, candidateAuthOauthConsents.createdAt),
                  and(
                    eq(newerCandidate.createdAt, candidateAuthOauthConsents.createdAt),
                    gt(newerCandidate.id, candidateAuthOauthConsents.id),
                  ),
                ),
              ),
            ),
        ),
      )
      .returning({ id: candidateAuthOauthConsents.id });
    const newerStaff = aliasedTable(staffAuthOauthConsents, "newer");
    const staffConsents = await tx
      .delete(staffAuthOauthConsents)
      .where(
        exists(
          tx
            .select({ one: sql`1` })
            .from(newerStaff)
            .where(
              and(
                eq(newerStaff.clientId, staffAuthOauthConsents.clientId),
                eq(newerStaff.userId, staffAuthOauthConsents.userId),
                or(
                  gt(newerStaff.createdAt, staffAuthOauthConsents.createdAt),
                  and(
                    eq(newerStaff.createdAt, staffAuthOauthConsents.createdAt),
                    gt(newerStaff.id, staffAuthOauthConsents.id),
                  ),
                ),
              ),
            ),
        ),
      )
      .returning({ id: staffAuthOauthConsents.id });
    const candidateAssertions = await tx
      .delete(candidateAuthOauthClientAssertions)
      .where(lt(candidateAuthOauthClientAssertions.expiresAt, cutoff))
      .returning({ id: candidateAuthOauthClientAssertions.id });
    const staffAssertions = await tx
      .delete(staffAuthOauthClientAssertions)
      .where(lt(staffAuthOauthClientAssertions.expiresAt, cutoff))
      .returning({ id: staffAuthOauthClientAssertions.id });
    return {
      candidateTokensDeleted: candidateTokens.length,
      staffTokensDeleted: staffTokens.length,
      candidateConsentsDeleted: candidateConsents.length,
      staffConsentsDeleted: staffConsents.length,
      candidateAssertionsDeleted: candidateAssertions.length,
      staffAssertionsDeleted: staffAssertions.length,
    };
  });
}
