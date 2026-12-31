import {
  canTransitionMaterialRequest,
  type DisclosureContext,
  type ContactSubject,
  type FileMaterialRequestInput,
  fileMaterialRequestInputSchema,
  isMaterialRequestSubjectKind,
  type JobMaterialStage,
  MATERIAL_REQUEST_SUBJECT_KINDS,
  type MaterialDisclosureSourceKind,
  MATERIAL_REQUEST_NOTE_MAX_LENGTH,
  type MaterialMilestone,
  type MaterialRequestKind,
  type MaterialRequestOrigin,
  type MaterialRequestResolution,
  type MaterialRequestStatus,
  milestoneReachAtLeast,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  policyMilestone,
  resolveMaterialConsentState,
  sharingRequestStageFor,
} from "@matchwire/schema";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  InvalidCursorError,
  PG_TIMESTAMPTZ_TEXT_PATTERN,
  translateCursorCast,
} from "./candidate-profile";
import { grantConsent } from "./consent";
import { contactRecordOpen, recordContactGrantByAnswer } from "./contact-share";
import { UUID_PATTERN } from "./ids";
import { agreementSeatRecipientSql, jobAssigneeRecipientSql } from "./job-visibility";
import { listDeliverableMaterials, listShareableKindMaterials } from "./material-deliverability";
import {
  discloseableMaterialIds,
  grantMaterialShareByAnswer,
  MaterialConsentRefusedError,
  pairWholeProfileLevel,
  resolveMaterialMilestone,
  toMaterialConsentEvent,
} from "./material-disclosure";
import {
  publishNotification,
  type PublishNotificationResult,
  publishNotificationsBestEffort,
} from "./notifications";
import { getOrgMembership, readSharingRequestStages } from "./org";
import { type RequisitionSeat, seatColumns, seatNotificationSubject, seatOf } from "./seat";
import { isUniqueViolation } from "./pg-errors";
import {
  candidacies,
  jobs,
  materialConsentRecords,
  type MaterialRequestRow,
  materialRequests,
  organizations,
  orgMemberships,
  persons,
  profileImportSources,
  requisitions,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * The share-request seam (ADR-0163): these functions are
 * the ONLY writers of `material_requests`. A request is a TRANSACTION beside
 * the consent streams — five origins (a job's declared submission materials
 * evaluated at milestone reach, a staff member's adhoc ask from the
 * selection room, the platform's own identity ask at offer reach, the
 * platform's own contact asks at interview confirmation, and the platform's
 * asks at the stage the organization set for the name or contact details) share
 * one three-status state machine on the (organization, job, person) pair
 * axis, and the asked kind is a material OR a subject (`identity` — the
 * person's name; `email`/`phone` — a contact channel; one grammar for every
 * shareable, D-038). Answering by share lands as the EXISTING grant on the
 * asked subject's own stream in the same transaction — `company_granted`
 * through `grantMaterialShareByAnswer` for a material, the person's explicit
 * `granted`/`full` through `grantConsent` for the name, a
 * `grant_trigger='request'` ledger row through `recordContactGrantByAnswer`
 * for a contact channel; declining writes NO consent event — only this
 * row's status (declining changes the request status and creates no consent event). Already-answered asks
 * are windless, and "answered" is read off the RECORD per subject (the ADR-0159 gate's
 * recorded openings for a material, the pair's
 * consent fold for the name, the (pair, subject) ledger row for a contact
 * channel; never a policy × reach synthesis): a declaration arriving where the
 * record already shows this organization an open material creates no row
 * (the ADR-0159 auto-open and its notification are the whole event), and an
 * adhoc ask over such a record is born fulfilled (`resolution='delegation'`)
 * with a notification-only receipt. Every refusal is typed and writes
 * NOTHING; nonexistent, cross-organization, and garbage ids are ONE
 * indistinguishable refusal per axis (no existence oracle).
 */

/** Why a material-request operation was refused. Refusals write NOTHING. */
export type MaterialRequestRefusalReason =
  /** The job does not exist in the caller's organization (cross-organization and garbage ids are indistinguishable). */
  | "job_not_found"
  /** The person id resolves to no person (garbage / missing are indistinguishable). */
  | "person_not_found"
  /** The pair has no selection record (no candidacy on the job) — a request rides an existing engagement, never cold outreach. */
  | "no_relationship"
  /** The pair already has an open request of this kind (the partial unique index decides races). */
  | "already_open"
  /** The request does not exist for this person (foreign, erased, and garbage ids are indistinguishable). */
  | "request_not_found"
  /** The request was already resolved — resolution is one-shot. */
  | "already_resolved"
  /** Answering is the asked candidate's own verb (actor = subject, the ADR-0093 posture). */
  | "not_self"
  /** The shared material is not this person's existing disclosable row (garbage / missing / foreign are indistinguishable). */
  | "material_not_found"
  /**
   * The person cannot share the asked contact channel yet — no email, no
   * number, or an auth-only number (D-008/D-014: an unconsented number does
   * not exist in the sharing world). Zero writes; the open row waits for
   * the registration in the account settings.
   */
  | "contact_not_registered";

/**
 * The stable, non-leaky refusal message per reason — exported (the ADR-0082
 * no-existence-oracle posture) so the future MCP twin can refuse
 * with IDENTICAL strings.
 */
export const MATERIAL_REQUEST_REFUSAL_MESSAGES: Record<MaterialRequestRefusalReason, string> = {
  job_not_found: "no such job in this organization",
  person_not_found: "no such person in this organization",
  no_relationship: "the pair has no selection relationship to ask under",
  already_open: "a request of this kind is already awaiting the candidate",
  request_not_found: "no such material request",
  already_resolved: "the material request is already resolved",
  not_self: "a material request can only be answered by the asked person themself",
  material_not_found: "no such material for this person",
  contact_not_registered:
    "the person has no registered contact channel of this kind yet — the request stays open",
};

/** Stable, non-leaky refusal — safe to surface verbatim. */
export class MaterialRequestRefusedError extends Error {
  override name = "MaterialRequestRefusedError";
  constructor(readonly reason: MaterialRequestRefusalReason) {
    super(MATERIAL_REQUEST_REFUSAL_MESSAGES[reason]);
  }
}

function refuse(reason: MaterialRequestRefusalReason): never {
  throw new MaterialRequestRefusedError(reason);
}

/**
 * The pair's DELEGATION BOUNDARY (spec terminology, ADR-0163): the earliest
 * milestone among the person's deliverable materials (`isDeliverableMaterial`
 * — a policy on a row with nothing to hand over delegates nothing) whose standing policy is
 * non-`private` and that carry no explicit withdrawal toward this
 * organization (automation never passes over a human rejection, ADR-0109).
 * `null` when no material delegates anything — no materials, all `private`,
 * or only withdrawn ones. Deliberately kind-blind: the shelf has no content
 * kind axis, so matching a material to an asked kind is always the human's
 * judgment on the decision surfaces.
 */
export async function disclosureBoundary(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<MaterialMilestone | null> {
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (person === undefined) return null;
  const materials = await listDeliverableMaterials(tx, personId);
  if (materials.length === 0) return null;
  const events = await tx
    .select()
    .from(materialConsentRecords)
    .where(eq(materialConsentRecords.personToken, person.subjectToken));
  const consent = resolveMaterialConsentState(events.map(toMaterialConsentEvent));
  let boundary: MaterialMilestone | null = null;
  for (const material of materials) {
    const state = consent.get(material.id);
    if (state === undefined) continue; // default private — delegates nothing
    if (state.companies.get(context.organizationId) === "withdrawn") continue;
    const milestone = policyMilestone(state.policy);
    if (milestone === null) continue;
    if (boundary === null || !milestoneReachAtLeast(milestone, boundary)) {
      boundary = milestone;
    }
  }
  return boundary;
}

/**
 * {@link disclosureBoundary} over a plain connection, for a PAIR-ANCHORED
 * surface — the room, where the counterpart organization is a fact of the
 * room's own job (the caller resolves it from the job row, never
 * from a session anchor). `null` for a garbage id, same as "nothing
 * delegated".
 */
export async function getDisclosureBoundary(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
): Promise<MaterialMilestone | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => disclosureBoundary(tx, context, personId));
}

