import {
  type AnyDb,
  type CandidateAgentExecuteResult,
  emptyCandidateAgentExecuteRun,
  excludedJobsByOrganization,
  executeCandidateAgentPerson,
  organizations,
  persons,
  scanCandidateAgentPerson,
} from "@matchwire/db";
import { asc, eq } from "drizzle-orm";
import {
  assessCandidateAgentPerson,
  type CandidateAgentAssessDeps,
} from "./candidate-agent-assess";
import { isNewMatchingPaused, jobsNotAccepting } from "./matching-pause";

/**
 * Events enqueue one cycle per person outside the cron schedule. Keep the scan,
 * assessment and execution idempotent because a cycle can overlap the daily jobs. The
 * coordinator may answer a delegated slot but must leave replies as drafts. Skip people
 * who cannot run before writing anything.
 */

/** One cycle's composed outcome — the worker logs it (the ADR-0199 observation seam reads this). */
export interface CandidateAgentPersonCycleResult {
  /** False = the person row does not exist (erased before the run): nothing ran, nothing written. */
  found: boolean;
  /** Whether the state rule called the person running (re-derived by every stage). */
  running: boolean;
  /** The scan stage's observable outcome for this person. */
  scan: { inserted: number };
  /** The assess stage's observable outcome for this person. */
  assess: {
    skipped: number;
    unavailable: number;
    assessed: number;
  };
  /** The execute stage's observable outcome (its single-person "run" counters). */
  execute: CandidateAgentExecuteResult;
}

/**
 * Run one person's reaction cycle. `deps` carries the shared clock (tests
 * inject it). No stage calls a model.
 */
export async function runCandidateAgentPersonCycle(
  db: AnyDb,
  input: { personId: string },
  deps: CandidateAgentAssessDeps = {},
): Promise<CandidateAgentPersonCycleResult> {
  const now = deps.now?.() ?? new Date();
  const executeRun = emptyCandidateAgentExecuteRun();
  const result: CandidateAgentPersonCycleResult = {
    found: false,
    running: false,
    scan: { inserted: 0 },
    assess: { skipped: 0, unavailable: 0, assessed: 0 },
    execute: executeRun.result,
  };
  const [person] = await db
    .select({
      id: persons.id,
      subjectToken: persons.subjectToken,
      resume: persons.resume,
      onboardedAt: persons.onboardedAt,
    })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  // Erased (or never-existed) person: a stale event is a no-op, not a retry.
  if (person === undefined) return result;
  result.found = true;

  const allOrgs = await db
    .select({ id: organizations.id })
    .from(organizations)
    .orderBy(asc(organizations.createdAt), asc(organizations.id));

  // Scan stage — the daily wrapper's SAME two reads of the one question (an
  // excluded organization gets not one row; a refused job leaves both funnel
  // stages), the job list asked once per organization as the daily run asks.
  const scanOrgs: typeof allOrgs = [];
  for (const org of allOrgs) {
    if (!(await isNewMatchingPaused(org.id))) scanOrgs.push(org);
  }
  const excludedJobsByOrg = await excludedJobsByOrganization(db, scanOrgs, jobsNotAccepting);
  const scanOutcome = await scanCandidateAgentPerson(db, {
    person,
    orgs: scanOrgs,
    excludedJobsByOrg,
    now,
  });
  result.running = scanOutcome.running;
  result.scan.inserted = scanOutcome.inserted;

  // Assess stage — for one person the per-person ceiling is what binds.
  const assessOutcome = await assessCandidateAgentPerson(db, { person, orgs: allOrgs, now });
  result.assess = {
    skipped: assessOutcome.skipped,
    unavailable: assessOutcome.unavailable,
    assessed: assessOutcome.assessed,
  };

  // Execute stage — every move still re-checks the envelope (delegation
  // re-consumption, natural keys) inside its own transaction.
  await executeCandidateAgentPerson(db, executeRun, person);
  return result;
}
