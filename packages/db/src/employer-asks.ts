import { createHash } from "node:crypto";
import { inThreadTopicPeriodSql, threadTopicPeriodsSql } from "./thread-topics";
import {
  type EmployerThreadDetailOutput,
  type SupportedLocale,
  ACTIVE_CANDIDACY_STATES,
  deriveReportBuckets,
  interviewDraftText,
  type AskResponse,
  type AskSourceRef,
  type DisclosureContext,
  type EmployerAskEntry,
  type EmployerAskRule,
  type EmployerAsks,
  type EmployerFlowStage,
  type EmployerReportEvent,
  type JobBrief,
  hasDeclinePatternDraft,
  employerAskResponseInputSchema,
  employerAsksSchema,
} from "@matchwire/schema";
import { and, eq, gt, gte, inArray, isNotNull, isNull, lte, sql } from "drizzle-orm";
import {
  type JobPostingViewer,
  jobStaffVisibilitySql,
  threadEmployerVoiceSql,
  threadJobVisibleSql,
} from "./job-visibility";
import { type EmployerReportWindowInput, eventsForJobs, flowForJobs } from "./employer-report";
import { foldAgreedChoiceAnswers, interviewChoiceAnswerItems } from "./evaluation-requests";
import { UUID_PATTERN } from "./ids";
import { getJobBrief } from "./job-briefs";
import {
  candidacies,
  employerAskResponses,
  jobs,
  requisitions,
  interviewSlots,
  interviewConfirmations,
  persons,
  threads,
  threadParticipants,
  messages,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * "Next action" is the deterministic employer ask engine and the employer sibling of the candidate ask engine.
 *
 * Read-time evaluation, never a stored ask: {@link asksForJobs}
 * re-derives the entries on every read from the report read model (`eventsForJobs`/`flowForJobs`), the job
 * brief (`getJobBrief`), the decline-answer clusters ({@link declineClustersForJob}), and the injected draft
 * seam ({@link EmployerAskDraftSource} — staff can review a confirmation before sending). The ONLY
 * thing persisted is the organization's response (`employer_ask_responses` — the one WRITER is {@link respondToAsk};
 * CHOKE_WRITE_PROTECTION, ADR-0101).
 *
 * Rule discipline:
 * - Rule selection NEVER calls an LLM — deterministic and explainable ({@link evaluateEmployerAsks} is a PURE
 *   function, table-tested).
 * - No rule repeats a pending decision (an evaluation request or an awaited reply): the decision queue asks for
 *   those, and {@link EmployerAskFacts} does not hold them.
 * - The `salaryLatitude` axis has no rule, because no honest source exists for it.
 * - An ask that cannot name its source does not exist; `source` is non-optional by type.
 *
 * Structurally private: nothing here publishes a notification, records an interest, or writes an impression —
 * the `thread_workstates` / `suggestion_dismissals` posture (the integration test pins the three tables' row
 * counts).
 */

// ---------------------------------------------------------------------------
// The thresholds of the rules
// ---------------------------------------------------------------------------

/** Stage-to-stage percentage threshold below which rate-based rules become eligible. */
export const ASK_RATE_THRESHOLD_PCT = 50;
/**
 * Denominator floor: rate-based rules stay silent below this previous-stage count, avoiding conclusions from a
 * small denominator.
 */
export const ASK_RATE_MIN_PREVIOUS = 3;

/**
 * Decline-cluster floor: `decline_pattern_tell` stays silent until this many DECLINED
 * people share one (aspect, answer). The mock's "busy week" translates to this defect-fact
 * threshold, never to a volume switch — the cluster is the fact, the week is a demo device.
 */
export const ASK_DECLINE_CLUSTER_MIN = 3;

// ---------------------------------------------------------------------------
// The draft seam
// ---------------------------------------------------------------------------

/** One rework draft ref announced by the provider — only the chat needs the text. */
export interface EmployerAskDraftRef {
  jobId: string;
  /** The conversation the draft belongs to (the ask's navigation target). */
  threadId: string;
  /** The draft's identity — a NEW draft is a NEW ask (suppression key). */
  refKey: string;
  /** The source the draft carries (the provider knows why it drafted). */
  source: AskSourceRef;
}

/** The interface of a draft provider. */
export interface EmployerAskDraftSource {
  listDrafts(context: DisclosureContext, jobIds: readonly string[]): Promise<EmployerAskDraftRef[]>;
}

