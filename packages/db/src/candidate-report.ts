import {
  ACTIVE_CANDIDACY_STATES,
  type AgentActivityKind,
  type CandidateReport,
  candidateProfileSchema,
  candidateReportSchema,
  deriveOpenToSideJob,
  deriveOpenToWork,
  deriveReportBuckets,
  REPORT_EVENTS_MAX,
  REPORT_FUNNEL_STAGES,
  type ReportEvent,
  type ReportFunnelStage,
  type ReportStatus,
  type ReportWindow,
  reportWindowSchema,
  resolveInterestState,
} from "@matchwire/schema";
import { and, eq } from "drizzle-orm";
import { personTokenInTx } from "./candidate-decisions";
import { openedOnlyToBeEndedSql } from "./opened-to-end";
import {
  agentActivityEvents,
  candidacies,
  candidacyTransitions,
  interests,
  interviewSlots,
  persons,
  requisitions,
} from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * The candidate report is one read-time aggregation over existing spines, never a materialized table. A window
 * of at most 6 months × one person keeps every read bounded and person-scoped under ADR-0100, with no
 * full-organization scan.
 *
 * A read-only module: no writer, so no `CHOKE_WRITE_PROTECTION` registration (ADR-0101) — the
 * `agent_activity_events` WRITER lives in `./agent-activity.ts` and is registered there.
 *
 * Stage sources:
 * - `considered` / `frame_matched` — `agent_activity_events` by kind.
 * - `mutual` — `interests` folded per pair by `resolveInterestState` (ADR-0084); established at the LATER of the
 *   two sides' strong `interested` verbs.
 * - `applied` — the person's `candidacies` rows (`applied_at`): ADR-0089 makes `applied` the candidacy's ENTRY
 *   state — the opening core writes NO `candidacy_transitions` row for it. Later state changes stay on
 *   `candidacy_transitions`.
 * - `interview_confirmed` — `interview_slots.status = 'confirmed'` joined through the person's candidacies; the
 *   instant is `responded_at ?? updated_at`; no `confirmed_at` column exists.
 *
 * The stage events feed three readings and nothing else: the in-window flow total (`status`, which also reads
 * whether any dated event fell in the window — flow 0 with events is normal, not quiet), the pair and cohort
 * rollup (`highlight`), and the dated `events`. No count of any stage leaves this module.
 *
 * Disclosure: the PERSON is the whole key — a candidate belongs to no organization (ADR-0070), so the report
 * counts everything they did, with every employer. A missing person (erased, garbage id) yields ONE
 * indistinguishable `null` — no existence oracle (`personTokenInTx`). Display names
 * never resolve here — the UI resolves job titles through the disclosed `getJobPostingsByIds` path.
 */

export interface GetCandidateReportInput {
  /** The person whose report this is (`persons.id` — the session person). */
  personId: string;
  /** The selected window (`"m1"` default in the UI). */
  window: ReportWindow;
  /** IANA zone for the bucket boundaries (the caller passes `persons.time_zone ?? "UTC"`). */
  timeZone: string;
  /** The window's upper bound — injectable for tests (defaults to now). */
  now?: Date;
}

/** One stage-entry occurrence for a pair (person × job). */
interface StageEvent {
  jobId: string;
  occurredAt: Date;
  candidacyId: string | null;
}

/** Per-pair rollup for the cohort fold. */
interface PairRollup {
  firstAt: Date;
  lastAt: Date;
  stagesReached: Set<ReportFunnelStage>;
  candidacyId: string | null;
}

const STAGE_INDEX = new Map<ReportFunnelStage, number>(
  REPORT_FUNNEL_STAGES.map((stage, index) => [stage, index]),
);

/**
 * The report read cuts every reading — the flow behind `status`, cohort entry, events — on the SAME
 * `[windowStart, now]` derived by the pure `deriveReportBuckets`. The market snapshot deliberately does
 * not come from here because it is current and window-free.
 */
