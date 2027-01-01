import { randomUUID } from "node:crypto";
import {
  type SelectionCommit,
  selectionAfterCommitSlot,
  hasExtension,
  type AfterCommitHookFailure,
  type OrgSignupIssuance,
  orgSignupAfterIssuanceSlot,
  type PairMilestone,
  pairMilestoneAfterCommitSlot,
  runAfterCommitHooks,
} from "@matchwire/edition";
import { toConsentEvent } from "./consent";
import {
  addedNotificationKindSend,
  canDisclose,
  type ConsentState,
  type DisclosureDecision,
  type NotificationChannel,
  type NotificationAddressee,
  type NotificationChannelName,
  type NotificationEvent,
  NOTIFICATION_EXTERNAL_CHANNELS,
  type NotificationKind,
  type NotificationSubjectKind,
  notificationEventSchema,
  notificationKinds,
  notificationKindSpec,
  seatScopedNotificationKinds,
  resolveConsentState,
} from "@matchwire/schema";
import { and, desc, eq, gte, inArray, notInArray, sql, type SQL } from "drizzle-orm";
import {
  InvalidCursorError,
  PG_TIMESTAMPTZ_TEXT_PATTERN,
  translateCursorCast,
} from "./candidate-profile";
import { UUID_PATTERN } from "./ids";
import {
  agreementSeatVisibleSql,
  jobStaffVisibilitySql,
  staffThreadPeriodsSql,
  threadInstantReadableSql,
} from "./job-visibility";
import { agreementAnswerNoticeOnPageSql } from "./agreements";
import { messageNoticeOnPageSql } from "./messaging";
import { proposalRequestNoticeOnPageSql } from "./proposal-requests";
import {
  candidacies,
  consentRecords,
  jobs,
  notificationDedupe,
  type NotificationDelivery,
  notificationDeliveries,
  orgMemberships,
  requisitions,
  threads,
} from "./schema";
import {
  type AnyDb,
  type OuterDb,
  type Transaction,
  withTransaction,
  writeTime,
} from "./transaction";

const NOTIFICATION_DELIVERIES_PAGE_MAX_LIMIT = 100;

/**
 * The single choke point every notification flows through. It consults the
 * disclosure gate per recipient, writes an
 * append-only, PII-free `notification_deliveries` row (a kind of impression),
 * and dispatches to abstracted channels. See docs/decisions/0068.
 */

/**
 * Run a post-commit notification publish best-effort. For a notifying
 * write seam (such as `postMessage`, `recordInterest` or
 * `transitionCandidacy`), the committed rows stand; a publish failure is logged
 * and reported through the
 * `notificationsPublished: false` flag (never a throw, never an unwrite),
 * and the caller re-issues via the seam's exported re-publish path — dedupe
 * keys make that idempotent. On failure `notifications` is empty; re-issue
 * republishes everything.
 */
export async function publishNotificationsBestEffort(
  seam: string,
  publish: () => Promise<PublishNotificationResult[]>,
): Promise<{ notifications: PublishNotificationResult[]; notificationsPublished: boolean }> {
  try {
    return { notifications: await publish(), notificationsPublished: true };
  } catch (error) {
    console.error(
      `${seam}: post-commit notification publish failed — committed rows stand; ` +
        "re-issue via the seam's re-publish path",
      error,
    );
    return { notifications: [], notificationsPublished: false };
  }
}

/**
 * The report a post-commit hook failure reaches: the same channel and the
 * same posture as {@link publishNotificationsBestEffort} — the committed
 * rows stand, the failure is logged under the seam that announced, and
 * nothing is thrown. This package has no error-tracking SDK of its own; the
 * hosts' own channels read the console.
 */
export function reportAfterCommitFailure(seam: string): (failure: AfterCommitHookFailure) => void {
  return ({ slotId, hookId, error }) => {
    console.error(
      `${seam}: after-commit hook failed — committed rows stand`,
      { slotId, hookId },
      error,
    );
  };
}

/** A savepoint can still roll back. Only a request known to lack GPC can announce. */
export function announceSelectionCommit(
  db: AnyDb,
  gpc: boolean | undefined,
  fact: (occurrenceId: string) => SelectionCommit,
): void {
  if (gpc !== false || "rollback" in db || !hasExtension(selectionAfterCommitSlot)) return;
  void runAfterCommitHooks(selectionAfterCommitSlot, Object.freeze(fact(randomUUID())), () =>
    console.error("Selection after-commit hook failed"),
  );
}

/**
 * Announce one committed pair milestone to the edition's after-commit hooks
 * (`pairMilestoneAfterCommitSlot`) — the one seam through which the five
 * outermost writers (`recordInterest`, `proposeJobs`, `answerProposal`,
 * `proposeFromMatchedCandidate`, `confirmInterviewSlot`) tell a loaded module
 * that a mutual opening or a first interview confirmation stands. Called
 * AFTER the writer's own transaction resolved, never inside it: a hook
 * reacts in a transaction of its own and may read the rows this one wrote.
 * Fail-soft is `runAfterCommitHooks`'s rule — a failing hook is reported
 * through {@link reportAfterCommitFailure} and this never rejects. Community
 * registers nothing, so the announcement goes nowhere.
 */