/** For viewers without a staff identity. */
export const EMPTY_EMPLOYER_ASK_DRAFT_SOURCE: EmployerAskDraftSource = {
  async listDrafts() {
    return [];
  },
};

/** Only a confirmation that belongs to this period of the chat can supply a draft.
 * The first confirmation survives cancellation in the report, so match its instant too.
 * Never read a message body, even to decide whether to offer the draft.
 */
async function interviewDrafts(
  db: AnyDb,
  { organizationId }: DisclosureContext,
  viewer: { personId: string | null },
  scope: { threadId: string } | { jobIds: readonly string[]; since?: Date },
  now: Date,
) {
  if (viewer.personId === null) return [];
  const periods = threadTopicPeriodsSql(organizationId, {
    threadIds: sql`SELECT ${threadParticipants.threadId}`,
  });
  return db
    .select({
      slotId: interviewSlots.id,
      jobId: jobs.id,
      threadId: threads.id,
      occurredAt: interviewConfirmations.occurredAt,
      startsAt: interviewSlots.startsAt,
      timeZone: persons.timeZone,
    })
    .from(interviewSlots)
    .innerJoin(persons, eq(persons.id, interviewSlots.confirmedByPersonId))
    .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .innerJoin(jobs, eq(jobs.id, requisitions.jobId))
    .innerJoin(
      interviewConfirmations,
      and(
        eq(interviewConfirmations.candidacyRef, candidacies.id),
        eq(interviewConfirmations.jobId, jobs.id),
        eq(interviewConfirmations.occurredAt, interviewSlots.confirmedAt),
      ),
    )
    .innerJoin(
      threadParticipants,
      and(
        eq(threadParticipants.personId, candidacies.personId),
        eq(threadParticipants.role, "candidate"),
      ),
    )
    .innerJoin(threads, eq(threads.id, threadParticipants.threadId))
    .where(
      and(
        eq(interviewSlots.organizationId, organizationId),
        eq(interviewConfirmations.organizationId, organizationId),
        eq(candidacies.organizationId, organizationId),
        eq(requisitions.organizationId, organizationId),
        eq(jobs.organizationId, organizationId),
        eq(threadParticipants.organizationId, organizationId),
        eq(threads.organizationId, organizationId),
        eq(interviewSlots.confirmedByPersonId, viewer.personId),
        eq(interviewSlots.status, "confirmed"),
        isNull(interviewSlots.cancelledAt),
        gt(interviewSlots.startsAt, now),
        lte(interviewConfirmations.occurredAt, now),
        isNotNull(jobs.publishedAt),
        eq(requisitions.state, "open"),
        inArray(candidacies.state, [...ACTIVE_CANDIDACY_STATES]),
        eq(threads.subjectKind, "job"),
        eq(threads.subjectRef, jobs.id),
        isNull(threads.closedAt),
        jobStaffVisibilitySql(viewer),
        threadJobVisibleSql(viewer, organizationId),
        threadEmployerVoiceSql(viewer),
        "threadId" in scope ? eq(threads.id, scope.threadId) : inArray(jobs.id, [...scope.jobIds]),
        "since" in scope && scope.since
          ? gte(interviewConfirmations.occurredAt, scope.since)
          : undefined,
        sql`EXISTS (
        SELECT 1 FROM ${periods} AS current_topic
        WHERE current_topic.thread_id = ${threads.id}
          AND current_topic.ends_at = 'infinity'
          AND current_topic.opened_at <= ${interviewConfirmations.occurredAt}
          AND NOT EXISTS (
            SELECT 1 FROM ${messages}
            WHERE ${messages.organizationId} = ${organizationId}
              AND ${messages.threadId} = ${threads.id}
              AND ${inThreadTopicPeriodSql("current_topic", messages.createdAt)}
              AND ${messages.createdAt} >= ${interviewConfirmations.occurredAt}
          )
      )`,
      ),
    );
}

function draftKey(slotId: string): string {
  return createHash("sha256").update(`interview-confirmation-draft:${slotId}`).digest("hex");
}

function interviewDraftSource(
  db: AnyDb,
  viewer: JobPostingViewer,
  input: EmployerReportWindowInput,
): EmployerAskDraftSource {
  if (viewer.side !== "staff" || viewer.personId === null) return EMPTY_EMPLOYER_ASK_DRAFT_SOURCE;
  return {
    async listDrafts(context, jobIds) {
      const now = input.now ?? new Date();
      const { windowStart } = deriveReportBuckets({ ...input, now });
      const rows = await interviewDrafts(db, context, viewer, { jobIds, since: windowStart }, now);
      return rows.map(({ slotId, jobId, threadId, occurredAt }) => ({
        refKey: draftKey(slotId),
        jobId,
        threadId,
        source: { type: "event" as const, kind: "interview_confirmed" as const, occurredAt },
      }));
    },
  };
}