/**
 * The PERSON-ONLY delegation boundary — the decision queue's variant, where
 * the cards span employers and no single counterpart exists to subtract
 * against. Identical fold to {@link disclosureBoundary} minus the
 * per-company withdrawal step: it describes what the person's OWN standing
 * policy delegates, which is exactly what the card's "why are you asked" line
 * words. Deliberately never a grant path — every actual disclosure still runs
 * through the request choke, which resolves its grantee from the asking row —
 * so the widened wording cannot open a material to anyone.
 */
export async function getDisclosureBoundaryForPerson(
  db: AnyDb,
  personId: string,
): Promise<MaterialMilestone | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return null;
    const materials = await listDeliverableMaterials(tx, personId);
    if (materials.length === 0) return null;
    const events = await tx
      .select()
      .from(materialConsentRecords)
      .where(eq(materialConsentRecords.personToken, person.subjectToken));
    const consent = resolveMaterialConsentState(events.map(toMaterialConsentEvent));
    let boundary: MaterialMilestone | null = null;
    for (const material of materials) {
      const state = consent.get(material.id);
      if (state === undefined) continue; // default private — delegates nothing
      const milestone = policyMilestone(state.policy);
      if (milestone === null) continue;
      if (boundary === null || !milestoneReachAtLeast(milestone, boundary)) {
        boundary = milestone;
      }
    }
    return boundary;
  });
}

/**
 * Whether the pair has a selection record to ask under: any candidacy on the
 * seat (all states — terminals keep the relationship's history), the record
 * the pair axis (organization, seat, person) covers. One rule on both seats
 * (ADR-0229): a job's candidacy hangs off `requisitions.job_id`, the agreed
 * terms' off `requisitions.agreement_id`.
 */
async function pairHasRelationship(
  tx: Transaction,
  context: DisclosureContext,
  seat: RequisitionSeat,
  personId: string,
): Promise<boolean> {
  const [viaCandidacy] = await tx
    .select({ one: candidacies.id })
    .from(candidacies)
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .where(
      and(
        eq(candidacies.organizationId, context.organizationId),
        eq(candidacies.personId, personId),
        seat.kind === "job"
          ? eq(requisitions.jobId, seat.jobId)
          : eq(requisitions.agreementId, seat.agreementId),
      ),
    )
    .limit(1);
  return viaCandidacy !== undefined;
}

/** The seat's own id — what the pair-scoped readers validate before touching the database. */
function seatRef(seat: RequisitionSeat): string {
  return seat.kind === "job" ? seat.jobId : seat.agreementId;
}

/** The material subject's record read: does the ADR-0159 gate already open at least one material toward this organization. */
async function materialRecordOpen(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<boolean> {
  const openIds = await discloseableMaterialIds(tx, context, personId);
  return openIds !== null && openIds.size > 0;
}

/**
 * The identity subject's record read: is the pair's consent fold at `full`
 * — the SAME fold every employer-facing read renders (ADR-0200), so "already
 * shared" here and "the name shows" there can never disagree. `false` for an
 * unknown person (the callers' own existence gates run first).
 */
async function identityRecordOpen(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<boolean> {
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (person === undefined) return false;
  return (await pairWholeProfileLevel(tx, context.organizationId, person.subjectToken)) === "full";
}

/** The asked subject's record read, dispatched by kind (a material kind reads the ADR-0159 gate). */
async function subjectRecordOpen(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
  kind: MaterialRequestKind,
): Promise<boolean> {
  switch (kind) {
    case "identity":
      return await identityRecordOpen(tx, context, personId);
    case "email":
    case "phone":
      return await contactRecordOpen(tx, {
        granteeOrganizationId: context.organizationId,
        personId,
        subject: kind,
      });
    default:
      return await materialRecordOpen(tx, context, personId);
  }
}

export interface FileMaterialRequestResult {
  request: MaterialRequestRow;
  /** True ⇔ the ask was already inside the delegation and the row was born fulfilled. */
  autoAnswered: boolean;
  /** The candidate-side publish results (`material_request_received` / `material_request_answered`). */
  notifications: PublishNotificationResult[];
  /** False ⇔ the post-commit publish failed; re-issue with {@link publishMaterialRequestFiledNotifications}. */
  notificationsPublished: boolean;
}

/**
 * File one adhoc share request (the employer-side hand) — for a material
 * kind or for the person's name (`identity`): ONE transaction verifies the
 * requester's roster row in this organization (`person_not_found`, before
 * the job is read), the
 * job (`job_not_found` — cross-organization is invisible), the person, and
 * the pair's relationship container (`no_relationship`), then runs the
 * asked subject's record read — for a material the SAME read the
 * declaration engine runs (does the ADR-0159 gate already open at least one
 * material toward this organization), for the name the pair's
 * consent fold (`full`). Over such a record the row is BORN fulfilled
 * (`resolution='delegation'`): a material is already open, the employer sees
 * "already answered", and the candidate keeps a notification-only receipt
 * (principle 3 — notify only). With nothing recorded open the row opens and joins
 * the candidate's decision queue. The
 * "one open per pair × kind" invariant is DB-decided: the pre-check refuses
 * the common case with zero writes, and the partial unique index turns the
 * race loser into the SAME `already_open`. AFTER commit, publishes the
 * candidate-side notification — best-effort, row-first, at-least-once.
 */
export async function fileMaterialRequest(
  db: AnyDb,
  context: DisclosureContext,
  input: FileMaterialRequestInput,
  requestedByPersonId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<FileMaterialRequestResult> {
  // A malformed id must not surface as a ZodError — it is the SAME typed
  // refusal as a nonexistent or cross-organization ref.
  if (!UUID_PATTERN.test(input.jobId)) refuse("job_not_found");
  if (!UUID_PATTERN.test(input.personId) || !UUID_PATTERN.test(requestedByPersonId)) {
    refuse("person_not_found");
  }
  const parsed = fileMaterialRequestInputSchema.parse(input);
  const written = await withTransaction(db, async (tx) => {
    // The requester's roster row comes first (ADR-0185): whoever is not on
    // this organization's roster learns nothing from the refusal, not even
    // whether the job exists. Any role may ask.
    const requester = await getOrgMembership(tx, context, { personId: requestedByPersonId });
    if (requester === null) refuse("person_not_found");
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(and(eq(jobs.id, parsed.jobId), eq(jobs.organizationId, context.organizationId)))
      .limit(1);
    if (job === undefined) refuse("job_not_found");
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, parsed.personId))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    if (
      !(await pairHasRelationship(
        tx,
        context,
        { kind: "job", jobId: parsed.jobId },
        parsed.personId,
      ))
    ) {
      refuse("no_relationship");
    }
    // Zero-write refusal for the common case; the partial unique index below
    // stays the arbiter under concurrency.
    const [open] = await tx
      .select({ id: materialRequests.id })
      .from(materialRequests)
      .where(
        and(
          eq(materialRequests.organizationId, context.organizationId),
          eq(materialRequests.jobId, parsed.jobId),
          eq(materialRequests.personId, parsed.personId),
          eq(materialRequests.kind, parsed.kind),
          sql`COALESCE(${materialRequests.detail}, '') = ${parsed.detail ?? ""}`,
          eq(materialRequests.status, "open"),
        ),
      )
      .limit(1);
    if (open !== undefined) refuse("already_open");
    // Windless ⇔ the RECORD already answers the ask — read per subject: for a material, the gate's recorded
    // openings (at least one material open toward this organization); for
    // the name, the pair's consent fold at `full`; for a contact channel,
    // the (pair, subject) ledger row. Recorded openings only, so a policy
    // loosened after the pair's reach — or a `private` policy, a number
    // registered after the reach or not at all, or the person's own
    // standing withdrawal — leaves the ask a real decision: it enters the
    // person's queue instead of auto-answering. WHY the record is closed is
    // not the ask's business.
    const withinDelegation = await subjectRecordOpen(tx, context, parsed.personId, parsed.kind);
    const now = new Date();
    const [row] = await tx
      .insert(materialRequests)
      .values({
        organizationId: context.organizationId,
        jobId: parsed.jobId,
        personId: parsed.personId,
        origin: "adhoc",
        kind: parsed.kind,
        detail: parsed.detail ?? null,
        note: parsed.note ?? null,
        requestedByPersonId,
        ...(withinDelegation && {
          status: "fulfilled" as const,
          resolution: "delegation" as const,
          resolvedAt: now,
        }),
      })
      .returning()
      .catch((error: unknown) => {
        // The race loser — zero writes, same refusal.
        if (isUniqueViolation(error, "material_requests_open_unique")) refuse("already_open");
        throw error;
      });
    if (row === undefined) throw new Error("material request insert returned no row");
    return row;
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "fileMaterialRequest",
    () => publishMaterialRequestFiledNotifications(db, written.id, channels),
  );
  return {
    request: written,
    autoAnswered: written.status === "fulfilled",
    notifications,
    notificationsPublished,
  };
}

/**
 * Publish (or re-publish) a filed request's candidate-side notification per
 * its CURRENT committed state — exported as the retry path for a failed
 * dispatch. An `open` row publishes `material_request_received` (decision required —
 * the decision card's supply); a born-fulfilled `delegation` row publishes
 * `material_request_answered` (the windless receipt). A `grant`-fulfilled or
 * declined row publishes nothing here (that outcome is the employer-side
 * {@link publishMaterialRequestResolvedNotifications}). Subject = the job;
 * an erased recipient publishes nothing.
 */
export async function publishMaterialRequestFiledNotifications(
  db: AnyDb,
  requestId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ request: materialRequests, subjectToken: persons.subjectToken })
      .from(materialRequests)
      .innerJoin(persons, eq(persons.id, materialRequests.personId))
      .where(eq(materialRequests.id, requestId))
      .limit(1);
    if (row === undefined) {
      throw new RangeError("no such material request");
    }
    const { request } = row;
    const open = request.status === "open";
    if (!open && request.resolution !== "delegation") return [];
    return [
      await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: open ? "material_request_received" : "material_request_answered",
          organizationId: request.organizationId,
          recipientToken: row.subjectToken,
          addressedTo: "candidate",
          subject: seatNotificationSubject(seatOf(request)),
          dedupeKey: open
            ? `material_request:${request.id}`
            : `material_request:${request.id}:answered`,
          occurredAt: open ? request.createdAt : (request.resolvedAt ?? request.createdAt),
        },
        channels,
      ),
    ];
  });
}

