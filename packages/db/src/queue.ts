import {
  CONVERSATION_REPLY_DRAFT_TASK,
  conversationReplyDraftEnvelope,
  DELETE_SMS_RECORD_TASK,
  deleteSmsRecordEnvelope,
  DELIVER_EMAIL_TASK,
  DELIVER_PERSON_WEBHOOK_TASK,
  deliverEmailEnvelope,
  deliverPersonWebhookEnvelope,
  DELIVER_PUSH_TASK,
  deliverPushEnvelope,
  DELIVER_SMS_TASK,
  deliverSmsEnvelope,
  JOB_FAN_TASK,
  JOB_FIT_PERSON_REJUDGE_TASK,
  JOB_FIT_REJUDGE_TASK,
  JOB_PRIORITY,
  jobFanEnvelope,
  jobFitPersonRejudgeEnvelope,
  jobFitRejudgeEnvelope,
  MATCH_NOTE_DRAFT_TASK,
  matchNoteDraftEnvelope,
  PERSON_CYCLE_TASK,
  personCycleEnvelope,
  PROCESS_IMPORT_SOURCE_TASK,
  PROCESS_ORG_IMPORT_SOURCE_TASK,
  processImportSourceEnvelope,
  processOrgImportSourceEnvelope,
  REINDEX_JOB_TASK,
  REINDEX_PERSON_TASK,
  RENDER_AVATAR_DISPLAY_TASK,
  RENDER_IMPORT_THUMBNAIL_TASK,
  reindexJobEnvelope,
  reindexPersonEnvelope,
  renderAvatarDisplayEnvelope,
  renderImportThumbnailEnvelope,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import type { Transaction } from "./transaction";

/**
 * Same-transaction job enqueueing lets a write choke point insert its
 * job row(s) through the OPEN `withTransaction` transaction via raw SQL
 * `graphile_worker.add_job` — the officially supported SQL enqueue seam —
 * so the domain write and its enqueues commit or roll back atomically. A
 * failed enqueue fails the whole write (fail-closed); an enqueue after a
 * rolled-back write is structurally impossible.
 *
 * Library-free on purpose: no graphile-worker import lands in
 * `@matchwire/db`. The `graphile_worker` schema is guaranteed at process
 * startup by `@matchwire/jobs`' `ensureWorkerSchema()` (and by the test
 * harness template — see `testing/harness.ts`).
 *
 * Jobs inserted in an open transaction are invisible to the worker until
 * commit (standard graphile-worker semantics); LISTEN/NOTIFY fires on
 * commit, so delivery latency is unchanged.
 */

const ENVELOPES = {
  [REINDEX_PERSON_TASK]: reindexPersonEnvelope,
  [REINDEX_JOB_TASK]: reindexJobEnvelope,
  [DELIVER_EMAIL_TASK]: deliverEmailEnvelope,
  [DELIVER_PUSH_TASK]: deliverPushEnvelope,
  [DELIVER_SMS_TASK]: deliverSmsEnvelope,
  [DELIVER_PERSON_WEBHOOK_TASK]: deliverPersonWebhookEnvelope,
  [DELETE_SMS_RECORD_TASK]: deleteSmsRecordEnvelope,
  [PROCESS_IMPORT_SOURCE_TASK]: processImportSourceEnvelope,
  [RENDER_IMPORT_THUMBNAIL_TASK]: renderImportThumbnailEnvelope,
  [RENDER_AVATAR_DISPLAY_TASK]: renderAvatarDisplayEnvelope,
  [PROCESS_ORG_IMPORT_SOURCE_TASK]: processOrgImportSourceEnvelope,
  [JOB_FIT_REJUDGE_TASK]: jobFitRejudgeEnvelope,
  [JOB_FIT_PERSON_REJUDGE_TASK]: jobFitPersonRejudgeEnvelope,
  [PERSON_CYCLE_TASK]: personCycleEnvelope,
  [MATCH_NOTE_DRAFT_TASK]: matchNoteDraftEnvelope,
  [CONVERSATION_REPLY_DRAFT_TASK]: conversationReplyDraftEnvelope,
  [JOB_FAN_TASK]: jobFanEnvelope,
} as const;

/** The task identifiers the db choke points enqueue (contracts in `@matchwire/schema`). */
export type DbEnqueuedTask = keyof typeof ENVELOPES;

/**
 * Every identifier a db-side enqueue accepts — the envelope registry's key
 * set, exported so an operator surface can tell "a task this queue knows"
 * from a typo before it reaches `enqueueJobInTx`.
 */
export const DB_ENQUEUED_TASKS = Object.keys(ENVELOPES) as readonly DbEnqueuedTask[];

/**
 * The priority band of every db-enqueued task (ADR-0199): deliveries
 * first, reactions next, everything unclassified at graphile's default 0.
 * The band is a property of the TASK here — callers stay untouched, and the
 * `Record`'s exhaustiveness makes classifying a NEW task a type error rather
 * than a silent default. The one context-dependent task
 * (`match:recompute_owner`) never passes this choke — it is enqueued only by
 * worker-side `addJob` call sites, each carrying its own constant.
 */
export const TASK_PRIORITY: Record<DbEnqueuedTask, number> = {
  [DELIVER_EMAIL_TASK]: JOB_PRIORITY.delivery,
  [DELIVER_PUSH_TASK]: JOB_PRIORITY.delivery,
  [DELIVER_SMS_TASK]: JOB_PRIORITY.delivery,
  [DELIVER_PERSON_WEBHOOK_TASK]: JOB_PRIORITY.delivery,
  [PERSON_CYCLE_TASK]: JOB_PRIORITY.reaction,
  [MATCH_NOTE_DRAFT_TASK]: JOB_PRIORITY.reaction,
  [CONVERSATION_REPLY_DRAFT_TASK]: JOB_PRIORITY.reaction,
  [JOB_FIT_REJUDGE_TASK]: JOB_PRIORITY.reaction,
  [JOB_FIT_PERSON_REJUDGE_TASK]: JOB_PRIORITY.reaction,
  [JOB_FAN_TASK]: JOB_PRIORITY.reaction,
  [REINDEX_PERSON_TASK]: 0,
  [REINDEX_JOB_TASK]: 0,
  [PROCESS_IMPORT_SOURCE_TASK]: 0,
  [RENDER_IMPORT_THUMBNAIL_TASK]: 0,
  [RENDER_AVATAR_DISPLAY_TASK]: 0,
  [PROCESS_ORG_IMPORT_SOURCE_TASK]: 0,
  [DELETE_SMS_RECORD_TASK]: 0,
};

/** The `add_job` arguments every enqueue here carries after the task name. */
function addJobArgs(
  payload: unknown,
  priority: number,
  options: { maxAttempts?: number; jobKey?: string; runAt?: Date },
) {
  const args = [
    sql`payload := ${JSON.stringify(payload)}::json`,
    // Every db enqueue carries its task's band (ADR-0199) — the default
    // band's tasks write an explicit 0, which is graphile's own default.
    sql`priority := ${priority}::int`,
  ];
  if (options.maxAttempts !== undefined) {
    args.push(sql`max_attempts := ${options.maxAttempts}::int`);
  }
  if (options.jobKey !== undefined) {
    args.push(sql`job_key := ${options.jobKey}::text`);
  }
  if (options.runAt !== undefined) {
    args.push(sql`run_at := ${options.runAt.toISOString()}::timestamptz`);
  }
  return args;
}

/**
 * Insert one job row in the caller's open transaction. The payload parses
 * against its schema envelope first, rejecting before any
 * write reaches the queue).
 */
export async function enqueueJobInTx(
  tx: Transaction,
  identifier: DbEnqueuedTask,
  payload: unknown,
  options: {
    /** Graphile retry budget for this job; omitted means the worker default. */
    maxAttempts?: number;
    /**
     * Graphile `job_key` is the backfill's idempotency handle. With
     * the default `job_key_mode: 'replace'`, re-enqueueing the same key
     * updates the pending row instead of inserting a duplicate. Omitted =
     * every call inserts a new row.
     */
    jobKey?: string;
    /**
     * When the job becomes runnable; omitted means now. With a `jobKey`, a
     * re-enqueue replaces the pending row's run time too — a later `runAt`
     * pushes the one pending run back (the debounce a reaction to a burst wants).
     */
    runAt?: Date;
  } = {},
): Promise<void> {
  const parsed = ENVELOPES[identifier].parse(payload);
  const args = [sql`${identifier}`, ...addJobArgs(parsed, TASK_PRIORITY[identifier], options)];
  await tx.execute(sql`SELECT graphile_worker.add_job(${sql.join(args, sql`, `)})`);
}

/**
 * Insert one job row for a task a loaded EE module owns, in the caller's open
 * transaction — the same `graphile_worker.add_job` statement as
 * {@link enqueueJobInTx}, with the three things the core cannot know for a
 * task it does not define left to the caller: the name may not be one the
 * core data layer enqueues (that call is `enqueueJobInTx`, which parses and
 * bands it; a core task only the crontab fires has no envelope here); the
 * payload is written as given, so the module parses its own envelope before
 * calling and the task body parses it again when the job runs; and the
 * caller passes the band's priority itself (ADR-0199: every enqueued job
 * carries its band's constant). The identifier is checked against the data
 * layer's envelope registry at run time, so a module cannot bypass a core
 * envelope by naming one of those tasks here.
 */
export async function enqueueEditionJobInTx(
  tx: Transaction,
  identifier: string,
  payload: unknown,
  options: {
    /** The task's band (`JOB_PRIORITY` in `@matchwire/schema`), written as given. */
    priority: number;
    /** Graphile retry budget for this job; omitted means the worker default. */
    maxAttempts?: number;
    /** Graphile `job_key`, the same idempotency handle as in {@link enqueueJobInTx}. */
    jobKey?: string;
    /** When the job becomes runnable; omitted means now. */
    runAt?: Date;
  },
): Promise<void> {
  if ((DB_ENQUEUED_TASKS as readonly string[]).includes(identifier)) {
    throw new RangeError(
      `"${identifier}" is a task the core data layer enqueues: enqueue it through ` +
        "enqueueJobInTx, which parses its envelope and carries its band.",
    );
  }
  const args = [sql`${identifier}`, ...addJobArgs(payload, options.priority, options)];
  await tx.execute(sql`SELECT graphile_worker.add_job(${sql.join(args, sql`, `)})`);
}

/**
 * The ONE order every writer that takes several `agent:job_fit_rejudge` job
 * keys in a single transaction takes them in: ascending by UTF-16 code unit
 * (never `localeCompare` — the order must not depend on the process locale).
 * The key row is the lock resource, so two writers that disagree on the order
 * can deadlock on each other's next key.
 *
 * Every writer keeps it: the exposure writer (`impressions.ts`) and the
 * consent seam (`consent.ts`) sort their sets; the compound writers that pass
 * the seam and then take their OWN job's key — the interest write
 * (`interests.ts`) and the room's slot proposal (`interview-slots.ts`) — name
 * that job to the seam (`rejudgeAlongsideJobIds`), which takes the union in
 * this order, so their later enqueue is a DO UPDATE on a row they already
 * hold. A writer that takes ONE key (`job-briefs.ts`) has nothing to order.
 */
export function compareJobIdsForRejudge(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
