import { randomBytes } from "node:crypto";
import { type NotificationKind, personWebhookEndpointKindsSchema } from "@matchwire/schema";
import { assertFetchableUrl } from "@matchwire/vc";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
import { isUniqueViolation } from "./pg-errors";
import {
  candidateAuthOauthAccessTokens,
  candidateAuthOauthClients,
  candidateAuthUsers,
  type PersonWebhookEndpoint,
  personWebhookEndpoints,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * Person-webhook-endpoint choke points: the person's own verbs on
 * `person_webhook_endpoints` (`CHOKE_WRITE_PROTECTION`, ADR-0106; the failure
 * count and the automatic disablement are `person-webhook-delivery.ts`'s), with the
 * authorization scope of `push-subscriptions.ts`: every verb takes the
 * owning `personId` and scopes by direct equality — a person's endpoints
 * have no organization or job visibility axis.
 *
 * - **An endpoint belongs to ONE person.** Another person's endpoint id
 *   refuses `endpoint_not_found` exactly like one that does not exist —
 *   nonexistent, foreign, and garbage ids all answer alike (no existence
 *   oracle).
 * - **Secrets are server-generated and show-once.** `mw_whsec_<base64url>`
 *   is minted HERE (never client-supplied) and returned ONLY by
 *   `createPersonWebhookEndpoint` / `rotatePersonWebhookEndpointSecret`;
 *   every other read path projects the row WITHOUT the secret.
 * - **Every URL write is SSRF-guarded.** `assertFetchableUrl`
 *   (`@matchwire/vc`: https-only, no private/loopback/link-local address)
 *   runs BEFORE any transaction opens — a refused URL writes nothing.
 * - **The URL identifies the endpoint within its person**: the same URL
 *   twice on one person refuses `duplicate_endpoint_url`; the same URL on
 *   another person is a separate subscription and stays allowed.
 */

/** Why an endpoint write was refused (stable, non-leaky vocabulary). */
export type PersonWebhookEndpointRefusalReason =
  /** No such endpoint owned by this person (nonexistent = foreign = garbage). */
  | "endpoint_not_found"
  /** The person already has an endpoint at this URL. */
  | "duplicate_endpoint_url"
  | "connection_inactive"
  /** An empty update patch is a caller bug. */
  | "empty_patch";

const REFUSAL_MESSAGES: Record<PersonWebhookEndpointRefusalReason, string> = {
  endpoint_not_found: "no such webhook endpoint for this person",
  connection_inactive: "the connection can no longer register delivery endpoints",
  duplicate_endpoint_url: "this person already has a webhook endpoint at this URL",
  empty_patch: "an empty patch is a caller bug: provide at least one field to update",
};

/** Typed, zero-write refusal — the message is stable and safe verbatim. */
export class PersonWebhookEndpointRefusedError extends Error {
  override name = "PersonWebhookEndpointRefusedError";
  readonly reason: PersonWebhookEndpointRefusalReason;
  constructor(reason: PersonWebhookEndpointRefusalReason) {
    super(REFUSAL_MESSAGES[reason]);
    this.reason = reason;
  }
}

function refuse(reason: PersonWebhookEndpointRefusalReason): never {
  throw new PersonWebhookEndpointRefusedError(reason);
}

/** An endpoint row WITHOUT its secret — the only shape read paths return. */
export type PersonWebhookEndpointRecord = Omit<PersonWebhookEndpoint, "secret">;

function withoutSecret(row: PersonWebhookEndpoint): PersonWebhookEndpointRecord {
  const { secret: _secret, ...record } = row;
  return record;
}

function mintSecret(): string {
  return `mw_whsec_${randomBytes(32).toString("base64url")}`;
}

/** Validate the kinds filter through the Zod gate; null/undefined = all kinds. */
function parseKinds(kinds: NotificationKind[] | null | undefined): NotificationKind[] | null {
  if (kinds == null) return null;
  return personWebhookEndpointKindsSchema.parse(kinds);
}

export interface CreatePersonWebhookEndpointInput {
  url: string;
  /** Non-empty subset of candidate-receivable kinds; omitted/null = all. */
  kinds?: NotificationKind[] | null;
  /**
   * The OAuth `client_id` of the connection that registers the endpoint;
   * omitted/null = none recorded. Written here only: no update and no
   * rotation changes it.
   */
  registeredClientId?: string | null;
  /** The row of the token that authorized this registration. Never stored on the endpoint. */
  oauthAccessTokenId?: string | null;
}

export interface CreatePersonWebhookEndpointResult {
  endpoint: PersonWebhookEndpointRecord;
  /** The plaintext signing secret — returned ONCE, never readable again. */
  secret: string;
}

/**
 * Register one endpoint on the person. The URL is guarded before the
 * transaction; the secret is server-minted and returned show-once. A
 * duplicate URL on the same person refuses typed
 * (`person_webhook_endpoints_person_id_url_unique` is the race-safe lock).
 */
export async function createPersonWebhookEndpoint(
  db: AnyDb,
  personId: string,
  input: CreatePersonWebhookEndpointInput,
): Promise<CreatePersonWebhookEndpointResult> {
  // May throw UrlGuardError — deliberately BEFORE any transaction opens.
  assertFetchableUrl(input.url);
  const kinds = parseKinds(input.kinds);
  const secret = mintSecret();
  try {
    return await withTransaction(db, async (tx) => {
      const { registeredClientId, oauthAccessTokenId } = input;
      if (registeredClientId != null || oauthAccessTokenId != null) {
        if (
          registeredClientId == null ||
          !oauthAccessTokenId ||
          !UUID_PATTERN.test(oauthAccessTokenId)
        ) {
          refuse("connection_inactive");
        }

        // Revocation updates this row before it deletes the app's endpoints.
        // A new token for the same client cannot authorize an earlier request.
        const tokens = candidateAuthOauthAccessTokens;
        const [locked] = await tx
          .select({ id: tokens.id })
          .from(tokens)
          .where(eq(tokens.id, oauthAccessTokenId))
          .for("share");
        if (!locked) refuse("connection_inactive");

        // Read the database clock and the client after any wait for the lock.
        const [live] = await tx
          .select({ id: tokens.id })
          .from(tokens)
          .innerJoin(candidateAuthUsers, eq(tokens.userId, candidateAuthUsers.id))
          .innerJoin(
            candidateAuthOauthClients,
            eq(tokens.clientId, candidateAuthOauthClients.clientId),
          )
          .where(
            and(
              eq(tokens.id, locked.id),
              eq(tokens.clientId, registeredClientId),
              eq(candidateAuthUsers.personId, personId),
              eq(candidateAuthOauthClients.disabled, false),
              isNull(tokens.revoked),
              gt(tokens.expiresAt, sql`clock_timestamp()`),
            ),
          );
        if (!live) refuse("connection_inactive");
      }

      const [row] = await tx
        .insert(personWebhookEndpoints)
        .values({
          personId,
          url: input.url,
          secret,
          kinds,
          registeredClientId: registeredClientId ?? null,
        })
        .returning();
      if (row === undefined) {
        throw new Error("person webhook endpoint insert returned no row");
      }
      return { endpoint: withoutSecret(row), secret };
    });
  } catch (error) {
    if (isUniqueViolation(error, "person_webhook_endpoints_person_id_url_unique")) {
      refuse("duplicate_endpoint_url");
    }
    throw error;
  }
}

/** Generous bound on the endpoint list (ADR-0100 posture: no uncapped scans). */
export const PERSON_WEBHOOK_ENDPOINT_LIST_LIMIT = 200;

/**
 * The person's endpoints, newest first — secrets NEVER included. Bounded at
 * {@link PERSON_WEBHOOK_ENDPOINT_LIST_LIMIT}: endpoints are personal config
 * (typically a handful); a caller at the cap is misusing the surface.
 */
export async function listPersonWebhookEndpoints(
  db: AnyDb,
  personId: string,
): Promise<PersonWebhookEndpointRecord[]> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select()
      .from(personWebhookEndpoints)
      .where(eq(personWebhookEndpoints.personId, personId))
      .orderBy(desc(personWebhookEndpoints.createdAt), desc(personWebhookEndpoints.id))
      .limit(PERSON_WEBHOOK_ENDPOINT_LIST_LIMIT);
    return rows.map(withoutSecret);
  });
}