/**
 * The offer floor's own ask (ADR-0200 revised): called by the
 * candidacy choke inside the `offered` transition's transaction, AFTER the
 * milestone seam's identity arm ran (a standing policy the reach satisfies
 * has already opened the name by now). When the pair's consent fold is
 * still not `full` — `private`, a policy the reach does not satisfy yet, a
 * non-retroactive loosening, or the person's own standing withdrawal — it
 * files ONE `origin='offer'` identity request, `open`, once per pair × seat
 * — the job, or the agreed terms (ADR-0229): `material_requests_offer_unique`
 * / `_agreement_offer_unique`; the `open` uniques also yield to an adhoc
 * identity ask already waiting — that row is the same door. A
 * declined earlier round does not block it: the offer is a new event, and
 * without the name no acceptance can be recorded. No requester (the
 * platform's hand), no note. The in-app receipt rides this same transaction
 * (the declaration engine's shape). A fold already at `full` files nothing.
 */
export async function fileOfferIdentityRequest(
  tx: Transaction,
  context: DisclosureContext,
  input: { personId: string; seat: RequisitionSeat },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<{ filed: boolean }> {
  if (await identityRecordOpen(tx, context, input.personId)) return { filed: false };
  const [row] = await tx
    .insert(materialRequests)
    .values({
      organizationId: context.organizationId,
      ...seatColumns(input.seat),
      personId: input.personId,
      origin: "offer",
      kind: "identity",
    })
    .onConflictDoNothing()
    .returning();
  if (row === undefined) return { filed: false };
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (person !== undefined) {
    await publishNotification(
      tx,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        kind: "material_request_received",
        organizationId: context.organizationId,
        recipientToken: person.subjectToken,
        addressedTo: "candidate",
        subject: seatNotificationSubject(input.seat),
        dedupeKey: `material_request:${row.id}`,
        occurredAt: row.createdAt,
      },
      channels,
    );
  }
  return { filed: true };
}

/**
 * The confirmation's asks the person never answered are withdrawn when the
 * confirmed interview is cancelled — called by the slot choke inside
 * `cancelInterviewSlot`'s transaction (D-041: the unanswered row leaves with
 * the interview and stands again at the next confirmation). The rows are
 * DELETED rather than moved to a state: an unanswered ask is a row nobody
 * has answered, the vocabulary has no withdrawn state, and
 * `material_requests_interview_unique` does not read the status — a row
 * left in any state would keep the next confirmation from filing. Answered
 * rows (`fulfilled` / `declined`) are the person's record and stay; adhoc
 * asks of the same channel are a staff member's own round and stay too.
 * Returns the withdrawn channels (empty when nothing was open).
 */
export async function withdrawOpenInterviewContactRequests(
  tx: Transaction,
  context: DisclosureContext,
  input: { personId: string; jobId: string },
): Promise<{ withdrawn: ContactSubject[] }> {
  const rows = await tx
    .delete(materialRequests)
    .where(
      and(
        eq(materialRequests.organizationId, context.organizationId),
        eq(materialRequests.jobId, input.jobId),
        eq(materialRequests.personId, input.personId),
        eq(materialRequests.origin, "interview"),
        eq(materialRequests.status, "open"),
      ),
    )
    .returning({ kind: materialRequests.kind });
  // The confirmation files contact channels only, so every withdrawn kind is one.
  return {
    withdrawn: rows.flatMap((row) =>
      row.kind === "email" || row.kind === "phone" ? [row.kind satisfies ContactSubject] : [],
    ),
  };
}

/**
 * The interview confirmation's own asks: called by the slot
 * choke inside `confirmInterviewSlotTx`'s transaction — the one confirm
 * every slot passes through. For every
 * contact channel whose (pair, subject) row the ledger does NOT hold, it
 * files ONE `origin='interview'` request, `open`, once per pair × job ×
 * channel (`material_requests_interview_unique`; the `open` unique also
 * yields to an adhoc ask of the same channel already waiting — that row is
 * the same door). Whether the person can share the channel yet is not the
 * ask's business (D-038 — a person without a number needs the row to
 * decline, and the row to turn into a share verb once they register): the
 * answer face branches on the person's side. A declined earlier round does
 * not block it; a second confirmation or a reschedule files nothing while
 * the row stands — and the row stands until it is answered or the confirmed
 * interview is cancelled ({@link withdrawOpenInterviewContactRequests}), after
 * which the next confirmation files it afresh. No
 * requester, no note. The in-app receipt rides this same transaction (the
 * offer floor's shape). A channel the ledger already holds files nothing.
 */
export async function fileInterviewContactRequests(
  tx: Transaction,
  context: DisclosureContext,
  input: { personId: string; jobId: string },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<{ filed: ContactSubject[] }> {
  const filed: ContactSubject[] = [];
  let subjectToken: string | undefined;
  for (const subject of ["email", "phone"] as const satisfies readonly ContactSubject[]) {
    if (
      await contactRecordOpen(tx, {
        granteeOrganizationId: context.organizationId,
        personId: input.personId,
        subject,
      })
    ) {
      continue;
    }
    const [row] = await tx
      .insert(materialRequests)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        personId: input.personId,
        origin: "interview",
        kind: subject,
      })
      .onConflictDoNothing()
      .returning();
    if (row === undefined) continue;
    if (subjectToken === undefined) {
      const [person] = await tx
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, input.personId))
        .limit(1);
      subjectToken = person?.subjectToken;
    }
    if (subjectToken !== undefined) {
      await publishNotification(
        tx,
        {
          schemaVersion: NOTIFICATION_EVENT_VERSION,
          kind: "material_request_received",
          organizationId: context.organizationId,
          recipientToken: subjectToken,
          addressedTo: "candidate",
          subject: { kind: "job", ref: input.jobId },
          dedupeKey: `material_request:${row.id}`,
          occurredAt: row.createdAt,
        },
        channels,
      );
    }
    filed.push(subject);
  }
  return { filed };
}

