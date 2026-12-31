import { NOTIFICATION_EVENT_VERSION, type WebhookDeliveryStatus } from "@matchwire/schema";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import {
  InvalidCursorError,
  PG_TIMESTAMPTZ_TEXT_PATTERN,
  translateCursorCast,
} from "./candidate-profile";
import { UUID_PATTERN } from "./ids";
import { inAppChannel, publishNotification } from "./notifications";
import {
  type NotificationDelivery,
  notificationDeliveries,
  type PersonWebhookDeliveryRow,
  type PersonWebhookEndpoint,
  personWebhookDeliveries,
  personWebhookEndpoints,
  persons,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";
import { WEBHOOK_AUTO_DISABLE_THRESHOLD, type WebhookAttemptOutcome } from "./webhook-transport";

const PERSON_WEBHOOK_DELIVERIES_PAGE_MAX_LIMIT = 100;

/**
 * Share the endpoint failure threshold and outcome definitions with the webhook worker so
 * attempts and automatic disablement cannot diverge.
 */

/** Everything one person-webhook delivery attempt needs, loaded by row id. */
export interface PersonWebhookDeliveryAttemptContext {
  delivery: PersonWebhookDeliveryRow;
  /** INCLUDES the signing secret — trusted worker-side use only. */
  endpoint: PersonWebhookEndpoint;
  /** The capture row being delivered (the thin payload's source). */
  event: NotificationDelivery;
}

/**
 * Load one attempt's full context, or `null` when the row/endpoint/event is
 * gone (a deleted endpoint cascades its attempt rows — the job then no-ops).
 */
export async function loadPersonWebhookDeliveryAttempt(
  db: AnyDb,
  personWebhookDeliveryId: string,
): Promise<PersonWebhookDeliveryAttemptContext | null> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({
        delivery: personWebhookDeliveries,
        endpoint: personWebhookEndpoints,
        event: notificationDeliveries,
      })
      .from(personWebhookDeliveries)
      .innerJoin(
        personWebhookEndpoints,
        eq(personWebhookEndpoints.id, personWebhookDeliveries.endpointId),
      )
      .innerJoin(
        notificationDeliveries,
        eq(notificationDeliveries.id, personWebhookDeliveries.notificationDeliveryId),
      )
      .where(eq(personWebhookDeliveries.id, personWebhookDeliveryId))
      .limit(1);
    return row ?? null;
  });
}

const OUTCOME_STATUS: Record<WebhookAttemptOutcome["kind"], WebhookDeliveryStatus> = {
  succeeded: "succeeded",
  transient: "pending",
  permanent: "failed",
  skipped_disabled: "skipped_disabled",
};

/** `last_error` is transport metadata, truncated — response bodies are never stored. */
const LAST_ERROR_MAX_LENGTH = 500;

export interface RecordPersonWebhookAttemptResult {
  /** True when THIS attempt tripped the breaker (the alert was published). */
  autoDisabled: boolean;
}

/**
 * Record the attempt, update the endpoint and alert the owner in one transaction. Success
 * resets the counter. Permanent failures increment it and retries leave it alone.
 * Deduplicate the in-app alert by endpoint and disable time and use the event's
 * organization.
 */
