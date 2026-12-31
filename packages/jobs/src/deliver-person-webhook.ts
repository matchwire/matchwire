import {
  type AnyDb,
  loadPersonWebhookDeliveryAttempt,
  recordPersonWebhookAttemptOutcome,
  signWebhookPayload,
  WEBHOOK_SIGNATURE_HEADER,
} from "@matchwire/db";
import {
  type DeliverPersonWebhookPayload,
  PERSON_WEBHOOK_EVENT_VERSION,
  type PersonWebhookEventPayload,
  personWebhookEventPayloadSchema,
} from "@matchwire/schema";
import { assertFetchableUrl, guardedFetch, UrlGuardError } from "@matchwire/vc";

/**
 * The `notifications:deliver_person_webhook` task body makes one HTTP attempt
 * for one `person_webhook_deliveries` row. Every DB read/write goes through
 * the `@matchwire/db` person-webhook-delivery choke points; this module owns
 * only guard → build → sign → POST → classify.
 *
 * Outcome contract (ADR-0106 discipline, inherited):
 * - 2xx           → `succeeded`, endpoint breaker resets.
 * - 5xx/429/408, a 3xx (never followed), or a network/timeout error →
 *   transient: recorded, then the task THROWS so Graphile's built-in
 *   exponential backoff retries it — unless this was the LAST attempt,
 *   which converts to permanent.
 * - any other 4xx → PERMANENT fast-fail: recorded, no throw (no retry).
 * - endpoint inactive / auto-disabled / no longer subscribed to the kind →
 *   `skipped_disabled`, no request sent.
 * - URL no longer passing the SSRF guard, as written or by an address its
 *   name resolves to → permanent, no request sent.
 * Permanent failures feed the auto-disable breaker. There is NO no-job
 * branch: a person's event stream has no job axis, so the payload contract
 * ({@link personWebhookEventPayloadSchema}) carries no `jobId` at all.
 *
 * Send-time re-reads are the endpoint's own state only: active, not
 * auto-disabled, still subscribed to the kind, URL still passing the guard.
 * The notification's SUBJECT is never re-read — an interview slot included —
 * so a reminder or a nudge queued before the interview was cancelled or the
 * slot answered is still posted.
 * The event copies the `notification_deliveries` row, which stays in the
 * person's feed whether or not the direct channels dropped their send of
 * it, and delivery is unordered, so reading current state is the receiver's
 * job. Mail, SMS and push re-read the slot (`notification-slot-eligibility.ts`)
 * because they land in front of the person, who cannot read state first.
 */

/** POST timeout per attempt. */
export const DELIVER_PERSON_WEBHOOK_TIMEOUT_MS = 10_000;

const SECOND_MS = 1000;

/**
 * The injectable POST seam (the `@matchwire/vc` FetchLike posture, POST
 * arm): tests inject a fake; production posts through the guarded fetch with
 * the attempt timeout, so every address the name resolves to is checked and
 * the connection goes to a checked one. Only the status ever leaves the
 * response — bodies are never read or stored.
 */
export type PersonWebhookPostFn = (
  url: string,
  init: { headers: Record<string, string>; body: string },
) => Promise<{ status: number }>;

const defaultPost: PersonWebhookPostFn = async (url, init) => {
  // Status only: the body is never read, so its encoding cannot fail a
  // delivery that a receiver answered.
  const response = await guardedFetch(url, {
    method: "POST",
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(DELIVER_PERSON_WEBHOOK_TIMEOUT_MS),
    statusOnly: true,
  });
  return { status: response.status };
};

/** Injectable seams + the Graphile attempt counters (helpers.job). */
export interface DeliverPersonWebhookDeps {
  post?: PersonWebhookPostFn;
  /** Current attempt number (1-based) — `helpers.job.attempts`. */
  attempt: number;
  /** The job's retry budget — `helpers.job.max_attempts`. */
  maxAttempts: number;
  /** Clock seam (signature timestamps in tests). */
  now?: () => Date;
}

/**
 * Transient HTTP statuses (everything 5xx plus these) — ADR-0106. A redirect
 * is never followed and retries as a failed send would.
 */
function isTransientStatus(status: number): boolean {
  return status >= 500 || status === 429 || status === 408 || (status >= 300 && status < 400);
}

const SSRF_REFUSAL = "url refused by the SSRF guard:";