/**
 * The organization's own stage for the name and for contact details
 * (ADR-0163): called by the milestone seam inside the reach's transaction,
 * after the automatic openings, on a job's seat and on the agreed terms
 * alike. For the name and for each contact channel it files ONE
 * `origin='company_stage'` request, `open`, when all three hold:
 *
 * - the organization set a stage for the item and the reach is at or past it,
 *   so a forward jump catches up;
 * - the item's record is closed towards the organization — the same record
 *   read as every other origin (the consent fold at `full` for the name, the
 *   ledger row for a contact channel), never the person's setting;
 * - the organization has no request for that item to this person that is
 *   open or declined, from any origin, on any seat. A declined item is not
 *   asked again, and a person in two selections is asked once. A fulfilled
 *   earlier request does not stop a new one: when the item has closed again
 *   and a later selection reaches the stage, the organization asks again.
 *
 * `material_requests_company_stage_unique` decides two reaches that race, and
 * the insert yields silently to it and to the open-request indexes. The row
 * has no requester and no note, and whether the person has registered a
 * phone number is not the ask's business (as at a confirmed interview). The
 * in-app receipt rides this same transaction.
 *
 * `nameHasItsOwnRequest` is the reach of `offered`: the transition files the
 * name's own request right after the seam, with the reason that acceptance
 * needs the name, so this arm leaves the name to it and asks for the contact
 * channels only.
 *
 * The function only files requests. It writes no consent and no ledger row,
 * refuses nothing and returns nothing that a transition reads: only the
 * person's own answer opens the item.
 */
export async function fileCompanyStageRequests(
  tx: Transaction,
  context: DisclosureContext,
  input: {
    personId: string;
    seat: RequisitionSeat;
    reached: MaterialMilestone;
    nameHasItsOwnRequest?: boolean;
  },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<void> {
  const stages = await readSharingRequestStages(tx, context);
  let subjectToken: string | undefined;
  for (const kind of MATERIAL_REQUEST_SUBJECT_KINDS) {
    if (kind === "identity" && input.nameHasItsOwnRequest === true) continue;
    const stage = sharingRequestStageFor(stages, kind);
    if (stage === null || !milestoneReachAtLeast(input.reached, stage)) continue;
    if (await subjectRecordOpen(tx, context, input.personId, kind)) continue;
    const [standing] = await tx
      .select({ id: materialRequests.id })
      .from(materialRequests)
      .where(
        and(
          eq(materialRequests.organizationId, context.organizationId),
          eq(materialRequests.personId, input.personId),
          eq(materialRequests.kind, kind),
          inArray(materialRequests.status, ["open", "declined"]),
        ),
      )
      .limit(1);
    if (standing !== undefined) continue;
    const [row] = await tx
      .insert(materialRequests)
      .values({
        organizationId: context.organizationId,
        ...seatColumns(input.seat),
        personId: input.personId,
        origin: "company_stage",
        kind,
      })
      .onConflictDoNothing()
      .returning();
    if (row === undefined) continue;
    if (subjectToken === undefined) {
      const [person] = await tx
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, input.personId))
        .limit(1);
      subjectToken = person?.subjectToken;
    }
    if (subjectToken === undefined) continue;
    await publishNotification(
      tx,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        kind: "material_request_received",
        organizationId: context.organizationId,
        recipientToken: subjectToken,
        addressedTo: "candidate",
        subject: seatNotificationSubject(input.seat),
        dedupeKey: `material_request:${row.id}`,
        occurredAt: row.createdAt,
      },
      channels,
    );
  }
}

/** One combo key on the declaration axis — `detail` folds NULL and '' together (the unique's COALESCE). */
function declarationKey(kind: string, detail: string | null | undefined, stage: string): string {
  return JSON.stringify([kind, detail ?? "", stage]);
}

/** Every (kind, detail, stage) the pair ever generated a declaration row for — ANY status. */
async function declaredCombosForPair(
  tx: Transaction,
  context: DisclosureContext,
  jobId: string,
  personId: string,
): Promise<Set<string>> {
  const rows = await tx
    .select({
      kind: materialRequests.kind,
      detail: materialRequests.detail,
      stage: materialRequests.stage,
    })
    .from(materialRequests)
    .where(
      and(
        eq(materialRequests.organizationId, context.organizationId),
        eq(materialRequests.jobId, jobId),
        eq(materialRequests.personId, personId),
        eq(materialRequests.origin, "declaration"),
      ),
    );
  return new Set(rows.map((row) => declarationKey(row.kind, row.detail, row.stage ?? "")));
}

/**
 * Evaluate declared requests inside the milestone transaction after automatic openings.
 * Include all reached stages so a forward jump catches up. Check recorded openings rather
 * than inferring access from policy. Skip materials already open and avoid duplicate
 * requests across retries, including previously declined declarations.
 */
export async function evaluateDeclaredMaterialRequests(
  tx: Transaction,
  context: DisclosureContext,
  input: { personId: string; jobId: string; reached: MaterialMilestone },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<{ opened: number }> {
  const [job] = await tx
    .select({ posting: jobs.posting })
    .from(jobs)
    .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, context.organizationId)))
    .limit(1);
  if (job === undefined) return { opened: 0 };
  const declarations = (job.posting.materialRequirements ?? []).filter((declaration) =>
    milestoneReachAtLeast(input.reached, declaration.stage),
  );
  if (declarations.length === 0) return { opened: 0 };
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (person === undefined) return { opened: 0 };
  // Within defaults means the RECORD already shows this organization an open material: the
  // auto-open arm ran FIRST in this same seam transaction, so
  // "the standing policy answered" is visible here as its recorded grant —
  // a policy loosened after the reach recorded nothing, and the ask enters
  // the queue.
  const openIds = await discloseableMaterialIds(tx, context, input.personId);
  const recordOpen = openIds !== null && openIds.size > 0;
  // ANY-status exclusion (ADR-0109 via choke, not constraint): a pair ×
  // (kind, detail, stage) that ever generated — open, fulfilled, or declined
  // — never generates again here.
  const generated = await declaredCombosForPair(tx, context, input.jobId, input.personId);
  let opened = 0;
  for (const declaration of declarations) {
    if (generated.has(declarationKey(declaration.kind, declaration.detail, declaration.stage))) {
      continue;
    }
    if (recordOpen) continue;
    const [row] = await tx
      .insert(materialRequests)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        personId: input.personId,
        origin: "declaration",
        kind: declaration.kind,
        detail: declaration.detail ?? null,
        stage: declaration.stage,
      })
      // Silent-skip idempotency: the declaration unique absorbs
      // re-evaluation and declined history; the open unique absorbs a
      // coexisting adhoc ask of the same kind.
      .onConflictDoNothing()
      .returning();
    if (row === undefined) continue;
    opened += 1;
    await publishNotification(
      tx,
      {
        schemaVersion: NOTIFICATION_EVENT_VERSION,
        kind: "material_request_received",
        organizationId: context.organizationId,
        recipientToken: person.subjectToken,
        addressedTo: "candidate",
        subject: { kind: "job", ref: input.jobId },
        dedupeKey: `material_request:${row.id}`,
        occurredAt: row.createdAt,
      },
      channels,
    );
  }
  return { opened };
}

/**
 * Shared answer guards: load the request (`request_not_found` — foreign,
 * erased, and garbage ids are indistinguishable to everyone but the asked
 * person, whose own rows are the only ones that resolve past `not_self`),
 * verify actor = subject, and verify the one-shot transition.
 */
async function requireOpenRequestForSubject(
  tx: Transaction,
  requestId: string,
  actorPersonId: string,
  to: MaterialRequestStatus,
): Promise<MaterialRequestRow> {
  const [row] = await tx
    .select()
    .from(materialRequests)
    .where(eq(materialRequests.id, requestId))
    .limit(1);
  if (row === undefined) refuse("request_not_found");
  if (row.personId !== actorPersonId) refuse("not_self");
  if (!canTransitionMaterialRequest(row.status, to)) refuse("already_resolved");
  return row;
}

/**
 * The person's own request row, read outside any answer transaction — the
 * caller-side pre-check a delegate needs BEFORE it picks an answer verb
 * (`share_material` matches the declared arm —
 * `materialId` or `subject` — against the row's actual `kind` here, so an
 * `email` declared over a `phone` row refuses instead of sharing the row's
 * real channel, and a shelf row offered for a name ask refuses instead of
 * reaching the choke). `null` for a missing, foreign or garbage id — the
 * same non-oracle posture as `request_not_found`. The row's `kind` never
 * changes after filing, so the read cannot go stale between here and the
 * choke; every other guard (`not_self`, one-shot, lane) stays the choke's
 * own.
 */