export async function recordPersonWebhookAttemptOutcome(
  db: AnyDb,
  personWebhookDeliveryId: string,
  outcome: WebhookAttemptOutcome,
): Promise<RecordPersonWebhookAttemptResult> {
  return await withTransaction(db, async (tx) => {
    const now = new Date();
    const [updated] = await tx
      .update(personWebhookDeliveries)
      .set({
        status: OUTCOME_STATUS[outcome.kind],
        ...(outcome.kind === "skipped_disabled"
          ? {}
          : { attempts: sql`${personWebhookDeliveries.attempts} + 1`, lastAttemptAt: now }),
        // A skip preserves the prior attempt's transport evidence (the ops
        // log stays diagnosable); every real attempt overwrites it.
        ...(outcome.kind === "succeeded" && {
          lastStatusCode: outcome.statusCode,
          lastError: null,
        }),
        ...((outcome.kind === "transient" || outcome.kind === "permanent") && {
          lastStatusCode: outcome.statusCode ?? null,
          lastError: outcome.error.slice(0, LAST_ERROR_MAX_LENGTH),
        }),
        updatedAt: now,
      })
      .where(eq(personWebhookDeliveries.id, personWebhookDeliveryId))
      .returning({
        endpointId: personWebhookDeliveries.endpointId,
        notificationDeliveryId: personWebhookDeliveries.notificationDeliveryId,
      });
    if (updated === undefined) {
      throw new RangeError("no such person webhook delivery");
    }

    if (outcome.kind === "succeeded") {
      await tx
        .update(personWebhookEndpoints)
        .set({ consecutiveFailures: 0, updatedAt: now })
        .where(eq(personWebhookEndpoints.id, updated.endpointId));
      return { autoDisabled: false };
    }
    if (outcome.kind !== "permanent") {
      return { autoDisabled: false };
    }

    // Permanent failure: increment the breaker under the row lock; trip it
    // exactly once at the threshold.
    const [endpoint] = await tx
      .select()
      .from(personWebhookEndpoints)
      .where(eq(personWebhookEndpoints.id, updated.endpointId))
      .limit(1)
      .for("update");
    if (endpoint === undefined) return { autoDisabled: false };
    const failureCount = endpoint.consecutiveFailures + 1;
    const trip = failureCount >= WEBHOOK_AUTO_DISABLE_THRESHOLD && endpoint.autoDisabledAt === null;
    await tx
      .update(personWebhookEndpoints)
      .set({
        consecutiveFailures: failureCount,
        ...(trip && { autoDisabledAt: now }),
        updatedAt: now,
      })
      .where(eq(personWebhookEndpoints.id, endpoint.id));
    if (trip) {
      // The alert rides THIS transaction (a publish failure rolls the trip
      // back with it — never a silently disabled endpoint without its
      // alert). The recipient is the OWNER person (the endpoint dies with
      // them, so the row's existence proves theirs), and the organization
      // axis is the delivered capture row's own — a breaker trip always
      // happens during some event's delivery, so the value always exists.
      // The event names no seat: the endpoint is the person's own setting
      // and no job's, so no staff read of the delivery log is handed the row.
      const [owner] = await tx
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, endpoint.personId))
        .limit(1);
      if (owner === undefined) {
        throw new RangeError("person webhook endpoint has no owner person");
      }
      const [event] = await tx
        .select({ organizationId: notificationDeliveries.organizationId })
        .from(notificationDeliveries)
        .where(eq(notificationDeliveries.id, updated.notificationDeliveryId))
        .limit(1);
      if (event === undefined) {
        throw new RangeError("person webhook delivery references no capture row");
      }
      await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: "webhook_endpoint_disabled",
          organizationId: event.organizationId,
          recipientToken: owner.subjectToken,
          // A person's own endpoint is a candidate-side setting.
          addressedTo: "candidate",
          subject: { kind: "webhook_endpoint", ref: endpoint.id },
          dedupeKey: `person_webhook_endpoint_disabled:${endpoint.id}:${now.toISOString()}`,
          occurredAt: now,
        },
        // A disabled endpoint cannot receive its own alert. Keep the notice in the app to
        // avoid loops through sibling endpoints.
        [inAppChannel],
      );
    }
    return { autoDisabled: trip };
  });
}

export interface ListPersonWebhookDeliveriesPageInput {
  /** Page size, `1..100` — outside the range is a `RangeError`, never a silent clamp. */
  limit: number;
  /** Opaque continuation token from the previous page's `nextCursor`. */
  cursor?: string;
  endpointId?: string;
  status?: WebhookDeliveryStatus;
}

/** One attempt-log row as surfaced by `list_person_webhook_deliveries`. */
export interface PersonWebhookDeliveryPageEntry {
  id: string;
  endpointId: string;
  notificationDeliveryId: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  lastAttemptAt: Date | null;
  lastStatusCode: number | null;
  lastError: string | null;
  createdAt: Date;
}

export interface PersonWebhookDeliveriesPage {
  entries: PersonWebhookDeliveryPageEntry[];
  /** Continuation token, or `null` on the final page. */
  nextCursor: string | null;
}

/** Boundary row of a page cursor; text form preserves microsecond precision. */
interface PersonWebhookDeliveriesCursorPayload {
  createdAt: string;
  id: string;
}

