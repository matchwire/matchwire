import {
  type AnyDb,
  getCandidacyAgreementThreadId,
  hasOpenProposalTerms,
  getCandidacyJobId,
  getCandidacyTransitionFacts,
  loadPushDeliveryAttempt,
  notificationDeliveries,
  recordPushAttemptOutcome,
  resolveNotificationPushRealm,
  resolvePersonByToken,
  withTransaction,
} from "@matchwire/db";
import {
  addedNotificationKindSend,
  type DeliverPushPayload,
  externalNotificationSettingFor,
  isStaffNotificationRecipientKind,
  type NotificationKind,
  type NotificationRecipientRealm,
  publicWebOrigin,
  type SupportedLocale,
} from "@matchwire/schema";
import { assertFetchableUrl } from "@matchwire/vc";
import { and, eq, gte, sql } from "drizzle-orm";
import { countProposalJobs } from "./deliver-email";
import webpush from "web-push";
import { MESSAGE_DIGEST_LOOKBACK_HOURS } from "./message-digest";
import {
  isCandidateNotificationMailKind,
  notificationLandingFallbackFor,
  resolveNotificationLanding,
} from "./notification-landing";
import {
  addedNotificationMail,
  type CandidacyStageExternalArm,
  candidacyStageChangedMail,
  EXTERNAL_STAGE_ARMS,
  messageDigestMail,
  proposalMail,
  type NotificationMailContent,
  notificationMailFor,
  resolveNotificationLocale,
  staffMessageDigestMail,
  staffNotificationMailFor,
} from "./notification-mail-catalog";
import { preferenceSkipReason } from "./notification-preference-recheck";
import {
  isSlotTimedKind,
  readEligibleSlotStart,
  slotSkipReason,
} from "./notification-slot-eligibility";

const HOUR_MS = 60 * 60 * 1000;

/**
 * The `notifications:deliver_push` task body makes one Web Push attempt for one `push_deliveries` row. Every DB
 * read/write goes through the `@matchwire/db` choke points; this module owns only render → sign → POST →
 * classify.
 *
 * Payload is rendered AT SEND TIME (`{title, body, url, tag}` — the mail catalog shared with the email channel)
 * and the `tag` is `<kind>:<subjectRef>` so same-subject notifications collapse browser-side.
 *
 * An interview reminder or slot nudge re-reads its slot at send time (`notification-slot-eligibility.ts`) and is
 * a permanent skip once the slot left the state the notification is about. The push prints no slot fact, but a
 * notification on a device reaches the person with no chance to read current state first — a reminder for a
 * cancelled interview, or a nudge for a slot already answered, would tell them something no longer true.
 *
 * Outcome contract:
 * - accepted                       → `succeeded`.
 * - browser registered to another person, or a recipient with no sign-in for the kind → permanent skip, and the
 *   subscription stays enabled.
 * - **410/404 → the subscription is DEFINITIVELY dead** (Web Push protocol semantics): `disabled_at` is stamped
 *   in the same transaction and the job ends permanently. No counter is needed: unlike ambiguous HTTP
 *   endpoints, Gone is authoritative (ADR-0106).
 * - 5xx/429/network error → transient: recorded, then THROW so Graphile's backoff retries; the last attempt
 *   converts to permanent.
 * - any other failure (VAPID mismatch, 400/401/403) → permanent fast-fail.
 */

export interface DeliverPushEnv {
  MW_VAPID_PUBLIC_KEY?: string;
  MW_VAPID_PRIVATE_KEY?: string;
  MW_VAPID_SUBJECT?: string;
  MW_PUBLIC_WEB_URL?: string;
}

/** What the service worker receives (sw.js parses exactly this shape). */
export interface PushMessagePayload {
  title: string;
  body: string;
  /** Landing URL (absolute with a usable web origin; app path otherwise). */
  url: string;
  /** Browser-side collapse key: `<kind>:<subjectRef>`. */
  tag: string;
}

/** The injectable send seam: tests inject a fake; production wraps web-push. */
export type SendPushMessage = (input: {
  endpoint: string;
  p256dh: string;
  auth: string;
  payload: string;
}) => Promise<void>;