export async function getMaterialRequestForPerson(
  db: AnyDb,
  input: { requestId: string; personId: string },
): Promise<MaterialRequestRow | null> {
  if (!UUID_PATTERN.test(input.requestId) || !UUID_PATTERN.test(input.personId)) return null;
  const [row] = await db
    .select()
    .from(materialRequests)
    .where(
      and(eq(materialRequests.id, input.requestId), eq(materialRequests.personId, input.personId)),
    )
    .limit(1);
  return row ?? null;
}

/**
 * The share verbs are per SUBJECT (a material is shared by designating a
 * shelf row, the name by the person's explicit grant, a contact channel by
 * its ledger row — different streams, different writers), so a row answered
 * through another subject's verb is a caller bug, not a refusal: the caller
 * read the row's `kind` and picked the verb.
 */
function requireAnswerLane(
  row: MaterialRequestRow,
  lane: "material" | "identity" | "contact",
): void {
  const actual: typeof lane =
    row.kind === "identity"
      ? "identity"
      : isMaterialRequestSubjectKind(row.kind)
        ? "contact"
        : "material";
  if (actual !== lane) {
    throw new RangeError(
      `share request ${row.id} asks for ${row.kind} — answer it through the ${actual} share verb`,
    );
  }
}

/**
 * The race-safe one-shot resolution stamp — a concurrent winner turns the
 * loser into `already_resolved`.
 */
async function stampResolution(
  tx: Transaction,
  row: MaterialRequestRow,
  patch: {
    status: MaterialRequestStatus;
    resolution?: MaterialRequestResolution;
    resolvedMaterialId?: string;
    declineNote?: string;
  },
): Promise<MaterialRequestRow> {
  const now = new Date();
  const [updated] = await tx
    .update(materialRequests)
    .set({
      status: patch.status,
      ...(patch.resolution !== undefined && { resolution: patch.resolution }),
      ...(patch.resolvedMaterialId !== undefined && {
        resolvedMaterialId: patch.resolvedMaterialId,
      }),
      ...(patch.declineNote !== undefined && { declineNote: patch.declineNote }),
      resolvedAt: now,
      updatedAt: now,
    })
    .where(and(eq(materialRequests.id, row.id), eq(materialRequests.status, "open")))
    .returning();
  if (updated === undefined) refuse("already_resolved");
  return updated;
}

export interface AnswerMaterialRequestResult {
  request: MaterialRequestRow;
  /** The employer-side `material_request_resolved` publish results. */
  notifications: PublishNotificationResult[];
  /** False ⇔ the post-commit publish failed; re-issue with {@link publishMaterialRequestResolvedNotifications}. */
  notificationsPublished: boolean;
}

/**
 * Answer one open request by sharing: ONE transaction verifies actor =
 * subject (`not_self`) and the one-shot transition, appends the ordinary
 * `company_granted` consent event through the EXISTING consent choke's
 * answer arm (`grantMaterialShareByAnswer` — the grant IS the fulfilment:
 * same validation, same `opened` receipt, no new consent verb), and stamps
 * `open → fulfilled` + `resolution='grant'` + the shared material's id.
 * A material the consent choke refuses (foreign / missing / non-disclosable)
 * is this seam's `material_not_found`, zero writes. Reads no disclosure
 * setting and no recorded opening: the answer IS the person's explicit
 * grant, so it passes under `private`, under a milestone the pair has not
 * reached, and over the person's own earlier withdrawal (the fold's latest
 * event wins). AFTER commit, publishes `material_request_resolved` to the
 * employer side — best-effort. The person's own AI answers through the same
 * choke: `share_material` with `materialId` calls this verb with the same
 * arguments (the ADR-0093 assumption-6 parity — the person's
 * MCP-connected AI performs every move of the screen with the same meaning);
 * "already answered" is read at FILING, never here.
 */