function encodePersonWebhookDeliveriesCursor(
  payload: PersonWebhookDeliveriesCursorPayload,
): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodePersonWebhookDeliveriesCursor(cursor: string): PersonWebhookDeliveriesCursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
  const { createdAt, id } = parsed as { createdAt?: unknown; id?: unknown };
  const isMalformedCursor =
    typeof createdAt !== "string" ||
    !PG_TIMESTAMPTZ_TEXT_PATTERN.test(createdAt) ||
    typeof id !== "string" ||
    !UUID_PATTERN.test(id);
  if (isMalformedCursor) {
    throw new InvalidCursorError();
  }
  return { createdAt, id };
}

function isOutsidePageSizeRange(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > PERSON_WEBHOOK_DELIVERIES_PAGE_MAX_LIMIT;
}

/**
 * The person-axis paged attempt-log read (ADR-0100): keyset pagination in
 * `(created_at DESC, id DESC)` with `endpointId` / `status` SQL predicates. The recipient pin is
 * STRUCTURAL: every row rides an inner join to `person_webhook_endpoints`
 * filtered on `person_id = personId`, so another person's attempts are
 * unrepresentable in the result — a foreign `endpointId` filter yields an
 * EMPTY page, indistinguishable from a nonexistent one (no existence
 * oracle; the mutators' `endpoint_not_found` non-disclosure, read-shaped).
 * Backed by `person_webhook_deliveries_endpoint_created_at_id_idx`
 * (migration 0151): direct for an `endpointId` filter, a merge over the
 * person's own endpoint set (bounded by `PERSON_WEBHOOK_ENDPOINT_LIST_LIMIT`
 * in `person-webhook-endpoints.ts`) otherwise.
 */
export async function listPersonWebhookDeliveriesPage(
  db: AnyDb,
  personId: string,
  input: ListPersonWebhookDeliveriesPageInput,
): Promise<PersonWebhookDeliveriesPage> {
  const { limit, cursor } = input;
  if (isOutsidePageSizeRange(limit)) {
    throw new RangeError("limit must be an integer in 1..100");
  }
  // May throw InvalidCursorError — BEFORE withTransaction, so a refused token
  // never opens a transaction or touches the DB.
  const boundary = cursor === undefined ? null : decodePersonWebhookDeliveriesCursor(cursor);
  return await withTransaction(db, async (tx) => {
    const conditions: SQL[] = [eq(personWebhookEndpoints.personId, personId)];
    if (input.endpointId !== undefined) {
      conditions.push(eq(personWebhookDeliveries.endpointId, input.endpointId));
    }
    if (input.status !== undefined) {
      conditions.push(eq(personWebhookDeliveries.status, input.status));
    }
    if (boundary !== null) {
      conditions.push(
        sql`(${personWebhookDeliveries.createdAt}, ${personWebhookDeliveries.id}) < (${boundary.createdAt}::timestamptz, ${boundary.id}::uuid)`,
      );
    }
    const rows = await tx
      .select({
        id: personWebhookDeliveries.id,
        endpointId: personWebhookDeliveries.endpointId,
        notificationDeliveryId: personWebhookDeliveries.notificationDeliveryId,
        status: personWebhookDeliveries.status,
        attempts: personWebhookDeliveries.attempts,
        lastAttemptAt: personWebhookDeliveries.lastAttemptAt,
        lastStatusCode: personWebhookDeliveries.lastStatusCode,
        lastError: personWebhookDeliveries.lastError,
        createdAt: personWebhookDeliveries.createdAt,
        createdAtText: sql<string>`${personWebhookDeliveries.createdAt}::text`,
      })
      .from(personWebhookDeliveries)
      .innerJoin(
        personWebhookEndpoints,
        eq(personWebhookEndpoints.id, personWebhookDeliveries.endpointId),
      )
      .where(and(...conditions))
      .orderBy(desc(personWebhookDeliveries.createdAt), desc(personWebhookDeliveries.id))
      .limit(limit + 1)
      .catch((error: unknown) => {
        throw boundary !== null ? translateCursorCast(error) : error;
      });
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      entries: pageRows.map(({ createdAtText: _text, ...entry }) => entry),
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodePersonWebhookDeliveriesCursor({ createdAt: last.createdAtText, id: last.id })
          : null,
    };
  });
}
