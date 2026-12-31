import {
  type AnyDb,
  type CandidateAgentExecuteResult,
  runCandidateAgentExecute,
} from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";

/**
 * The coordinator may answer only delegated interview slots. Recheck the response in the
 * database so overlapping runs cannot act twice. This task sends no messages and declines
 * no one.
 */

/** The Graphile task identifier (crontab + task list). */
export const CANDIDATE_AGENT_EXECUTE_TASK = "agent:candidate_execute";

/**
 * Daily at 22:30 UTC = 07:30 JST — ADR-0198's MORNING FLOOR, implemented as
 * this anchor itself: this walk's delegated moves and the notifications
 * their choke writes publish fire HERE, so the schedule brings them to people
 * from 07:30 JST on. No delivery-layer delay mechanism exists or is needed —
 * the stage's instant is the floor. The event-driven `agent:person_cycle`
 * stays immediate by being a different task (reaction class). UTC value, JST intent.
 */
export const CANDIDATE_AGENT_EXECUTE_SCHEDULE = "30 22 * * *";
export const CANDIDATE_AGENT_EXECUTE_CRON = `${CANDIDATE_AGENT_EXECUTE_SCHEDULE} ${CANDIDATE_AGENT_EXECUTE_TASK} ?priority=${JOB_PRIORITY.sweep}`;

/**
 * Run one delegated execution pass (the task body). Returns the run's observable outcome for the worker log.
 */
export async function runCandidateAgentExecuteTask(
  db: AnyDb,
): Promise<CandidateAgentExecuteResult> {
  return await runCandidateAgentExecute(db);
}
