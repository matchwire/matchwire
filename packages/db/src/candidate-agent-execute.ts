import {
  type CandidateProfile,
  delegatedSlotEligibility,
  deriveCandidateAgentRunState,
  candidateProfileMatchReadiness,
  DEFAULT_INTERVIEW_LEAD_TIME,
  leadTimeBoundary,
  pickEarliestFitSlot,
} from "@matchwire/schema";
import { and, asc, eq, gt, gte, isNull, lte } from "drizzle-orm";
import { listAvailabilitySlots } from "./availability-slots";
import { listOpenProposedSlotsForPerson, type OpenProposedSlot } from "./candidate-decisions";
import { getPersonInterviewLeadTime, getPersonTimeZone } from "./candidate-profile";
import { confirmedTimes, conflicts, lockInterviewParticipants } from "./interview-busy-times";
import { respondToInterviewSlot } from "./interview-slots";
import { availabilitySlots, interviewSlots, persons } from "./schema";
import { consumeStandingDelegation, listStandingDelegations } from "./standing-delegations";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The coordinator may accept one delegated slot within the person's availability and
 * lead time. Lock the covering interval before the proposal, just as the availability
 * writer does. Skip a stale or answered proposal. Recheck the live
 * delegation and record its use in the same transaction as the answer. If either write
 * fails, roll back both (ADR-0109).
 *
 * Leave other choices to the person. Private conditions grant no further authority
 * (ADR-0167). Never send a message, decline an employer, widen a delegation or record an
 * impression during this background pass.
 */

/** Persons per keyset page of the walk (the scan's page size). */
export const EXECUTE_PAGE_LIMIT = 100;

/** Hard ceiling on executed moves per VERB for ONE person in one run (R9). */
export const MAX_MOVES_PER_PERSON_PER_RUN = 3;

/** Hard ceiling on executed moves in ONE run, across everybody and every verb (R9). */
export const MAX_MOVES_PER_RUN = 200;

/** The delegation verb → MCP tool name attribution. */
const SLOTS_TOOL = "respond_interview_slot";

/** One verb's observable outcome in one run. */
export interface MoveCounters {
  /** Moves carried through the envelope to the choke point (= consumption rows this run added for the verb). */
  executed: number;
  /** Pairs considered and left alone: not eligible without a filing, already seated, executed before, bounded. */
  skipped: number;
}

/** One run's observable outcome (the worker logs it; Sentry Cron sees only success/failure). */
export interface CandidateAgentExecuteResult {
  /** Persons walked, running or not. */
  scanned: number;
  /** Persons the state rule called running. */
  running: number;
  /** Persons with at least one live delegation verb at walk time. */
  delegated: number;
  /** Envelopes that threw (rolled back whole — no move, no consumption) without stopping the run. */
  failed: number;
  slots: MoveCounters;
}

/** The run's mutable budgets — one instance per person, plus the run-wide move total. */
interface PersonBudget {
  /** Executed moves per verb for this person. */
  moves: Record<"slots", number>;
}

/**
 * The run-wide mutable state one execute pass threads through its persons —
 * exported so the event-driven person cycle can run the SAME
 * per-person body under its own single-person "run" (where the run-wide move
 * ceiling is a kept vessel and the per-person ceilings actually bind).
 */
export interface CandidateAgentExecuteRunState {
  result: CandidateAgentExecuteResult;
  /** Executed moves across the whole run. */
  totalMoves: number;
}

/** A fresh all-zero run state (one walk, or one single-person cycle). */
export const emptyCandidateAgentExecuteRun = (): CandidateAgentExecuteRunState => ({
  result: {
    scanned: 0,
    running: 0,
    delegated: 0,
    failed: 0,
    slots: { executed: 0, skipped: 0 },
  },
  totalMoves: 0,
});

type RunState = CandidateAgentExecuteRunState;

const canMove = (run: RunState, budget: PersonBudget, verb: "slots"): boolean =>
  run.totalMoves < MAX_MOVES_PER_RUN && budget.moves[verb] < MAX_MOVES_PER_PERSON_PER_RUN;

