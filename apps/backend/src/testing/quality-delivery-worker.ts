// Launched only by the owned-world supervisor after the network preload.
import "./edition-setup";
import {
  buildTaskList,
  DELIVER_PERSON_WEBHOOK_TIMEOUT_MS,
  type PersonWebhookPostFn,
} from "@matchwire/jobs";
import { makeWorkerUtils, runOnce, type TaskList, type WorkerUtils } from "graphile-worker";
import { DELIVERY_TASKS } from "./quality-delivery-tasks";

// The parent owns the process group. This is no standing runner and it is given no
// crontab: each request drains the named tasks of the pinned set once, in the order
// requests arrive, and a name outside the set is answered as a failure with nothing run.
process.once("disconnect", () => process.exit(1));
// Answered on the output stream, behind whatever the tasks of this drain wrote to it: the
// parent has read every line of a drain by the time it reads that drain's answer.
const answer = (id: unknown, outcome: "ok" | "refused") =>
  console.info(`quality:drain ${Number(id)} ${outcome}`);
const HELD_POLL_MS = 10;
let utils: WorkerUtils | undefined;
/** How many jobs of these tasks could run now, and how many a pass still holds. */
const queued = async (names: string[]) => {
  utils ??= await makeWorkerUtils({ connectionString: process.env.DATABASE_URL });
  const { rows } = await utils.withPgClient((client) =>
    client.query<{ runnable: number; held: number }>(
      `SELECT count(*) FILTER (WHERE locked_at IS NULL AND run_at <= now()
                                 AND attempts < max_attempts)::int AS runnable,
              count(*) FILTER (WHERE locked_at IS NOT NULL)::int AS held
       FROM graphile_worker.jobs WHERE task_identifier = ANY($1::text[])`,
      [names],
    ),
  );
  return rows[0] ?? { runnable: 0, held: 0 };
};
// The product posts a webhook through the guarded fetch, which resolves the name and
// connects to an address itself, and `.test` never resolves. This world posts through
// `fetch` instead, which the preload carries to the webhook sink; the written-form guard
// and the signature before the post still run as the product's.
const postThroughPreload: PersonWebhookPostFn = async (url, init) => {
  const response = await fetch(url, {
    method: "POST",
    headers: init.headers,
    body: init.body,
    signal: AbortSignal.timeout(DELIVER_PERSON_WEBHOOK_TIMEOUT_MS),
    redirect: "manual",
  });
  await response.body?.cancel().catch(() => undefined);
  return { status: response.status };
};
const product = buildTaskList({ postPersonWebhook: postThroughPreload });
let turn = Promise.resolve();
process.on("message", (message) => {
  turn = turn.then(async () => {
    const { id, tasks } = message as { id?: unknown; tasks?: unknown };
    try {
      const pinned: readonly string[] = DELIVERY_TASKS;
      const names = Array.isArray(tasks) ? tasks.map(String) : [];
      if (names.length === 0 || names.some((name) => !pinned.includes(name)))
        throw new Error("task outside the delivery set");
      const taskList: TaskList = {};
      for (const name of names) {
        const task = product[name];
        if (!task) throw new Error("task missing from the product list");
        taskList[name] = task;
      }
      // A pass's return is not taken as "drained": it was seen to come back while a job's row
      // was still locked. The queue itself is asked instead — run again while a job of these
      // tasks is runnable, wait while one is still held, and answer only when neither is so.
      // A job that failed and was rescheduled is neither; it stays queued for the caller to see.
      for (;;) {
        await runOnce({
          connectionString: process.env.DATABASE_URL,
          taskList,
          noHandleSignals: true,
        });
        let state = await queued(names);
        while (state.held > 0 && state.runnable === 0) {
          await new Promise((resolve) => setTimeout(resolve, HELD_POLL_MS));
          state = await queued(names);
        }
        if (state.runnable === 0) break;
      }
      answer(id, "ok");
    } catch {
      answer(id, "refused");
    }
  });
});
process.send?.({ ready: true });