/** Viewing the invitation hides it in the report. The draft remains available in the chat. */
export async function getInterviewDraft(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  threadId: string,
  locale: SupportedLocale,
): Promise<EmployerThreadDetailOutput["interviewDraft"]> {
  if (!UUID_PATTERN.test(threadId)) return undefined;
  const [draft] = await interviewDrafts(db, context, viewer, { threadId }, new Date());
  if (!draft) return undefined;
  return {
    body: interviewDraftText(draft.startsAt, locale, draft.timeZone),
    source: { kind: "interview_confirmed", occurredAt: draft.occurredAt.toISOString() },
  };
}

// ---------------------------------------------------------------------------
// The decline-answer cluster: use evaluations of declined candidates
// ---------------------------------------------------------------------------

/**
 * One decline-answer cluster: `count` DECLINED people whose consensus answer
 * (every submitted interview evaluator agreeing, `foldAgreedChoiceAnswers`)
 * shares this (aspect, answer); `from`/`to` are those people's decline
 * instants (`state_changed_at` min/max) — the card's date range.
 */
export interface DeclineAnswerCluster {
  aspect: string;
  answer: string;
  count: number;
  from: Date;
  to: Date;
}

/**
 * Pure cluster fold: group the declined people's agreed answers by
 * (aspect, answer) and count PEOPLE (a person declined twice on the job is
 * one person; the latest decline instant represents them). Deterministic
 * order: count descending, then aspect ascending, then answer ascending —
 * the R3 card order and the tell page's "first cluster".
 */
export function declineAnswerClusters(
  declined: readonly { personId: string; declinedAt: Date }[],
  agreedByPerson: ReadonlyMap<string, readonly { aspect: string; answer: string }[]>,
): DeclineAnswerCluster[] {
  const latestDecline = new Map<string, Date>();
  for (const { personId, declinedAt } of declined) {
    const existing = latestDecline.get(personId);
    if (existing === undefined || declinedAt > existing) latestDecline.set(personId, declinedAt);
  }
  const clusters = new Map<string, DeclineAnswerCluster>();
  for (const [personId, declinedAt] of latestDecline) {
    for (const { aspect, answer } of agreedByPerson.get(personId) ?? []) {
      // Same injective encoding as the entry refKey: a newline INSIDE an
      // aspect must not merge two different (aspect, answer) pairs.
      const key = JSON.stringify([aspect, answer]);
      const cluster = clusters.get(key);
      if (cluster === undefined) {
        clusters.set(key, { aspect, answer, count: 1, from: declinedAt, to: declinedAt });
      } else {
        cluster.count += 1;
        if (declinedAt < cluster.from) cluster.from = declinedAt;
        if (declinedAt > cluster.to) cluster.to = declinedAt;
      }
    }
  }
  return [...clusters.values()].sort((a, b) =>
    a.count !== b.count
      ? b.count - a.count
      : a.aspect < b.aspect
        ? -1
        : a.aspect > b.aspect
          ? 1
          : a.answer < b.answer
            ? -1
            : a.answer > b.answer
              ? 1
              : 0,
  );
}

/**
 * This job's DECLINED candidacies
 * (`state = 'declined'`, joined through the job's seat) folded with the
 * interview evaluation items' agreed choice answers into clusters. Shared by
 * the ask engine ({@link asksForJobs}) and the tell page's draft card, so
 * the proposal and the draft can never disagree about the aggregate.
 * Org-bound; viewer visibility is the calling surface's existing gate.
 */
export async function declineClustersForJob(
  db: AnyDb,
  context: DisclosureContext,
  jobId: string,
): Promise<DeclineAnswerCluster[]> {
  if (!UUID_PATTERN.test(jobId)) return [];
  const declined = await db
    .select({ personId: candidacies.personId, declinedAt: candidacies.stateChangedAt })
    .from(candidacies)
    .innerJoin(
      requisitions,
      and(
        eq(requisitions.id, candidacies.requisitionId),
        eq(requisitions.organizationId, candidacies.organizationId),
      ),
    )
    .where(
      and(
        eq(candidacies.organizationId, context.organizationId),
        eq(requisitions.jobId, jobId),
        eq(candidacies.state, "declined"),
      ),
    );
  if (declined.length === 0) return [];
  const items = await interviewChoiceAnswerItems(db, context, {
    jobId,
    personIds: [...new Set(declined.map((row) => row.personId))],
  });
  return declineAnswerClusters(declined, foldAgreedChoiceAnswers(items));
}

