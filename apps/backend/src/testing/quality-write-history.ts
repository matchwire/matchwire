import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { inventorySchema } from "@matchwire/evals/quality-outcomes";
import { inventoryDigest } from "./quality-diagnosis-checkpoint";
import { STRING_SHORT_MAX_LENGTH, STRING_MEDIUM_MAX_LENGTH } from "@matchwire/schema";
import {
  artifactName,
  listArtifacts,
  retrieveArtifact,
  sourceSchema,
  type Source,
  type Download,
  type ArtifactReceipt,
} from "@matchwire/evals/quality-artifacts";
import type { GitHubConfig } from "@matchwire/evals/quality-github-writer";
import { checkpointPages as pages } from "./quality-write-checkpoint";
import {
  callerSchema,
  emptyScope,
  mergeScope,
  validateScope,
  type ScopeCaller,
  type ScopeCheckpoint,
} from "./quality-write-scope";

const id = z.number().int().positive().safe();
const runSchema = z.object({
  id,
  run_number: id,
  run_attempt: id,
  workflow_id: id,
  path: z.string().max(STRING_MEDIUM_MAX_LENGTH),
  head_sha: sourceSchema.shape.sha,
  head_branch: z.string().max(STRING_MEDIUM_MAX_LENGTH),
  event: z.string().max(STRING_SHORT_MAX_LENGTH),
});
const jobSchema = z.object({
  id,
  run_id: id,
  run_attempt: id,
  name: z.string().max(STRING_MEDIUM_MAX_LENGTH),
  status: z.enum(["queued", "requested", "waiting", "pending", "in_progress", "completed"]),
  conclusion: z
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
    .nullable(),
  started_at: z.iso.datetime().nullable(),
  completed_at: z.iso.datetime().nullable(),
});
/** The configured caller owns serialization and producer trust; native reads prove its coverage. */
export function readScopeHistory(
  get: (path: string) => unknown,
  download: Download,
  directory: string,
  selected: GitHubConfig,
  caller: ScopeCaller,
  current: Source,
) {
  caller = callerSchema.parse(caller);
  const scope = emptyScope(selected),
    base = `repos/${selected.repository}`;
  let complete = true;
  const runs: NonNullable<ScopeCheckpoint["history"]>["runs"] = [];
  scope.history = { caller, complete: false, runs };
  try {
    z.object({ id: z.literal(selected.repositoryId) }).parse(get(base));
    z.object({
      id: z.literal(caller.workflowId),
      path: z.literal(`.github/workflows/${caller.workflow}`),
    }).parse(get(`${base}/actions/workflows/${caller.workflowId}`));
    if (
      current.repo !== selected.repository ||
      current.workflow !== caller.workflow ||
      current.branch !== caller.branch ||
      !caller.producerShas.includes(current.sha)
    )
      throw new Error("history-caller-source");
    const native = pages(
      get,
      `${base}/actions/workflows/${caller.workflowId}/runs`,
      "workflow_runs",
      runSchema,
    ).sort((a, b) => a.run_number - b.run_number);
    if (!native.length || new Set(native.map((r) => r.id)).size !== native.length)
      throw new Error("history-runs");
    const jobs: { source: Source; run: (typeof native)[number]; job: z.infer<typeof jobSchema> }[] =
      [];
    for (const run of native) {
      if (
        run.workflow_id !== caller.workflowId ||
        run.path !== `.github/workflows/${caller.workflow}`
      )
        throw new Error("history-workflow");
      for (let attempt = 1; attempt <= run.run_attempt; attempt++) {
        const attemptRun = runSchema.parse(
          get(`${base}/actions/runs/${run.id}/attempts/${attempt}`),
        );
        if (
          attemptRun.id !== run.id ||
          attemptRun.run_number !== run.run_number ||
          attemptRun.run_attempt !== attempt ||
          attemptRun.workflow_id !== caller.workflowId
        )
          throw new Error("history-attempt");
        if (!["schedule", "workflow_dispatch"].includes(attemptRun.event)) complete = false;
        const all = pages(
          get,
          `${base}/actions/runs/${run.id}/attempts/${attempt}/jobs`,
          "jobs",
          jobSchema,
        );
        if (!all.length) complete = false;
        if (new Set(all.map((j) => j.id)).size !== all.length) throw new Error("history-jobs");
        for (const job of all) {
          if (job.run_id !== run.id || job.run_attempt !== attempt) throw new Error("history-job");
          if (!caller.jobs.includes(job.name) || job.conclusion === "skipped") continue;
          const source = sourceSchema.parse({
            repo: current.repo,
            workflow: caller.workflow,
            runId: run.id,
            attempt,
            jobId: job.id,
            sha: attemptRun.head_sha,
            branch: attemptRun.head_branch,
          });
          if (source.branch !== caller.branch || !caller.producerShas.includes(source.sha))
            complete = false;
          jobs.push({ source, run, job });
        }
      }
    }
    const owned = jobs.filter((j) => isDeepStrictEqual(j.source, current));
    if (owned.length !== 1 || owned[0]?.job.status !== "in_progress")
      throw new Error("history-current-admission");
    const previous = jobs.filter((j) => !isDeepStrictEqual(j.source, current));
    const intervals = [...jobs].sort(
      (a, b) => Date.parse(a.job.started_at ?? "") - Date.parse(b.job.started_at ?? ""),
    );
    if (
      intervals.some(
        (j, i) =>
          !Number.isFinite(Date.parse(j.job.started_at ?? "")) ||
          (i > 0 &&
            Date.parse(intervals[i - 1]?.job.completed_at ?? "") >
              Date.parse(j.job.started_at ?? "")),
      )
    )
      complete = false;
    if (previous.some((j) => j.job.status !== "completed")) complete = false;
    const start = Date.parse(owned[0]?.job.started_at ?? "");
    if (
      !Number.isFinite(start) ||
      previous.some(
        (j) =>
          !Number.isFinite(Date.parse(j.job.completed_at ?? "")) ||
          Date.parse(j.job.completed_at ?? "") > start,
      )
    )
      complete = false;
    const ordered = previous.sort(
      (a, b) => Date.parse(b.job.completed_at ?? "") - Date.parse(a.job.completed_at ?? ""),
    );
    let inherited: ScopeCheckpoint["history"] = null;
    const accepted = new Map<string, ArtifactReceipt>();
    for (const { source, job } of ordered) {
      const key = JSON.stringify(source);
      const covered = inherited?.runs
        .flatMap((r) => r.publications)
        .find((p) => isDeepStrictEqual(p.source, source));
      if (covered?.receipt) {
        accepted.set(key, covered.receipt);
        continue;
      }
      try {
        if (
          job.status !== "completed" ||
          source.branch !== caller.branch ||
          !caller.producerShas.includes(source.sha)
        )
          throw new Error("history-unsettled");
        const matches = listArtifacts(get, current.repo, source.runId).filter(
          (a) => a.name === artifactName("quality-checkpoint", source),
        );
        const asset = matches[0];
        if (matches.length !== 1 || !asset?.digest) throw new Error("history-publication");
        const receipt: ArtifactReceipt = {
          id: asset.id,
          digest: asset.digest,
          source,
          kind: "quality-checkpoint",
        };
        const payload = z
          .object({
            qualityWrite: z.object({ scope: z.unknown() }),
            outcomeManifest: z.unknown().optional(),
          })
          .parse(retrieveArtifact(get, download, receipt, directory).envelope.payload);
        const saved = validateScope(payload.qualityWrite.scope, selected);
        mergeScope(scope, saved);
        if (payload.outcomeManifest) {
          const manifest = z.object({ inventory: inventorySchema }).parse(payload.outcomeManifest);
          scope.manifests.push({
            inventory: inventoryDigest(manifest.inventory),
            artifact: receipt,
          });
        }
        accepted.set(key, receipt);
        if (
          !inherited &&
          saved.history?.complete &&
          isDeepStrictEqual({ ...saved.history.caller, producerShas: caller.producerShas }, caller)
        ) {
          const publications = saved.history.runs.flatMap((r) => r.publications);
          const self = publications.filter((p) => p.receipt === null);
          const ownPublication = self[0];
          if (
            self.length !== 1 ||
            !ownPublication ||
            !isDeepStrictEqual(ownPublication.source, source)
          )
            throw new Error("history-predecessor-self");
          ownPublication.receipt = receipt;
          if (
            saved.history.runs.some(
              (r, i) =>
                r.number !== i + 1 ||
                r.publications.some(
                  (p) =>
                    p.source.runId !== r.id ||
                    p.source.attempt > r.attempt ||
                    (p.receipt && !isDeepStrictEqual(p.source, p.receipt.source)),
                ),
            )
          )
            throw new Error("history-predecessor-coverage");
          inherited = saved.history;
        }
      } catch {
        complete = false;
      }
    }
    for (const [index, run] of native.entries()) {
      if (run.run_number !== index + 1) complete = false;
      const old = inherited?.runs.find((r) => r.id === run.id);
      if (old && (old.number !== run.run_number || old.attempt > run.run_attempt)) complete = false;
      const publications = jobs
        .filter((j) => j.run.id === run.id)
        .map(({ source }) => ({
          source,
          receipt: isDeepStrictEqual(source, current)
            ? null
            : (accepted.get(JSON.stringify(source)) ?? null),
        }));
      if (publications.some((p) => p.receipt === null && !isDeepStrictEqual(p.source, current)))
        complete = false;
      if (
        old?.publications.some(
          (p) => !publications.some((n) => isDeepStrictEqual(n.source, p.source)),
        )
      )
        complete = false;
      runs.push({ id: run.id, number: run.run_number, attempt: run.run_attempt, publications });
    }
    if (inherited?.runs.some((r) => !native.some((n) => n.id === r.id))) complete = false;
    const after = pages(
      get,
      `${base}/actions/workflows/${caller.workflowId}/runs`,
      "workflow_runs",
      runSchema,
    ).sort((a, b) => a.run_number - b.run_number);
    if (!isDeepStrictEqual(native, after)) complete = false;
    scope.history.complete = complete;
  } catch {
    scope.history.complete = false;
  }
  return scope;
}