async function lockEligibleSlot(
  tx: Transaction,
  personId: string,
  pick: OpenProposedSlot,
  boundary: Date,
): Promise<boolean> {
  // Registering availability from a note can change the calendar before stamping
  // the proposal. Take the locks in that order. A replacement interval also counts.
  const coverage = await tx
    .select({ startsAt: availabilitySlots.startsAt, endsAt: availabilitySlots.endsAt })
    .from(availabilitySlots)
    .where(
      and(
        eq(availabilitySlots.personId, personId),
        lte(availabilitySlots.startsAt, pick.startsAt),
        gte(availabilitySlots.endsAt, pick.endsAt ?? pick.startsAt),
      ),
    )
    .limit(1)
    .for("share");
  if (coverage.length === 0) return false;

  // The shared writer allows the candidate to change an answer. Only
  // automatic acceptance requires the proposal to remain unanswered.
  const [slot] = await tx
    .select({ startsAt: interviewSlots.startsAt, endsAt: interviewSlots.endsAt })
    .from(interviewSlots)
    .where(
      and(
        eq(interviewSlots.id, pick.slotId),
        eq(interviewSlots.status, "proposed"),
        isNull(interviewSlots.candidateResponse),
      ),
    )
    .for("update");
  if (!slot) return false;
  await lockInterviewParticipants(tx, [personId]);
  const busy = await confirmedTimes(tx, personId, slot);
  return (
    busy.length === 0 &&
    slot.startsAt > new Date() &&
    delegatedSlotEligibility(slot, coverage, boundary)
  );
}

async function runMoveEnvelope(
  db: AnyDb,
  person: PersonRow,
  run: RunState,
  pick: OpenProposedSlot,
  boundary: Date,
): Promise<"executed" | "not_live" | "failed"> {
  try {
    return await withTransaction(db, async (tx) => {
      if (!(await lockEligibleSlot(tx, person.id, pick, boundary))) return "not_live";
      const consumed = await consumeStandingDelegation(
        tx,
        { organizationId: pick.organizationId },
        {
          personToken: person.subjectToken,
          seat: pick.seat,
          toolName: SLOTS_TOOL,
          verb: "slots",
        },
      );
      if (consumed === null) return "not_live";
      await respondToInterviewSlot(tx, {
        personId: person.id,
        slotId: pick.slotId,
        response: "accepted",
      });
      return "executed";
    });
  } catch {
    // Both writes roll back together. Count the failure and continue the run.
    run.result.failed += 1;
    return "failed";
  }
}

interface PersonRow {
  id: string;
  subjectToken: string;
}

function countMoveOutcome(
  outcome: "executed" | "not_live" | "failed",
  counters: MoveCounters,
  budget: PersonBudget,
  run: RunState,
) {
  if (outcome === "executed") {
    counters.executed += 1;
    budget.moves.slots += 1;
    run.totalMoves += 1;
  } else if (outcome !== "failed") {
    counters.skipped += 1;
  }
}

/**
 * The `slots` arm: across this person's open proposed future slots (the `slot` seat's own
 * predicate), accept the SINGLE earliest slot the person's own screen would offer as a choice — inside the
 * declared availability AND on or after the lead-time boundary — `accepted` only, one per run. No
 * fit, a fit inside the boundary, or no availability at all, moves nothing and files nothing: the `slot`
 * card stays the seat.
 */
