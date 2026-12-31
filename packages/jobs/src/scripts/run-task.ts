import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  type AnyDb,
  closeDb,
  DB_ENQUEUED_TASKS,
  type DbEnqueuedTask,
  enqueueJobInTx,
  getDb,
  llmSpendForDay,
  withTransaction,
} from "@matchwire/db";
import { JOB_PRIORITY } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import type { ZodType } from "zod";
import {
  REEMBED_ALL_JOB_KEY,
  REEMBED_ALL_MAX_ATTEMPTS,
  REEMBED_ALL_TASK,
  reembedAllEnvelope,
} from "../reembed-all";
import {
  activeJobCount,
  CRON_GROUPS,
  type CronGroup,
  type CronRow,
  formatJst,
  rowsForGroup,
  scheduleRows,
} from "./queue-shared";

/**
 * Run the worker's scheduled work now instead of at its clock time — the
 * operator's way to verify job-premised behaviour on a dev or preview
 * database without waiting for the night.
 *
 *   pnpm --filter @matchwire/jobs run-task -- agent:candidate_scan
 *   pnpm --filter @matchwire/jobs run-task -- agent:person_cycle --payload '{"personId":"…"}'
 *   pnpm --filter @matchwire/jobs run-task -- --group daily
 *   pnpm --filter @matchwire/jobs run-task -- --all
 *
 * A crontab row is enqueued as the schedule would enqueue it (the row's own
 * priority, retry limit, queue, job key and payload) through
 * `graphile_worker.add_job`, so the worker runs the same handler on the same
 * path; the crontab itself stays static (ADR-0198). Only the `_cron` stamp is
 * missing from the payload, because a replay has no scheduled time. A reaction
 * task — one the db side enqueues with a payload — goes through
 * `enqueueJobInTx`, so its envelope is validated the same way the product's own
 * writes are. An operator task — a one-off job with no crontab row and no
 * db-side writer ({@link OPERATOR_TASKS}) — is parsed through its own envelope
 * and enqueued with its own priority, retry budget and dedupe key; this script
 * is its ONLY enqueue path.
 *
 * A group is replayed in order, one row at a time, waiting for the queue to
 * go quiescent between rows: the night's rows depend on each other (the scan
 * chains assess; the recompute precedes the job-fit walk; the delegated run
 * turns everything before it into notifications), and firing them together
 * would verify a night that never happens. `--all` is daily, then weekly,
 * then the sweeps. The LLM ledger's movement is printed per step so a replay
 * can be weighed as spend (ADR-0199).
 *
 * The schedule is read after the edition boots ({@link scheduleRows}) and
 * before the database opens, so a row the loaded EE module's task bundle
 * schedules replays like a core row, and a broken `MW_EE_MODULE` fails the
 * script with the loader's message instead of replaying a different schedule.
 */

/**
 * The one-off jobs an operator enqueues by hand: no crontab row,
 * no db-side writer, so neither `scheduleRows` nor `DB_ENQUEUED_TASKS` knows
 * them. One entry per task: the envelope the payload must satisfy, the
 * priority band, the retry budget and the `unsafe_dedupe` key.
 */
export const OPERATOR_TASKS: Record<
  string,
  { envelope: ZodType; priority: number; maxAttempts: number; jobKey: string }
> = {
  [REEMBED_ALL_TASK]: {
    envelope: reembedAllEnvelope,
    priority: JOB_PRIORITY.maintenance,
    maxAttempts: REEMBED_ALL_MAX_ATTEMPTS,
    jobKey: REEMBED_ALL_JOB_KEY,
  },
};

const USAGE =
  "usage: pnpm --filter @matchwire/jobs run-task -- <task…> [--payload <json>] [--no-wait]\n" +
  "       pnpm --filter @matchwire/jobs run-task -- --group <daily|weekly|sweeps> | --all [--timeout-min N]\n" +
  "Run on an operator/owner DATABASE_URL (the default).";

export interface RunTaskCommand {
  tasks: string[];
  groups: CronGroup[];
  payload: unknown;
  wait: boolean;
  timeoutMinutes: number;
}