export async function announcePairMilestone(seam: string, fact: PairMilestone): Promise<void> {
  await runAfterCommitHooks(pairMilestoneAfterCommitSlot, fact, reportAfterCommitFailure(seam));
}

/**
 * Announce one issued organization to the edition's after-commit hooks
 * (`orgSignupAfterIssuanceSlot`) — the seam through which the self-serve
 * signup's completion (`completeOrgSignup`) tells a loaded module that a new
 * organization, its founder's membership and the staff account stand. The
 * same posture as {@link announcePairMilestone}: called AFTER the writer's
 * own transaction resolved, never inside it; fail-soft is
 * `runAfterCommitHooks`'s rule and this never rejects; community registers
 * nothing. The fact carries the organization's id alone — nothing about the
 * founder leaves the data layer through this seam.
 */
export async function announceOrgSignupIssuance(
  seam: string,
  fact: OrgSignupIssuance,
): Promise<void> {
  await runAfterCommitHooks(orgSignupAfterIssuanceSlot, fact, reportAfterCommitFailure(seam));
}

export type PublishNotificationResult =
  /** Delivery rows written (one per channel) and channels dispatched. */
  | { status: "published"; deliveries: NotificationDelivery[] }
  /**
   * The disclosure gate denied — NOTHING was written (no delivery row, no
   * dispatch, no error): deny-by-default leaves no trace in the
   * recipient organization.
   */
  | { status: "suppressed" }
  /** A delivery with the same (recipient, kind, channel, dedupeKey) already exists. */
  | { status: "deduplicated" };

/**
 * The Stage1 `in_app` channel: `deliver` is a no-op because the delivery row
 * IS the inbox item — in-app notifications are pull-based reads of delivery
 * rows; their read models do not need a push step.
 */
export const inAppChannel: NotificationChannel = {
  name: "in_app",
  async deliver() {
    // The row is the inbox item; nothing to push.
  },
};

/**
 * The job an event belongs to (ADR-0187), resolved ONCE per publish and
 * persisted on the delivery row as `job_id` — the webhook channel's axis.
 * A `job` subject is its own ref; a `candidacy` resolves through its
 * requisition; a PERSON subject and a THREAD subject carry the job the fire
 * point handed over (`subject.jobId`) — the job-scoped person kinds' job,
 * and for a line of a chat the job the chat was on when the line was written
 * (`threadLinePeriod`), with none handed over for a period on agreed terms
 * or on no topic. No chat row is read here: a thread event that carries no
 * job belongs to no job, whatever the chat's topic is by now. Every other
 * subject (organization, endpoint, or one a module added) holds no job axis
 * and resolves to `null`. The webhook channel's `participates` calls this on
 * the event and `deliver` reads the persisted value; for a person or a
 * thread subject both are the event's own value, so the row and the
 * channel's verdict cannot name different jobs.
 */
export async function resolveNotificationJobId(
  db: AnyDb | Transaction,
  event: Pick<NotificationEvent, "organizationId" | "subject">,
): Promise<string | null> {
  switch (event.subject.kind) {
    case "job":
      return event.subject.ref;
    case "person":
    case "thread":
      return event.subject.jobId ?? null;
    case "candidacy": {
      const [row] = await db
        .select({ jobId: requisitions.jobId })
        .from(candidacies)
        .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
        .where(
          and(
            eq(candidacies.id, event.subject.ref),
            eq(candidacies.organizationId, event.organizationId),
          ),
        )
        .limit(1);
      return row?.jobId ?? null;
    }
    default:
      return null;
  }
}

function goesOutside({ name }: NotificationChannel): boolean {
  return (NOTIFICATION_EXTERNAL_CHANNELS as readonly string[]).includes(name);
}

/** Internal sentinel: rolls back the publish transaction on a lost dedupe race. */
class DeduplicatedError extends Error {
  constructor() {
    super("deduplicated (a concurrent publish with the same dedupeKey won)");
  }
}

/**
 * Publish a notification through the single choke point. In order:
 *
 * 1. Validates `event` with `notificationEventSchema` (invalid → throw,
 *    nothing written) and checks the subject kind against the kind's spec
 *    (a job-subject kind about a person is a bug).
 * 2. For a gated kind (person subjects), folds the subject's
 *    `consent_records` with `resolveConsentState` and asks `canDisclose`
 *    whether the recipient organization may see the person at the kind's
 *    `minimumLevel`. A deny writes NOTHING and returns `suppressed`.
 * 3. If `dedupeKey` is set, channels that already delivered for
 *    `(recipient, kind, channel, dedupeKey)` are skipped — the ledger's lock
 *    is service-global and does NOT take the delivery row's organization
 *    axis (ADR-0068). The dedupe
 *    scope is per channel; when EVERY requested channel already
 *    delivered, writes nothing and returns `deduplicated` (idempotent
 *    publish — safe for job retries). A kind a loaded module added is held
 *    to more: once any row of the key exists, email and push never join it,
 *    because its publishers repeat old events under the same key.
 * 4. In one transaction: one delivery row per requested channel. No
 *    disclosure receipt is written — the gate's consent read is the
 *    crossing's own record (ADR-0067 convention).
 * 5. AFTER commit, calls each channel's `deliver(delivery)`: a channel
 *    failure surfaces to the caller but never unwrites the row (row-first,
 *    at-least-once — the log is the fact of the send decision).
 *
 * Accepts any Drizzle node-postgres database so callers can pass `getDb()`,
 * a test database, or a `withTransaction` transaction. In the latter case, the
 * publish rides the caller's transaction as a savepoint.
 */