const defaultSend =
  (env: DeliverPushEnv): SendPushMessage =>
  async (input) => {
    // Callers only reach this behind the env guard below.
    await webpush.sendNotification(
      {
        endpoint: input.endpoint,
        keys: { p256dh: input.p256dh, auth: input.auth },
      },
      input.payload,
      {
        vapidDetails: {
          subject: env.MW_VAPID_SUBJECT as string,
          publicKey: env.MW_VAPID_PUBLIC_KEY as string,
          privateKey: env.MW_VAPID_PRIVATE_KEY as string,
        },
      },
    );
  };

/** Injectable seams + the Graphile attempt counters (helpers.job). */
export interface DeliverPushDeps {
  send?: SendPushMessage;
  env?: DeliverPushEnv;
  /** Current attempt number (1-based) — `helpers.job.attempts`. */
  attempt: number;
  /** The job's retry budget — `helpers.job.max_attempts`. */
  maxAttempts: number;
}

function statusCodeOf(error: unknown): number | undefined {
  const code = (error as { statusCode?: unknown }).statusCode;
  return typeof code === "number" ? code : undefined;
}

/**
 * Render the push payload for one event (send-time, catalog-shared with
 * email). `realm` selects the voice and the fallback landing;
 * unset defaults to the candidate voice.
 */
export function renderPushPayload(
  kind: NotificationKind,
  subjectRef: string,
  options: {
    locale?: SupportedLocale;
    webUrl?: string;
    messageCount?: number;
    /** The proposal's job count (`proposal_received` only); defaults to one. */
    proposalCount?: number;
    /** The resolved direct landing; unset falls to the kind's static fallback. */
    landingPath?: string;
    /** The re-read transition arm — required for `candidacy_stage_changed`. */
    stageArm?: CandidacyStageExternalArm;
    /** The recipient realm whose voice the payload speaks; defaults candidate. */
    realm?: NotificationRecipientRealm;
  } = {},
): PushMessagePayload {
  const realm = options.realm ?? "candidate";
  let content: NotificationMailContent;
  const added = addedNotificationKindSend(kind);
  if (added !== undefined) {
    content = addedNotificationMail(added, options);
  } else if (realm === "staff") {
    if (!isStaffNotificationRecipientKind(kind)) {
      // Structurally unreachable behind the worker's gates — no invented copy.
      throw new RangeError(`kind ${kind} has no staff push catalog entry`);
    }
    content =
      kind === "message_received"
        ? staffMessageDigestMail(Math.max(options.messageCount ?? 1, 1), options)
        : staffNotificationMailFor(kind, options);
  } else if (kind === "message_received") {
    content = messageDigestMail(Math.max(options.messageCount ?? 1, 1), options);
  } else if (kind === "proposal_received") {
    content = proposalMail(Math.max(options.proposalCount ?? 1, 1), options);
  } else if (kind === "candidacy_stage_changed") {
    if (options.stageArm === undefined) {
      // The caller re-reads the transition first; rendering without the arm
      // would invent a generic stage mail the catalog retired.
      throw new RangeError("candidacy_stage_changed push needs its re-read stageArm");
    }
    content = candidacyStageChangedMail(options.stageArm, options);
  } else if (isCandidateNotificationMailKind(kind)) {
    content = notificationMailFor(kind, options);
  } else {
    // Structurally unreachable behind the worker's gates — no invented copy.
    throw new RangeError(`kind ${kind} has no candidate push catalog entry`);
  }
  // The push body is the mail's first line — the reach signal, no detail.
  const body = content.text.split("\n")[0] ?? content.subject;
  const landingPath = options.landingPath ?? notificationLandingFallbackFor(kind, realm);
  return {
    title: content.subject,
    body,
    // Direct landing (ADR-0147): the resolved subject path, with the kind's
    // static fallback keeping every generated link a valid path.
    url: (publicWebOrigin(options.webUrl) ?? "") + landingPath,
    tag: `${kind}:${subjectRef}`,
  };
}