function isNotSingleTask(positionals: string[], groups: CronGroup[]) {
  return positionals.length !== 1 || groups.length > 0;
}

export function parseRunTaskArgs(args: string[]): RunTaskCommand {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      group: { type: "string", multiple: true },
      all: { type: "boolean" },
      payload: { type: "string" },
      "no-wait": { type: "boolean" },
      "timeout-min": { type: "string" },
    },
  });
  const groups: CronGroup[] = values.all === true ? [...CRON_GROUPS] : [];
  for (const group of values.group ?? []) {
    if (!(CRON_GROUPS as readonly string[]).includes(group)) {
      throw new Error(`unknown group ${group}; one of ${CRON_GROUPS.join(", ")}`);
    }
  }
  for (const group of values.group ?? []) {
    if (!groups.includes(group as CronGroup)) groups.push(group as CronGroup);
  }
  if (positionals.length === 0 && groups.length === 0) throw new Error(USAGE);
  if (values.payload !== undefined && isNotSingleTask(positionals, groups)) {
    throw new Error("--payload applies to exactly one task");
  }
  const timeoutMinutes = values["timeout-min"] === undefined ? 30 : Number(values["timeout-min"]);
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) {
    throw new Error("--timeout-min must be a positive number");
  }
  return {
    tasks: positionals,
    groups,
    payload: values.payload === undefined ? undefined : JSON.parse(values.payload),
    wait: values["no-wait"] !== true,
    timeoutMinutes,
  };
}

/** Which enqueue path a task name takes; `undefined` means the queue knows no such task. */
export function classifyTask(
  identifier: string,
  cronRows: CronRow[],
):
  | { kind: "cron"; row: CronRow }
  | { kind: "envelope"; identifier: DbEnqueuedTask }
  | { kind: "operator"; identifier: string; entry: (typeof OPERATOR_TASKS)[string] }
  | undefined {
  const row = cronRows.find((candidate) => candidate.identifier === identifier);
  if (row !== undefined) return { kind: "cron", row };
  if ((DB_ENQUEUED_TASKS as readonly string[]).includes(identifier)) {
    return { kind: "envelope", identifier: identifier as DbEnqueuedTask };
  }
  const entry = OPERATOR_TASKS[identifier];
  if (entry !== undefined) return { kind: "operator", identifier, entry };
  return undefined;
}

/** An option the row does not set goes as NULL, for which `add_job` applies the same default as for the schedule. */
async function enqueueCronRow(db: AnyDb, { identifier, options, payload }: CronRow): Promise<void> {
  await db.execute(
    sql`SELECT graphile_worker.add_job(${identifier}, payload := ${payload === null ? null : JSON.stringify(payload)}::json, queue_name := ${options.queueName ?? null}::text, max_attempts := ${options.maxAttempts ?? null}::int, job_key := ${options.jobKey ?? null}::text, priority := ${options.priority ?? null}::int, job_key_mode := ${options.jobKeyMode ?? null}::text)`,
  );
}

async function enqueueEnvelopeTask(
  db: AnyDb,
  identifier: DbEnqueuedTask,
  payload: unknown,
): Promise<void> {
  await withTransaction(db, async (tx) => {
    await enqueueJobInTx(tx, identifier, payload);
  });
}

/**
 * Enqueue an operator task: the payload through the task's envelope FIRST
 * (a wrong scope never reaches the queue), then `graphile_worker.add_job`
 * with the entry's band, retry budget and key under `unsafe_dedupe` — a
 * running or pending job under that key takes no second one beside it.
 */