export async function getCandidateReport(
  db: AnyDb,
  input: GetCandidateReportInput,
): Promise<CandidateReport | null> {
  const window = reportWindowSchema.parse(input.window);
  const now = input.now ?? new Date();
  const { windowStart } = deriveReportBuckets({
    window,
    now,
    timeZone: input.timeZone,
  });
  const inWindow = (instant: Date): boolean =>
    instant.getTime() >= windowStart.getTime() && instant.getTime() <= now.getTime();

  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return null;

    const [personRow] = await tx
      .select({ resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (personRow === undefined) return null;
    const resume = candidateProfileSchema.parse(personRow.resume);

    // Run queries sequentially on one transaction connection. Read the person's full
    // activity history because cohort membership depends on the earliest entry.
    const agentRows = await tx
      .select({
        kind: agentActivityEvents.kind,
        jobId: agentActivityEvents.jobId,
        occurredAt: agentActivityEvents.occurredAt,
      })
      .from(agentActivityEvents)
      .where(and(eq(agentActivityEvents.personToken, personToken)));
    // Source: interests (ADR-0084) — both directions, folded per pair below.
    const interestRows = await tx
      .select({
        id: interests.id,
        direction: interests.direction,
        kind: interests.kind,
        personToken: interests.personToken,
        jobId: interests.jobId,
        occurredAt: interests.occurredAt,
        createdAt: interests.createdAt,
      })
      .from(interests)
      .where(and(eq(interests.personToken, personToken)));
    // Source: candidacy_transitions (ADR-0089) — ALL transitions feed the events list. The applied ENTRY has
    // no transition row (see the module doc) and comes from `candidacies` below.
    const transitionRows = await tx
      .select({
        id: candidacyTransitions.id,
        candidacyId: candidacyTransitions.candidacyId,
        jobId: candidacyTransitions.jobId,
        toState: candidacyTransitions.toState,
        occurredAt: candidacyTransitions.occurredAt,
      })
      .from(candidacyTransitions)
      .where(and(eq(candidacyTransitions.subjectToken, personToken)));
    // Source: candidacies (ADR-0089) — the applied stage: `applied_at` IS the opening instant, one
    // row per record.
    const candidacyRows = await tx
      .select({
        id: candidacies.id,
        jobId: requisitions.jobId,
        appliedAt: candidacies.appliedAt,
        state: candidacies.state,
        openedOnlyToBeEnded: openedOnlyToBeEndedSql(),
      })
      .from(candidacies)
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(and(eq(candidacies.personId, input.personId)));
    // Source: interview_slots via the person's candidacies — confirmed rows only. Instant =
    // responded_at ?? updated_at — `confirmed_at` does not exist.
    const slotRows = await tx
      .select({
        id: interviewSlots.id,
        candidacyId: interviewSlots.candidacyId,
        jobId: requisitions.jobId,
        respondedAt: interviewSlots.respondedAt,
        updatedAt: interviewSlots.updatedAt,
      })
      .from(interviewSlots)
      .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
      .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
      .where(and(eq(candidacies.personId, input.personId), eq(interviewSlots.status, "confirmed")));

    // Status precondition.
    // Job search intent is the two-axis outward derivation (ADR-0165): a side-job-only
    // person's agent runs, so their report runs too.
    const outward = deriveOpenToWork(resume.mobility) || deriveOpenToSideJob(resume.sideJobDesire);

    const stageEvents: Record<ReportFunnelStage, StageEvent[]> = {
      considered: [],
      frame_matched: [],
      mutual: [],
      applied: [],
      interview_confirmed: [],
    };
    for (const row of agentRows) {
      // The write choke Zod-gates `kind` and capture forbids UPDATE; a raw
      // out-of-vocabulary row (bypassing both) is SKIPPED, never a crash and
      // never counted under a wrong stage.
      const kindEvents = stageEvents[row.kind as AgentActivityKind] as StageEvent[] | undefined;
      if (kindEvents === undefined) continue;
      kindEvents.push({
        jobId: row.jobId,
        occurredAt: row.occurredAt,
        candidacyId: null,
      });
    }
    // mutual: fold per pair; established = the LATER strong `interested`.
    const interestsByJob = new Map<string, typeof interestRows>();
    for (const row of interestRows) {
      interestsByJob.set(row.jobId, [...(interestsByJob.get(row.jobId) ?? []), row]);
    }
    for (const [jobId, rows] of interestsByJob) {
      const state = resolveInterestState(
        rows.map((row) => ({
          id: row.id,
          direction: row.direction,
          kind: row.kind as never,
          personToken: row.personToken,
          jobId: row.jobId,
          occurredAt: row.occurredAt,
          createdAt: row.createdAt,
        })),
      );
      if (state.mutual && state.personToJob.strong && state.jobToPerson.strong) {
        const established = new Date(
          Math.max(
            state.personToJob.strong.occurredAt.getTime(),
            state.jobToPerson.strong.occurredAt.getTime(),
          ),
        );
        stageEvents.mutual.push({ jobId, occurredAt: established, candidacyId: null });
      }
    }
    for (const row of candidacyRows) {
      // The funnel is job-keyed: an agreement seat's record has no stage row here (ADR-0229).
      if (row.jobId === null) continue;
      // No selection took place on such a record: mutual interest and the end stand by themselves.
      if (row.openedOnlyToBeEnded) continue;
      stageEvents.applied.push({
        jobId: row.jobId,
        occurredAt: row.appliedAt,
        candidacyId: row.id,
      });
    }
    for (const row of slotRows) {
      if (row.jobId === null) continue;
      stageEvents.interview_confirmed.push({
        jobId: row.jobId,
        occurredAt: row.respondedAt ?? row.updatedAt,
        candidacyId: row.candidacyId,
      });
    }

    // In-window flow across every stage — `status` reads it together with the in-window event count.
    const totalFlow = REPORT_FUNNEL_STAGES.reduce(
      (sum, stage) => sum + stageEvents[stage].filter((event) => inWindow(event.occurredAt)).length,
      0,
    );

    // Cohort uses an entry-side window.
    // A pair joins the cohort iff its FIRST stage event is inside the window.
    // A pair that entered BEFORE the window contributes its in-window
    // later-stage events to flow and events but never to the cohort.
    const pairs = new Map<string, PairRollup>();
    for (const stage of REPORT_FUNNEL_STAGES) {
      for (const event of stageEvents[stage]) {
        const pair = pairs.get(event.jobId);
        if (pair === undefined) {
          pairs.set(event.jobId, {
            firstAt: event.occurredAt,
            lastAt: event.occurredAt,
            stagesReached: new Set([stage]),
            candidacyId: event.candidacyId,
          });
        } else {
          if (event.occurredAt.getTime() < pair.firstAt.getTime()) pair.firstAt = event.occurredAt;
          if (event.occurredAt.getTime() > pair.lastAt.getTime()) pair.lastAt = event.occurredAt;
          pair.stagesReached.add(stage);
          pair.candidacyId = pair.candidacyId ?? event.candidacyId;
        }
      }
    }
    const cohort = new Map([...pairs].filter(([, pair]) => inWindow(pair.firstAt)));
    // Dated events.
    const allEvents: ReportEvent[] = [
      // The report is job-keyed: a transition on the agreed terms names no
      // job and stays off it (ADR-0229).
      ...transitionRows.flatMap((row) =>
        row.jobId === null || !inWindow(row.occurredAt)
          ? []
          : [
              {
                kind: "candidacy_transition" as const,
                occurredAt: row.occurredAt,
                jobId: row.jobId,
                candidacyId: row.candidacyId,
                toState: row.toState,
              },
            ],
      ),
      // The applied ENTRY synthesizes its transition-shaped event from the
      // candidacy row — ADR-0089 writes no transition row for it.
      ...stageEvents.applied
        .filter((event) => inWindow(event.occurredAt))
        .map((event) => ({
          kind: "candidacy_transition" as const,
          occurredAt: event.occurredAt,
          jobId: event.jobId,
          candidacyId: event.candidacyId,
          toState: "applied" as const,
        })),
      ...stageEvents.mutual
        .filter((event) => inWindow(event.occurredAt))
        .map((event) => ({
          kind: "mutual" as const,
          occurredAt: event.occurredAt,
          jobId: event.jobId,
          candidacyId: null,
          toState: null,
        })),
      ...stageEvents.interview_confirmed
        .filter((event) => inWindow(event.occurredAt))
        .map((event) => ({
          kind: "interview_confirmed" as const,
          occurredAt: event.occurredAt,
          jobId: event.jobId,
          candidacyId: event.candidacyId,
          toState: null,
        })),
    ].sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime());

    // "One case from this period": highlight the cohort pair that advanced furthest; a tie goes to the pair
    // whose last move is newer. Nothing outside the events steers the choice.
    let highlight: CandidateReport["highlight"] = null;
    let best: { jobId: string; pair: PairRollup; stageIndex: number } | null = null;
    for (const [jobId, pair] of cohort) {
      const stageIndex = Math.max(
        ...[...pair.stagesReached].map((stage) => STAGE_INDEX.get(stage) ?? 0),
      );
      if (
        best === null ||
        stageIndex > best.stageIndex ||
        (stageIndex === best.stageIndex && pair.lastAt.getTime() > best.pair.lastAt.getTime())
      ) {
        best = { jobId, pair, stageIndex };
      }
    }
    if (best !== null) {
      const chosen = best;
      const entries = REPORT_FUNNEL_STAGES.flatMap((stage) => {
        const first = stageEvents[stage]
          .filter((event) => event.jobId === chosen.jobId && inWindow(event.occurredAt))
          .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime())[0];
        return first === undefined ? [] : [{ stage, occurredAt: first.occurredAt }];
      }).sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());
      highlight = {
        jobId: chosen.jobId,
        candidacyId: chosen.pair.candidacyId,
        stage: REPORT_FUNNEL_STAGES[chosen.stageIndex] as ReportFunnelStage,
        entries,
      };
    }

    // Status presentation.
    let status: ReportStatus;
    if (!outward) {
      status = "paused";
    } else if (totalFlow === 0 && allEvents.length === 0) {
      // Quiet is "nothing happened in the window": no stage flow AND no dated
      // event. A window holding only later-state transitions (a decline, a
      // withdrawal, a screening pass) is normal, so the events card draws them.
      status = "quiet";
    } else {
      status = "normal";
    }

    // Quiet breakdown: the person's ACTIVE candidacies (one live per pair, ADR-0066) — every ongoing pair
    // waits on the counterpart. Derived only under quiet — the ONE presentation that renders it.
    let quietBreakdown: CandidateReport["quietBreakdown"] = null;
    if (status === "quiet") {
      const activeJobIds = [
        ...new Set(
          candidacyRows
            .filter((row) => (ACTIVE_CANDIDACY_STATES as readonly string[]).includes(row.state))
            .map((row) => row.jobId),
        ),
      ];
      quietBreakdown = { active: activeJobIds.length };
    }

    return candidateReportSchema.parse({
      window,
      windowStart,
      generatedAt: now,
      events: { items: allEvents.slice(0, REPORT_EVENTS_MAX), totalCount: allEvents.length },
      highlight,
      status,
      quietBreakdown,
    });
  });
}