export async function deliverPush(
  db: AnyDb,
  payload: DeliverPushPayload,
  deps: DeliverPushDeps,
): Promise<void> {
  const env = deps.env ?? process.env;
  const send = deps.send ?? defaultSend(env);

  const attempt = await loadPushDeliveryAttempt(db, payload.pushDeliveryId);
  // Row gone (subscription removed → CASCADE) or already delivered: no-op.
  if (attempt === null || attempt.delivery.deliveredAt !== null) return;

  // Subscription re-read at execution time: a disable that landed since
  // enqueue takes effect now, not on the next event.
  if (attempt.subscription.disabledAt !== null) {
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "permanent",
      error: "subscription disabled before send",
    });
    return;
  }
  // Config re-check: VAPID unset since enqueue is a fail-closed skip.
  const isVapidUnconfigured =
    !env.MW_VAPID_PUBLIC_KEY || !env.MW_VAPID_PRIVATE_KEY || !env.MW_VAPID_SUBJECT;
  if (isVapidUnconfigured) {
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "permanent",
      error: "vapid not configured at send time",
    });
    return;
  }
  const kind = attempt.event.kind;
  // The vocabulary gate consults the preference ROW — a folded kind obeys
  // its carrying row, and an added kind its own entry.
  const setting = externalNotificationSettingFor(kind);
  if (setting === null) {
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "permanent",
      error: `kind ${kind} has no push catalog entry`,
    });
    return;
  }

  // Send-time SSRF re-guard (ADR-0106, the deliver-person-webhook shape): an
  // endpoint that no longer passes the guard is DEFINITIVELY unusable —
  // disable the subscription so it stops participating (no request leaves).
  try {
    assertFetchableUrl(attempt.subscription.endpoint);
  } catch (error) {
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "gone",
      error: `endpoint refused by the SSRF guard: ${error instanceof Error ? error.message : "unknown"}`,
    });
    return;
  }

  const webUrl = env.MW_PUBLIC_WEB_URL;
  const locale = resolveNotificationLocale(attempt.recipientLocale);
  // Send-time reads, mirroring email: the recipient, whether the browser is
  // still theirs, the recipient realm, the person's setting for the kind, the
  // digest re-tally (plus its single distinct thread), the stage-changed arm
  // re-read, the slot re-read, and the direct landing (ADR-0147) all ride one
  // transaction.
  const { messageCount, proposalCount, stageArm, landingPath, realm, isSlotMoot, skipReason } =
    await withTransaction(db, async (tx) => {
      // The event's recipient, whom `participates` chose the browser for. Since then the
      // browser can have a new owner, and the recipient can have lost their sign-in.
      const person = await resolvePersonByToken(
        tx,
        attempt.event.organizationId,
        attempt.event.recipientToken,
      );
      const recipientRealm =
        person === null ? null : await resolveNotificationPushRealm(tx, kind, person.personId);
      const none = {
        messageCount: 1,
        proposalCount: 1,
        stageArm: null as CandidacyStageExternalArm | null,
        realm: recipientRealm ?? "candidate",
        isSlotMoot: false,
        skipReason: null as string | null,
      };
      const skip = (skipReason: string) => ({ ...none, skipReason, landingPath: "/" });
      if (person === null) return skip("recipient no longer exists at send time");
      if (person.personId !== attempt.subscription.personId) {
        return skip("browser belongs to another person at send time");
      }
      if (recipientRealm === null) return skip(`recipient has no sign-in for ${kind} at send time`);
      const off = await preferenceSkipReason(tx, person.personId, setting, "push");
      if (off !== null) return skip(off);
      const landingOf = (digestThreadRef?: string | null) =>
        resolveNotificationLanding(
          {
            kind,
            realm: recipientRealm,
            subjectKind: attempt.event.subjectKind,
            subjectRef: attempt.event.subjectRef,
            ...(digestThreadRef !== undefined && { digestThreadRef }),
          },
          {
            candidacyJobId: (candidacyId) =>
              getCandidacyJobId(tx, attempt.event.organizationId, candidacyId),
            candidacyAgreementThreadId: (candidacyId) =>
              getCandidacyAgreementThreadId(tx, attempt.event.organizationId, candidacyId),
            personIdByToken: async (subjectToken) =>
              (await resolvePersonByToken(tx, attempt.event.organizationId, subjectToken))
                ?.personId ?? null,
            hasOpenProposalTerms: (organizationId) =>
              hasOpenProposalTerms(tx, {
                organizationId,
                personToken: attempt.event.recipientToken,
              }),
          },
        );
      if (isSlotTimedKind(kind)) {
        const slotStart = await readEligibleSlotStart(tx, kind, attempt.event.dedupeKey);
        return { ...none, isSlotMoot: slotStart === null, landingPath: await landingOf() };
      }
      if (kind === "proposal_received") {
        // The email dispatcher's re-count, so push and mail say the same number.
        return {
          ...none,
          proposalCount: await countProposalJobs(tx, attempt.event),
          landingPath: await landingOf(),
        };
      }
      if (kind === "message_received") {
        const since = new Date(Date.now() - MESSAGE_DIGEST_LOOKBACK_HOURS * HOUR_MS);
        const [row] = await tx
          .select({
            tally: sql<number>`count(*)::int`,
            threadCount: sql<number>`count(distinct ${notificationDeliveries.subjectRef})::int`,
            soleThreadRef: sql<string | null>`min(${notificationDeliveries.subjectRef}::text)`,
          })
          .from(notificationDeliveries)
          .where(
            and(
              eq(notificationDeliveries.recipientToken, attempt.event.recipientToken),
              eq(notificationDeliveries.kind, "message_received"),
              eq(notificationDeliveries.channel, "in_app"),
              gte(notificationDeliveries.occurredAt, since),
            ),
          );
        const digestThreadRef =
          row !== undefined && row.threadCount === 1 ? row.soleThreadRef : null;
        return {
          ...none,
          messageCount: row?.tally ?? 1,
          landingPath: await landingOf(digestThreadRef),
        };
      }
      if (kind === "candidacy_stage_changed") {
        // Arm re-read (ADR-0147): the dedupe key IS the transition id.
        const facts = await getCandidacyTransitionFacts(
          tx,
          attempt.event.organizationId,
          attempt.event.dedupeKey ?? "",
        );
        const arm =
          facts === null
            ? null
            : (EXTERNAL_STAGE_ARMS.find((candidate) => candidate === facts.toState) ?? null);
        return { ...none, stageArm: arm, landingPath: await landingOf() };
      }
      return { ...none, landingPath: await landingOf() };
    });
  if (skipReason !== null) {
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "permanent",
      error: skipReason,
    });
    return;
  }
  if (isSlotTimedKind(kind) && isSlotMoot) {
    // Fail closed, the mail and SMS posture: the in-app row stays, only
    // this outbound send is dropped. Recorded, never thrown — waiting cannot
    // make a slot that left its state eligible again.
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "permanent",
      error: slotSkipReason(kind),
    });
    return;
  }
  if (kind === "candidacy_stage_changed" && stageArm === null) {
    // Fail closed: no invented push for an unresolvable or announcement-arm
    // transition (the fire point never enqueues announcement arms).
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "permanent",
      error: "transition for candidacy_stage_changed is unresolvable or not an external arm",
    });
    return;
  }
  const message = renderPushPayload(kind, attempt.event.subjectRef, {
    locale,
    ...(webUrl && { webUrl }),
    messageCount,
    proposalCount,
    landingPath,
    realm,
    ...(stageArm !== null && { stageArm }),
  });

  try {
    await send({
      endpoint: attempt.subscription.endpoint,
      p256dh: attempt.subscription.p256dh,
      auth: attempt.subscription.auth,
      payload: JSON.stringify(message),
    });
  } catch (error) {
    const status = statusCodeOf(error);
    const text = error instanceof Error ? error.message : "push send failed";
    const described = `push service answered ${status ?? "no status"}: ${text}`;
    // 410 Gone / 404: the subscription no longer exists — definitive.
    if (status === 410 || status === 404) {
      await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
        kind: "gone",
        error: described,
      });
      return;
    }
    const transient = status === undefined || status >= 500 || status === 429;
    if (transient && deps.attempt < deps.maxAttempts) {
      await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
        kind: "transient",
        error: described,
      });
      throw new Error(`transient push delivery failure: ${described}`);
    }
    await recordPushAttemptOutcome(db, payload.pushDeliveryId, {
      kind: "permanent",
      error: described,
    });
    return;
  }

  await recordPushAttemptOutcome(db, payload.pushDeliveryId, { kind: "succeeded" });
}
