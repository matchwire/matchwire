import {
  type DisclosureContext,
  type EvaluationAspectAnswer,
  type EvaluationAspectAnswerInput,
  type EvaluationAspectStage,
  type EvaluationGrade,
  type EvaluationRequestItem,
  type EvaluationRequestItemEvaluation,
  type EvaluationRequestOrigin,
  type EvaluationRequestStatus,
  evaluationAspectAnswerSchema,
  evaluationGradeSchema,
  evaluationRequestItemEvaluationSchema,
  evaluationRequestSchema,
  type JobEvalAspect,
  NOTIFICATION_EVENT_VERSION,
  namedAspectAnswersSchema,
  type NotificationChannel,
  type RequestEvaluationInput,
  requestEvaluationInputSchema,
  resolveEvaluationRequestStatus,
} from "@matchwire/schema";
import { and, asc, desc, eq, inArray, isNotNull, isNull, type SQL, sql } from "drizzle-orm";
import type { z } from "zod";
import { aspectsForEvaluationRequest } from "./job-evaluation-forms";
import { jobStaffVisibilitySql, seatRecordVisibleSql } from "./job-visibility";
import {
  InvalidCursorError,
  PG_TIMESTAMPTZ_TEXT_PATTERN,
  translateCursorCast,
} from "./candidate-profile";
import { sameUuid, UUID_PATTERN } from "./ids";
import {
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import { getOrgMembership } from "./org";
import { findPerson, personIdsForTokens } from "./person-lookup";
import { surfacedPersonIdsToStaff } from "./surfaced-person";
import { type RequisitionSeat, seatColumns, seatNotificationSubject, seatOf } from "./seat";
import {
  type EvaluationRequestItemRow,
  type EvaluationRequestRow,
  evaluationRequestItems,
  evaluationRequests,
  jobs,
  orgMemberships,
  persons,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * These functions are the only writers of `evaluation_requests` and
 * `evaluation_request_items`, as registered by ADR-0101. A request is
 * requester → evaluator × candidate set × the request's seat (a job, or the
 * agreed terms): mutable, erasable working state with real person FKs, never
 * capture. The ITEM is the home of the evaluator's answer
 * (`saveEvaluationRequestItem`: overall grade; the seat's aspects as graded,
 * which are a job's form while the agreed terms declare none; the comment;
 * `evaluated_at`) — the organization-level
 * `candidate_evaluations` row is a separate quick grade this module never
 * writes or reads. Status is derived at read time
 * (`resolveEvaluationRequestStatus` over `canceled_at` + the items'
 * `evaluated_at`); the only other lifecycle write is the one-shot cancel
 * stamp. Every refusal is typed and writes NOTHING; nonexistent,
 * cross-organization, and garbage ids are ONE indistinguishable refusal (no
 * existence oracle).
 *
 * Whoever a read or a write here is run for must hold an `org_memberships`
 * row in the caller's organization, and each of them reads that row itself
 * (ADR-0185): the evaluation routes admit any staff session, so nothing in
 * front of this module judges membership. Without the row a named requester
 * or evaluator is answered as a stranger is — the request does not exist,
 * the lists are empty, a write refuses before it writes.
 */

/** Why an evaluation-request operation was refused. Refusals write NOTHING. */
export type EvaluationRequestRefusalReason =
  /** The job does not exist in the caller's organization (cross-organization is indistinguishable). */
  | "job_not_found"
  /** The evaluator is not an org member of the caller's organization (non-person and non-member are indistinguishable). */
  | "evaluator_not_member"
  /** A requested person (or the requester) does not resolve in the caller's organization, or a candidate never surfaced to it through a job the caller can see — ONE such candidate refuses the whole request. */
  | "person_not_found"
  /** The request does not exist in the caller's organization (cross-organization, erased, and garbage ids are indistinguishable) — or the actor is not one the request answers. */
  | "request_not_found"
  /** Cancel is the requester's (or an admin's) verb — the evaluator, who reads the request, is refused. */
  | "not_requester"
  /** The request was already canceled — cancel is one-shot; a canceled request takes no evaluation either. */
  | "already_canceled"
  /** Saving an evaluation is the evaluator's verb alone — the requester and admins read, never write. */
  | "not_evaluator"
  /** An answer's TYPE does not match the aspect it is indexed to (e.g. a text answer to a choice aspect). */
  | "aspect_type_mismatch"
  /** A choice/multi answer names an option the aspect's definition does not offer. */
  | "option_unknown"
  /** A `required` aspect is unanswered — `missingIndices` lists the positions left blank, as the sender ordered them. */
  | "required_unanswered"
  /** The form moved under a sender that named its aspects: an answered aspect is gone, or a required one it never read was added. */
  | "aspects_changed";

const REFUSAL_MESSAGES: Record<EvaluationRequestRefusalReason, string> = {
  job_not_found: "no such job in this organization",
  evaluator_not_member: "the evaluator is not a member of this organization",
  person_not_found: "no such person in this organization",
  request_not_found: "no such evaluation request in this organization",
  not_requester: "only the requester or an admin may cancel an evaluation request",
  already_canceled: "the evaluation request is already canceled",
  not_evaluator: "only the evaluator may save an evaluation on this request",
  aspect_type_mismatch: "an answer's type does not match the aspect it is indexed to",
  option_unknown: "an answer names an option the aspect does not offer",
  required_unanswered: "a required aspect is unanswered",
  aspects_changed: "the aspects changed after they were read — read the form again",
};

/** Stable, non-leaky refusal — safe to surface verbatim. */
export class EvaluationRequestRefusedError extends Error {
  override name = "EvaluationRequestRefusedError";
  /** For `required_unanswered`: the positions of the required aspects left blank — in the sender's named order, else the form's. */
  readonly missingIndices: readonly number[] | undefined;
  constructor(
    readonly reason: EvaluationRequestRefusalReason,
    detail?: { missingIndices?: readonly number[] },
  ) {
    super(REFUSAL_MESSAGES[reason]);
    this.missingIndices = detail?.missingIndices;
  }
}

function refuse(
  reason: EvaluationRequestRefusalReason,
  detail?: { missingIndices?: readonly number[] },
): never {
  throw new EvaluationRequestRefusedError(reason, detail);
}

function itemOf(row: EvaluationRequestItemRow): EvaluationRequestItem {
  return {
    personId: row.personId,
    evaluated: row.evaluatedAt !== null,
    evaluation:
      row.evaluatedAt === null
        ? null
        : evaluationRequestItemEvaluationSchema.parse({
            grade: row.grade,
            aspectAnswers: row.aspectAnswers,
            note: row.note,
            evaluatedAt: row.evaluatedAt.toISOString(),
          }),
  };
}

/**
 * THE request as the db readers surface it — the shared contract, which
 * carries the seat (ADR-0229): a request the completion scan filed about an
 * interview on the agreed terms names no job and carries the agreement
 * instead, exactly one of the two. The contract says the pair; this parse
 * holds the exactly-one, and the MCP tools hand the record through verbatim.
 */
const evaluationRequestRecordSchema = evaluationRequestSchema.refine(
  (row) => (row.jobId === null) !== (row.agreementId === null),
  { message: "exactly one of jobId / agreementId names the seat" },
);
/** One evaluation request as the db readers return it — see {@link evaluationRequestRecordSchema}. */
export type EvaluationRequestRecord = z.infer<typeof evaluationRequestRecordSchema>;

function requestOf(
  row: EvaluationRequestRow,
  items: EvaluationRequestItem[],
): EvaluationRequestRecord {
  return evaluationRequestRecordSchema.parse({
    id: row.id,
    jobId: row.jobId,
    agreementId: row.agreementId,
    requesterPersonId: row.requesterPersonId,
    evaluatorPersonId: row.evaluatorPersonId,
    origin: row.origin,
    interviewSlotId: row.interviewSlotId,
    status: resolveEvaluationRequestStatus({ canceledAt: row.canceledAt, items }),
    createdAt: row.createdAt.toISOString(),
    canceledAt: row.canceledAt?.toISOString() ?? null,
    items,
  });
}

/** The items of one request in insertion order, org-scoped. */
async function loadItems(
  tx: Transaction,
  context: DisclosureContext,
  requestId: string,
): Promise<EvaluationRequestItemRow[]> {
  return await tx
    .select()
    .from(evaluationRequestItems)
    .where(
      and(
        eq(evaluationRequestItems.requestId, requestId),
        eq(evaluationRequestItems.organizationId, context.organizationId),
      ),
    )
    .orderBy(asc(evaluationRequestItems.createdAt), asc(evaluationRequestItems.id));
}

export interface RequestEvaluationResult {
  request: EvaluationRequestRecord;
  /** The `evaluation_requested` publish result for the evaluator. */
  notifications: PublishNotificationResult[];
  /**
   * False when the post-commit publish failed: the request stands;
   * re-issue with {@link publishEvaluationRequestNotifications} — the dedupe
   * key (the request id) makes that idempotent.
   */
  notificationsPublished: boolean;
}

/**
 * File one evaluation request. One transaction inserts the
 * request row + its deduped items — a refusal (`job_not_found`,
 * `evaluator_not_member`, `person_not_found` — a requester who is no member
 * of the organization, or one candidate who is unknown or never surfaced to
 * the organization through a job the caller can see, refuses the whole set)
 * writes NOTHING. AFTER commit, publishes ONE
 * `evaluation_requested` notification to the evaluator's subject token
 * (subject = the job, `dedupeKey` = the request id) best-effort — row-first,
 * at-least-once: a publish failure never unwrites the
 * request and is flagged `notificationsPublished: false`. Returns the parsed
 * contract shape; every item starts unevaluated — the request owns its own
 * evaluation, so a quick grade the candidate already holds counts for nothing
 * here.
 */
export async function requestEvaluation(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  input: RequestEvaluationInput,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<RequestEvaluationResult> {
  return fileRequest(db, context, viewer, requestEvaluationInputSchema.parse(input), channels);
}

const tokenRequestSchema = requestEvaluationInputSchema
  .omit({ personIds: true })
  .extend({ personTokens: requestEvaluationInputSchema.shape.personIds });

export async function requestEvaluationByToken(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  input: z.input<typeof tokenRequestSchema>,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<RequestEvaluationResult> {
  return fileRequest(db, context, viewer, tokenRequestSchema.parse(input), channels);
}

async function fileRequest(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  parsed: RequestEvaluationInput | z.output<typeof tokenRequestSchema>,
  channels: readonly NotificationChannel[],
): Promise<RequestEvaluationResult> {
  const requestId = await withTransaction(db, async (tx) => {
    // The requester must be a member of this organization, judged before
    // the job is read: a person who is none learns nothing of a job here. One
    // who does not exist refuses the same way — typed, never a raw FK error.
    const requester = await getOrgMembership(tx, context, {
      personId: parsed.requesterPersonId,
    });
    if (requester === null) refuse("person_not_found");
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, parsed.jobId),
          eq(jobs.organizationId, context.organizationId),
          // ADR-0149: requesting an evaluation IS the disclosure act, so the
          // REQUESTER must be able to see the job — an invisible
          // assignee-only job refuses exactly like a missing one.
          jobStaffVisibilitySql(viewer),
        ),
      )
      .limit(1);
    if (job === undefined) refuse("job_not_found");
    // The evaluator must be an org MEMBER, not merely a person: a candidate
    // person id refuses the same way a nonexistent one does (no oracle).
    const evaluator = await findPerson(tx, parsed.evaluatorPersonId);
    if (evaluator === undefined) refuse("evaluator_not_member");
    const membership = await getOrgMembership(tx, context, { personId: evaluator.id });
    if (membership === null) refuse("evaluator_not_member");
    // One candidate named in two spellings is one item, as Postgres reads it.
    // Every candidate must have surfaced to the organization through a job
    // the caller can see (ADR-0067 rule 3, ADR-0149): one who never did — or
    // was met only on an assignee-only job the caller cannot see — refuses
    // the whole request exactly as an id that names no one does.
    const personIds =
      "personTokens" in parsed
        ? ((await personIdsForTokens(tx, parsed.personTokens)) ?? refuse("person_not_found"))
        : [...new Set(parsed.personIds.map((id) => id.toLowerCase()))];
    const surfaced = await surfacedPersonIdsToStaff(tx, context, viewer, personIds);
    if (surfaced.size !== personIds.length) refuse("person_not_found");
    const [request] = await tx
      .insert(evaluationRequests)
      .values({
        organizationId: context.organizationId,
        jobId: parsed.jobId,
        requesterPersonId: parsed.requesterPersonId,
        evaluatorPersonId: parsed.evaluatorPersonId,
      })
      .returning();
    if (request === undefined) {
      throw new Error("evaluation request insert returned no row");
    }
    await tx.insert(evaluationRequestItems).values(
      personIds.map((personId) => ({
        organizationId: context.organizationId,
        requestId: request.id,
        personId,
      })),
    );
    return request.id;
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "requestEvaluation",
    () => publishEvaluationRequestNotifications(db, context, requestId, channels),
  );
  const request = await getEvaluationRequest(db, context, {
    requestId,
    viewerPersonId: parsed.requesterPersonId,
  });
  if (request === undefined) {
    throw new Error("the freshly filed request is not readable by its requester");
  }
  return { request, notifications, notificationsPublished };
}

/**
 * The post-interview workflow's filing: ONE request per
 * (interview, interviewer), `origin = 'interview'`, no requester (nobody's
 * name is invented), items = [the interviewed candidate]. Idempotent on the
 * partial unique `(interview_slot_id, evaluator_person_id) WHERE origin =
 * 'interview'` — a rescan writes nothing and returns `filed: false`. Runs
 * inside the caller's transaction (the completion scan's) and publishes the
 * `evaluation_requested` delivery there too (dedupe = the request id). The
 * caller resolves the attendee set (`interviewEvaluationAddresseesByJob` —
 * owner∪interviewer deduped, the evaluator seat included — on a job seat;
 * the seat's interviewer set on the agreed terms, ADR-0229), so a seat with
 * no attendee files nothing. The row carries the seat's axis (`job_id` or
 * `agreement_id`, exactly one).
 */
export async function fileInterviewEvaluationRequest(
  tx: Transaction,
  context: DisclosureContext,
  input: {
    seat: RequisitionSeat;
    interviewSlotId: string;
    evaluatorPersonId: string;
    personId: string;
  },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<{ requestId: string; filed: boolean }> {
  const [existing] = await tx
    .select({ id: evaluationRequests.id })
    .from(evaluationRequests)
    .where(
      and(
        eq(evaluationRequests.organizationId, context.organizationId),
        eq(evaluationRequests.origin, "interview"),
        eq(evaluationRequests.interviewSlotId, input.interviewSlotId),
        eq(evaluationRequests.evaluatorPersonId, input.evaluatorPersonId),
      ),
    )
    .limit(1);
  if (existing !== undefined) return { requestId: existing.id, filed: false };
  const [request] = await tx
    .insert(evaluationRequests)
    .values({
      organizationId: context.organizationId,
      ...seatColumns(input.seat),
      requesterPersonId: null,
      evaluatorPersonId: input.evaluatorPersonId,
      origin: "interview",
      interviewSlotId: input.interviewSlotId,
    })
    // The partial unique decides a concurrent race; the loser reads the winner.
    .onConflictDoNothing()
    .returning({ id: evaluationRequests.id });
  if (request === undefined) {
    const [won] = await tx
      .select({ id: evaluationRequests.id })
      .from(evaluationRequests)
      .where(
        and(
          eq(evaluationRequests.organizationId, context.organizationId),
          eq(evaluationRequests.origin, "interview"),
          eq(evaluationRequests.interviewSlotId, input.interviewSlotId),
          eq(evaluationRequests.evaluatorPersonId, input.evaluatorPersonId),
        ),
      )
      .limit(1);
    if (won === undefined)
      throw new Error("interview evaluation request neither inserted nor found");
    return { requestId: won.id, filed: false };
  }
  await tx.insert(evaluationRequestItems).values({
    organizationId: context.organizationId,
    requestId: request.id,
    personId: input.personId,
  });
  await publishEvaluationRequestNotifications(tx, context, request.id, channels);
  return { requestId: request.id, filed: true };
}

/**
 * Publish (or re-publish) a request's `evaluation_requested` notification —
 * `requestEvaluation`'s notify step, exported as the retry path for a failed
 * dispatch. `dedupeKey` = the request id, so re-issue is
 * idempotent; a canceled request publishes nothing. Runs inside
 * `withTransaction` (the publish rides it as a savepoint).
 */
export async function publishEvaluationRequestNotifications(
  db: AnyDb,
  context: DisclosureContext,
  requestId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    const [request] = await tx
      .select({
        id: evaluationRequests.id,
        jobId: evaluationRequests.jobId,
        agreementId: evaluationRequests.agreementId,
        createdAt: evaluationRequests.createdAt,
        canceledAt: evaluationRequests.canceledAt,
        evaluatorToken: persons.subjectToken,
      })
      .from(evaluationRequests)
      .innerJoin(persons, eq(persons.id, evaluationRequests.evaluatorPersonId))
      .where(
        and(
          eq(evaluationRequests.id, requestId),
          eq(evaluationRequests.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (request === undefined) {
      throw new RangeError("no such evaluation request in this organization");
    }
    if (request.canceledAt !== null) {
      return [];
    }
    return [
      await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: "evaluation_requested",
          organizationId: context.organizationId,
          recipientToken: request.evaluatorToken,
          addressedTo: "staff",
          subject: seatNotificationSubject(seatOf(request)),
          dedupeKey: request.id,
          occurredAt: request.createdAt,
        },
        channels,
      ),
    ];
  });
}

export interface GetEvaluationRequestInput {
  requestId: string;
  /** The viewing staff member — visibility is requester / evaluator / admin ONLY, each a member of the organization. */
  viewerPersonId: string;
}

/**
 * One request with its items and their saved evaluations, or `undefined`.
 * Visibility: a member of the organization who is the requester, the
 * evaluator, or an admin — every other viewer (unrelated members, a
 * requester or evaluator who holds no membership row, cross-organization,
 * garbage ids) gets the SAME `undefined`, no existence oracle. The requester and admins read the
 * evaluator's answer here; only the evaluator writes it.
 */
export async function getEvaluationRequest(
  db: AnyDb,
  context: DisclosureContext,
  input: GetEvaluationRequestInput,
): Promise<EvaluationRequestRecord | undefined> {
  if (!UUID_PATTERN.test(input.requestId) || !UUID_PATTERN.test(input.viewerPersonId)) {
    return undefined;
  }
  const loaded = await withTransaction(db, async (tx) => {
    const [request] = await tx
      .select()
      .from(evaluationRequests)
      .where(
        and(
          eq(evaluationRequests.id, input.requestId),
          eq(evaluationRequests.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (request === undefined) return undefined;
    const membership = await getOrgMembership(tx, context, { personId: input.viewerPersonId });
    if (membership === null) return undefined;
    if (
      !sameUuid(request.requesterPersonId, input.viewerPersonId) &&
      !sameUuid(request.evaluatorPersonId, input.viewerPersonId) &&
      membership.role !== "admin"
    ) {
      return undefined;
    }
    return { request, items: await loadItems(tx, context, request.id) };
  });
  if (loaded === undefined) return undefined;
  return requestOf(loaded.request, loaded.items.map(itemOf));
}

export interface SaveEvaluationRequestItemInput {
  requestId: string;
  /** The candidate — must be one of the request's items. */
  personId: string;
  /** The acting staff member — must be the request's evaluator. */
  actorPersonId: string;
  grade: EvaluationGrade | null;
  /** The ANSWERED aspects as snapshots (label + type + answer); unanswered aspects carry no entry. */
  aspectAnswers: EvaluationAspectAnswer[];
  note: string;
}

/**
 * Save (or re-save) the evaluator's evaluation of ONE candidate on ONE
 * request — the request path's own evaluation home. Refusal order:
 * `request_not_found` (nonexistent, cross-organization, garbage, an actor
 * with no membership row — one answer), `not_evaluator` (the requester and admins read, never write — a
 * 400-class refusal, never a visibility oracle), `already_canceled`,
 * `person_not_found` (not one of the request's items). Every refusal writes
 * NOTHING. `evaluated_at` is stamped on the FIRST save and kept on re-saves. The organization-level
 * `candidate_evaluations` row is untouched. Returns the request as the
 * evaluator now sees it.
 */
export async function saveEvaluationRequestItem(
  db: AnyDb,
  context: DisclosureContext,
  input: SaveEvaluationRequestItemInput,
): Promise<EvaluationRequestRecord> {
  if (
    !UUID_PATTERN.test(input.requestId) ||
    !UUID_PATTERN.test(input.actorPersonId) ||
    !UUID_PATTERN.test(input.personId)
  ) {
    refuse("request_not_found");
  }
  // Contract first (ADR-0065): a malformed grade/aspect/note is a caller bug
  // and a ZodError, before any read.
  const grade = input.grade === null ? null : evaluationGradeSchema.parse(input.grade);
  const aspectAnswers = evaluationAspectAnswerSchema.array().parse(input.aspectAnswers);
  const note = evaluationRequestItemEvaluationSchema.shape.note.parse(input.note);
  await withTransaction(db, async (tx) => {
    const [request] = await tx
      .select({
        id: evaluationRequests.id,
        evaluatorPersonId: evaluationRequests.evaluatorPersonId,
        canceledAt: evaluationRequests.canceledAt,
      })
      .from(evaluationRequests)
      .where(
        and(
          eq(evaluationRequests.id, input.requestId),
          eq(evaluationRequests.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (request === undefined) refuse("request_not_found");
    // Before `not_evaluator`: that answer says the request exists.
    if ((await getOrgMembership(tx, context, { personId: input.actorPersonId })) === null) {
      refuse("request_not_found");
    }
    if (!sameUuid(request.evaluatorPersonId, input.actorPersonId)) refuse("not_evaluator");
    if (request.canceledAt !== null) refuse("already_canceled");
    const [item] = await tx
      .select()
      .from(evaluationRequestItems)
      .where(
        and(
          eq(evaluationRequestItems.requestId, request.id),
          eq(evaluationRequestItems.personId, input.personId),
          eq(evaluationRequestItems.organizationId, context.organizationId),
        ),
      )
      .limit(1)
      .for("update");
    if (item === undefined) refuse("person_not_found");
    const now = new Date();
    await tx
      .update(evaluationRequestItems)
      .set({
        grade,
        aspectAnswers,
        note,
        evaluatedAt: item.evaluatedAt ?? now,
      })
      .where(eq(evaluationRequestItems.id, item.id));
  });
  const saved = await getEvaluationRequest(db, context, {
    requestId: input.requestId,
    viewerPersonId: input.actorPersonId,
  });
  if (saved === undefined) {
    throw new Error("the freshly evaluated request is not readable by its evaluator");
  }
  return saved;
}

export interface SaveEvaluationRequestItemAnswersInput {
  requestId: string;
  /** The candidate — must be one of the request's items. */
  personId: string;
  /** The acting staff member — must be the request's evaluator. */
  actorPersonId: string;
  grade: EvaluationGrade | null;
  /** The answers (`{type, answer}` | null) in the order the sender read the request lane's aspects. */
  aspectAnswers: (EvaluationAspectAnswerInput | null)[];
  /** The names of those aspects, in the same order — each answer is held to the aspect of its name. Absent = held by index. */
  aspectLabels?: string[];
  note: string;
}

/**
 * The stage a request's evaluation form reads from — derived, never a
 * column: a manual request is for document screening, and a
 * workflow request is for an interview.
 */
export function evaluationStageForOrigin(origin: EvaluationRequestOrigin): EvaluationAspectStage {
  return origin === "interview" ? "interview" : "doc";
}

/**
 * Hold answer inputs to a lane's aspect definitions — the ONE home of the
 * recording refusals, shared verbatim by the evaluation save below and the
 * doc-decision choke in `transitionCandidacy`, so the two recording surfaces
 * can never drift.
 *
 * With `aspectLabels` (the names the sender answered, in the order of its
 * answers) the i-th answer is held to the aspect of the i-th name, wherever
 * that aspect now stands. A name the lane no longer has refuses
 * `aspects_changed` when its answer is not blank and is passed over when it
 * is; a `required` aspect the sender did not name refuses `aspects_changed`
 * too (it never read that question), and an optional one is unanswered.
 * Without `aspectLabels` the i-th answer is held to the i-th aspect and
 * entries past the definitions' length are dropped.
 *
 * Then, either way: a type tag that differs from the aspect's
 * (`aspect_type_mismatch`), a choice/multi value outside the definition's
 * options (`option_unknown`), and a `required` aspect left unanswered
 * (`required_unanswered`, `missingIndices` naming the blanks by the sender's
 * positions — {@link EvaluationRequestRefusedError}). What passes returns as
 * `{aspect, type, answer}` snapshots in the lane's own order, the aspect text
 * the lane's own — unanswered aspects return no entry.
 */
export function holdAnswersToAspects(
  aspects: readonly JobEvalAspect[],
  answers: readonly (EvaluationAspectAnswerInput | null)[],
  aspectLabels?: readonly string[],
): EvaluationAspectAnswer[] {
  // Contract first (ADR-0065): duplicate names, or an answer no name stands
  // for, are a caller bug and a ZodError.
  const { aspectAnswers: held, aspectLabels: named } = namedAspectAnswersSchema.parse({
    aspectAnswers: answers,
    ...(aspectLabels !== undefined && { aspectLabels }),
  });
  const answerAt = (index: number) => (index < 0 ? null : (held[index] ?? null));
  if (named !== undefined) {
    const known = new Set(aspects.map((aspect) => aspect.label));
    const answeredGone = named.some(
      (label, index) => !known.has(label) && answerAt(index) !== null,
    );
    const requiredUnread = aspects.some(
      (aspect) => aspect.required && !named.includes(aspect.label),
    );
    if (answeredGone || requiredUnread) refuse("aspects_changed");
  }
  const paired = aspects.map((aspect, at) => {
    const index = named === undefined ? at : named.indexOf(aspect.label);
    return { aspect, index, answer: answerAt(index) };
  });
  for (const { aspect, answer } of paired) {
    if (answer !== null && answer.type !== aspect.type) refuse("aspect_type_mismatch");
  }
  for (const { aspect, answer } of paired) {
    if (answer === null || answer.type === "text" || aspect.type === "text") continue;
    const chosen = answer.type === "choice" ? [answer.answer] : answer.answer;
    if (chosen.some((option) => !aspect.options.includes(option))) refuse("option_unknown");
  }
  const missingIndices = paired
    .filter(({ aspect, answer }) => aspect.required && answer === null)
    .map(({ index }) => index)
    .sort((a, b) => a - b);
  if (missingIndices.length > 0) refuse("required_unanswered", { missingIndices });
  return paired.flatMap(({ aspect, answer }) =>
    answer === null ? [] : [{ aspect: aspect.label, ...answer } as EvaluationAspectAnswer],
  );
}

/**
 * Save the evaluator's answers to ONE request item, holding them to the
 * request lane's CURRENT aspects here — the one home of the rule every
 * writer of the item (the evaluation page, MCP) shares. The saved aspect
 * texts are always this function's own reading of
 * `aspectsForEvaluationRequest` on the origin-derived lane (the request's own
 * disclosure, ADR-0149), so a forged or oversized aspect cannot reach the
 * row; the names a caller sends in `aspectLabels` only find each answer's
 * aspect, so a lane reordered between the caller's read and this save keeps
 * every answer under its own aspect. The pairing and its refusals — each
 * writing NOTHING — are {@link holdAnswersToAspects}'s. What passes saves as
 * `{aspect, type, answer}` snapshots — unanswered aspects save NO entry. The
 * write itself is the single writer {@link saveEvaluationRequestItem},
 * refusal order included — a request the actor cannot see refuses
 * `request_not_found` before the form is read.
 */
export async function saveEvaluationRequestItemAnswers(
  db: AnyDb,
  context: DisclosureContext,
  input: SaveEvaluationRequestItemAnswersInput,
): Promise<EvaluationRequestRecord> {
  // Contract first (ADR-0065): malformed wire entries are a caller bug and a
  // ZodError — an empty-string or empty-array "answer" never reaches the row.
  const { aspectAnswers: inputAnswers, aspectLabels } = namedAspectAnswersSchema.parse({
    aspectAnswers: input.aspectAnswers,
    ...(input.aspectLabels !== undefined && { aspectLabels: input.aspectLabels }),
  });
  const request = await getEvaluationRequest(db, context, {
    requestId: input.requestId,
    viewerPersonId: input.actorPersonId,
  });
  if (request === undefined) refuse("request_not_found");
  const stage = evaluationStageForOrigin(request.origin);
  // The agreed terms declare no aspects (the seat names no posting to read a
  // form from): the lane is empty and every supplied answer is dropped, the
  // way a posting without aspects drops them.
  const aspects =
    request.jobId === null
      ? []
      : await aspectsForEvaluationRequest(db, context, request.jobId, stage);
  const aspectAnswers = holdAnswersToAspects(aspects, inputAnswers, aspectLabels);
  return await saveEvaluationRequestItem(db, context, {
    requestId: input.requestId,
    personId: input.personId,
    actorPersonId: input.actorPersonId,
    grade: input.grade,
    aspectAnswers,
    note: input.note,
  });
}

/** One person's newest open request — {@link openEvaluationRequestsFor}. */
export interface OpenEvaluationRequestRef {
  requestId: string;
  evaluatorPersonId: string;
  createdAt: Date;
}

export interface OpenEvaluationRequestsForInput {
  /** The candidates asked about. */
  personIds: string[];
  /** The viewing FULL-staff member — their job visibility composes (ADR-0149). */
  viewerPersonId: string;
}

/**
 * Bulk "already asked?" lookup for the request origin surfaces:
 * per person, the newest (`created_at DESC, id DESC`) non-canceled request
 * that includes them as an item WHILE that item is unevaluated
 * (`evaluated_at IS NULL` — the SAME fact `evaluatedCount` and the queue's
 * evaluate arm read), never a second semantics. Open is per-PERSON: other
 * candidates of the same request keep their own state.
 *
 * This read sits OUTSIDE the module's `explicit_invitation` posture
 * (`job-staff-visibility-coverage.ts`), as `listItemEvaluationsForPerson`
 * does: it is keyed by the person, not the request, and its reader is the
 * candidate's page and the pool's staff. A request is returned to a viewer
 * its seat exists for (`seatRecordVisibleSql`, ADR-0149: a job they can see,
 * or a seat on the agreed terms that is theirs) and to an organization
 * admin — the request ledger's own read rule lets an admin read a request
 * an assignee filed, and that rule alone is carried here: the answer names
 * the request, its evaluator and its instant, never the seat. No arm serves
 * the requester or the evaluator as such; each reaches the request through
 * the ledger's list and their notification. The room gate is mirrored
 * choke-internally: a viewer who is not an active member of this
 * organization, or who holds the `evaluator` seat, reads an EMPTY map.
 *
 * The predicate sits in the read's `WHERE`, before `DISTINCT ON` chooses:
 * the answer is the newest request among those the viewer may be told of,
 * so a newer request on a seat that is not theirs never masks an older one
 * they can see.
 *
 * An absent id = no open request; unknown/garbage/cross-organization ids are
 * simply absent — no refusal, no existence oracle (the
 * `evaluationStatesFor` posture). One `DISTINCT ON` read over the keyed
 * `(organization_id, person_id)` items index (migration 0078, ADR-0100) —
 * bounded by the input set, never a organization scan. Read-only: records NO
 * impression (ADR-0072 unchanged — no new card exposure).
 */
export async function openEvaluationRequestsFor(
  db: AnyDb,
  context: DisclosureContext,
  input: OpenEvaluationRequestsForInput,
): Promise<Map<string, OpenEvaluationRequestRef>> {
  const ids = input.personIds.filter((id) => UUID_PATTERN.test(id));
  if (ids.length === 0 || !UUID_PATTERN.test(input.viewerPersonId)) return new Map();
  return await withTransaction(db, async (tx) => {
    const membership = await getOrgMembership(tx, context, { personId: input.viewerPersonId });
    if (membership === null || membership.role === "evaluator") return new Map();
    const rows = await tx
      .selectDistinctOn([evaluationRequestItems.personId], {
        personId: evaluationRequestItems.personId,
        requestId: evaluationRequests.id,
        evaluatorPersonId: evaluationRequests.evaluatorPersonId,
        createdAt: evaluationRequests.createdAt,
      })
      .from(evaluationRequestItems)
      .innerJoin(
        evaluationRequests,
        and(
          eq(evaluationRequests.id, evaluationRequestItems.requestId),
          eq(evaluationRequests.organizationId, evaluationRequestItems.organizationId),
        ),
      )
      .where(
        and(
          eq(evaluationRequestItems.organizationId, context.organizationId),
          inArray(evaluationRequestItems.personId, ids),
          isNull(evaluationRequests.canceledAt),
          // The item's own completion fact — the request path owns it.
          isNull(evaluationRequestItems.evaluatedAt),
          // ADR-0149: the request's seat has to exist for the VIEWER. An
          // admin reads every request of the organization on the ledger, so
          // the seat condition is not laid on an admin.
          membership.role === "admin"
            ? undefined
            : seatRecordVisibleSql({ personId: input.viewerPersonId }, context.organizationId, {
                jobId: sql`${evaluationRequests.jobId}`,
                agreementId: sql`${evaluationRequests.agreementId}`,
              }),
        ),
      )
      // DISTINCT ON keeps the FIRST row per person under this order — the
      // newest request wins.
      .orderBy(
        asc(evaluationRequestItems.personId),
        desc(evaluationRequests.createdAt),
        desc(evaluationRequests.id),
      );
    return new Map(
      rows.map((row) => [
        row.personId,
        {
          requestId: row.requestId,
          evaluatorPersonId: row.evaluatorPersonId,
          createdAt: row.createdAt,
        },
      ]),
    );
  });
}

/** {@link listItemEvaluationsForPerson} refuses a larger read — the room's rollup is bounded (ADR-0100). */
export const PERSON_ITEM_EVALUATIONS_MAX_LIMIT = 50;

export interface ListItemEvaluationsForPersonInput {
  /** The candidate whose saved evaluations are listed. */
  personId: string;
  /** The viewing FULL-staff member — their job visibility composes (ADR-0149). */
  viewerPersonId: string;
  /** Row cap, `1..50` (default 50) — outside the range is a `RangeError`, never a silent clamp. */
  limit?: number;
}

/**
 * One saved item evaluation of a person, with the request facts the room
 * names beside it. Exactly one of `jobId` / `agreementId` names the seat
 * the request was saved on — a job's, or the agreed terms (ADR-0229); the
 * table's `num_nonnulls = 1` check holds it.
 */
export interface PersonItemEvaluation {
  requestId: string;
  /** The job the request was against; null on the agreed terms. */
  jobId: string | null;
  /** The agreed terms the interview referred to; null on a job seat. */
  agreementId: string | null;
  evaluatorPersonId: string;
  origin: EvaluationRequestOrigin;
  interviewSlotId: string | null;
  /** The item's first-save instant — the sort key (newest first). */
  evaluatedAt: Date;
  evaluation: EvaluationRequestItemEvaluation;
}

function isOutOfRangeLimit(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > PERSON_ITEM_EVALUATIONS_MAX_LIMIT;
}

/**
 * The candidate room's rollup read: every SAVED item evaluation of
 * one person across the organization's live requests — the evaluator, the
 * seat (a job's, or the agreed terms), the origin, and the evaluation itself
 * (grade, the aspects as graded then, the comment, `evaluated_at`), newest
 * first. One query over the keyed `(organization_id, person_id)` items
 * index, joined to the request, bounded by `limit` (≤ 50, ADR-0100).
 *
 * This read sits OUTSIDE the module's `explicit_invitation` posture
 * (`job-staff-visibility-coverage.ts`): its reader is the room's full staff,
 * not a request's requester/evaluator/admin, so it composes the VIEWER's
 * `seatRecordVisibleSql` itself — an evaluation saved on a seat that does
 * not exist for the viewer is absent (no count, no row, no existence
 * oracle; ADR-0149 "vanishes as a set member"), whether the seat is an
 * `assignee_only` job's or one on the agreed terms. The room gate is
 * mirrored choke-internally
 * too: a viewer who is not an active member of this organization, or who
 * holds the `evaluator` seat (the blind face's resident), reads an
 * EMPTY list — so a later person-bound MCP caller cannot widen the audience
 * past what `requireFullStaff` admits. Only live (`canceled_at IS NULL`) and
 * evaluated (`evaluated_at IS NOT NULL` — the ONE completion fact) items
 * qualify. The organization-level `candidate_evaluations` quick grade is a
 * different fact, neither read nor merged here. Garbage, unknown, and
 * cross-organization ids answer `[]` (the `openEvaluationRequestsFor`
 * posture). Read-only: no impression, no disclosure event, no write.
 */
export async function listItemEvaluationsForPerson(
  db: AnyDb,
  context: DisclosureContext,
  input: ListItemEvaluationsForPersonInput,
): Promise<PersonItemEvaluation[]> {
  const limit = input.limit ?? PERSON_ITEM_EVALUATIONS_MAX_LIMIT;
  if (isOutOfRangeLimit(limit)) {
    throw new RangeError("limit must be an integer in 1..50");
  }
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(input.viewerPersonId)) {
    return [];
  }
  return await withTransaction(db, async (tx) => {
    const membership = await getOrgMembership(tx, context, { personId: input.viewerPersonId });
    if (membership === null || membership.role === "evaluator") return [];
    const rows = await tx
      .select({
        requestId: evaluationRequests.id,
        jobId: evaluationRequests.jobId,
        agreementId: evaluationRequests.agreementId,
        evaluatorPersonId: evaluationRequests.evaluatorPersonId,
        origin: evaluationRequests.origin,
        interviewSlotId: evaluationRequests.interviewSlotId,
        grade: evaluationRequestItems.grade,
        aspectAnswers: evaluationRequestItems.aspectAnswers,
        note: evaluationRequestItems.note,
        evaluatedAt: evaluationRequestItems.evaluatedAt,
      })
      .from(evaluationRequestItems)
      .innerJoin(
        evaluationRequests,
        and(
          eq(evaluationRequests.id, evaluationRequestItems.requestId),
          eq(evaluationRequests.organizationId, evaluationRequestItems.organizationId),
        ),
      )
      .where(
        and(
          eq(evaluationRequestItems.organizationId, context.organizationId),
          eq(evaluationRequestItems.personId, input.personId),
          // The item's own completion fact — the request path owns it.
          isNotNull(evaluationRequestItems.evaluatedAt),
          // The same "live request" set the queue's evaluate arm and
          // openEvaluationRequestsFor read — a canceled request's saved
          // answer stays on the request's own face only.
          isNull(evaluationRequests.canceledAt),
          // ADR-0149: the request's seat has to exist for the VIEWER,
          // composed here because the reader is the room's staff rather
          // than a request's invitee.
          seatRecordVisibleSql({ personId: input.viewerPersonId }, context.organizationId, {
            jobId: sql`${evaluationRequests.jobId}`,
            agreementId: sql`${evaluationRequests.agreementId}`,
          }),
        ),
      )
      .orderBy(desc(evaluationRequestItems.evaluatedAt), desc(evaluationRequests.id))
      .limit(limit);
    return rows.flatMap((row) => {
      // The NOT NULL predicate above makes this unreachable; the narrowing
      // is for the type, not a second filter.
      if (row.evaluatedAt === null) return [];
      return [
        {
          requestId: row.requestId,
          jobId: row.jobId,
          agreementId: row.agreementId,
          evaluatorPersonId: row.evaluatorPersonId,
          origin: row.origin,
          interviewSlotId: row.interviewSlotId,
          evaluatedAt: row.evaluatedAt,
          evaluation: evaluationRequestItemEvaluationSchema.parse({
            grade: row.grade,
            aspectAnswers: row.aspectAnswers,
            note: row.note,
            evaluatedAt: row.evaluatedAt.toISOString(),
          }),
        },
      ];
    });
  });
}

/** One attendee's request on a slot's evaluation board — submitted or not. */
export interface InterviewSlotEvaluationEntry {
  requestId: string;
  evaluatorPersonId: string;
  evaluatorName: string;
  /** When the request was filed. Pending rows count days from this point. */
  requestedAt: Date;
  /**
   * When the agent last reminded the evaluator. Pending rows
   * show this time, null until the first reminder. Not normalized
   * by submission state: it is a fact about the request, and only the
   * unsubmitted rendering reads it.
   */
  lastRemindedAt: Date | null;
  /** The saved overall grade; null while unsubmitted (or saved without a grade). */
  grade: EvaluationGrade | null;
  /** The aspects as answered (snapshot labels); `[]` while unsubmitted. */
  aspectAnswers: EvaluationAspectAnswer[];
  /** The evaluator's note; null while unsubmitted, "" when saved blank. */
  note: string | null;
  /** The submission fact — null means unsubmitted (the one completion fact). */
  evaluatedAt: Date | null;
}

/**
 * The decision surface's slot-axis evaluation board: EVERY
 * attendee's request on ONE completed interview — the non-canceled
 * interview-origin requests keyed to `slotId`, joined with their candidate
 * item, unsubmitted rows included (`evaluatedAt: null`), sorted by name ascending. The rail
 * reads by SLOT because the decision's population is "this completed
 * interview" (`advanceArmCore`) and the request's idempotence key is
 * (slot, evaluator) — a person-axis read would mix other interviews' answers
 * into this decision's material.
 *
 * Visibility is `listItemEvaluationsForPerson`'s posture: org boundary +
 * the VIEWER's `seatRecordVisibleSql` composed here, and an
 * `evaluator`-role (or non-member) viewer reads an EMPTY list — the
 * read-and-compare board is the deciding staff's material, never the
 * blind face's. Garbage,
 * unknown, and cross-organization ids answer `[]`. Read-only: no
 * impression, no disclosure event, no write.
 *
 * ONE row per attendee by construction: `fileInterviewEvaluationRequest`
 * writes exactly one item (the interviewed candidate) per interview-origin
 * request, so the items join fans out 1:1. A second item on such a request
 * would duplicate the evaluator here AND inflate the denominator below —
 * that 1:1 is the filing verb's invariant, not this read's.
 */
export async function interviewEvaluationsForSlot(
  db: AnyDb,
  context: DisclosureContext,
  input: { slotId: string; personId: string },
): Promise<InterviewSlotEvaluationEntry[]> {
  if (!UUID_PATTERN.test(input.slotId) || !UUID_PATTERN.test(input.personId)) {
    return [];
  }
  return await withTransaction(db, async (tx) => {
    const membership = await getOrgMembership(tx, context, { personId: input.personId });
    if (membership === null || membership.role === "evaluator") return [];
    const rows = await tx
      .select({
        requestId: evaluationRequests.id,
        evaluatorPersonId: evaluationRequests.evaluatorPersonId,
        evaluatorName: persons.name,
        requestedAt: evaluationRequests.createdAt,
        lastRemindedAt: evaluationRequests.lastRemindedAt,
        grade: evaluationRequestItems.grade,
        aspectAnswers: evaluationRequestItems.aspectAnswers,
        note: evaluationRequestItems.note,
        evaluatedAt: evaluationRequestItems.evaluatedAt,
      })
      .from(evaluationRequests)
      .innerJoin(
        evaluationRequestItems,
        and(
          eq(evaluationRequestItems.requestId, evaluationRequests.id),
          eq(evaluationRequestItems.organizationId, evaluationRequests.organizationId),
        ),
      )
      .innerJoin(persons, eq(persons.id, evaluationRequests.evaluatorPersonId))
      .where(
        and(
          eq(evaluationRequests.organizationId, context.organizationId),
          eq(evaluationRequests.origin, "interview"),
          eq(evaluationRequests.interviewSlotId, input.slotId),
          isNull(evaluationRequests.canceledAt),
          // ADR-0149: the request's seat has to exist for the VIEWER,
          // composed here because the reader is the deciding staff, not a
          // request's invitee.
          seatRecordVisibleSql({ personId: input.personId }, context.organizationId, {
            jobId: sql`${evaluationRequests.jobId}`,
            agreementId: sql`${evaluationRequests.agreementId}`,
          }),
        ),
      )
      .orderBy(asc(persons.name), asc(evaluationRequests.id));
    return rows.map((row) => ({
      requestId: row.requestId,
      evaluatorPersonId: row.evaluatorPersonId,
      evaluatorName: row.evaluatorName,
      requestedAt: row.requestedAt,
      lastRemindedAt: row.lastRemindedAt,
      // While unsubmitted, the item row's storage defaults (grade NULL,
      // answers [], note "") are NOT saved facts — normalize to the honest
      // "nothing yet" shape so no consumer mistakes a default for an answer.
      grade: row.evaluatedAt === null ? null : row.grade,
      aspectAnswers:
        row.evaluatedAt === null
          ? []
          : row.aspectAnswers.map((a) => evaluationAspectAnswerSchema.parse(a)),
      note: row.evaluatedAt === null ? null : row.note,
      evaluatedAt: row.evaluatedAt,
    }));
  });
}

/**
 * Batch: each slot's evaluation-collection progress —
 * `total` = how many requests were filed for the slot (the only denominator that
 * stays true when assignments change later). What the SQL counts is the
 * request×item pairs left by the items INNER JOIN; that figure equals the
 * FILED request-row count because `fileInterviewEvaluationRequest` writes
 * exactly one item per interview-origin request — the 1:1 invariant
 * documented on `interviewEvaluationsForSlot` (the filing verb's, not this
 * read's).
 * `evaluated` = how many of them are submitted (`evaluated_at` non-null,
 * the one completion fact). Non-canceled interview-origin requests only.
 * A slot with no filed request (no assignments at completion time) has NO entry —
 * the card shows no summary line, never "0/0" (the INNER JOIN over items
 * makes `total >= 1` structural, which is what lets the wire contract type
 * it as positive). Org-scoped and package-private: it carries no viewer
 * gate, so it stays off `index.ts` — its one consumer is the decision
 * queue's post-interview advance leg, whose rows are already addressee-scoped.
 * Unknown/garbage ids are simply absent.
 */
export async function interviewEvaluationProgressBySlot(
  db: AnyDb,
  context: DisclosureContext,
  slotIds: string[],
): Promise<Map<string, { evaluated: number; total: number }>> {
  const ids = [...new Set(slotIds.filter((id) => UUID_PATTERN.test(id)))];
  if (ids.length === 0) return new Map();
  const rows = await db
    .select({
      slotId: sql<string>`${evaluationRequests.interviewSlotId}`,
      total: sql<number>`count(*)::int`,
      evaluated: sql<number>`count(${evaluationRequestItems.evaluatedAt})::int`,
    })
    .from(evaluationRequests)
    .innerJoin(
      evaluationRequestItems,
      and(
        eq(evaluationRequestItems.requestId, evaluationRequests.id),
        eq(evaluationRequestItems.organizationId, evaluationRequests.organizationId),
      ),
    )
    .where(
      and(
        eq(evaluationRequests.organizationId, context.organizationId),
        eq(evaluationRequests.origin, "interview"),
        inArray(evaluationRequests.interviewSlotId, ids),
        isNull(evaluationRequests.canceledAt),
      ),
    )
    .groupBy(evaluationRequests.interviewSlotId);
  return new Map(rows.map((row) => [row.slotId, { evaluated: row.evaluated, total: row.total }]));
}

/** {@link listEvaluationRequestsPage} refuses a larger page — ADR-0100 keyset lists are bounded. */
export const EVALUATION_REQUESTS_PAGE_MAX_LIMIT = 50;

export interface ListEvaluationRequestsPageInput {
  /** `received` = requests addressed to `personId`; `sent` = filed by them. */
  direction: "received" | "sent";
  personId: string;
  /** Page size, `1..50` — outside the range is a `RangeError`, never a silent clamp. */
  limit: number;
  /** Opaque continuation token from the previous page's `nextCursor`. */
  cursor?: string;
  /**
   * Rows to skip in the same order under the same predicates — the numbered
   * pager of the staff face. A non-negative integer; given together with
   * `cursor` it is a `RangeError` (one walk per call).
   */
  offset?: number;
}

/** One page row: the request columns + derived status and progress counts. */
export interface EvaluationRequestPageEntry {
  id: string;
  /** The seat's job; null when the request is about an interview on the agreed terms (ADR-0229). */
  jobId: string | null;
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
  /** Null for a workflow-filed request (nobody's name is invented). */
  requesterPersonId: string | null;
  evaluatorPersonId: string;
  origin: EvaluationRequestOrigin;
  interviewSlotId: string | null;
  status: EvaluationRequestStatus;
  createdAt: Date;
  canceledAt: Date | null;
  /** Requested candidates. */
  itemCount: number;
  /** Of those, how many carry a saved evaluation (`evaluated_at` non-null). */
  evaluatedCount: number;
}

export interface EvaluationRequestsPage {
  entries: EvaluationRequestPageEntry[];
  /** Continuation token, or `null` on the final page. */
  nextCursor: string | null;
}

/**
 * Boundary row carried by a page cursor. `createdAt` is the Postgres TEXT
 * form of `created_at` (µs precision) — NEVER a JS `Date`, whose ms
 * truncation would make the keyset comparison skip or repeat boundary rows.
 */
interface RequestsCursorPayload {
  createdAt: string;
  id: string;
}

function encodeRequestsCursor(payload: RequestsCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode + validate a cursor token; any shape failure is the typed
 * {@link InvalidCursorError}. A syntactically valid but stale/foreign token
 * simply selects from that keyset position within the context's organization.
 */
function decodeRequestsCursor(cursor: string): RequestsCursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
  const { createdAt, id } = parsed as { createdAt?: unknown; id?: unknown };
  const hasCursorShapeFailure =
    typeof createdAt !== "string" ||
    !PG_TIMESTAMPTZ_TEXT_PATTERN.test(createdAt) ||
    typeof id !== "string" ||
    !UUID_PATTERN.test(id);
  if (hasCursorShapeFailure) {
    throw new InvalidCursorError();
  }
  return { createdAt, id };
}

/**
 * The set one person's request list is: the organization's requests
 * addressed to them (`received`) or filed by them (`sent`), canceled ones
 * included — and empty for a person who holds no membership row in the
 * organization. {@link listEvaluationRequestsPage} and
 * {@link countEvaluationRequests} both read it, so the page and the total
 * are structurally unable to disagree.
 */
function requestListScope(
  context: DisclosureContext,
  input: Pick<ListEvaluationRequestsPageInput, "direction" | "personId">,
): SQL[] {
  if (!UUID_PATTERN.test(input.personId)) {
    throw new RangeError("personId must be a uuid");
  }
  return [
    eq(evaluationRequests.organizationId, context.organizationId),
    input.direction === "received"
      ? eq(evaluationRequests.evaluatorPersonId, input.personId)
      : eq(evaluationRequests.requesterPersonId, input.personId),
    sql`EXISTS (
      SELECT 1 FROM ${orgMemberships}
      WHERE ${orgMemberships.organizationId} = ${context.organizationId}
        AND ${orgMemberships.personId} = ${input.personId}
    )`,
  ];
}

/**
 * The ADR-0100 bounded aggregate beside the paged request list: how many
 * requests one person's `received` or `sent` list holds — the page read's
 * predicate minus the keyset boundary and the `LIMIT`, one `count(*)`.
 * An unknown person, another organization's, and one with no membership
 * row here are 0.
 */
export async function countEvaluationRequests(
  db: AnyDb,
  context: DisclosureContext,
  input: Pick<ListEvaluationRequestsPageInput, "direction" | "personId">,
): Promise<number> {
  const scope = requestListScope(context, input);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(evaluationRequests)
      .where(and(...scope));
    return row?.total ?? 0;
  });
}

function isOutsidePageSizeRange(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > EVALUATION_REQUESTS_PAGE_MAX_LIMIT;
}

/**
 * The ADR-0100 paged request list: keyset pagination (the agent's walk) or
 * an offset (the staff face's numbered pager) over one
 * person's received or sent requests in the total order
 * `(created_at DESC, id DESC)` — the `listNotificationDeliveriesPage` shape
 * verbatim, backed by the two direction indexes (migration 0040). `LIMIT
 * limit+1` detects the next page; the cursor round-trips the boundary's
 * `::text` form (µs preserved) and decodes BEFORE `withTransaction`. Each row
 * carries its derived status + progress counts via correlated subqueries —
 * only fetched rows are counted, never a full-organization scan.
 */
export async function listEvaluationRequestsPage(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEvaluationRequestsPageInput,
): Promise<EvaluationRequestsPage> {
  const { limit, cursor, offset } = input;
  if (isOutsidePageSizeRange(limit)) {
    throw new RangeError("limit must be an integer in 1..50");
  }
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0)) {
    throw new RangeError("offset must be a non-negative integer");
  }
  // Refused before the cursor is decoded: two walks in one call is the
  // caller's mistake whatever the token holds.
  if (offset !== undefined && cursor !== undefined) {
    throw new RangeError("cursor and offset cannot be given together");
  }
  const scope = requestListScope(context, input);
  // May throw InvalidCursorError — deliberately BEFORE withTransaction, so a
  // refused token never opens a transaction or touches the DB.
  const boundary = cursor === undefined ? null : decodeRequestsCursor(cursor);
  return await withTransaction(db, async (tx) => {
    const conditions: SQL[] = [...scope];
    if (boundary !== null) {
      // DESC/DESC row-value continuation: strictly after the boundary row.
      conditions.push(
        sql`(${evaluationRequests.createdAt}, ${evaluationRequests.id}) < (${boundary.createdAt}::timestamptz, ${boundary.id}::uuid)`,
      );
    }
    const selection = tx
      .select({
        id: evaluationRequests.id,
        jobId: evaluationRequests.jobId,
        agreementId: evaluationRequests.agreementId,
        requesterPersonId: evaluationRequests.requesterPersonId,
        evaluatorPersonId: evaluationRequests.evaluatorPersonId,
        origin: evaluationRequests.origin,
        interviewSlotId: evaluationRequests.interviewSlotId,
        createdAt: evaluationRequests.createdAt,
        canceledAt: evaluationRequests.canceledAt,
        // The µs-precise cursor key — the column's ::text form, never a JS Date.
        createdAtText: sql<string>`${evaluationRequests.createdAt}::text`,
        // Hand-written correlated subqueries: drizzle renders interpolated
        // columns UNQUALIFIED inside sql`` select fields, which the inner
        // FROM would capture — so every reference is qualified by hand.
        itemCount: sql<number>`(
          select count(*)::int from evaluation_request_items as eri
          where eri.request_id = "evaluation_requests"."id"
            and eri.organization_id = "evaluation_requests"."organization_id"
        )`,
        evaluatedCount: sql<number>`(
          select count(*)::int from evaluation_request_items as eri
          where eri.request_id = "evaluation_requests"."id"
            and eri.organization_id = "evaluation_requests"."organization_id"
            and eri.evaluated_at is not null
        )`,
      })
      .from(evaluationRequests)
      .where(and(...conditions))
      .orderBy(desc(evaluationRequests.createdAt), desc(evaluationRequests.id))
      .limit(limit + 1);
    // No OFFSET for the keyset walk, so that call's statement is unchanged.
    const rows = await (offset === undefined ? selection : selection.offset(offset)).catch(
      (error: unknown) => {
        throw boundary !== null ? translateCursorCast(error) : error;
      },
    );
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      entries: pageRows.map(({ createdAtText: _text, itemCount, evaluatedCount, ...entry }) => ({
        ...entry,
        itemCount,
        evaluatedCount,
        // The SAME pure fold the detail read uses — counts reconstruct the
        // item flags, so list and detail can never derive different statuses.
        status: resolveEvaluationRequestStatus({
          canceledAt: entry.canceledAt,
          items: Array.from({ length: itemCount }, (_item, index) => ({
            evaluated: index < evaluatedCount,
          })),
        }),
      })),
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeRequestsCursor({ createdAt: last.createdAtText, id: last.id })
          : null,
    };
  });
}

export interface CancelEvaluationRequestInput {
  requestId: string;
  /** The acting staff member — must be the requester or an admin. */
  actorPersonId: string;
}

/**
 * Cancel one open request with the requester's or an admin's
 * one-shot verb: stamps `canceled_at` exactly once (a concurrent double
 * cancel loses to `already_canceled`). Refusal order: `request_not_found`
 * (nonexistent, cross-organization, and garbage ids, and an actor
 * {@link getEvaluationRequest} would not answer, are ONE indistinguishable
 * refusal), `not_requester` (the evaluator, who reads the request and holds
 * no cancel right), `already_canceled` — every refusal writes NOTHING.
 * Returns the request in its canceled shape.
 */
export async function cancelEvaluationRequest(
  db: AnyDb,
  context: DisclosureContext,
  input: CancelEvaluationRequestInput,
): Promise<EvaluationRequestRecord> {
  if (!UUID_PATTERN.test(input.requestId) || !UUID_PATTERN.test(input.actorPersonId)) {
    refuse("request_not_found");
  }
  await withTransaction(db, async (tx) => {
    const [request] = await tx
      .select({
        id: evaluationRequests.id,
        requesterPersonId: evaluationRequests.requesterPersonId,
        evaluatorPersonId: evaluationRequests.evaluatorPersonId,
        canceledAt: evaluationRequests.canceledAt,
      })
      .from(evaluationRequests)
      .where(
        and(
          eq(evaluationRequests.id, input.requestId),
          eq(evaluationRequests.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (request === undefined) refuse("request_not_found");
    const membership = await getOrgMembership(tx, context, { personId: input.actorPersonId });
    // Whoever cannot read the request learns nothing of it here either.
    if (membership === null) refuse("request_not_found");
    if (!sameUuid(request.requesterPersonId, input.actorPersonId) && membership.role !== "admin") {
      refuse(
        sameUuid(request.evaluatorPersonId, input.actorPersonId)
          ? "not_requester"
          : "request_not_found",
      );
    }
    if (request.canceledAt !== null) refuse("already_canceled");
    const [updated] = await tx
      .update(evaluationRequests)
      .set({ canceledAt: new Date(), updatedAt: new Date() })
      .where(
        and(
          eq(evaluationRequests.id, request.id),
          eq(evaluationRequests.organizationId, context.organizationId),
          isNull(evaluationRequests.canceledAt),
        ),
      )
      .returning({ id: evaluationRequests.id });
    // Race-safe one-shot: a concurrent cancel that won between the read and
    // the guarded update surfaces as the SAME typed refusal.
    if (updated === undefined) refuse("already_canceled");
  });
  const canceled = await getEvaluationRequest(db, context, {
    requestId: input.requestId,
    viewerPersonId: input.actorPersonId,
  });
  if (canceled === undefined) {
    throw new Error("the freshly canceled request is not readable by its canceler");
  }
  return canceled;
}

/**
 * Remind evaluators one day after filing, then twice more at two-day intervals. After that,
 * the board still shows how long the request has
 * been open. The retry limit lets the scan omit a lookback window.
 */
export const EVALUATION_REMINDER_INITIAL_DAYS = 1;
/** Days between reminders after the first — see {@link EVALUATION_REMINDER_INITIAL_DAYS}. */
export const EVALUATION_REMINDER_REPEAT_DAYS = 2;
/** Upper bound on reminders per request — see {@link EVALUATION_REMINDER_INITIAL_DAYS}. */
export const EVALUATION_REMINDER_MAX_COUNT = 3;

/** Injectable seams (defaults are the real ones). */
export interface EvaluationReminderScanDeps {
  /** The scan's "now" — injectable so tests can pin the cadence. */
  now?: () => Date;
}

/** One scan's observable outcome — the caller's log line reads it. */
export interface EvaluationReminderScanResult {
  /** Requests due a reminder at scan time. */
  scanned: number;
  /** Deliveries newly written by this run (dedupe-suppressed replays excluded). */
  published: number;
}

/**
 * The reminder-due predicate, shared verbatim between the scan and the
 * in-transaction re-check: standing (non-canceled) request, at least one
 * unsubmitted item (`evaluated_at IS NULL` — the one completion fact),
 * under the retry bound, and past its next-reminder instant. Origin is
 * deliberately NOT consulted: manual and workflow requests are the same
 * unsubmitted collection (OQ4), and a decision on the slot does not stop reminders —
 * a late evaluation is still ledger material (OQ3).
 */
function evaluationReminderDueSql(now: Date): SQL {
  return sql`${evaluationRequests.canceledAt} IS NULL
    AND ${evaluationRequests.reminderCount} < ${EVALUATION_REMINDER_MAX_COUNT}
    AND EXISTS (
      SELECT 1
      FROM ${evaluationRequestItems}
      WHERE ${evaluationRequestItems.requestId} = ${evaluationRequests.id}
        AND ${evaluationRequestItems.organizationId} = ${evaluationRequests.organizationId}
        AND ${evaluationRequestItems.evaluatedAt} IS NULL
    )
    AND CASE
      WHEN ${evaluationRequests.reminderCount} = 0
        THEN ${evaluationRequests.createdAt} <= ${now.toISOString()}::timestamptz - make_interval(days => ${EVALUATION_REMINDER_INITIAL_DAYS})
      ELSE ${evaluationRequests.lastRemindedAt} <= ${now.toISOString()}::timestamptz - make_interval(days => ${EVALUATION_REMINDER_REPEAT_DAYS})
    END`;
}

/**
 * The periodic fire point: collection is the AGENT's job — no human
 * nudge button exists anywhere — so this stateless scan — built to be
 * fired periodically, and safe under overlapping fires — re-pins, per
 * still-open evaluation request past its cadence instant, the evaluator
 * with an `evaluation_reminder`. Cross-organization by design (a scan
 * connection, not a viewer's); it lives in THIS module because the stamp writes
 * `evaluation_requests` and ADR-0101 admits no other writer.
 *
 * Per due request, one `withTransaction`: re-assert the due predicate under
 * `FOR UPDATE` (a submission, cancel, or concurrent stamp between scan and
 * publish makes the row silently drop out), publish with dedupe key
 * `evaluation_reminder:<requestId>:<ordinal>` (ordinal = reminder_count + 1
 * — the request-relative cadence makes a WINDOW label meaningless, while
 * the ordinal folds a rescan and a concurrent worker onto the same key),
 * then stamp `last_reminded_at`/`reminder_count` in the SAME transaction —
 * the permanent ledger is `notification_deliveries` (one capture row per
 * send, ADR-0068) and the two columns are its read-side fold, so they never
 * disagree. A `deduplicated` answer is a concurrent worker's earlier send:
 * skip WITHOUT stamping (their transaction stamps).
 */
export async function remindOpenEvaluationRequests(
  db: AnyDb,
  deps: EvaluationReminderScanDeps = {},
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<EvaluationReminderScanResult> {
  const now = deps.now?.() ?? new Date();

  const rows = await db
    .select({
      requestId: evaluationRequests.id,
      organizationId: evaluationRequests.organizationId,
      jobId: evaluationRequests.jobId,
      agreementId: evaluationRequests.agreementId,
      evaluatorToken: persons.subjectToken,
    })
    .from(evaluationRequests)
    .innerJoin(persons, eq(persons.id, evaluationRequests.evaluatorPersonId))
    .where(evaluationReminderDueSql(now));

  let published = 0;
  for (const row of rows) {
    published += await withTransaction(db, async (tx) => {
      const [live] = await tx
        .select({ reminderCount: evaluationRequests.reminderCount })
        .from(evaluationRequests)
        .where(
          and(
            eq(evaluationRequests.id, row.requestId),
            eq(evaluationRequests.organizationId, row.organizationId),
            evaluationReminderDueSql(now),
          ),
        )
        .limit(1)
        .for("update");
      if (live === undefined) return 0;
      const ordinal = live.reminderCount + 1;
      const result = await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: "evaluation_reminder",
          organizationId: row.organizationId,
          recipientToken: row.evaluatorToken,
          addressedTo: "staff",
          subject: seatNotificationSubject(seatOf(row)),
          dedupeKey: `evaluation_reminder:${row.requestId}:${ordinal}`,
          occurredAt: now,
        },
        channels,
      );
      if (result.status !== "published") return 0;
      await tx
        .update(evaluationRequests)
        .set({ lastRemindedAt: now, reminderCount: ordinal, updatedAt: now })
        .where(
          and(
            eq(evaluationRequests.id, row.requestId),
            eq(evaluationRequests.organizationId, row.organizationId),
          ),
        );
      return 1;
    });
  }
  return { scanned: rows.length, published };
}

// ---------------------------------------------------------------------------
// The interview-lane choice-answer read + the Consensus answers fold
// ---------------------------------------------------------------------------

/**
 * One submitted interview-lane evaluation item, reduced to its choice-typed
 * answers — the unit the {@link foldAgreedChoiceAnswers} fold consumes. An
 * item that answered no choice aspect still appears (empty `choiceAnswers`):
 * its evaluator SUBMITTED, so it must count against every aspect's
 * "all submitted evaluators agree" condition rather than vanish from it.
 */
export interface InterviewChoiceAnswerItem {
  personId: string;
  requestId: string;
  choiceAnswers: { aspect: string; answer: string }[];
}

/**
 * The reflux read: for one job × a person set, every SUBMITTED
 * (`evaluated_at IS NOT NULL`), non-canceled, `origin = 'interview'`
 * evaluation item's choice answers. Org-bound and bounded by the input set
 * (ADR-0100 posture) — garbage/unknown/cross-organization ids are simply
 * absent. Viewer visibility is the calling loader's existing gate
 * (`requireFullStaff` + job visibility on the pipeline tab, the report's own
 * job selection): this read adds no second one. Read-only: no impression,
 * no disclosure event, no write.
 */
export async function interviewChoiceAnswerItems(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string; personIds: readonly string[] },
): Promise<InterviewChoiceAnswerItem[]> {
  const ids = input.personIds.filter((id) => UUID_PATTERN.test(id));
  if (!UUID_PATTERN.test(input.jobId) || ids.length === 0) return [];
  const rows = await db
    .select({
      personId: evaluationRequestItems.personId,
      requestId: evaluationRequestItems.requestId,
      aspectAnswers: evaluationRequestItems.aspectAnswers,
    })
    .from(evaluationRequestItems)
    .innerJoin(
      evaluationRequests,
      and(
        eq(evaluationRequests.id, evaluationRequestItems.requestId),
        eq(evaluationRequests.organizationId, evaluationRequestItems.organizationId),
      ),
    )
    .where(
      and(
        eq(evaluationRequestItems.organizationId, context.organizationId),
        eq(evaluationRequests.jobId, input.jobId),
        eq(evaluationRequests.origin, "interview"),
        isNull(evaluationRequests.canceledAt),
        isNotNull(evaluationRequestItems.evaluatedAt),
        inArray(evaluationRequestItems.personId, ids),
      ),
    )
    .orderBy(asc(evaluationRequestItems.personId), asc(evaluationRequestItems.requestId));
  return rows.map((row) => ({
    personId: row.personId,
    requestId: row.requestId,
    choiceAnswers: row.aspectAnswers.flatMap((entry) =>
      entry.type === "choice" ? [{ aspect: entry.aspect, answer: entry.answer }] : [],
    ),
  }));
}

const byAspectThenAnswer = (
  a: { aspect: string; answer: string },
  b: { aspect: string; answer: string },
): number =>
  a.aspect < b.aspect
    ? -1
    : a.aspect > b.aspect
      ? 1
      : a.answer < b.answer
        ? -1
        : a.answer > b.answer
          ? 1
          : 0;

function groupItemsByPerson(
  items: readonly InterviewChoiceAnswerItem[],
  byPerson: Map<string, InterviewChoiceAnswerItem[]>,
) {
  for (const item of items) {
    const list = byPerson.get(item.personId) ?? [];
    list.push(item);
    byPerson.set(item.personId, list);
  }
}

function groupAnswersByAspect(
  personItems: InterviewChoiceAnswerItem[],
  answersPerAspect: Map<string, Set<string>>,
) {
  for (const item of personItems) {
    for (const { aspect, answer } of item.choiceAnswers) {
      const set = answersPerAspect.get(aspect) ?? new Set<string>();
      set.add(answer);
      answersPerAspect.set(aspect, set);
    }
  }
}

/**
 * Consensus answers, as a pure fold: per person, the choice aspects
 * EVERY submitted evaluator answered with the SAME option — a split aspect,
 * or one any submitted evaluator left unanswered, is not "the person's
 * answer" and never becomes a source. Order is deterministic: aspect
 * snapshot ascending, then answer ascending (plain code-unit comparison —
 * no locale enters the fold). The same fold feeds the pipeline row's
 * interview evaluation line and the decline-cluster aggregation, so the row IS the
 * place the report's "all N candidates share this answer" can be verified.
 */
export function foldAgreedChoiceAnswers(
  items: readonly InterviewChoiceAnswerItem[],
): Map<string, { aspect: string; answer: string }[]> {
  const byPerson = new Map<string, InterviewChoiceAnswerItem[]>();
  groupItemsByPerson(items, byPerson);
  const agreedByPerson = new Map<string, { aspect: string; answer: string }[]>();
  for (const [personId, personItems] of byPerson) {
    const answersPerAspect = new Map<string, Set<string>>();
    groupAnswersByAspect(personItems, answersPerAspect);
    const agreed: { aspect: string; answer: string }[] = [];
    for (const [aspect, answers] of answersPerAspect) {
      if (answers.size !== 1) continue;
      // Every submitted evaluator must have answered this aspect: an item
      // without an entry blocks agreement rather than being skipped.
      const everyoneAnswered = personItems.every((item) =>
        item.choiceAnswers.some((entry) => entry.aspect === aspect),
      );
      if (!everyoneAnswered) continue;
      const [answer] = answers;
      if (answer !== undefined) agreed.push({ aspect, answer });
    }
    agreed.sort(byAspectThenAnswer);
    if (agreed.length > 0) agreedByPerson.set(personId, agreed);
  }
  return agreedByPerson;
}
