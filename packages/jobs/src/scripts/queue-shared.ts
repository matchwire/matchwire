import { sql } from "drizzle-orm";
import type { AnyDb } from "@matchwire/db";
import {
  apiScopeBundleSlot,
  getExtensionBundle,
  type LoadEditionEnv,
  loadEdition,
  notificationKindBundleSlot,
} from "@matchwire/edition";
import { installApiScopes, installNotificationKinds } from "@matchwire/schema";
import { type ParsedCronItem, parseCrontab as parseWorkerCrontab } from "graphile-worker";
import { buildWorkerCrontab } from "../runner";

/**
 * The operator's view of the worker's recurring schedule, derived from
 * {@link buildWorkerCrontab} so the two can never disagree: the scripts boot
 * the edition first ({@link scheduleRows}), so a row the loaded EE module's
 * task bundle schedules is listed beside the core rows exactly as the worker
 * runs it. Each row carries its task, cron expression, the options and payload
 * that Graphile Worker's own parser reads from the line (an option the line
 * does not set is undefined) and the group it belongs to when an operator
 * replays the schedule by hand.
 *
 * Groups follow the shape of the expression, not a hand-kept list:
 * - `sweeps`  — sub-hourly and hourly rows (`*\/N`, `15 * * * *`): cheap,
 *   idempotent by ledgers, safe to fire together;
 * - `daily`   — one fixed time a day. Replayed in JST order (the crontab is
 *   written in UTC with a JST intent, and the night's rows depend on that
 *   order: the scan feeds assess, the recompute precedes the job-fit walk,
 *   the delegated run at 07:30 JST turns the night into notifications);
 * - `weekly`  — rows with a day-of-week.
 */
export interface CronRow extends Pick<ParsedCronItem, "options" | "payload"> {
  identifier: string;
  expression: string;
  group: "sweeps" | "daily" | "weekly";
  /** Minutes since 00:00 JST for daily rows; the replay's sort key. */
  jstMinute: number;
}

export const CRON_GROUPS = ["daily", "weekly", "sweeps"] as const;
export type CronGroup = (typeof CRON_GROUPS)[number];

function pushCronRow(line: string, rows: CronRow[]) {
  const [item] = parseWorkerCrontab(line);
  if (item === undefined) throw new Error(`not a crontab row: ${line}`);
  const parts = line.split(/\s+/);
  const [minute, hour, , , dow] = parts as [string, string, string, string, string, ...string[]];
  let group: CronRow["group"];
  if (minute.startsWith("*/") || hour === "*") group = "sweeps";
  else if (dow !== "*") group = "weekly";
  else group = "daily";
  const utcHour = Number(hour === "*" ? 0 : hour);
  const utcMinute = utcHour * 60 + Number(minute.startsWith("*/") ? 0 : minute);
  const jstMinute = (utcMinute + 9 * 60) % (24 * 60);
  rows.push({
    identifier: item.task,
    expression: parts.slice(0, 5).join(" "),
    options: item.options,
    payload: item.payload,
    group,
    jstMinute,
  });
}

export function parseCrontab(crontab: string): CronRow[] {
  const rows: CronRow[] = [];
  for (const raw of crontab.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    pushCronRow(line, rows);
  }
  return rows;
}

/**
 * The schedule the worker runs under the decided edition, as rows. This is
 * the scripts' edition boot: `loadEdition` (once per process; a configured
 * `MW_EE_MODULE` that cannot be imported rejects with the loader's own
 * message, never a silent fall back to the core rows), then the module's
 * notification kinds and API scopes taken in as the next statements — every
 * process that loads an EE module takes its vocabulary additions in right
 * after the load, the shape `scripts/edition-boot-points.test.mjs` holds the
 * other boots to — and only then the composed crontab. `env` exists for
 * tests; the scripts read `process.env` like the worker does.
 */
export async function scheduleRows(options: { env?: LoadEditionEnv } = {}): Promise<CronRow[]> {
  await loadEdition(options);
  installNotificationKinds(getExtensionBundle(notificationKindBundleSlot));
  installApiScopes(getExtensionBundle(apiScopeBundleSlot));
  return parseCrontab(buildWorkerCrontab());
}

/** Rows of one group in replay order: daily by JST clock, the rest as written. */
export function rowsForGroup(group: CronGroup, rows: CronRow[]): CronRow[] {
  const picked = rows.filter((row) => row.group === group);
  return group === "daily" ? [...picked].sort((a, b) => a.jstMinute - b.jstMinute) : picked;
}

export function formatJst(jstMinute: number): string {
  const h = Math.floor(jstMinute / 60);
  const m = jstMinute % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")} JST`;
}

export interface QueueSnapshotRow {
  identifier: string;
  runnable: number;
  scheduled: number;
  locked: number;
  dead: number;
}

/**
 * Per-task counts from graphile-worker's public `jobs` view. Each job is in
 * exactly one column. `attempts` rises when a worker takes a job, so a job on
 * its last attempt is `dead` only once no worker holds it.
 */
export async function queueSnapshot(db: AnyDb): Promise<QueueSnapshotRow[]> {
  const result = await db.execute<{
    identifier: string;
    runnable: string;
    scheduled: string;
    locked: string;
    dead: string;
  }>(sql`
    SELECT task_identifier AS identifier,
           count(*) FILTER (WHERE locked_at IS NULL AND attempts < max_attempts AND run_at <= now()) AS runnable,
           count(*) FILTER (WHERE locked_at IS NULL AND attempts < max_attempts AND run_at > now()) AS scheduled,
           count(*) FILTER (WHERE locked_at IS NOT NULL) AS locked,
           count(*) FILTER (WHERE locked_at IS NULL AND attempts >= max_attempts) AS dead
    FROM graphile_worker.jobs
    GROUP BY task_identifier
    ORDER BY task_identifier
  `);
  return result.rows.map((row) => ({
    identifier: row.identifier,
    runnable: Number(row.runnable),
    scheduled: Number(row.scheduled),
    locked: Number(row.locked),
    dead: Number(row.dead),
  }));
}

/** Jobs the worker would pick up right now, plus those it holds on any attempt: zero means the queue is quiescent. */
export async function activeJobCount(db: AnyDb): Promise<number> {
  const result = await db.execute<{ n: string }>(sql`
    SELECT count(*) AS n FROM graphile_worker.jobs
    WHERE locked_at IS NOT NULL OR (attempts < max_attempts AND run_at <= now())
  `);
  return Number(result.rows[0]?.n ?? 0);
}