export async function enqueueOperatorTask(
  db: AnyDb,
  identifier: string,
  entry: (typeof OPERATOR_TASKS)[string],
  payload: unknown,
): Promise<void> {
  const parsed = entry.envelope.parse(payload);
  await db.execute(
    sql`SELECT graphile_worker.add_job(${identifier}, payload := ${JSON.stringify(parsed)}::json, priority := ${entry.priority}::int, max_attempts := ${entry.maxAttempts}::int, job_key := ${entry.jobKey}, job_key_mode := 'unsafe_dedupe')`,
  );
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until nothing runnable or held remains, or the deadline passes (then the queue is reported, not failed). */
async function waitForQuiescence(
  db: AnyDb,
  timeoutMs: number,
  log: (line: string) => void,
  pollMs = 3000,
): Promise<boolean> {
  const startedAt = Date.now();
  let lastReport = 0;
  for (;;) {
    const active = await activeJobCount(db);
    if (active === 0) return true;
    const elapsed = Date.now() - startedAt;
    if (elapsed >= timeoutMs) {
      log(`  still ${active} active after ${Math.round(elapsed / 1000)}s — moving on`);
      return false;
    }
    if (elapsed - lastReport >= 30_000) {
      log(`  ${active} active, ${Math.round(elapsed / 1000)}s`);
      lastReport = elapsed;
    }
    await sleep(pollMs);
  }
}

/** The steps a command line replays, in order, read after the edition boots and before any database opens. */
export async function collectSteps(argv: string[]) {
  const command = parseRunTaskArgs(argv);
  const cronRows = await scheduleRows();
  const steps: Array<{ label: string; run: (db: AnyDb) => Promise<void> }> = [];

  for (const identifier of command.tasks) {
    const target = classifyTask(identifier, cronRows);
    if (target === undefined) {
      const known = [
        ...cronRows.map((row) => row.identifier),
        ...DB_ENQUEUED_TASKS,
        ...Object.keys(OPERATOR_TASKS),
      ]
        .sort()
        .join(", ");
      throw new Error(`unknown task ${identifier}; known: ${known}`);
    }
    if (target.kind === "cron") {
      steps.push({ label: identifier, run: (db) => enqueueCronRow(db, target.row) });
    } else if (target.kind === "envelope") {
      if (command.payload === undefined)
        throw new Error(`${identifier} needs --payload (a reaction task)`);
      steps.push({
        label: identifier,
        run: (db) => enqueueEnvelopeTask(db, target.identifier, command.payload),
      });
    } else {
      if (command.payload === undefined)
        throw new Error(`${identifier} needs --payload (an operator task)`);
      // Parse now, so a wrong payload is refused before any step runs.
      target.entry.envelope.parse(command.payload);
      steps.push({
        label: identifier,
        run: (db) => enqueueOperatorTask(db, target.identifier, target.entry, command.payload),
      });
    }
  }
  for (const group of command.groups) {
    for (const row of rowsForGroup(group, cronRows)) {
      const when =
        row.group === "daily" ? ` (${formatJst(row.jstMinute)})` : ` (${row.expression})`;
      steps.push({ label: `${row.identifier}${when}`, run: (db) => enqueueCronRow(db, row) });
    }
  }
  return { command, steps };
}

export async function main({
  argv = process.argv.slice(2).filter((arg, index) => !(index === 0 && arg === "--")),
  log = (line: string) => console.log(`[run-task] ${line}`),
}: {
  argv?: string[];
  log?: (line: string) => void;
} = {}): Promise<void> {
  const { command, steps } = await collectSteps(argv);

  const db = getDb();
  try {
    const now = () => new Date();
    let spentBefore = await llmSpendForDay(db, now());
    log(`${steps.length} step(s); LLM attempts spent today so far: ${spentBefore}`);
    for (const [index, step] of steps.entries()) {
      const startedAt = Date.now();
      await step.run(db);
      log(`${index + 1}/${steps.length} enqueued ${step.label}`);
      if (!command.wait) continue;
      const settled = await waitForQuiescence(db, command.timeoutMinutes * 60_000, log);
      const spentAfter = await llmSpendForDay(db, now());
      log(
        `  ${settled ? "quiescent" : "timed out"} after ${Math.round((Date.now() - startedAt) / 1000)}s; ` +
          `LLM attempts this step: ${spentAfter - spentBefore}`,
      );
      spentBefore = spentAfter;
    }
    if (!command.wait) log("enqueued without waiting — watch with queue-status");
  } finally {
    await closeDb();
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