export async function fulfillMaterialRequestByGrant(
  db: AnyDb,
  input: { requestId: string; actorPersonId: string; sourceId: string },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<AnswerMaterialRequestResult> {
  if (!UUID_PATTERN.test(input.requestId) || !UUID_PATTERN.test(input.actorPersonId)) {
    refuse("request_not_found");
  }
  if (!UUID_PATTERN.test(input.sourceId)) refuse("material_not_found");
  const written = await withTransaction(db, async (tx) => {
    const row = await requireOpenRequestForSubject(
      tx,
      input.requestId,
      input.actorPersonId,
      "fulfilled",
    );
    requireAnswerLane(row, "material");
    // Every grant the request choke writes is an ANSWER: the row carries
    // `grant_trigger='request'` so the person's ledger can say so.
    await grantMaterialShareByAnswer(tx, {
      personId: row.personId,
      actorPersonId: input.actorPersonId,
      materialId: input.sourceId,
      granteeOrganizationId: row.organizationId,
    }).catch((error: unknown) => {
      if (error instanceof MaterialConsentRefusedError && error.reason === "material_not_found") {
        refuse("material_not_found");
      }
      throw error;
    });
    return await stampResolution(tx, row, {
      status: "fulfilled",
      resolution: "grant",
      resolvedMaterialId: input.sourceId,
    });
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "fulfillMaterialRequestByGrant",
    () => publishMaterialRequestResolvedNotifications(db, written.id, channels),
  );
  return { request: written, notifications, notificationsPublished };
}

/**
 * Answer one open IDENTITY request by sharing the name (ADR-0163
 * principle 3 applied to the subject): ONE transaction runs the answer
 * guards (`not_self`, one-shot), appends the person's EXPLICIT
 * `granted`/`full`/`consent` row through the existing `grantConsent` choke
 * — `grant_trigger` NULL, the hand-written shape: the reason is the request
 * row beside it — and stamps `open → fulfilled` + `resolution='grant'` with
 * NO resolved material (the name is not a shelf row). Explicit means
 * explicit: it appends even when the stream's latest event is the person's
 * own withdrawal (reopening is the person's act alone — ADR-0109/0200 — and
 * this IS that act), which is exactly what the seam's armed condition never
 * does. AFTER commit, publishes `material_request_resolved` to the employer
 * side — best-effort. The person's own AI answers through the same choke:
 * `share_material` with `subject: "identity"` calls this verb with the
 * same arguments (the ADR-0093 assumption-6 parity — the person's
 * MCP-connected AI performs every move of the screen with the same meaning);
 * the material lane refuses a subject row as a lane mismatch
 * (`requireAnswerLane`; over MCP `subject_mismatch`) because the subject's
 * answer is this arm, not a shelf row.
 */
export async function fulfillIdentityRequestByGrant(
  db: AnyDb,
  input: { requestId: string; actorPersonId: string },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<AnswerMaterialRequestResult> {
  if (!UUID_PATTERN.test(input.requestId) || !UUID_PATTERN.test(input.actorPersonId)) {
    refuse("request_not_found");
  }
  const written = await withTransaction(db, async (tx) => {
    const row = await requireOpenRequestForSubject(
      tx,
      input.requestId,
      input.actorPersonId,
      "fulfilled",
    );
    requireAnswerLane(row, "identity");
    await grantConsent(tx, {
      personId: row.personId,
      actorPersonId: input.actorPersonId,
      granteeOrganizationId: row.organizationId,
      level: "full",
    });
    return await stampResolution(tx, row, { status: "fulfilled", resolution: "grant" });
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "fulfillIdentityRequestByGrant",
    () => publishMaterialRequestResolvedNotifications(db, written.id, channels),
  );
  return { request: written, notifications, notificationsPublished };
}

/**
 * Answer one open CONTACT request (`email` / `phone`) by sharing the channel
 * (ADR-0214's named door): ONE transaction runs the answer guards
 * (`not_self`, one-shot), appends the person's explicit
 * `grant_trigger='request'` row through the contact-share choke's answer
 * arm (`recordContactGrantByAnswer` — the (pair, subject) UNIQUE absorbs a
 * row the seam already wrote), and stamps `open → fulfilled` +
 * `resolution='grant'` with NO resolved material. Reads no policy and
 * writes none: the candidate's explicit choice to share passes under `private` and changes no setting
 * (a policy change is /privacy's own verb). A person who cannot share the
 * channel yet — no email; no number, or an auth-only one — is refused
 * `contact_not_registered` with ZERO writes: the row stays their open
 * decision until they register in the account settings. AFTER commit,
 * publishes `material_request_resolved` to the employer side —
 * best-effort. The person's own AI answers through the same choke:
 * `share_material` with `subject: "email" | "phone"` calls this verb with
 * the same arguments (the ADR-0093 assumption-6 parity); the
 * material lane refuses a subject row as a lane mismatch
 * (`requireAnswerLane`; over MCP `subject_mismatch`) because the subject's
 * answer is this arm, not a shelf row.
 */
export async function fulfillContactRequestByGrant(
  db: AnyDb,
  input: { requestId: string; actorPersonId: string },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<AnswerMaterialRequestResult> {
  if (!UUID_PATTERN.test(input.requestId) || !UUID_PATTERN.test(input.actorPersonId)) {
    refuse("request_not_found");
  }
  const written = await withTransaction(db, async (tx) => {
    const row = await requireOpenRequestForSubject(
      tx,
      input.requestId,
      input.actorPersonId,
      "fulfilled",
    );
    requireAnswerLane(row, "contact");
    const outcome = await recordContactGrantByAnswer(tx, {
      personId: row.personId,
      granteeOrganizationId: row.organizationId,
      subject: row.kind as ContactSubject,
    });
    if (outcome === "not_registered") refuse("contact_not_registered");
    return await stampResolution(tx, row, { status: "fulfilled", resolution: "grant" });
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "fulfillContactRequestByGrant",
    () => publishMaterialRequestResolvedNotifications(db, written.id, channels),
  );
  return { request: written, notifications, notificationsPublished };
}

const declineNoteSchema = z.string().trim().min(1).max(MATERIAL_REQUEST_NOTE_MAX_LENGTH);

/**
 * Answer one open request by declining: the same guards, then the status
 * flip `open → declined` + `resolved_at` + the optional candidate-authored
 * `decline_note` ONLY — deliberately NO consent event (a decline is the
 * request's state, never a consent verb; the ADR-0159 stream vocabulary is
 * untouched) and no policy change. A declined declaration never regenerates
 * (the declaration unique — ADR-0109). AFTER commit, publishes
 * `material_request_resolved` to the employer side.
 */
export async function declineMaterialRequest(
  db: AnyDb,
  input: { requestId: string; actorPersonId: string; note?: string },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<AnswerMaterialRequestResult> {
  if (!UUID_PATTERN.test(input.requestId) || !UUID_PATTERN.test(input.actorPersonId)) {
    refuse("request_not_found");
  }
  const note = input.note === undefined ? undefined : declineNoteSchema.parse(input.note);
  const written = await withTransaction(db, async (tx) => {
    const row = await requireOpenRequestForSubject(
      tx,
      input.requestId,
      input.actorPersonId,
      "declined",
    );
    return await stampResolution(tx, row, {
      status: "declined",
      ...(note !== undefined && { declineNote: note }),
    });
  });
  const { notifications, notificationsPublished } = await publishNotificationsBestEffort(
    "declineMaterialRequest",
    () => publishMaterialRequestResolvedNotifications(db, written.id, channels),
  );
  return { request: written, notifications, notificationsPublished };
}

/**
 * Publish (or re-publish) a resolved request's employer-side
 * `material_request_resolved` per its CURRENT committed state — the notify
 * step of both answer verbs, exported as the retry path. Recipient: the
 * filing staff member when the ask was adhoc and its requester still stands;
 * otherwise (declaration rows, erased requesters) the full-staff audience —
 * the full-staff fan-out shape, including the assignee-only
 * intersection. An ask filed on the agreed terms (ADR-0229) follows its
 * seat: its full-staff audience is the staff the seat exists for
 * (`agreementSeatRecipientSql`) — the whole non-evaluator staff where the
 * terms were agreed while the chat was on a job everyone sees. An open row
 * publishes nothing.
 */
export async function publishMaterialRequestResolvedNotifications(
  db: AnyDb,
  requestId: string,
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<PublishNotificationResult[]> {
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ request: materialRequests, assigneeOnly: jobs.assigneeOnly })
      .from(materialRequests)
      .leftJoin(jobs, eq(jobs.id, materialRequests.jobId))
      .where(eq(materialRequests.id, requestId))
      .limit(1);
    if (row === undefined) {
      throw new RangeError("no such material request");
    }
    const { request } = row;
    if (request.status === "open" || request.resolution === "delegation") return [];
    const recipients: string[] = [];
    if (request.requestedByPersonId !== null) {
      const [requester] = await tx
        .select({ subjectToken: persons.subjectToken })
        .from(persons)
        .where(eq(persons.id, request.requestedByPersonId))
        .limit(1);
      if (requester !== undefined) recipients.push(requester.subjectToken);
    }
    if (recipients.length === 0) {
      const members = await tx
        .selectDistinct({ recipientToken: persons.subjectToken })
        .from(orgMemberships)
        .innerJoin(persons, eq(persons.id, orgMemberships.personId))
        .where(
          and(
            eq(orgMemberships.organizationId, request.organizationId),
            sql`${orgMemberships.role} <> 'evaluator'`,
            row.assigneeOnly === true && request.jobId !== null
              ? jobAssigneeRecipientSql({
                  organizationId: sql`${request.organizationId}`,
                  jobId: sql`${request.jobId}`,
                  recipientToken: sql`${persons.subjectToken}`,
                })
              : undefined,
            request.agreementId === null
              ? undefined
              : agreementSeatRecipientSql({
                  organizationId: request.organizationId,
                  agreementId: sql`${request.agreementId}::uuid`,
                  recipientPersonId: sql`${persons.id}`,
                  recipientToken: sql`${persons.subjectToken}`,
                }),
          ),
        );
      recipients.push(...members.map((member) => member.recipientToken));
    }
    const results: PublishNotificationResult[] = [];
    for (const recipientToken of recipients) {
      results.push(
        await publishNotification(
          tx,
          {
            schemaVersion: NOTIFICATION_EVENT_VERSION,
            kind: "material_request_resolved",
            organizationId: request.organizationId,
            recipientToken,
            addressedTo: "staff",
            subject: seatNotificationSubject(seatOf(request)),
            dedupeKey: `material_request:${request.id}:resolved`,
            occurredAt: request.resolvedAt ?? request.createdAt,
          },
          channels,
        ),
      );
    }
    return results;
  });
}

/**
 * Whether the pair has a relationship container to ask under — the employer
 * room's gate for the request hand (the same probe {@link fileMaterialRequest}
 * refuses `no_relationship` on, so the hand never renders where filing would
 * refuse). A garbage ref is `false`, indistinguishable from no relationship.
 */
export async function pairHasMaterialRelationship(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string; personId: string },
): Promise<boolean> {
  return await seatHasMaterialRelationship(db, context, {
    seat: { kind: "job", jobId: input.jobId },
    personId: input.personId,
  });
}

/**
 * {@link pairHasMaterialRelationship} on either seat (ADR-0229): the job's
 * candidacy, or the candidacy on the agreed terms — the container the
 * seat-keyed readers (`get_pipeline_candidacy`, `get_employer_thread`) ask
 * under. A garbage ref is `false`, indistinguishable from no relationship.
 */
export async function seatHasMaterialRelationship(
  db: AnyDb,
  context: DisclosureContext,
  input: { seat: RequisitionSeat; personId: string },
): Promise<boolean> {
  if (!UUID_PATTERN.test(seatRef(input.seat)) || !UUID_PATTERN.test(input.personId)) return false;
  return await withTransaction(db, async (tx) =>
    pairHasRelationship(tx, context, input.seat, input.personId),
  );
}

/** One shelf material with its share standing toward the context organization. */
export interface PairMaterialShareState {
  id: string;
  label: string;
  kind: MaterialDisclosureSourceKind;
  /**
   * Only a recorded share opens the material to this organization. A policy alone cannot
   * establish access. Distinguish an explicit withdrawal from a missing record.
   */
  state: "granted" | "withdrawn" | "none";
  /**
   * Whether the row can be shared — as a request's answer or by "share now".
   * False for a row with nothing to hand over (`isDeliverableMaterial`),
   * which the gates turn away; such a row is in this list only because a
   * share toward this company is already on record, still the person's
   * record and still theirs to withdraw.
   */
  canShare: boolean;
}

/**
 * The candidate room's material state list: the person's OWN
 * deliverable shelf rows — plus any undeliverable row that already carries a
 * share record toward this organization — with their share record toward it. The policy and
 * the pair's reached milestone are not read:
 * what will open next lives on /privacy's automatic sharing summary, and the room
 * says only what is open now. The person's own view — never an employer
 * read; URL/LAPRAS rows never appear.
 */
export async function listMaterialShareStatesForPair(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
): Promise<PairMaterialShareState[]> {
  if (!UUID_PATTERN.test(personId)) return [];
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return [];
    const materials = await listShareableKindMaterials(tx, personId);
    if (materials.length === 0) return [];
    const events = await tx
      .select()
      .from(materialConsentRecords)
      .where(eq(materialConsentRecords.personToken, person.subjectToken));
    const consent = resolveMaterialConsentState(events.map(toMaterialConsentEvent));
    return materials.flatMap((material): PairMaterialShareState[] => {
      const companyState = consent.get(material.id)?.companies.get(context.organizationId);
      if (!material.deliverable) {
        // Nothing to hand over: the row is here only as the record of a share
        // the person already has toward this company.
        if (companyState === undefined) return [];
        return [
          {
            id: material.id,
            label: material.label,
            kind: material.kind,
            state: companyState,
            canShare: false,
          },
        ];
      }
      return [
        {
          id: material.id,
          label: material.label,
          kind: material.kind,
          state: companyState ?? "none",
          canShare: true,
        },
      ];
    });
  });
}

/** One material request as both room faces read it (the pair-scoped state list). */
export interface PairMaterialRequestEntry {
  id: string;
  /** The seat's job; null on an agreement seat (ADR-0229, `material_requests_seat_check`). */
  jobId: string | null;
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
  origin: MaterialRequestOrigin;
  kind: MaterialRequestKind;
  detail: string | null;
  stage: JobMaterialStage | null;
  note: string | null;
  status: MaterialRequestStatus;
  resolution: MaterialRequestResolution | null;
  /** The candidate's word accompanying a decline; null otherwise. */
  declineNote: string | null;
  /**
   * The material a `grant` resolution shared (`profile_import_sources.id`); null on
   * delegation, subject-kind and unresolved rows. Kept
   * after the material's deletion (no FK — the recorded sharing fact).
   */
  resolvedMaterialId: string | null;
  /** That material's current label, read-time leftJoin; null once deleted or when no material answered. */
  resolvedMaterialLabel: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

/**
 * The pair's material requests, latest first — the room's state list on both
 * faces (the employer sees its own asks and their outcomes — a visible
 * decline is itself a safeguard against repeated requests; the candidate sees what this
 * company asked). Bounded by construction (one pair), ADR-0100's keyed
 * shape. A garbage/foreign ref yields `[]` — no oracle beyond what the
 * room read already answered.
 */
export async function listMaterialRequestsForPair(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string; personId: string },
): Promise<PairMaterialRequestEntry[]> {
  return await listMaterialRequestsForSeat(db, context, {
    seat: { kind: "job", jobId: input.jobId },
    personId: input.personId,
  });
}

/**
 * {@link listMaterialRequestsForPair} on either seat (ADR-0229): the asks
 * filed under the job, or under the agreed terms (the offer's name ask on an
 * agreement seat) — one query, the seat picking the column. Same order, same
 * garbage/foreign posture.
 */
export async function listMaterialRequestsForSeat(
  db: AnyDb,
  context: DisclosureContext,
  input: { seat: RequisitionSeat; personId: string },
): Promise<PairMaterialRequestEntry[]> {
  const { seat } = input;
  if (!UUID_PATTERN.test(seatRef(seat)) || !UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) =>
    tx
      .select({
        id: materialRequests.id,
        jobId: materialRequests.jobId,
        agreementId: materialRequests.agreementId,
        origin: materialRequests.origin,
        kind: materialRequests.kind,
        detail: materialRequests.detail,
        stage: materialRequests.stage,
        note: materialRequests.note,
        status: materialRequests.status,
        resolution: materialRequests.resolution,
        declineNote: materialRequests.declineNote,
        resolvedMaterialId: materialRequests.resolvedMaterialId,
        resolvedMaterialLabel: profileImportSources.label,
        createdAt: materialRequests.createdAt,
        resolvedAt: materialRequests.resolvedAt,
      })
      .from(materialRequests)
      // No FK on resolved_material_id: a deleted material leaves the id and a null label.
      .leftJoin(
        profileImportSources,
        eq(profileImportSources.id, materialRequests.resolvedMaterialId),
      )
      .where(
        and(
          eq(materialRequests.organizationId, context.organizationId),
          seat.kind === "job"
            ? eq(materialRequests.jobId, seat.jobId)
            : eq(materialRequests.agreementId, seat.agreementId),
          eq(materialRequests.personId, input.personId),
        ),
      )
      .orderBy(desc(materialRequests.createdAt), desc(materialRequests.id)),
  );
}