async function processSlots(
  db: AnyDb,
  person: PersonRow,
  run: RunState,
  budget: PersonBudget,
): Promise<void> {
  const counters = run.result.slots;
  // ONE cross-employer read: the supply is the person's, and each
  // slot carries its own employer for the move that answers it.
  const supply = await listOpenProposedSlotsForPerson(db, {
    personId: person.id,
  });
  const earliest = supply[0];
  if (!earliest) return;
  // Proposals are ordered by start. A longer, earlier slot can end last.
  const until = supply.reduce(
    (latest, slot) => Math.max(latest, slot.endsAt?.getTime() ?? slot.startsAt.getTime() + 1),
    0,
  );
  const busy = await confirmedTimes(db, person.id, {
    startsAt: earliest.startsAt,
    endsAt: new Date(until),
  });
  const available = supply.filter((slot) => !busy.some((time) => conflicts(slot, time)));
  const availability = await listAvailabilitySlots(db, person.id);
  // Match the screen's lead time in the stored time zone, defaulting to UTC because
  // this background run has no device. The automatic selection checks the boundary
  // again under lock. The person or their agent can still answer an earlier slot.
  const lead = await getPersonInterviewLeadTime(db, person.id);
  const timeZone = await getPersonTimeZone(db, person.id);
  const boundary = leadTimeBoundary(
    new Date(),
    lead ?? DEFAULT_INTERVIEW_LEAD_TIME,
    timeZone ?? "UTC",
  );
  const pick = pickEarliestFitSlot(available, availability, boundary);
  if (pick === null) {
    // Unset calendar, nothing inside it, or only slots inside the boundary — autonomous declining does not
    // exist (Non-goal 5); every one of them stays on the person's own seat.
    counters.skipped += supply.length;
    return;
  }
  if (!canMove(run, budget, "slots")) {
    counters.skipped += 1;
    return;
  }
  const outcome = await runMoveEnvelope(db, person, run, pick, boundary);
  countMoveOutcome(outcome, counters, budget, run);
}

/** One walked person's page row — the projection the execute body reads. */
export interface ExecutePersonRow {
  id: string;
  subjectToken: string;
  resume: unknown;
  onboardedAt: Date | null;
}

/**
 * ONE person's delegated-execution body — the daily walk and the
 * event-driven person cycle call this SAME function, so the state
 * rule, the delegation gate, the one arm, and every budget can never
 * drift between the two cadences. Mutates `run`'s counters exactly as the
 * walk always did; every move still re-consumes inside its own envelope
 * transaction.
 */
export async function executeCandidateAgentPerson(
  db: AnyDb,
  run: CandidateAgentExecuteRunState,
  row: ExecutePersonRow,
): Promise<void> {
  run.result.scanned += 1;
  const profile = row.resume as CandidateProfile & { mobility?: string };
  const state = deriveCandidateAgentRunState({
    mobility: profile?.mobility,
    sideJobDesire: profile?.sideJobDesire,
    onboardedAt: row.onboardedAt,
    hasProfileMaterial: candidateProfileMatchReadiness(profile).ready,
    hasDesiredLocations: (profile?.desiredLocations?.length ?? 0) > 0,
  });
  // Dormant ⇒ NOT ONE ROW anywhere — no move, no consumption, no filing (AC1).
  if (!state.running) return;
  run.result.running += 1;

  // The delegation read is the coordinator's own projection (the one subject) and
  // person-global across organizations; it gates the WALK
  // only — every move re-consumes inside its own transaction. It is the ONE gate: a person
  // without the live `slots` delegation is left entirely alone (no rule of theirs
  // licenses the coordinator to write anything).
  const delegations = await listStandingDelegations(db, row.id);
  if (!delegations.slots) return;
  run.result.delegated += 1;

  const person: PersonRow = {
    id: row.id,
    subjectToken: row.subjectToken,
  };
  const budget: PersonBudget = {
    moves: { slots: 0 },
  };

  await processSlots(db, person, run, budget);
}

/**
 * Run one delegated execution pass.
 *
 * The walk mirrors the scan's: persons keyset-walked on the immutable `persons.id`,
 * the dormant skipped before anything is read further (AC1), and a person without one live delegation verb
 * skipped entirely — zero moves AND zero filings (AC2). Each move's liveness is then re-checked INSIDE its
 * envelope (R8): the walk's delegation read only decides who is worth visiting, never what may run.
 */
export async function runCandidateAgentExecute(db: AnyDb): Promise<CandidateAgentExecuteResult> {
  const run: RunState = emptyCandidateAgentExecuteRun();
  let after: string | undefined;
  for (;;) {
    const page = await db
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        resume: persons.resume,
        onboardedAt: persons.onboardedAt,
      })
      .from(persons)
      .where(after === undefined ? undefined : gt(persons.id, after))
      .orderBy(asc(persons.id))
      .limit(EXECUTE_PAGE_LIMIT);
    if (page.length === 0) break;

    for (const row of page) {
      await executeCandidateAgentPerson(db, run, row);
    }

    if (page.length < EXECUTE_PAGE_LIMIT) break;
    after = page[page.length - 1]?.id;
  }
  return run.result;
}
