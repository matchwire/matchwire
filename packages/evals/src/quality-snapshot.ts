import { STRING_SHORT_MAX_LENGTH, STRING_MEDIUM_MAX_LENGTH } from "@matchwire/schema";
import { z } from "zod";
const HOUR_MS = 3_600_000;
export const WORKFLOWS = ["eval.yml", "harness-tests.yml"] as const;
// Coverage contract, not every conditional/reporting step. A renamed measurement
// is visibly unmeasured until this registry follows the workflow in the same PR.
export const MEASUREMENTS: Record<string, readonly string[]> = {
  "eval.yml": [
    "Structured-output contract smoke (does the provider accept our schemas?)",
    "Promptfoo live eval (floor threshold)",
    "Golden retrieval with real embeddings (record-only)",
  ],
};
const id = z.number().int().positive().safe();
const status = z.enum(["queued", "requested", "waiting", "pending", "in_progress", "completed"]);
const conclusion = z
  .enum([
    "success",
    "failure",
    "cancelled",
    "timed_out",
    "action_required",
    "neutral",
    "skipped",
    "stale",
    "startup_failure",
  ])
  .nullable();
export const runSchema = z.object({
  id,
  run_attempt: id,
  path: z.string().max(STRING_MEDIUM_MAX_LENGTH),
  event: z.string().max(STRING_SHORT_MAX_LENGTH),
  head_branch: z.string().max(STRING_MEDIUM_MAX_LENGTH),
  head_sha: z.string().regex(/^[a-f0-9]{40}$/),
  status,
  conclusion,
  created_at: z.iso.datetime(),
  updated_at: z.iso.datetime(),
});
export const jobSchema = z.object({
  id,
  run_id: id,
  run_attempt: id,
  name: z.string().max(STRING_MEDIUM_MAX_LENGTH),
  status,
  conclusion,
  started_at: z.iso.datetime().nullable().optional(),
  completed_at: z.iso.datetime().nullable().optional(),
  steps: z.array(
    z.object({ number: id, name: z.string().max(STRING_MEDIUM_MAX_LENGTH), status, conclusion }),
  ),
});
type Run = z.infer<typeof runSchema>;
type Job = z.infer<typeof jobSchema>;
export type Get = (endpoint: string) => unknown;
type State =
  | "success"
  | "failure"
  | "pending"
  | "cancelled"
  | "skipped"
  | "unmeasured"
  | "missing"
  | "unavailable";
export interface Signal {
  workflow: string;
  state: State;
  stale: boolean;
  reason?: string;
  run?: Run;
  key?: string;
  jobs?: Job[];
  unmeasured?: string[];
}

function stateOf(run: Pick<Run, "status" | "conclusion">): State {
  if (run.status !== "completed") return "pending";
  switch (run.conclusion) {
    case "success":
      return "success";
    case "failure":
    case "timed_out":
    case "startup_failure":
    case "action_required":
      return "failure";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    default:
      return "unmeasured";
  }
}

function checkSource(run: Run, branch: string, workflow: string, explicit: boolean) {
  if (
    run.head_branch !== branch ||
    run.path !== `.github/workflows/${workflow}` ||
    !(run.event === "schedule" || (explicit && run.event === "workflow_dispatch"))
  ) {
    throw new Error("source-mismatch");
  }
}