/** The pair's material now-state as the pipeline row summarizes it. */
export interface PairMaterialStatusSummary {
  /** An open ask is awaiting the candidate. */
  open: boolean;
  /** A declined round exists — the visible breakwater (ADR-0163 principle 5). */
  declined: boolean;
  /** The ADR-0159 gate opens at least one material toward this organization right now — the room list's own gate. */
  disclosed: boolean;
  /**
   * The earliest declared milestone stage expected to be satisfied windlessly
   * on reach (scheduled to open): the pair has not reached it, and the delegation
   * boundary already covers it. Null when the posting declares nothing or no
   * declaration qualifies; `application` never qualifies (below every
   * milestone, so no standing policy can cover it).
   */
  scheduledStage: JobMaterialStage | null;
}

/**
 * The pipeline rows' material glance: one bounded summary per
 * shown person — the request now-state from ONE batch over
 * `material_requests_pair_idx`, the disclosed bit through the SAME gate core
 * the room's material list serves from ({@link discloseableMaterialIds} — the
 * two must never drift), and the opening forecast from the posting's declared
 * materials against reach × delegation boundary (one
 * `resolveMaterialMilestone` + {@link disclosureBoundary} per person, skipped
 * entirely for a declaration-less posting). Reads only — staff see the status
 * without having to send a reminder. Every valid person id gets an entry (an all-false summary is
 * indistinguishable from an unknown person — no existence oracle); a
 * cross-organization or garbage job yields request-less, forecast-less
 * summaries through the pair axis itself.
 */
export async function summarizePairMaterialStatusForJob(
  db: AnyDb,
  context: DisclosureContext,
  input: { jobId: string; personIds: readonly string[] },
): Promise<Map<string, PairMaterialStatusSummary>> {
  const summaries = new Map<string, PairMaterialStatusSummary>();
  const personIds = [...new Set(input.personIds)].filter((id) => UUID_PATTERN.test(id));
  if (!UUID_PATTERN.test(input.jobId) || personIds.length === 0) return summaries;
  return await withTransaction(db, async (tx) => {
    const requestRows = await tx
      .select({ personId: materialRequests.personId, status: materialRequests.status })
      .from(materialRequests)
      .where(
        and(
          eq(materialRequests.organizationId, context.organizationId),
          eq(materialRequests.jobId, input.jobId),
          inArray(materialRequests.personId, personIds),
        ),
      );
    const [job] = await tx
      .select({ posting: jobs.posting })
      .from(jobs)
      .where(and(eq(jobs.id, input.jobId), eq(jobs.organizationId, context.organizationId)))
      .limit(1);
    // Forecast candidates: every declared stage is a milestone.
    const declaredMilestones = (job?.posting.materialRequirements ?? []).map(
      (declaration) => declaration.stage,
    );
    for (const personId of personIds) {
      const open = requestRows.some((row) => row.personId === personId && row.status === "open");
      const declined = requestRows.some(
        (row) => row.personId === personId && row.status === "declined",
      );
      const openIds = await discloseableMaterialIds(tx, context, personId);
      const disclosed = openIds !== null && openIds.size > 0;
      let scheduledStage: MaterialMilestone | null = null;
      if (declaredMilestones.length > 0) {
        const reach = await resolveMaterialMilestone(tx, context, personId);
        const boundary = await disclosureBoundary(tx, context, personId);
        if (boundary !== null) {
          for (const stage of declaredMilestones) {
            // Reached stages belong to the engine (rows), not the forecast;
            // beyond-boundary stages are future decisions, never forecast.
            if (milestoneReachAtLeast(reach, stage) || !milestoneReachAtLeast(stage, boundary))
              continue;
            if (scheduledStage === null || !milestoneReachAtLeast(stage, scheduledStage)) {
              scheduledStage = stage;
            }
          }
        }
      }
      summaries.set(personId, { open, declined, disclosed, scheduledStage });
    }
    return summaries;
  });
}