// ---------------------------------------------------------------------------
// Pure evaluation targeted by table tests
// ---------------------------------------------------------------------------

export interface EmployerAskJobFacts {
  jobId: string;
  /** The job's private brief (`getJobBrief`) — `null` = never written. */
  brief: JobBrief | null;
  /** THIS job's in-window events, newest first (the `eventsForJobs` projection). */
  events: readonly EmployerReportEvent[];
  /** The job's flow stages (`flowForJobs` per-job row). */
  stages: readonly EmployerFlowStage[];
  /** The job's decline-answer clusters ({@link declineClustersForJob}). */
  declineClusters: readonly DeclineAnswerCluster[];
}

/** One stored response row (the latest by construction — the UNIQUE key holds one). */
export interface EmployerAskResponseState {
  jobId: string;
  rule: EmployerAskRule;
  refKey: string;
  response: AskResponse;
}

export interface EmployerAskFacts {
  jobs: readonly EmployerAskJobFacts[];
  /** The draft provider's refs. */
  drafts: readonly EmployerAskDraftRef[];
  /** Stored responses for the selected jobs. */
  responses: readonly EmployerAskResponseState[];
}

const stageOf = (
  stages: readonly EmployerFlowStage[],
  stage: EmployerFlowStage["stage"],
): EmployerFlowStage | undefined => stages.find((row) => row.stage === stage);

const eventRef = (event: EmployerReportEvent): AskSourceRef => ({
  type: "event",
  kind: event.kind,
  occurredAt: event.occurredAt,
});

/**
 * Evaluate the rules over already-read facts as a pure function. They fire per job in `EMPLOYER_ASK_RULE_KEYS` order;
 * suppression folds the stored responses in: `none` (fact) and `viewed` (rework) hide the same `(jobId, rule,
 * refKey)` for good, while `have`/`later` never hide. `have` means writing the fact removes the firing condition;
 * `later` allows the ask to reappear. An ask whose firing condition is gone disappears with NO response at all — nothing is stored about
 * it.
 */