/**
 * One endpoint as the person's own Settings list reads it: where the events
 * go, whether it receives, and which app registered it. No secret, and none
 * of the fields only the person's AI works with.
 */
export interface PersonWebhookEndpointWithRegistrant {
  id: string;
  url: string;
  createdAt: Date;
  active: boolean;
  autoDisabledAt: Date | null;
  /** The recorded OAuth client; `null` when none was recorded. */
  registeredClientId: string | null;
  /**
   * The recorded client's registered name. `null` when the client has no
   * name, when its registration is gone, and when no client was recorded.
   */
  registeredClientName: string | null;
}

/**
 * The person's endpoints with the app that registered each, newest first —
 * the read behind the person's own Settings list. The registrant's name is
 * a left join on the client's public identifier, so an endpoint whose
 * client registration is gone still lists. Bounded like
 * {@link listPersonWebhookEndpoints}.
 */
export async function listPersonWebhookEndpointsWithRegistrant(
  db: AnyDb,
  personId: string,
): Promise<PersonWebhookEndpointWithRegistrant[]> {
  return await withTransaction(db, async (tx) => {
    return await tx
      .select({
        id: personWebhookEndpoints.id,
        url: personWebhookEndpoints.url,
        createdAt: personWebhookEndpoints.createdAt,
        active: personWebhookEndpoints.active,
        autoDisabledAt: personWebhookEndpoints.autoDisabledAt,
        registeredClientId: personWebhookEndpoints.registeredClientId,
        registeredClientName: candidateAuthOauthClients.name,
      })
      .from(personWebhookEndpoints)
      .leftJoin(
        candidateAuthOauthClients,
        eq(candidateAuthOauthClients.clientId, personWebhookEndpoints.registeredClientId),
      )
      .where(eq(personWebhookEndpoints.personId, personId))
      .orderBy(desc(personWebhookEndpoints.createdAt), desc(personWebhookEndpoints.id))
      .limit(PERSON_WEBHOOK_ENDPOINT_LIST_LIMIT);
  });
}

