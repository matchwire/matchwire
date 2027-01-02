import { UUID_PATTERN } from "./ids";
import { type JobPostingViewer, jobVisibilityCondition } from "./job-visibility";
import {
  type CandidacyState,
  canTransitionRequisition,
  type DisclosureContext,
  type RequisitionState,
  requisitionStateSchema,
  TERMINAL_CANDIDACY_STATES,
} from "@matchwire/schema";
import { and, asc, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import { CandidacyRefusedError, priorEmploymentFor } from "./candidacies";
import { announceListing, appendJobPublicationEvent } from "./job-publication-outbox";
import {
  candidateDisplayName,
  resolveCandidateIdentitiesByPersonIds,
  resolveCandidateIdentityForOrganization,
} from "./candidate-visibility";
import {
  agreements,
  jobStaffAssignments,
  candidacies,
  type CandidacyTransition,
  candidacyTransitions,
  employments,
  type InterviewSlot,
  interviewSlots,
  jobs,
  persons,
  type Requisition,
  requisitions,
} from "./schema";
import { openedOnlyToBeEndedSql } from "./opened-to-end";
import { readAgreementSeatAs } from "./seat-staff";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

const ENDED_CANDIDACIES_PAGE_MAX_LIMIT = 100;

/**
 * The employer pipeline surface: organization-scoped read models over the candidacy
 * seam, plus the explicit requisition lifecycle writer. Every read takes the
 * mandatory `DisclosureContext` and has no existence oracle: nonexistent, cross-organization,
 * and garbage ids are indistinguishable (`[]` / `null`). Pipeline reads log
 * no impressions because this is operational data, not ranked exposure. The
 * MCP pipeline pair reuses these unchanged.
 */

/** Zero-filled per-state counts — compile-time exhaustive over the 8 states. */
function zeroCounts(): Record<CandidacyState, number> {
  return {
    applied: 0,
    screening_passed: 0,
    interviewing: 0,
    offered: 0,
    accepted: 0,
    converted: 0,
    withdrawn: 0,
    declined: 0,
  };
}

/** One row of the organization's per-job funnel overview. */
export interface JobPipelineSummary {
  jobId: string;
  title: string;
  /** Published ⇔ true (ADR-0082 visibility fact). */
  published: boolean;
  /** The seat's lifecycle state; an absent requisition row is the implicit `open` (ADR-0089). */
  requisitionState: RequisitionState;
  /** Candidacy counts by state, zero-filled over all 8 states. */
  counts: Record<CandidacyState, number>;
  /** Staff-side confidentiality flag (ADR-0149) — staff faces only. */
  assigneeOnly: boolean;
  /** The viewer holds this job's `owner` assignment (the /jobs mine axis). */
  viewerIsOwner: boolean;
  /** The viewer holds ANY of this job's assignments (both roles equal) — the chip axis. */
  viewerIsAssignee: boolean;
}

/**
 * Per-job pipeline summaries for the organization's jobs that the viewer may see: title, published flag,
 * requisition state (absent row = implicit `open`), and zero-filled candidacy counts by state.
 *
 * Also accepts a {@link Transaction}: the job-ledger read model projects its four stages from these counts
 * inside its transaction, so the ledger never grows an independent aggregation that could disagree.
 */
export async function listJobPipelineSummaries(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  viewer: JobPostingViewer,
): Promise<JobPipelineSummary[]> {
  return await withTransaction(db, async (tx) => {
    // The viewer's own assignment flags ride the same statement: SQL-derived so the /jobs mine
    // filter and counts never rebuild
    // them app-side. Non-staff and person-less viewers read false.
    const viewerPersonId = viewer.side === "staff" ? viewer.personId : null;
    const viewerAssignment = (roleFilter?: "owner") =>
      viewerPersonId === null
        ? sql<boolean>`false`
        : sql<boolean>`EXISTS (
            SELECT 1 FROM ${jobStaffAssignments}
            WHERE ${jobStaffAssignments.organizationId} = ${context.organizationId}
              AND ${jobStaffAssignments.jobId} = ${jobs.id}
              AND ${jobStaffAssignments.personId} = ${viewerPersonId}${
                roleFilter === undefined
                  ? sql``
                  : sql` AND ${jobStaffAssignments.role} = ${roleFilter}`
              }
          )`;
    const jobRows = await tx
      .select({
        jobId: jobs.id,
        title: jobs.title,
        publishedAt: jobs.publishedAt,
        requisitionState: requisitions.state,
        assigneeOnly: jobs.assigneeOnly,
        viewerIsOwner: viewerAssignment("owner"),
        viewerIsAssignee: viewerAssignment(),
      })
      .from(jobs)
      .leftJoin(
        requisitions,
        and(
          eq(requisitions.jobId, jobs.id),
          eq(requisitions.organizationId, context.organizationId),
        ),
      )
      // The staff visibility predicate defines the JOB SET here (ADR-0149):
      // the ledger, the switcher, and /jobs all inherit this set, so the
      // four-face equality survives the axis by construction.
      .where(and(eq(jobs.organizationId, context.organizationId), jobVisibilityCondition(viewer)))
      .orderBy(desc(jobs.createdAt), asc(jobs.id));

    const countRows = await tx
      .select({
        jobId: requisitions.jobId,
        state: candidacies.state,
        count: sql<number>`count(*)::int`,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(eq(candidacies.organizationId, context.organizationId))
      .groupBy(requisitions.jobId, candidacies.state);

    const countsByJob = new Map<string, Record<CandidacyState, number>>();
    for (const row of countRows) {
      // An agreement seat's record counts under no job (ADR-0229).
      if (row.jobId === null) continue;
      const counts = countsByJob.get(row.jobId) ?? zeroCounts();
      counts[row.state] = row.count;
      countsByJob.set(row.jobId, counts);
    }

    return jobRows.map((row) => ({
      jobId: row.jobId,
      title: row.title,
      published: row.publishedAt !== null,
      requisitionState: row.requisitionState ?? "open",
      counts: countsByJob.get(row.jobId) ?? zeroCounts(),
      assigneeOnly: row.assigneeOnly,
      viewerIsOwner: row.viewerIsOwner,
      viewerIsAssignee: row.viewerIsAssignee,
    }));
  });
}

/** One candidacy on a job's pipeline board. */
export interface EmployerCandidacyEntry {
  candidacyId: string;
  personId: string;
  /**
   * The applicant's display name under the consent fold (ADR-0200): the real
   * name only while the organization holds an active full grant (the
   * application wrote one; a later withdrawal wins), the pseudonymous handle
   * otherwise.
   */
  personName: string;
  /** The fold's answer this row rendered `personName` at (ADR-0200). */
  identityLevel: "full" | "anonymous";
  state: CandidacyState;
  profileVersion: number | null;
  /** True when the record only logs an end before the company proposed an interview. */
  openedOnlyToBeEnded: boolean;
  appliedAt: Date;
  stateChangedAt: Date;
  /** The UNDECIDED confirmed slot's start, when one exists (at most one per candidacy — decided past slots are the interviews' record, not this board note). */
  confirmedSlotStartsAt: Date | null;
}

/**
 * Every candidacy on a job in `(state_changed_at desc, id)` order. An
 * invisible job — nonexistent, cross-organization, garbage id, or one the
 * staff viewer cannot see (ADR-0149, composed here rather than left to the
 * entrance) — yields `[]`, indistinguishable from a visible job with no
 * candidacies (no oracle).
 */
export async function listCandidaciesForJob(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  jobId: string,
): Promise<EmployerCandidacyEntry[]> {
  if (!UUID_PATTERN.test(jobId)) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        candidacy: candidacies,
        openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
        personName: persons.name,
        confirmedSlotStartsAt: interviewSlots.startsAt,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(
        jobs,
        and(eq(jobs.id, requisitions.jobId), eq(jobs.organizationId, candidacies.organizationId)),
      )
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .leftJoin(
        // The undecided-confirmed predicate keeps this a ≤1-row join (the
        // partial unique): a plain status join would fan the candidacy out
        // once per confirmed slot as past decided slots accumulate.
        interviewSlots,
        and(
          eq(interviewSlots.candidacyId, candidacies.id),
          eq(interviewSlots.status, "confirmed"),
          isNull(interviewSlots.employerVerdict),
        ),
      )
      .where(
        and(
          eq(candidacies.organizationId, context.organizationId),
          eq(requisitions.jobId, jobId),
          jobVisibilityCondition(viewer),
        ),
      )
      .orderBy(desc(candidacies.stateChangedAt), asc(candidacies.id));
    const identities = await resolveCandidateIdentitiesByPersonIds(
      tx,
      context,
      rows.map((row) => row.candidacy.personId),
    );
    return rows.map((row) => {
      const identity = identities.get(row.candidacy.personId);
      return {
        candidacyId: row.candidacy.id,
        personId: row.candidacy.personId,
        personName: candidateDisplayName(identity, row.candidacy.personId, row.personName),
        identityLevel: identity?.level ?? "anonymous",
        state: row.candidacy.state,
        profileVersion: row.candidacy.profileVersion,
        openedOnlyToBeEnded: row.openedOnlyToBeEnded,
        appliedAt: row.candidacy.appliedAt,
        stateChangedAt: row.candidacy.stateChangedAt,
        confirmedSlotStartsAt: row.confirmedSlotStartsAt ?? null,
      };
    });
  });
}

/** How a terminal candidacy ended — the three no-outgoing-edge states. */
export type EndedCandidacyState = (typeof TERMINAL_CANDIDACY_STATES)[number];

/** One row of a job's ended-candidacy history (the room's collapsed lens). */
export interface EndedCandidacyEntry {
  candidacyId: string;
  /** The person — the row's key for the interview evaluation reading line. */
  personId: string;
  /** The applicant's display name under the consent fold (ADR-0200) — the handle below full. */
  personName: string;
  endState: EndedCandidacyState;
  /** The final transition time (`state_changed_at` — terminal, so last). */
  endedAt: Date;
}

export interface EndedCandidaciesPage {
  entries: EndedCandidacyEntry[];
  /** Every ended candidacy of the job, counted in the page's transaction under the page's own predicate and joins. */
  total: number;
}

export interface ListEndedCandidaciesForJobInput {
  jobId: string;
  /** Page cap (default 20), refused outside `1..100` before the database is touched. */
  limit?: number;
  /** Rows to skip — the numbered pager's `(page - 1) × limit`; absent = 0. */
  offset?: number;
}

function isOutsidePageCapRange(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > ENDED_CANDIDACIES_PAGE_MAX_LIMIT;
}

/**
 * A job's TERMINAL candidacies (converted/withdrawn/declined), newest ended
 * first — the same fold as {@link listCandidaciesForJob} (same joins, same
 * `(state_changed_at DESC, id ASC)` order), narrowed by the schema's
 * `TERMINAL_CANDIDACY_STATES` and paged because a job's history grows
 * without bound. It is an offset page: staff are its only readers and they
 * turn pages by number (ADR-0100). `total` counts the one predicate the page
 * reads, in the same transaction; an `offset` past the end answers no
 * entries and the true `total`. An invisible job — nonexistent,
 * cross-organization, or garbage id — yields the empty page with total 0,
 * indistinguishable from a visible job with no ended candidacies (no oracle).
 */
export async function listEndedCandidaciesForJob(
  db: AnyDb,
  context: DisclosureContext,
  input: ListEndedCandidaciesForJobInput,
): Promise<EndedCandidaciesPage> {
  const limit = input.limit ?? 20;
  if (isOutsidePageCapRange(limit)) {
    throw new RangeError("limit must be an integer in 1..100");
  }
  const offset = input.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new RangeError("offset must be a non-negative integer");
  }
  if (!UUID_PATTERN.test(input.jobId)) return { entries: [], total: 0 };
  return await withTransaction(db, async (tx) => {
    const ended = and(
      eq(candidacies.organizationId, context.organizationId),
      eq(requisitions.jobId, input.jobId),
      inArray(candidacies.state, [...TERMINAL_CANDIDACY_STATES]),
    );
    const [countRow] = await tx
      .select({ total: sql<number>`count(*)::int` })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .where(ended);
    const rows = await tx
      .select({
        candidacyId: candidacies.id,
        personId: candidacies.personId,
        personName: persons.name,
        endState: candidacies.state,
        endedAt: candidacies.stateChangedAt,
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .where(ended)
      .orderBy(desc(candidacies.stateChangedAt), asc(candidacies.id))
      .limit(limit)
      .offset(offset);
    const identities = await resolveCandidateIdentitiesByPersonIds(
      tx,
      context,
      rows.map((row) => row.personId),
    );
    return {
      entries: rows.map((row) => ({
        candidacyId: row.candidacyId,
        personId: row.personId,
        personName: candidateDisplayName(
          identities.get(row.personId),
          row.personId,
          row.personName,
        ),
        // The inArray predicate guarantees terminality; no runtime re-check needed.
        endState: row.endState as EndedCandidacyState,
        endedAt: row.endedAt,
      })),
      total: countRow?.total ?? 0,
    };
  });
}

/**
 * A funnel transition with its actor's display name resolved at read time.
 * `actorName` is null for actor-less rows and after the actor's erasure —
 * the row keeps its fact, the surface never invents a name.
 */
type EmployerCandidacyTransition = CandidacyTransition & { actorName: string | null };

/**
 * The employer detail view: the entry plus its seat, timeline,
 * and slots. The seat is a job or the agreed terms (ADR-0229): on an
 * agreement seat the job fields are null, `jobPublished` is false (there is
 * no posting), and `agreementId` / `threadId` name the terms and their chat.
 */
export interface EmployerCandidacyDetail extends EmployerCandidacyEntry {
  /** The applicant's opaque `subject_token`. */
  personToken: string;
  /** The seat's job; null on an agreement seat. */
  jobId: string | null;
  /** The seat's job title; null on an agreement seat. */
  jobTitle: string | null;
  /** Published ⇔ true (ADR-0082 visibility fact); false on an agreement seat, which has no posting. */
  jobPublished: boolean;
  /** The seat's agreed terms; null on a job seat. */
  agreementId: string | null;
  /**
   * The agreement's chat — the agreement seat's room key; null on a job
   * seat, and null for a staff viewer who is on the seat's staff but cannot
   * read that chat (a reference they could not open is not handed out).
   */
  threadId: string | null;
  requisitionState: RequisitionState;
  /** The candidacy's `candidacy_transitions`, oldest first. */
  transitions: EmployerCandidacyTransition[];
  /** The candidacy's slots, `(starts_at, id)` ascending. */
  slots: InterviewSlot[];
  /** The employment this candidacy converted into; `null` before conversion. */
  employment: { startDate: string } | null;
  priorEmployment?: { id: string; startDate: string };
}

/** A detail on a JOB seat — what the job-keyed consumers (the pipeline page, the pipeline tools) read. */
export type JobSeatEmployerCandidacyDetail = EmployerCandidacyDetail & {
  jobId: string;
  jobTitle: string;
};

/**
 * Narrow a detail to its job seat, or `null` on an agreement seat — the ONE
 * place the job-keyed consumers drop the seat they cannot name, so their
 * behaviour stays what the job-only read gave them (the same not-found).
 */
export function jobSeatEmployerDetail(
  detail: EmployerCandidacyDetail,
): JobSeatEmployerCandidacyDetail | null {
  if (detail.jobId === null || detail.jobTitle === null) return null;
  return { ...detail, jobId: detail.jobId, jobTitle: detail.jobTitle };
}

/**
 * One candidacy for the employer detail page, whichever seat it hangs off.
 * Nonexistent, cross-organization, and garbage ids all resolve to the same
 * `null` — one indistinguishable not-found, no existence oracle. A job seat
 * is subject to the viewer's job visibility (ADR-0149); an agreement seat
 * exists for the staff whose page of the agreement's chat holds the terms
 * and their answer, and for the seat's own staff (`readAgreementSeatAs`,
 * ADR-0229) — for anyone else it is the same `null`.
 */
export async function getCandidacyForEmployer(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  candidacyId: string,
): Promise<EmployerCandidacyDetail | null> {
  if (!UUID_PATTERN.test(candidacyId)) return null;
  return await withTransaction(db, async (tx) => {
    // ADR-0149: a candidacy on an assignee-only job the viewer cannot see is
    // the same null as a nonexistent candidacy; a seat on the agreed terms
    // is read through the seat's own rule below.
    const visibility = jobVisibilityCondition(viewer);
    const [row] = await tx
      .select({
        candidacy: candidacies,
        personName: persons.name,
        personToken: persons.subjectToken,
        jobId: requisitions.jobId,
        jobTitle: jobs.title,
        publishedAt: jobs.publishedAt,
        agreementId: requisitions.agreementId,
        threadId: agreements.threadId,
        requisitionState: requisitions.state,
        openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      // The seat's job or its agreed terms — one of the two is there.
      .leftJoin(jobs, eq(jobs.id, requisitions.jobId))
      .leftJoin(agreements, eq(agreements.id, requisitions.agreementId))
      .innerJoin(persons, eq(persons.id, candidacies.personId))
      .where(
        and(
          visibility === undefined ? undefined : or(isNull(requisitions.jobId), visibility),
          eq(candidacies.id, candidacyId),
          eq(candidacies.organizationId, context.organizationId),
        ),
      )
      .limit(1);
    if (row === undefined) return null;
    // The agreement seat's rule (ADR-0229): the chat's readers and the
    // seat's staff. The candidate/engine side carries no staff axis.
    const seat =
      viewer.side === "staff" && row.agreementId !== null
        ? await readAgreementSeatAs(tx, context.organizationId, row.agreementId, viewer)
        : { visible: true, chatReadable: true };
    if (!seat.visible) return null;
    // Resolve the actor's display name in the read (LEFT JOIN, organization-scoped):
    // `actor_token` stays the stored fact; a token without a persons row
    // (actor-less or erased) reads as a null name.
    const transitionRows = await tx
      .select({ transition: candidacyTransitions, actorName: persons.name })
      .from(candidacyTransitions)
      .leftJoin(persons, eq(persons.subjectToken, candidacyTransitions.actorToken))
      .where(
        and(
          eq(candidacyTransitions.organizationId, context.organizationId),
          eq(candidacyTransitions.candidacyId, row.candidacy.id),
        ),
      )
      .orderBy(
        asc(candidacyTransitions.occurredAt),
        asc(candidacyTransitions.createdAt),
        asc(candidacyTransitions.id),
      );
    // The consent fold (ADR-0200): the subject's own acts in the timeline
    // (an application, a withdrawal) carry their name only under an active
    // full grant; staff actors are intra-entity and keep theirs.
    const identity = await resolveCandidateIdentityForOrganization(tx, context, row.personToken);
    const transitions = transitionRows.map((entry) => ({
      ...entry.transition,
      actorName:
        entry.transition.actorToken === row.personToken && entry.actorName !== null
          ? candidateDisplayName(identity, row.candidacy.personId, entry.actorName)
          : entry.actorName,
    }));
    const slots = await tx
      .select()
      .from(interviewSlots)
      .where(
        and(
          eq(interviewSlots.organizationId, context.organizationId),
          eq(interviewSlots.candidacyId, row.candidacy.id),
        ),
      )
      .orderBy(asc(interviewSlots.startsAt), asc(interviewSlots.id));
    // At most one employment per candidacy (`source = 'converted'` iff candidacy_id is set); absent before
    // conversion.
    const [employmentRow] = await tx
      .select({ startDate: employments.startDate })
      .from(employments)
      .where(
        and(
          eq(employments.organizationId, context.organizationId),
          eq(employments.candidacyId, row.candidacy.id),
        ),
      )
      .limit(1);
    const priorEmployment = await priorEmploymentFor(tx, row.candidacy, viewer);
    return {
      ...(priorEmployment && { priorEmployment }),
      candidacyId: row.candidacy.id,
      personId: row.candidacy.personId,
      personName: candidateDisplayName(identity, row.candidacy.personId, row.personName),
      identityLevel: identity.level,
      personToken: row.personToken,
      state: row.candidacy.state,
      profileVersion: row.candidacy.profileVersion,
      appliedAt: row.candidacy.appliedAt,
      stateChangedAt: row.candidacy.stateChangedAt,
      // The board note's slot is the UNDECIDED confirmed one (≤1 by the
      // partial unique) — never a decided past slot from the record.
      confirmedSlotStartsAt:
        slots.find((slot) => slot.status === "confirmed" && slot.employerVerdict === null)
          ?.startsAt ?? null,
      jobId: row.jobId,
      jobTitle: row.jobTitle,
      jobPublished: row.publishedAt !== null,
      agreementId: row.agreementId,
      threadId: seat.chatReadable ? row.threadId : null,
      requisitionState: row.requisitionState,
      openedOnlyToBeEnded: row.openedOnlyToBeEnded,
      transitions,
      slots,
      employment: employmentRow === undefined ? null : { startDate: employmentRow.startDate },
    };
  });
}

/** `from → to` is not an edge of the ADR-0066 requisition lifecycle. */
export class InvalidRequisitionTransitionError extends Error {
  override name = "InvalidRequisitionTransitionError";
  constructor(
    readonly from: RequisitionState,
    readonly to: RequisitionState,
  ) {
    super(`invalid requisition transition: ${from} -> ${to}`);
  }
}

/**
 * The seat's current state for one job of the context's organization, `open`
 * when no seat row exists (the Stage1 implicit seat) — the candidate's own
 * job page reads it to draw the closed or paused face instead of the
 * posting (ADR-0234). A read, never an ensure: it writes no row.
 */
export async function getRequisitionState(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<RequisitionState> {
  if (!UUID_PATTERN.test(jobId)) return "open";
  const [row] = await db
    .select({ state: requisitions.state })
    .from(requisitions)
    .where(
      and(eq(requisitions.organizationId, context.organizationId), eq(requisitions.jobId, jobId)),
    )
    .limit(1);
  return row?.state ?? "open";
}

/**
 * Move a job's seat through the ADR-0066 requisition lifecycle. Ensures the
 * Stage1 implicit
 * requisition row for a visible job (the `ensureCandidacyCore` ensure, same
 * `UNIQUE(organization_id, job_id)` lock); an invisible job — nonexistent,
 * cross-organization, or garbage id — refuses with the indistinguishable
 * `job_not_available`. Validates via `canTransitionRequisition` and updates
 * `requisitions.state` — mutable current-state, no capture row (ADR-0066:
 * requisitions are not capture). Pausing/closing makes the record's opening
 * core refuse `not_accepting` immediately; existing candidacies keep transitioning
 * regardless of seat state.
 */
export async function transitionRequisition(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: { jobId: string; to: RequisitionState; source?: "ui" | "mcp"; operation?: object | null },
): Promise<Requisition> {
  const to = requisitionStateSchema.parse(input.to);
  const result = await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.jobId)) {
      throw new CandidacyRefusedError("job_not_available", "no such job in this organization");
    }
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, input.jobId),
          eq(jobs.organizationId, context.organizationId),
          // ADR-0149: a forged seat transition against an invisible job
          // refuses exactly like a missing one.
          jobVisibilityCondition(viewer),
        ),
      )
      .limit(1);
    if (job === undefined) {
      throw new CandidacyRefusedError("job_not_available", "no such job in this organization");
    }
    // The implicit Stage1 seat (ADR-0089): insert-if-absent under the
    // UNIQUE(organization_id, job_id) lock — same ensure as ensureCandidacyCore.
    await tx
      .insert(requisitions)
      .values({ organizationId: context.organizationId, jobId: input.jobId })
      .onConflictDoNothing();
    const [current] = await tx
      .select()
      .from(requisitions)
      .where(
        and(
          eq(requisitions.organizationId, context.organizationId),
          eq(requisitions.jobId, input.jobId),
        ),
      )
      .limit(1)
      .for("update");
    if (current === undefined) {
      throw new Error("requisition ensure returned no row");
    }
    if (!canTransitionRequisition({ from: current.state, to })) {
      throw new InvalidRequisitionTransitionError(current.state, to);
    }
    const [updated] = await tx
      .update(requisitions)
      .set({ state: to, updatedAt: new Date() })
      .where(eq(requisitions.id, current.id))
      .returning();
    if (updated === undefined) {
      throw new Error("requisition transition updated no row");
    }
    // The seat is an input of the public judgement: one outbox event in this
    // transaction (ADR-0234) — a close removes the URL, a reopen restores it.
    const event = await appendJobPublicationEvent(tx, {
      jobId: input.jobId,
      organizationId: context.organizationId,
    });
    return { updated, event };
  });
  announceListing(db, result.event, viewer, input);
  return result.updated;
}