export function evaluateEmployerAsks(facts: EmployerAskFacts): EmployerAsks {
  const suppressed = new Set(
    facts.responses
      .filter((row) => row.response === "none" || row.response === "viewed")
      .map((row) => `${row.jobId}|${row.rule}|${row.refKey}`),
  );
  const items: EmployerAskEntry[] = [];
  const push = (entry: EmployerAskEntry) => {
    if (!suppressed.has(`${entry.jobId}|${entry.rule}|${entry.refKey}`)) items.push(entry);
  };

  for (const job of facts.jobs) {
    const { jobId, brief, events, stages } = job;
    const latestEvent = events[0];

    // ---- tell_unwritten (fact): both fields blank × at least one event in the window ---------------
    const tellUnwritten =
      (brief?.meetCriteria ?? null) === null &&
      (brief?.talkingPoints ?? null) === null &&
      latestEvent !== undefined;
    if (tellUnwritten) {
      push({
        rule: "tell_unwritten",
        kind: "fact",
        jobId,
        source: eventRef(latestEvent),
        input: { kind: "tell", jobId },
        refKey: "",
      });
    }

    // Emit at most one fact request for the same job-brief field; tell_unwritten takes priority.
    if (!tellUnwritten) {
      // ---- interview_criteria_gap (fact): confirmed interview or interviewing transition × meet criteria empty ----
      const interviewEvent = events.find(
        (event) =>
          event.kind === "interview_confirmed" ||
          (event.kind === "transition" && event.toState === "interviewing"),
      );
      if (interviewEvent !== undefined && (brief?.meetCriteria ?? null) === null) {
        push({
          rule: "interview_criteria_gap",
          kind: "fact",
          jobId,
          source: eventRef(interviewEvent),
          input: { kind: "tell", jobId },
          refKey: "",
        });
      }

      // ---- reply_rate_talking_points (fact): low interested→replied rate × talking points empty -------
      const interested = stageOf(stages, "interested");
      const replied = stageOf(stages, "replied");
      if (
        replied !== undefined &&
        replied.rateFromPrevious !== null &&
        replied.rateFromPrevious < ASK_RATE_THRESHOLD_PCT &&
        (interested?.count ?? 0) >= ASK_RATE_MIN_PREVIOUS &&
        (brief?.talkingPoints ?? null) === null
      ) {
        push({
          rule: "reply_rate_talking_points",
          kind: "fact",
          jobId,
          source: {
            type: "flow",
            from: "interested",
            to: "replied",
            ratePct: replied.rateFromPrevious,
          },
          input: { kind: "tell", jobId },
          refKey: "",
        });
      }
    }

    // ---- interview_rate_slots (fact): applied → interviewing low rate -------------
    const applied = stageOf(stages, "applied");
    const interviewing = stageOf(stages, "interviewing");
    if (
      interviewing !== undefined &&
      interviewing.rateFromPrevious !== null &&
      interviewing.rateFromPrevious < ASK_RATE_THRESHOLD_PCT &&
      (applied?.count ?? 0) >= ASK_RATE_MIN_PREVIOUS
    ) {
      push({
        rule: "interview_rate_slots",
        kind: "fact",
        jobId,
        source: {
          type: "flow",
          from: "applied",
          to: "interviewing",
          ratePct: interviewing.rateFromPrevious,
        },
        input: { kind: "pipeline", jobId },
        refKey: "",
      });
    }

    // ---- agent_draft (rework): only when the draft provider returns a draft ref --------------------
    for (const draft of facts.drafts) {
      if (draft.jobId !== jobId) continue;
      push({
        rule: "agent_draft",
        kind: "rework",
        jobId,
        source: draft.source,
        input: { kind: "thread", threadId: draft.threadId },
        refKey: draft.refKey,
      });
    }

    // ---- decline_pattern_tell (rework): declined candidates share an answer missing from the brief ----
    // Clusters arrive in the fold's deterministic order (count desc → aspect →
    // answer); EVERY qualifying cluster is a card candidate — the existing
    // (job, rule, refKey) suppression is the dedupe, never a per-job cap. A
    // draft line already present in the decline criteria is a learning already written:
    // silence, with no response row (ADR-0160 rule 2).
    for (const cluster of job.declineClusters) {
      if (cluster.count < ASK_DECLINE_CLUSTER_MIN) continue;
      if (hasDeclinePatternDraft(brief?.declineCriteria, cluster)) continue;
      push({
        rule: "decline_pattern_tell",
        kind: "rework",
        jobId,
        source: {
          type: "records",
          aspect: cluster.aspect,
          answer: cluster.answer,
          count: cluster.count,
          from: cluster.from,
          to: cluster.to,
        },
        input: { kind: "tell", jobId },
        // Same pattern = same card; a NEW pattern is a NEW card. JSON-array
        // encoded: the refKey rides a multipart form round-trip, which
        // normalizes a raw \n to \r\n (measured — a newline separator would
        // desynchronize the stored key from the engine's suppression key),
        // and JSON escaping also keeps two (aspect, answer) pairs from ever
        // colliding on embedded separators.
        refKey: JSON.stringify([cluster.aspect, cluster.answer]),
      });
    }
  }

  return employerAsksSchema.parse({ items });
}

// ---------------------------------------------------------------------------
// Read facts and apply the pure evaluation.
// ---------------------------------------------------------------------------

/**
 * The ask read combines the report window shape and reads (`eventsForJobs`/`flowForJobs`), the job brief, the
 * draft provider, and the stored responses, folded through {@link evaluateEmployerAsks}. `eventsForJobs` is
 * called PER JOB — the report's merged cross-job cap (`REPORT_EVENTS_MAX`) must not couple one job's asks to
 * another job's volume (evicting a quiet job's in-window event because of a busy sibling would make asks
 * appear or disappear with the filter selection). The per-job newest-N projection stays: a source older than
 * N events is a stale source by the report's own measure. Nothing is written; the asks are derived per read and
 * disappear when their firing condition does (the field is filled or the window rolls) — with or without a
 * response.
 */