export interface UpdatePersonWebhookEndpointInput {
  endpointId: string;
  patch: {
    /** Re-guarded on every change — a refused URL writes nothing. */
    url?: string;
    kinds?: NotificationKind[] | null;
    /**
     * `true` re-activates an auto-disabled endpoint: `auto_disabled_at` and
     * `consecutive_failures` reset so delivery can recover.
     */
    active?: boolean;
  };
}

/**
 * Patch one endpoint with PATCH semantics: omitted fields are preserved. A
 * URL change re-runs the SSRF guard BEFORE the transaction; `active: true`
 * resets the auto-disable breaker state.
 */
export async function updatePersonWebhookEndpoint(
  db: AnyDb,
  personId: string,
  input: UpdatePersonWebhookEndpointInput,
): Promise<PersonWebhookEndpointRecord> {
  const { patch } = input;
  const isEmptyPatch =
    patch.url === undefined && patch.kinds === undefined && patch.active === undefined;
  if (isEmptyPatch) {
    refuse("empty_patch");
  }
  if (patch.url !== undefined) {
    // May throw UrlGuardError — BEFORE any transaction opens, zero writes.
    assertFetchableUrl(patch.url);
  }
  const kinds = patch.kinds === undefined ? undefined : parseKinds(patch.kinds);
  // A garbage id refuses EXACTLY like a nonexistent one (never a raw 22P02).
  if (!UUID_PATTERN.test(input.endpointId)) refuse("endpoint_not_found");
  try {
    return await withTransaction(db, async (tx) => {
      const [updated] = await tx
        .update(personWebhookEndpoints)
        .set({
          ...(patch.url !== undefined && { url: patch.url }),
          ...(kinds !== undefined && { kinds }),
          ...(patch.active !== undefined && { active: patch.active }),
          // Re-activation clears the breaker because the person explicitly
          // vouched for the endpoint again.
          ...(patch.active === true && { autoDisabledAt: null, consecutiveFailures: 0 }),
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(personWebhookEndpoints.id, input.endpointId),
            eq(personWebhookEndpoints.personId, personId),
          ),
        )
        .returning();
      if (updated === undefined) refuse("endpoint_not_found");
      return withoutSecret(updated);
    });
  } catch (error) {
    if (isUniqueViolation(error, "person_webhook_endpoints_person_id_url_unique")) {
      refuse("duplicate_endpoint_url");
    }
    throw error;
  }
}

/**
 * Mint a new secret for one endpoint and return it show-once: the old
 * secret stops signing immediately — consumers rotate by updating their
 * verifier to the returned value.
 */
export async function rotatePersonWebhookEndpointSecret(
  db: AnyDb,
  personId: string,
  endpointId: string,
): Promise<CreatePersonWebhookEndpointResult> {
  // A garbage id refuses EXACTLY like a nonexistent one (never a raw 22P02).
  if (!UUID_PATTERN.test(endpointId)) refuse("endpoint_not_found");
  const secret = mintSecret();
  return await withTransaction(db, async (tx) => {
    const [updated] = await tx
      .update(personWebhookEndpoints)
      .set({ secret, updatedAt: new Date() })
      .where(
        and(
          eq(personWebhookEndpoints.id, endpointId),
          eq(personWebhookEndpoints.personId, personId),
        ),
      )
      .returning();
    if (updated === undefined) refuse("endpoint_not_found");
    return { endpoint: withoutSecret(updated), secret };
  });
}

/**
 * Delete every endpoint that one OAuth client registered for one person, and
 * answer how many went. It runs in the caller's transaction: the person's
 * revocation of that connection (`revokeOAuthConnectionForPerson`) is the
 * one caller, and the endpoints go with the tokens or not at all. An
 * endpoint with no recorded client never matches, and neither does another
 * person's endpoint of the same client.
 */
export async function deletePersonWebhookEndpointsRegisteredByClient(
  tx: AnyDb,
  personId: string,
  clientId: string,
): Promise<number> {
  const deleted = await tx
    .delete(personWebhookEndpoints)
    .where(
      and(
        eq(personWebhookEndpoints.personId, personId),
        eq(personWebhookEndpoints.registeredClientId, clientId),
      ),
    )
    .returning({ id: personWebhookEndpoints.id });
  return deleted.length;
}

export async function deletePersonWebhookEndpoint(
  db: AnyDb,
  personId: string,
  endpointId: string,
): Promise<void> {
  // A garbage id refuses EXACTLY like a nonexistent one (never a raw 22P02).
  if (!UUID_PATTERN.test(endpointId)) refuse("endpoint_not_found");
  await withTransaction(db, async (tx) => {
    const [deleted] = await tx
      .delete(personWebhookEndpoints)
      .where(
        and(
          eq(personWebhookEndpoints.id, endpointId),
          eq(personWebhookEndpoints.personId, personId),
        ),
      )
      .returning({ id: personWebhookEndpoints.id });
    if (deleted === undefined) refuse("endpoint_not_found");
  });
}