export function collectRun(
  get: Get,
  base: string,
  branch: string,
  workflow: string,
  run: Run,
  now: number,
  maxAgeHours: number,
  explicit: boolean,
  normalDaily = false,
): Signal {
  checkSource(run, branch, workflow, explicit);
  const jobs: Job[] = [];
  const seen = new Set<number>();
  let total: number | undefined;
  for (let page = 1; ; page++) {
    const response = z
      .object({ total_count: z.number().int().nonnegative(), jobs: z.array(jobSchema) })
      .parse(
        get(
          `${base}/actions/runs/${run.id}/attempts/${run.run_attempt}/jobs?per_page=100&page=${page}`,
        ),
      );
    const hasJobTotalChanged = total !== undefined && total !== response.total_count;
    if (hasJobTotalChanged) throw new Error("jobs-changed");
    total = response.total_count;
    for (const job of response.jobs) {
      if (job.run_id !== run.id || job.run_attempt !== run.run_attempt || seen.has(job.id)) {
        throw new Error("jobs-mismatch");
      }
      seen.add(job.id);
      jobs.push(job);
    }
    if (jobs.length === total) break;
    const hasIncompleteJobs = jobs.length > total || response.jobs.length === 0 || page >= 100;
    if (hasIncompleteJobs) throw new Error("jobs-incomplete");
  }
  const after = runSchema.parse(get(`${base}/actions/runs/${run.id}/attempts/${run.run_attempt}`));
  if (JSON.stringify(after) !== JSON.stringify(run)) throw new Error("run-changed");
  const dailyJob =
    workflow === "harness-tests.yml"
      ? jobs.find(
          (j) =>
            (isDailyProducer(j.name) || j.name === DAILY_START_JOB) && j.conclusion !== "skipped",
        )
      : undefined;
  const binding = {
    run,
    key: `quality:${base.slice(6)}:${workflow}:${run.id}:${run.run_attempt}`,
    jobs: jobs.map((job) => ({
      ...job,
      steps: job.steps.filter((step) => step.conclusion !== "success"),
    })),
  };
  // A finished run that never created a job row (cancelled while waiting for a runner)
  // ran no daily job either; an unfinished one may still grow its rows.
  if (
    normalDaily &&
    workflow === "harness-tests.yml" &&
    !dailyJob &&
    (jobs.some((j) => j.conclusion !== "skipped") || (!jobs.length && run.status === "completed"))
  )
    return { workflow, state: "skipped", stale: false, reason: "not-daily", ...binding };
  if (
    normalDaily &&
    dailyJob &&
    jobs.some(
      (j) =>
        isDailyProducer(j.name) &&
        j.steps.some((s) => s.name === "Recover without starting" && s.conclusion === "success"),
    )
  )
    return { workflow, state: "skipped", stale: false, reason: "recovery-only", ...binding };
  let state = stateOf(dailyJob ?? run);
  const unmeasured = (MEASUREMENTS[workflow] ?? []).filter((name) => {
    const matching = jobs.flatMap((job) => job.steps).filter((step) => step.name === name);
    return (
      matching.length !== 1 ||
      matching.some(
        (step) =>
          step.status !== "completed" ||
          (step.conclusion !== "success" && step.conclusion !== "failure"),
      )
    );
  });
  if (
    state === "success" &&
    ((dailyJob && !dailyProducerCensus(jobs).complete) ||
      unmeasured.length > 0 ||
      jobs.length === 0 ||
      jobs.some((job) => (!dailyJob || isDailyProducer(job.name)) && stateOf(job) !== "success"))
  ) {
    state = "unmeasured";
  }
  return {
    workflow,
    state,
    stale: now - Date.parse(run.created_at) > maxAgeHours * HOUR_MS,
    ...binding,
    unmeasured,
  };
}

/** Only a first-attempt scheduled exploration refreshes the daily health signal. */
export function dailyFreshness(
  get: Get,
  base: string,
  signals: Signal[],
  incomplete: boolean,
): Signal {
  const workflow = "harness-tests.yml";
  const unknown: Signal = {
    workflow,
    state: "unavailable",
    stale: true,
    reason: "schedule-unknown",
  };
  try {
    const metadata = z
      .object({
        path: z.literal(`.github/workflows/${workflow}`),
        state: z.enum([
          "active",
          "disabled_manually",
          "disabled_inactivity",
          "disabled_fork",
          "deleted",
        ]),
      })
      .parse(get(`${base}/actions/workflows/${workflow}`));
    if (metadata.state !== "active")
      return { workflow, state: "unavailable", stale: true, reason: metadata.state };
    if (incomplete) return unknown;
    const latest = signals
      .filter(
        (s): s is Signal & { run: Run } =>
          s.workflow === workflow &&
          s.run?.event === "schedule" &&
          s.run.run_attempt === 1 &&
          s.jobs?.some(
            (j) =>
              (isDailyProducer(j.name) || j.name === DAILY_START_JOB) && j.conclusion !== "skipped",
          ) === true,
      )
      .sort((a, b) => Date.parse(b.run.created_at) - Date.parse(a.run.created_at))[0];
    return latest
      ? {
          workflow,
          state: latest.state,
          stale: latest.stale,
          reason: "schedule-freshness",
          run: latest.run,
        }
      : { workflow, state: "missing", stale: true, reason: "schedule-missing" };
  } catch {
    return unknown;
  }
}

export const DAILY_JOB = "Quality daily MCP";
export const DAILY_UI_JOB = "Quality daily UI";
export const DAILY_START_JOB = "Quality daily start";
export const DAILY_PRODUCERS = [DAILY_JOB, DAILY_UI_JOB];
export const isDailyProducer = (name: string) => DAILY_PRODUCERS.includes(name);
/** The start job identifies the new generation even when its UI job is missing. */
export function expectedDailyProducers(jobs: z.infer<typeof jobSchema>[]) {
  return jobs.some((j) => j.name === DAILY_START_JOB) ? DAILY_PRODUCERS : [DAILY_JOB];
}

export const COLLECTION_JOB = "Quality daily collection";
export const RECOVERY_JOB = "Quality daily recovery";
/** Count every daily producer claim, including unknown names; auxiliary jobs are not producers. */
export function dailyProducerCensus(allJobs: z.infer<typeof jobSchema>[]) {
  const expected = expectedDailyProducers(allJobs);
  const auxiliary = [DAILY_START_JOB, COLLECTION_JOB, RECOVERY_JOB];
  const jobs = allJobs.filter(
    (job) =>
      job.name.startsWith("Quality daily ") &&
      !auxiliary.includes(job.name) &&
      job.conclusion !== "skipped",
  );
  return {
    jobs,
    complete:
      jobs.length === expected.length &&
      expected.every((name) => jobs.filter((job) => job.name === name).length === 1),
  };
}