export async function deliverPersonWebhook(
  db: AnyDb,
  payload: DeliverPersonWebhookPayload,
  deps: DeliverPersonWebhookDeps,
): Promise<void> {
  const post = deps.post ?? defaultPost;
  const now = deps.now ?? (() => new Date());

  const attempt = await loadPersonWebhookDeliveryAttempt(db, payload.personWebhookDeliveryId);
  // Row gone (endpoint deleted → CASCADE) or already finished: idempotent no-op.
  if (attempt === null) return;
  if (attempt.delivery.status === "succeeded" || attempt.delivery.status === "failed") return;

  // Re-read the endpoint at execution time so pause, auto-disable and a kind
  // removed from its list take effect on the NEXT attempt, not the next event.
  const { active, autoDisabledAt, kinds } = attempt.endpoint;
  const acceptsKind = kinds === null || kinds.includes(attempt.event.kind);
  if (!active || autoDisabledAt !== null || !acceptsKind) {
    await recordPersonWebhookAttemptOutcome(db, payload.personWebhookDeliveryId, {
      kind: "skipped_disabled",
    });
    return;
  }

  // Send-time SSRF re-guard (ADR-0106): a URL that no longer passes (e.g.
  // edited out-of-band) is a PERMANENT failure — no request leaves.
  try {
    assertFetchableUrl(attempt.endpoint.url);
  } catch (error) {
    await recordPersonWebhookAttemptOutcome(db, payload.personWebhookDeliveryId, {
      kind: "permanent",
      error: `${SSRF_REFUSAL} ${error instanceof Error ? error.message : "unknown"}`,
    });
    return;
  }

  // The thin payload contains only the notification delivery row's columns,
  // parse-gated so nothing else can ever ride along (payload purity). No
  // jobId: the person-axis contract has no job axis to carry.
  const event: PersonWebhookEventPayload = personWebhookEventPayloadSchema.parse({
    schemaVersion: PERSON_WEBHOOK_EVENT_VERSION,
    deliveryId: attempt.event.id,
    kind: attempt.event.kind,
    subject: { kind: attempt.event.subjectKind, ref: attempt.event.subjectRef },
    recipientToken: attempt.event.recipientToken,
    occurredAt: attempt.event.occurredAt.toISOString(),
  } satisfies PersonWebhookEventPayload);
  const body = JSON.stringify(event);
  const timestampSec = Math.floor(now().getTime() / SECOND_MS);

  let status: number | undefined;
  let transportError: string | undefined;
  try {
    ({ status } = await post(attempt.endpoint.url, {
      headers: {
        "Content-Type": "application/json",
        [WEBHOOK_SIGNATURE_HEADER]: signWebhookPayload(attempt.endpoint.secret, timestampSec, body),
        "Matchwire-Webhook-Id": attempt.delivery.id,
        "Matchwire-Event-Kind": attempt.event.kind,
      },
      body,
    }));
  } catch (error) {
    // An address the name resolved to failed the guard: the same permanent
    // refusal as a written form that fails it, with no request sent.
    if (error instanceof UrlGuardError) {
      await recordPersonWebhookAttemptOutcome(db, payload.personWebhookDeliveryId, {
        kind: "permanent",
        error: `${SSRF_REFUSAL} ${error.message}`,
      });
      return;
    }
    transportError = error instanceof Error ? error.message : "network error";
  }

  if (status !== undefined && status >= 200 && status < 300) {
    await recordPersonWebhookAttemptOutcome(db, payload.personWebhookDeliveryId, {
      kind: "succeeded",
      statusCode: status,
    });
    return;
  }

  const transient = status === undefined || isTransientStatus(status);
  const error =
    transportError ?? `endpoint answered ${status ?? "no status"} (attempt ${deps.attempt})`;
  if (transient && deps.attempt < deps.maxAttempts) {
    // Record the attempt, then THROW: Graphile's exponential backoff owns
    // the retry schedule (never a hand-rolled scheduler — ADR-0106).
    await recordPersonWebhookAttemptOutcome(db, payload.personWebhookDeliveryId, {
      kind: "transient",
      ...(status !== undefined && { statusCode: status }),
      error,
    });
    throw new Error(`transient person webhook delivery failure: ${error}`);
  }

  // Permanent: a non-retryable 4xx, or the retry budget is exhausted. The
  // outcome write feeds the auto-disable breaker; no throw — the job
  // completes so Graphile never retries a permanent failure.
  await recordPersonWebhookAttemptOutcome(db, payload.personWebhookDeliveryId, {
    kind: "permanent",
    ...(status !== undefined && { statusCode: status }),
    error,
  });
}