export async function publishNotification(
  db: AnyDb | Transaction,
  event: NotificationEvent,
  channels: readonly NotificationChannel[] = [inAppChannel],
): Promise<PublishNotificationResult> {
  const parsed = notificationEventSchema.parse(event);
  const kindSpec = notificationKindSpec(parsed.kind);
  const allowedSubjectKinds: readonly NotificationSubjectKind[] = [
    kindSpec.subjectKind,
    ...(kindSpec.additionalSubjectKinds ?? []),
  ];
  if (!allowedSubjectKinds.includes(parsed.subject.kind)) {
    throw new RangeError(
      `kind "${parsed.kind}" requires a ${kindSpec.subjectKind} subject, got ${parsed.subject.kind}`,
    );
  }
  if (channels.length === 0) {
    throw new RangeError("publishNotification requires at least one channel");
  }

  // The disclosure gate (person subjects only). Fail CLOSED if the owner
  // organization is ever missing on a gated kind — unreachable through the
  // schema refinement (`ownerOrganizationId` iff person) + the subject-kind
  // check above.
  let decision: DisclosureDecision | undefined;
  const ownerOrganizationId = parsed.subject.ownerOrganizationId;
  if (kindSpec.disclosure.gated) {
    if (ownerOrganizationId === undefined) {
      throw new RangeError(`gated kind "${parsed.kind}" requires subject.ownerOrganizationId`);
    }
    let state: ConsentState = new Map();
    if (ownerOrganizationId !== parsed.organizationId) {
      const rows = await db
        .select()
        .from(consentRecords)
        .where(eq(consentRecords.personToken, parsed.subject.ref));
      state = resolveConsentState(rows.map(toConsentEvent));
    }
    decision = canDisclose(
      {
        ownerOrganizationId,
        viewerOrganizationId: parsed.organizationId,
        level: kindSpec.disclosure.minimumLevel,
      },
      state,
    );
    if (!decision.allowed) {
      return { status: "suppressed" };
    }
  }

  // The event's job axis (ADR-0187), resolved once and persisted below.
  const jobId = await resolveNotificationJobId(db, parsed);
  const seat = parsed.subject.seat;

  // A channel may opt out per event before any row is written. The webhook
  // channel answers per job×kind endpoint match, so jobs without an
  // endpoint (and events belonging to no job) accrue no dead capture rows.
  // The caller's db handle is threaded through, so the check rides an open
  // transaction when the publish does.
  const participating: NotificationChannel[] = [];
  for (const channel of channels) {
    if (channel.participates === undefined || (await channel.participates(parsed, db))) {
      participating.push(channel);
    }
  }
  if (participating.length === 0) {
    // Every requested channel opted out: a legitimate no-op, not an error —
    // nothing was suppressed (the gate allowed) and nothing deduplicated.
    return { status: "published", deliveries: [] };
  }

  // Idempotent publish: the `notification_dedupe` ledger's composite PK —
  // channel-aware under ADR-0068 and moved off the delivery table when it
  // became a partitioned parent because a parent UNIQUE would weaken dedupe
  // to month scope — is the
  // lock; this check is the fast path (and the racing ledger insert below is
  // `onConflictDoNothing`). A channel already delivered for this key is
  // skipped; the publish proceeds for the remaining channels, so ONE
  // dedupe-keyed event fans out to in_app AND webhook without
  // double-delivering either.
  let publishChannels: readonly NotificationChannel[] = participating;
  const isAddedKind = addedNotificationKindSend(parsed.kind) !== undefined;
  // Channels whose row already exists for this dedupe key, paired with that
  // row: re-DISPATCHED below (never re-inserted). This is the at-least-once
  // recovery seam: on a pool-db publish the capture row commits
  // before `deliver` runs, so a crash in that window leaves a row without
  // its channel-side fan-out — the re-publish path must re-invoke `deliver`
  // (idempotent: in_app is a no-op; webhook's attempt-row anchor absorbs it)
  // or the event would be silently undeliverable forever.
  const redispatch: Array<{ channel: NotificationChannel; delivery: NotificationDelivery }> = [];
  if (parsed.dedupeKey !== undefined) {
    const existing = await db
      .select()
      .from(notificationDeliveries)
      .where(
        and(
          eq(notificationDeliveries.recipientToken, parsed.recipientToken),
          eq(notificationDeliveries.kind, parsed.kind),
          eq(notificationDeliveries.dedupeKey, parsed.dedupeKey),
        ),
      );
    const deliveredByChannel = new Map(existing.map((row) => [row.channel, row]));
    const isTooLate = (channel: NotificationChannel) =>
      isAddedKind && existing.length > 0 && goesOutside(channel);
    publishChannels = participating.filter(
      (channel) => !deliveredByChannel.has(channel.name) && !isTooLate(channel),
    );
    for (const channel of participating) {
      const delivery = deliveredByChannel.get(channel.name);
      if (delivery !== undefined) redispatch.push({ channel, delivery });
    }
    if (publishChannels.length === 0) {
      for (const entry of redispatch) {
        await entry.channel.deliver(entry.delivery, db);
      }
      return { status: "deduplicated" };
    }
  }

  let deliveries: NotificationDelivery[];
  try {
    deliveries = await db.transaction(async (tx) => {
      // Grab one `notification_dedupe` lock-ledger row
      // per channel in the SAME transaction as the delivery rows. The
      // ledger's composite PK is the global, time-independent unique the
      // partitioned delivery table can no longer carry; a channel whose
      // ledger insert conflicts lost a race to a concurrent publish and
      // writes no delivery row.
      let wonChannels = publishChannels;
      if (parsed.dedupeKey !== undefined) {
        const dedupeKey = parsed.dedupeKey;
        const lock = async (wanted: readonly NotificationChannel[]) =>
          wanted.length === 0
            ? []
            : await tx
                .insert(notificationDedupe)
                .values(
                  wanted.map((channel) => ({
                    recipientToken: parsed.recipientToken,
                    kind: parsed.kind,
                    channel: channel.name,
                    dedupeKey,
                  })),
                )
                .onConflictDoNothing()
                .returning();
        // The same rule against a concurrent publish: take the record's locks
        // first, and email's and push's only when none of those was lost.
        const first = isAddedKind
          ? publishChannels.filter((channel) => !goesOutside(channel))
          : publishChannels;
        const locks = await lock(first);
        if (first.length < publishChannels.length && locks.length === first.length) {
          locks.push(...(await lock(publishChannels.filter(goesOutside))));
        }
        const lockedChannels = new Set(locks.map(({ channel }) => channel));
        wonChannels = publishChannels.filter((channel) => lockedChannels.has(channel.name));
        if (wonChannels.length === 0) {
          // A concurrent publish with the same dedupeKey won the race. Throw
          // to ROLL BACK the whole transaction: "deduplicated" must write
          // nothing.
          throw new DeduplicatedError();
        }
      }
      // Poll waits only for writers in its own feed. Writers can still commit
      // in either order. Sample the record time AFTER taking these locks:
      // now() would put a late insert back at the start of its transaction.
      if (wonChannels.some(({ name }) => name === "in_app")) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock_shared(${publicationLock(parsed.organizationId)})`,
        );
        if (parsed.addressedTo === "candidate") {
          await tx.execute(
            sql`SELECT pg_advisory_xact_lock_shared(${publicationLock(parsed.recipientToken)})`,
          );
        }
      }
      // A plain insert on purpose: the only remaining constraint is the
      // composite PK (random uuid — a conflict is practically impossible),
      // and the dedupe race is already decided by the ledger above.
      return await tx
        .insert(notificationDeliveries)
        .values(
          wonChannels.map((channel) => ({
            provenance: "observed" as const,
            occurredAt: parsed.occurredAt,
            createdAt: sql`clock_timestamp()`,
            // The organization the notification belongs to — the same value
            // the disclosure gate above read as the viewer. Persisting it is
            // what lets the employer face narrow its read to its own rows.
            organizationId: parsed.organizationId,
            recipientToken: parsed.recipientToken,
            // The side as the publisher stated it — never worked out here.
            addressedTo: parsed.addressedTo,
            kind: parsed.kind,
            channel: channel.name,
            subjectKind: parsed.subject.kind,
            subjectRef: parsed.subject.ref,
            dedupeKey: parsed.dedupeKey ?? null,
            jobId,
            // The seat an organization-subject or endpoint-subject event
            // names — kept for the staff read of this log, never the
            // webhook's axis above.
            seatJobId: seat?.kind === "job" ? seat.ref : null,
            seatAgreementId: seat?.kind === "agreement" ? seat.ref : null,
          })),
        )
        .returning();
    });
  } catch (error) {
    if (error instanceof DeduplicatedError) {
      return { status: "deduplicated" };
    }
    throw error;
  }

  // Row-first, at-least-once: rows are committed; a channel failure surfaces
  // to the caller but never unwrites them. Only channels whose row was
  // INSERTED this call dispatch — a deduplicated channel delivered before.
  for (const channel of publishChannels) {
    const delivery = deliveries.find((row) => row.channel === channel.name);
    if (delivery !== undefined) {
      await channel.deliver(delivery, db);
    }
  }
  // Recovery re-dispatch for already-delivered channels (see above) —
  // idempotent by construction, so a healthy re-publish is a no-op.
  for (const entry of redispatch) {
    await entry.channel.deliver(entry.delivery, db);
  }
  return { status: "published", deliveries };
}

/** The staff member an employer-face delivery read answers; `null` is a caller bound to no person. */
export interface NotificationDeliveryReader {
  personId: string | null;
}

interface NotificationDeliveriesPageFilters {
  /** Page size, `1..100` — outside the range is a `RangeError`, never a silent clamp. */
  limit: number;
  /** Opaque continuation token from the previous page's `nextCursor`. */
  cursor?: string;
  kind?: NotificationKind;
  channel?: NotificationChannelName;
  /** Lower bound on `occurred_at` (inclusive). */
  since?: Date;
}

/**
 * The page's filters and its identity axes. The organization axis and the
 * reader come TOGETHER or not at all: an employer-face read names the staff
 * member it answers (ADR-0149), so a call that narrows by organization
 * without saying who reads does not compile.
 */
export type ListNotificationDeliveriesPageInput = NotificationDeliveriesPageFilters &
  (
    | {
        /**
         * Restrict to the rows belonging to one organization — the employer
         * face's narrowing. Omitted by the candidate face, whose rows span
         * every organization that ever notified that person.
         */
        organizationId: string;
        candidateRecipientToken?: never;
        recipientToken?: string;
        /** Who of that organization's staff reads — the rows are theirs to read or absent. */
        reader: NotificationDeliveryReader;
      }
    | {
        organizationId?: undefined;
        reader?: undefined;
        /** Raw recipient filter across roles, also used for staff deliveries. */
        recipientToken?: string;
        candidateRecipientToken?: never;
      }
    | {
        organizationId?: undefined;
        reader?: undefined;
        recipientToken?: never;
        /** Only rows explicitly addressed to this person as a candidate. */
        candidateRecipientToken: string;
      }
  );

/**
 * One page row with raw delivery columns only. It deliberately has NO
 * body (render-at-read, ADR-0068) and NO recipient token: the row names the
 * role of the recipient (`addressedTo`) and never who the recipient is.
 * Content is re-fetched through the authenticated read faces, so the
 * disclosure gate stays uncircumventable.
 */
export interface NotificationDeliveryPageEntry {
  id: string;
  kind: NotificationKind;
  channel: NotificationChannelName;
  /** The side the publisher stated; `null` on a row published before it was recorded. */
  addressedTo: NotificationAddressee | null;
  subjectKind: NotificationSubjectKind;
  subjectRef: string;
  dedupeKey: string | null;
  occurredAt: Date;
}

export interface NotificationDeliveriesPage {
  entries: NotificationDeliveryPageEntry[];
  /** Continuation token, or `null` on the final page. */
  nextCursor: string | null;
}

/**
 * Boundary row carried by a page cursor. `occurredAt` is the Postgres TEXT
 * form of `occurred_at` (µs precision) — NEVER a JS `Date`, whose ms
 * truncation would make the keyset comparison skip or repeat boundary rows.
 */
interface DeliveriesCursorPayload {
  occurredAt: string;
  id: string;
}

function encodeDeliveriesCursor(payload: DeliveriesCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode + validate a cursor token; any shape failure is the typed
 * {@link InvalidCursorError} (a raw SQL/JSON error must never escape). A
 * syntactically valid but stale/foreign token is NOT rejected here — it only
 * moves the keyset position inside the predicate set the caller's own filters
 * already select, so it reaches no row the same call without a cursor could
 * not. {@link listNotificationDeliveriesPage} applies the same visibility
 * rules on every page, including when the caller borrows a cursor.
 */
function decodeDeliveriesCursor(cursor: string): DeliveriesCursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
  const { occurredAt, id } = parsed as { occurredAt?: unknown; id?: unknown };
  const isMalformedCursor =
    typeof occurredAt !== "string" ||
    !PG_TIMESTAMPTZ_TEXT_PATTERN.test(occurredAt) ||
    typeof id !== "string" ||
    !UUID_PATTERN.test(id);
  if (isMalformedCursor) {
    throw new InvalidCursorError();
  }
  return { occurredAt, id };
}

/**
 * True ⇔ the `notification_deliveries` row in scope is one this staff reader
 * may be handed (ADR-0149): the record the row points at exists for them. A
 * delivery row carries no content, yet it says that something happened, when,
 * and to which record — on a job only its assignees see, that is the job's
 * existence. Four legs, each composed from the visibility seam and ANDed:
 *
 * - **the row's job** (`job_id`, resolved once at publish): the job is one
 *   the reader can see. A row whose job is gone is nobody's;
 * - **a chat** (`subject_kind = 'thread'`): the line the row is about is a
 *   line of the reader's own page of that chat, as the page stands at the
 *   read. The row's key names the line and the line is read on its own
 *   stamp, never on the instant the row carries: a message written in a
 *   period the reader reads (`messageNoticeOnPageSql`); an answer to agreed
 *   terms whose record and whose answer both fall in periods the reader
 *   reads (`agreementAnswerNoticeOnPageSql`); a request for another job that
 *   is a request line of that page (`proposalRequestNoticeOnPageSql`,
 *   ADR-0231). A row of those kinds that carries no key, or whose key names
 *   no line of the chat, is nobody's. A row about a chat of any other kind —
 *   one a module added — is read on its own instant
 *   (`threadInstantReadableSql`). A chat that is gone is nobody's;
 * - **a seat on agreed terms** (an `agreement` subject, or a `candidacy`
 *   whose row names no job): the seat exists for the reader
 *   (`agreementSeatVisibleSql`). A selection record that is gone is nobody's,
 *   on a job's seat as well.
 *
 * - **the seat an organization-subject or endpoint-subject row names**
 *   (`seat_job_id` or `seat_agreement_id`, handed over by the fire point): a
 *   job the reader can see, or agreed terms whose seat exists for them — the
 *   two answers above, asked of the seat. The row names the organization and
 *   no job, yet a proposal's row carries the proposed record's id in its key
 *   and both kinds carry the instant. A row of a kind that must name a seat
 *   (`seatScopedNotificationKinds`) and names none was written before the
 *   kinds carried one: nothing says what it is about, so it is nobody's.
 *   A row about an endpoint that names no seat is nobody's as well: it
 *   carries the endpoint's id and the instant it stopped, a job's endpoint
 *   is as visible as its job (ADR-0187), and a person's own endpoint — whose
 *   row names no seat by construction — is no staff member's to read.
 *
 * A row that points at none of these — an organization-subject kind that
 * names no seat, a person with no job handed over, a subject a module
 * added — rides through on the organization axis alone. `personId: null` is nobody: every leg
 * answers as it does for a caller no job was shared with. The legs are the
 * staff predicate and nothing wider: an evaluator invited onto a job they
 * cannot see holds no arm here: the log's one entrance refuses the evaluator
 * seat before it runs, and {@link notificationDeliveryServedToEveryJobReader}
 * asks only the organization's admins and members.
 */
function deliveryReadableSql(reader: NotificationDeliveryReader, organizationId: string): SQL {
  const row = notificationDeliveries;
  // Each cast sits behind its subject kind: a ref of another kind is never read as a uuid.
  const subjectId = sql`${row.subjectRef}::uuid`;
  const periods = staffThreadPeriodsSql(reader, organizationId, {
    threadIds: sql`SELECT ${subjectId}`,
  });
  const noticeKey = sql`${row.dedupeKey}`;
  return sql`(
    (
      ${row.jobId} IS NULL
      OR EXISTS (
        SELECT 1 FROM ${jobs}
        WHERE ${jobs.id} = ${row.jobId}
          AND ${jobs.organizationId} = ${organizationId}
          AND ${jobStaffVisibilitySql(reader)}
      )
    )
    AND CASE
      WHEN ${row.subjectKind} = 'thread'
        THEN EXISTS (
          SELECT 1 FROM ${threads}
          WHERE ${threads.id} = ${subjectId} AND ${threads.organizationId} = ${organizationId}
        )
        AND CASE ${row.kind}
          WHEN 'message_received'
            THEN ${messageNoticeOnPageSql({ organizationId, periods, threadId: subjectId, noticeKey })}
          WHEN 'agreement_answered'
            THEN ${agreementAnswerNoticeOnPageSql({
              organizationId,
              instantReadable: (at) => threadInstantReadableSql(periods, subjectId, at),
              threadId: subjectId,
              noticeKey,
            })}
          WHEN 'proposal_requested'
            THEN ${proposalRequestNoticeOnPageSql(reader, {
              organizationId,
              periods,
              threadId: subjectId,
              noticeKey,
            })}
          ELSE ${threadInstantReadableSql(periods, subjectId, sql`${row.occurredAt}`)}
        END
      WHEN ${row.subjectKind} = 'agreement'
        THEN ${agreementSeatVisibleSql(reader, organizationId, subjectId)}
      WHEN ${row.subjectKind} = 'candidacy'
        THEN EXISTS (
          SELECT 1
          FROM ${candidacies}
          JOIN ${requisitions} ON ${requisitions.id} = ${candidacies.requisitionId}
          WHERE ${candidacies.id} = ${subjectId}
            AND ${candidacies.organizationId} = ${organizationId}
            AND (
              ${row.jobId} IS NOT NULL
              OR ${agreementSeatVisibleSql(reader, organizationId, sql`${requisitions.agreementId}`)}
            )
        )
      ELSE TRUE
    END
    AND CASE
      WHEN ${row.seatJobId} IS NOT NULL
        THEN EXISTS (
          SELECT 1 FROM ${jobs}
          WHERE ${jobs.id} = ${row.seatJobId}
            AND ${jobs.organizationId} = ${organizationId}
            AND ${jobStaffVisibilitySql(reader)}
        )
      WHEN ${row.seatAgreementId} IS NOT NULL
        THEN ${agreementSeatVisibleSql(reader, organizationId, sql`${row.seatAgreementId}`)}
      ELSE ${notInArray(row.kind, [...seatScopedNotificationKinds()])}
        AND ${row.subjectKind} <> 'webhook_endpoint'
    END
  )`;
}

/** The row a job's endpoint would carry, and the job whose readers it would reach. */
export interface NotificationDeliveryJobReadersInput {
  organizationId: string;
  deliveryId: string;
  jobId: string;
}

/**
 * True ⇔ the organization's delivery log ({@link listNotificationDeliveriesPage})
 * serves this row to every reader of the job (ADR-0149): every `admin` or
 * `member` of the organization the job is visible to, and the reader bound to
 * no person when the job is not kept to its assignees. A job's endpoint is
 * read by everyone who reads the job, so a row one of them is not served on
 * their own page is not that endpoint's to carry. The answer is
 * {@link deliveryReadableSql} asked once per reader, never a restatement of
 * it. An evaluator seat is no reader: the log's one entrance refuses it.
 *
 * A row or a job that is not the organization's answers `false`, as does an
 * id that is no uuid. The reads run on `db` as handed over, so a channel's
 * `deliver` that passes its own handle reads the row its publish has not yet
 * committed. Nothing is kept: each call answers the job and the pages as
 * they stand.
 *
 * Cost: the statement grows by one predicate per `admin`/`member` and runs on
 * every endpoint delivery, so an organization with hundreds of staff sends a
 * large statement on the send path. Accepted before production; revisit with
 * a set-based form if delivery latency shows it.
 */
export async function notificationDeliveryServedToEveryJobReader(
  db: AnyDb | Transaction,
  { organizationId, deliveryId, jobId }: NotificationDeliveryJobReadersInput,
): Promise<boolean> {
  if (![organizationId, deliveryId, jobId].every((id) => UUID_PATTERN.test(id))) return false;
  const staff = await db
    .select({ personId: orgMemberships.personId })
    .from(orgMemberships)
    .where(
      and(
        eq(orgMemberships.organizationId, organizationId),
        inArray(orgMemberships.role, ["admin", "member"]),
      ),
    );
  const readers: NotificationDeliveryReader[] = [
    { personId: null },
    ...staff.map(({ personId }) => ({ personId })),
  ];
  const served = readers.map(
    (reader) => sql`(
      NOT EXISTS (
        SELECT 1 FROM ${jobs} WHERE ${jobs.id} = ${jobId} AND ${jobStaffVisibilitySql(reader)}
      )
      OR ${deliveryReadableSql(reader, organizationId)}
    )`,
  );
  const [row] = await db
    .select({ id: notificationDeliveries.id })
    .from(notificationDeliveries)
    .where(
      and(
        eq(notificationDeliveries.id, deliveryId),
        eq(notificationDeliveries.organizationId, organizationId),
        sql`EXISTS (
          SELECT 1 FROM ${jobs}
          WHERE ${jobs.id} = ${jobId} AND ${jobs.organizationId} = ${organizationId}
        )`,
        ...served,
      ),
    )
    .limit(1);
  return row !== undefined;
}

function deliveryConditions(input: ListNotificationDeliveriesPageInput): SQL[] {
  const conditions: SQL[] = [inArray(notificationDeliveries.kind, [...notificationKinds()])];
  if (input.organizationId !== undefined) {
    conditions.push(eq(notificationDeliveries.organizationId, input.organizationId));
    conditions.push(deliveryReadableSql(input.reader, input.organizationId));
  }
  if (input.kind !== undefined) conditions.push(eq(notificationDeliveries.kind, input.kind));
  if (input.channel !== undefined) {
    conditions.push(eq(notificationDeliveries.channel, input.channel));
  }
  if (input.candidateRecipientToken !== undefined) {
    conditions.push(
      eq(notificationDeliveries.recipientToken, input.candidateRecipientToken),
      eq(notificationDeliveries.addressedTo, "candidate"),
    );
  } else if (input.recipientToken !== undefined) {
    conditions.push(eq(notificationDeliveries.recipientToken, input.recipientToken));
  }
  return conditions;
}

function publicationLock(id: string) {
  return sql`hashtextextended('notification:' || ${id}::uuid::text, 42)`;
}

export interface NotificationPosition {
  createdAt: string;
  id: string;
}

/**
 * A poll starts at the DB clock, then walks [previous, now) in recording
 * order. The nil UUID sorts before every generated delivery ID. On a partial
 * page resume strictly after its last row instead. Release the writer fence
 * before the visibility query: later inserts stamp themselves outside this
 * interval and this statement gets a fresh snapshot of all earlier commits.
 */
export async function pollNotificationEvents(
  db: OuterDb,
  input: Extract<
    ListNotificationDeliveriesPageInput,
    { organizationId: string } | { candidateRecipientToken: string }
  > & {
    position?: NotificationPosition;
    maxAgeMs?: number;
  },
) {
  const { position, limit, maxAgeMs } = input;
  if (!Number.isInteger(limit) || limit < 1 || limit > NOTIFICATION_DELIVERIES_PAGE_MAX_LIMIT) {
    throw new RangeError("limit must be an integer in 1..100");
  }
  const now = await withTransaction(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(${publicationLock(input.organizationId ?? input.candidateRecipientToken)})`,
    );
    const result = await tx.execute<{ stamp: string }>(sql`SELECT ${writeTime} AS stamp`);
    const [clock] = result.rows;
    if (!clock) throw new Error("missing publication boundary");
    return clock.stamp;
  });
  const head = { createdAt: now, id: "00000000-0000-0000-0000-000000000000" };
  if (!position) return { entries: [], position: head, hasMore: false, truncated: false };
  const row = notificationDeliveries;
  const conditions = deliveryConditions({ ...input, channel: "in_app" });
  conditions.push(
    sql`(${row.createdAt}, ${row.id}) > (${position.createdAt}::timestamptz, ${position.id}::uuid)`,
    sql`${row.createdAt} < ${now}::timestamptz`,
  );
  let truncated = false;
  if (maxAgeMs !== undefined) {
    const floor = Date.parse(now) - maxAgeMs;
    if (floor > 0) {
      const cutoff = new Date(floor);
      truncated = Date.parse(position.createdAt) < floor;
      if (!truncated) {
        // An old occurrence can be recorded after the cursor.
        const skipped = await db
          .select({ id: row.id })
          .from(row)
          .where(and(...conditions, sql`${row.occurredAt} < ${cutoff.toISOString()}::timestamptz`))
          .limit(1);
        truncated = skipped.length > 0;
      }
      conditions.push(gte(row.occurredAt, cutoff));
    }
  }
  const rows = await db
    .select({
      id: row.id,
      kind: row.kind,
      subjectRef: row.subjectRef,
      occurredAt: row.occurredAt,
      createdAt: sql<string>`to_char(${row.createdAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
    })
    .from(row)
    .where(and(...conditions))
    .orderBy(row.createdAt, row.id)
    .limit(limit + 1);
  const entries = rows.slice(0, limit);
  const last = entries.at(-1);
  const hasMore = rows.length > limit;
  return {
    entries,
    hasMore,
    truncated,
    position: hasMore && last ? { createdAt: last.createdAt, id: last.id } : head,
  };
}

/**
 * The ADR-0100 paged deliveries read: keyset pagination over
 * `notification_deliveries` in the total order `(occurred_at DESC, id DESC)`
 * — the `listEmployerThreadsPage` shape verbatim. `LIMIT limit+1` detects the
 * next page; the cursor round-trips the boundary's `::text` form (µs
 * preserved) and decodes BEFORE `withTransaction`, so a refused token never
 * opens a transaction. All filters are SQL predicates — only fetched rows leave
 * the database. Rows carry the raw delivery columns only: no body exists to
 * leak (ADR-0068 render-at-read), and readers re-fetch subject detail through
 * the authenticated read faces. Backed by
 * `notification_deliveries_occurred_at_id_idx`, or by its
 * `organization_id`-leading twin when the organization predicate is set.
 *
 * The MCP handler chooses by realm. On the candidate side, the token
 * identifies the person but the same person can also receive staff notices.
 * Require a recorded candidate role before pagination. Raw reads can still
 * select one recipient across roles or omit the token to read all recipients.
 * On the employer side the organization always comes
 * with the staff reader, and {@link deliveryReadableSql} keeps only the rows
 * whose record exists for that reader — in the `WHERE`, ahead of the keyset
 * and the `LIMIT`, so a page fills with rows the reader may have, the cursor
 * walks the same total order, and a withheld row leaves no gap, count or mark.
 *
 * A row whose kind this process does not know is left out in the same way, on
 * every axis (ADR-0068): its kind left the vocabulary, or a module that is not
 * loaded added it, and the read's contract has no value for it.
 */
export async function listNotificationDeliveriesPage(
  db: AnyDb,
  input: ListNotificationDeliveriesPageInput,
): Promise<NotificationDeliveriesPage> {
  const { limit, cursor } = input;
  const isOutOfRangeLimit =
    !Number.isInteger(limit) || limit < 1 || limit > NOTIFICATION_DELIVERIES_PAGE_MAX_LIMIT;
  if (isOutOfRangeLimit) {
    throw new RangeError("limit must be an integer in 1..100");
  }
  // May throw InvalidCursorError — deliberately BEFORE withTransaction, so a
  // refused token never opens a transaction or touches the DB.
  const boundary = cursor === undefined ? null : decodeDeliveriesCursor(cursor);
  return await withTransaction(db, async (tx) => {
    const conditions = deliveryConditions(input);
    if (input.since !== undefined) {
      conditions.push(gte(notificationDeliveries.occurredAt, input.since));
    }
    if (boundary !== null) {
      // DESC/DESC row-value continuation: strictly after the boundary row.
      conditions.push(
        sql`(${notificationDeliveries.occurredAt}, ${notificationDeliveries.id}) < (${boundary.occurredAt}::timestamptz, ${boundary.id}::uuid)`,
      );
    }
    const rows = await tx
      .select({
        id: notificationDeliveries.id,
        kind: notificationDeliveries.kind,
        channel: notificationDeliveries.channel,
        addressedTo: notificationDeliveries.addressedTo,
        subjectKind: notificationDeliveries.subjectKind,
        subjectRef: notificationDeliveries.subjectRef,
        dedupeKey: notificationDeliveries.dedupeKey,
        occurredAt: notificationDeliveries.occurredAt,
        // The µs-precise cursor key — the column's ::text form, never a JS Date.
        occurredAtText: sql<string>`${notificationDeliveries.occurredAt}::text`,
      })
      .from(notificationDeliveries)
      .where(and(...conditions))
      .orderBy(desc(notificationDeliveries.occurredAt), desc(notificationDeliveries.id))
      .limit(limit + 1)
      .catch((error: unknown) => {
        throw boundary !== null ? translateCursorCast(error) : error;
      });
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      entries: pageRows.map(({ occurredAtText: _text, ...entry }) => entry),
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeDeliveriesCursor({ occurredAt: last.occurredAtText, id: last.id })
          : null,
    };
  });
}