export async function asksForJobs(
  db: AnyDb,
  context: DisclosureContext,
  viewer: JobPostingViewer,
  input: EmployerReportWindowInput,
  draftSource: EmployerAskDraftSource = interviewDraftSource(db, viewer, input),
): Promise<EmployerAsks> {
  const [eventsPerJob, flow, drafts, briefs, clustersPerJob, responseRows] = await Promise.all([
    Promise.all(
      input.jobIds.map((jobId) =>
        eventsForJobs(db, context, viewer, { ...input, jobIds: [jobId] }),
      ),
    ),
    flowForJobs(db, context, viewer, input),
    draftSource.listDrafts(context, input.jobIds),
    Promise.all(input.jobIds.map((jobId) => getJobBrief(db, context, jobId))),
    Promise.all(input.jobIds.map((jobId) => declineClustersForJob(db, context, jobId))),
    withTransaction(db, (tx) =>
      tx
        .select({
          jobId: employerAskResponses.jobId,
          rule: employerAskResponses.rule,
          refKey: employerAskResponses.refKey,
          response: employerAskResponses.response,
        })
        .from(employerAskResponses)
        .where(
          and(
            eq(employerAskResponses.organizationId, context.organizationId),
            inArray(employerAskResponses.jobId, [...input.jobIds]),
          ),
        ),
    ),
  ]);

  const stagesByJob = new Map(flow.jobs.map((job) => [job.jobId, job.stages]));
  return evaluateEmployerAsks({
    jobs: input.jobIds.map((jobId, index) => ({
      jobId,
      brief: briefs[index] ?? null,
      events: eventsPerJob[index]?.items ?? [],
      stages: stagesByJob.get(jobId) ?? [],
      declineClusters: clustersPerJob[index] ?? [],
    })),
    drafts,
    responses: responseRows,
  });
}

// ---------------------------------------------------------------------------
// The one response writer
// ---------------------------------------------------------------------------

export type EmployerAskRefusalReason = "job_not_found";

/** Typed refusal — zero writes. `job_not_found` is ONE indistinguishable answer for every invisible job (no existence oracle). */
export class EmployerAskRefusedError extends Error {
  override name = "EmployerAskRefusedError";
  constructor(
    readonly reason: EmployerAskRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

export interface RespondToAskInput {
  jobId: string;
  rule: EmployerAskRule;
  /** The ask's suppression identity — omitted = `''` (the fact rules' key). */
  refKey?: string;
  response: AskResponse;
}

/**
 * Record "Exists", "None", "Later", or "Draft seen" as the one writer of `employer_ask_responses`. Latest-wins
 * upsert on
 * `(organization, job, rule, refKey)`; kind-incoherent responses and unknown rules are parse-rejected BEFORE any read
 * (`employerAskResponseInputSchema`, ADR-0065). An invisible job (nonexistent, cross-organization, garbage id) is ONE
 * indistinguishable `job_not_found` refusal, zero writes. Publishes NOTHING: no notification, no interest, no
 * impression — the response is private organization working state.
 */
export async function respondToAsk(
  db: AnyDb,
  context: DisclosureContext,
  viewer: { personId: string | null },
  input: RespondToAskInput,
): Promise<void> {
  const parsed = employerAskResponseInputSchema.parse({
    rule: input.rule,
    refKey: input.refKey ?? "",
    response: input.response,
  });
  await withTransaction(db, async (tx) => {
    if (!UUID_PATTERN.test(input.jobId)) {
      throw new EmployerAskRefusedError("job_not_found", "no such job in this organization");
    }
    const [job] = await tx
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(
          eq(jobs.id, input.jobId),
          eq(jobs.organizationId, context.organizationId),
          // ADR-0149: a forged response against an invisible job refuses
          // exactly like a missing one (no write-path existence oracle).
          jobStaffVisibilitySql(viewer),
        ),
      )
      .limit(1);
    const invalidDraft =
      parsed.rule === "agent_draft" &&
      !(await interviewDrafts(tx, context, viewer, { jobIds: [input.jobId] }, new Date())).some(
        (row) => draftKey(row.slotId) === parsed.refKey,
      );
    if (job === undefined || invalidDraft) {
      throw new EmployerAskRefusedError("job_not_found", "no such job in this organization");
    }
    await tx
      .insert(employerAskResponses)
      .values({
        organizationId: context.organizationId,
        jobId: input.jobId,
        rule: parsed.rule,
        refKey: parsed.refKey,
        response: parsed.response,
      })
      .onConflictDoUpdate({
        target: [
          employerAskResponses.organizationId,
          employerAskResponses.jobId,
          employerAskResponses.rule,
          employerAskResponses.refKey,
        ],
        set: { response: parsed.response },
      });
  });
}