export const MATERIAL_REQUESTS_PAGE_MAX_LIMIT = 50;

export interface ListMaterialRequestsPageInput {
  status?: MaterialRequestStatus;
  /** Page size, 1..{@link MATERIAL_REQUESTS_PAGE_MAX_LIMIT} — a `RangeError` outside, never a silent clamp. */
  limit: number;
  cursor?: string;
}

/** One row of the person's material-request list, with its display facets. */
export interface MaterialRequestPageEntry extends PairMaterialRequestEntry {
  /** The asking organization's display name (NOT NULL FK — always present). */
  organizationName: string;
  /**
   * The job's title at read time (CASCADE FK — present while a job-seat
   * request exists); null on the agreed terms, which have no posting.
   */
  jobTitle: string | null;
}

export interface MaterialRequestsPage {
  entries: MaterialRequestPageEntry[];
  nextCursor: string | null;
}

interface MaterialRequestsCursorPayload {
  createdAt: string;
  id: string;
}

function encodeMaterialRequestsCursor(payload: MaterialRequestsCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function decodeMaterialRequestsCursor(cursor: string): MaterialRequestsCursorPayload {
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

function isOutOfRangeLimit(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > MATERIAL_REQUESTS_PAGE_MAX_LIMIT;
}

/**
 * THE paged person-axis material-request list (ADR-0100): the person's OWN
 * requests across every organization, keyset-paged in the total order
 * `(created_at DESC, id DESC)`. `material_requests_person_idx` serves the
 * person filter, and the order too when `status` is given. `LIMIT limit+1`
 * detects the next page; the cursor round-trips the boundary's `::text` form
 * and decodes BEFORE `withTransaction`. Display facets ride bounded joins —
 * the organization's name inner, the job's title left, because an ask on the
 * agreed terms (ADR-0229) names no job and still belongs on the person's list
 * — the ask itself already disclosed both to the asked person. The read takes
 * no `DisclosureContext` (a person-owned view, the ADR-0092 posture); a
 * garbage person id yields the empty page, indistinguishable from no
 * requests.
 */
export async function listMaterialRequestsPage(
  db: AnyDb,
  viewer: { personId: string },
  input: ListMaterialRequestsPageInput,
): Promise<MaterialRequestsPage> {
  const { limit, cursor } = input;
  if (isOutOfRangeLimit(limit)) {
    throw new RangeError("limit must be an integer in 1..50");
  }
  // May throw InvalidCursorError — deliberately BEFORE withTransaction, so a
  // refused token never opens a transaction or touches the DB.
  const boundary = cursor === undefined ? null : decodeMaterialRequestsCursor(cursor);
  if (!UUID_PATTERN.test(viewer.personId)) return { entries: [], nextCursor: null };
  return await withTransaction(db, async (tx) => {
    const conditions = [eq(materialRequests.personId, viewer.personId)];
    if (input.status !== undefined) {
      conditions.push(eq(materialRequests.status, input.status));
    }
    if (boundary !== null) {
      // DESC/DESC row-value continuation: strictly after the boundary row.
      conditions.push(
        sql`(${materialRequests.createdAt}, ${materialRequests.id}) < (${boundary.createdAt}::timestamptz, ${boundary.id}::uuid)`,
      );
    }
    const rows = await tx
      .select({
        id: materialRequests.id,
        jobId: materialRequests.jobId,
        agreementId: materialRequests.agreementId,
        origin: materialRequests.origin,
        kind: materialRequests.kind,
        detail: materialRequests.detail,
        stage: materialRequests.stage,
        note: materialRequests.note,
        status: materialRequests.status,
        resolution: materialRequests.resolution,
        declineNote: materialRequests.declineNote,
        resolvedMaterialId: materialRequests.resolvedMaterialId,
        resolvedMaterialLabel: profileImportSources.label,
        createdAt: materialRequests.createdAt,
        resolvedAt: materialRequests.resolvedAt,
        organizationName: organizations.name,
        jobTitle: jobs.title,
        // The µs-precise cursor key — the column's ::text form, never a JS Date.
        createdAtText: sql<string>`${materialRequests.createdAt}::text`,
      })
      .from(materialRequests)
      .innerJoin(organizations, eq(organizations.id, materialRequests.organizationId))
      // The seat's job, when it has one: an agreed-terms row keeps its place
      // on the list with a null title.
      .leftJoin(jobs, eq(jobs.id, materialRequests.jobId))
      // No FK on resolved_material_id: a deleted material leaves the id and a null label.
      .leftJoin(
        profileImportSources,
        eq(profileImportSources.id, materialRequests.resolvedMaterialId),
      )
      .where(and(...conditions))
      .orderBy(desc(materialRequests.createdAt), desc(materialRequests.id))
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
          ? encodeMaterialRequestsCursor({ createdAt: last.createdAtText, id: last.id })
          : null,
    };
  });
}

/** One row of the person's request history with its display facets. */
export interface MaterialRequestHistoryEntry {
  id: string;
  origin: MaterialRequestOrigin;
  kind: MaterialRequestKind;
  detail: string | null;
  stage: JobMaterialStage | null;
  status: MaterialRequestStatus;
  resolution: MaterialRequestResolution | null;
  /** The asking organization's display name (NOT NULL FK — always present). */
  organizationName: string;
  /**
   * The seat (ADR-0229): exactly one of `jobId` / `agreementId` names it —
   * the table's `num_nonnulls = 1` check holds the pair.
   */
  jobId: string | null;
  agreementId: string | null;
  /**
   * The job's title at read time — null on the agreed terms (no job to
   * title); the job seat's CASCADE FK keeps its title present while the
   * request exists.
   */
  jobTitle: string | null;
  createdAt: Date;
  resolvedAt: Date | null;
}

/**
 * The person's whole material-request history, newest first — the /privacy
 * ledger's request series: every round, every organization, all
 * time, in the total order `(created_at DESC, id DESC)`
 * (`material_requests_person_idx` serves the person filter; the sort is the
 * read's own total order). Unpaged by design: rows accrue behind the
 * open-uniqueness and visible-decline breakwaters, the same bound the sibling
 * history reads accept. The `DisclosureContext` anchor deliberately does NOT
 * scope the read (a person-owned view, the ADR-0092 posture); `null` = no
 * such person (garbage and missing are indistinguishable), matching
 * `listMaterialConsentHistoryForPerson`. The ask's note and a decline's word
 * stay OFF this read — they are the rooms' context, not ledger facts. The
 * series carries every seat (ADR-0229): `jobs` joins LEFT so an ask filed on
 * the agreed terms rides as `{ jobId: null, agreementId, jobTitle: null }`
 * beside the job seat's rows.
 */
export async function listMaterialRequestHistoryForPerson(
  db: AnyDb,
  personId: string,
): Promise<MaterialRequestHistoryEntry[] | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ one: persons.id })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return null;
    return await tx
      .select({
        id: materialRequests.id,
        origin: materialRequests.origin,
        kind: materialRequests.kind,
        detail: materialRequests.detail,
        stage: materialRequests.stage,
        status: materialRequests.status,
        resolution: materialRequests.resolution,
        organizationName: organizations.name,
        jobId: materialRequests.jobId,
        agreementId: materialRequests.agreementId,
        jobTitle: jobs.title,
        createdAt: materialRequests.createdAt,
        resolvedAt: materialRequests.resolvedAt,
      })
      .from(materialRequests)
      .innerJoin(organizations, eq(organizations.id, materialRequests.organizationId))
      .leftJoin(jobs, eq(jobs.id, materialRequests.jobId))
      .where(eq(materialRequests.personId, personId))
      .orderBy(desc(materialRequests.createdAt), desc(materialRequests.id));
  });
}
