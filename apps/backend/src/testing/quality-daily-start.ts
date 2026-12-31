import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { sourceSchema } from "@matchwire/evals/quality-artifacts";
import { carryExplored, changedPurposes } from "@matchwire/evals/quality-purposes";
import {
  dailyBranch,
  dailyJobs,
  admissionListing,
  classifyAdmission,
  restoreAdmission,
  dailyReservation,
  DAILY_JOB,
  DAILY_START_JOB,
} from "@matchwire/evals/quality-collection";
import { ghFailure, shapePath } from "./quality-stop-line";

/**
 * The named checks an incomplete start may print as the one that stopped it. A message
 * outside this list prints as `unlisted`: an exception's own text never reaches the log.
 */
export const START_REFUSALS = [
  "current-binding",
  "daily-start-owner",
  "daily-job-binding",
  "download-redirect",
  "download-status",
  "download-body",
  "download-size",
  "jobs-changed",
  "jobs-mismatch",
  "jobs-incomplete",
  "admission-duplicate",
  "admission-scope",
  "purpose-catalog",
] as const;

type FailedRead = {
  operation:
    | "metadata"
    | "jobs"
    | "listing"
    | "tree"
    | "log-api"
    | "log-redirect"
    | "artifact-api"
    | "artifact-redirect"
    | "other";
  kind: "http" | "timeout" | "parse" | "transport";
  status: number | "unknown";
  request: number;
};
/** A read that failed after it was counted; the exception behind it is dropped here. */
class ReadFailed extends Error {}
/** The start's own deadline or request budget. */
class LimitReached extends Error {
  constructor() {
    super("daily-start-incomplete");
  }
}

/** The collector's names for the reads both make; the whole-tree read is the start's own. */
const apiOperation = (path: string): FailedRead["operation"] =>
  path.includes("/git/trees/")
    ? "tree"
    : path.includes("/workflows/")
      ? "listing"
      : path.includes("/jobs?")
        ? "jobs"
        : "metadata";
const downloadOperation = (path: string, api: boolean): FailedRead["operation"] =>
  path.endsWith("/logs")
    ? api
      ? "log-api"
      : "log-redirect"
    : path.endsWith("/zip")
      ? api
        ? "artifact-api"
        : "artifact-redirect"
      : "other";
const fetchFailure = (error: unknown): Pick<FailedRead, "kind" | "status"> => ({
  kind: error instanceof Error && error.name === "TimeoutError" ? "timeout" : "transport",
  status: "unknown",
});
/** What stopped a start that ended in an exception, in fixed words and key names only. */
const stopped = (error: unknown) => {
  if (error instanceof LimitReached) return { cause: "limit" };
  if (error instanceof ReadFailed) return { cause: "read" };
  if (error instanceof z.ZodError) return { cause: "shape", shape: shapePath(error) };
  const name = error instanceof Error ? error.message : "";
  return {
    cause: "refusal",
    refusal: (START_REFUSALS as readonly string[]).includes(name) ? name : "unlisted",
  };
};

/** One admission boundary includes current binding, enumeration and mode classification. */
export async function dailyStart() {
  const observedAt = Date.now(),
    deadline = observedAt + 120000;
  let requests = 0,
    phase = "current",
    reason = "read-failed",
    failedReads = 0,
    lastFailedRead: FailedRead | undefined;
  const remaining = () => {
    const value = deadline - Date.now();
    if (value <= 0) {
      reason = "deadline";
      throw new LimitReached();
    }
    return Math.min(30000, value);
  };
  // Every failed read is counted here, whoever catches it afterwards.
  const failed = (
    operation: FailedRead["operation"],
    failure: Pick<FailedRead, "kind" | "status">,
  ) => {
    failedReads++;
    lastFailedRead = { operation, ...failure, request: requests };
    return new ReadFailed("read-failed");
  };
  const reads = () => ({ failedReads, ...(lastFailedRead ? { lastFailedRead } : {}) });
  const cache = new Map<string, unknown>();
  const get = (path: string): unknown => {
    if (cache.has(path)) return cache.get(path);
    const timeout = remaining();
    if (requests >= 200) {
      reason = "request-budget";
      throw new LimitReached();
    }
    requests++;
    let body: string;
    try {
      body = execFileSync("gh", ["api", path], {
        encoding: "utf8",
        timeout,
        maxBuffer: 8388608,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      throw failed(apiOperation(path), ghFailure(error));
    }
    let result: unknown;
    try {
      result = JSON.parse(body);
    } catch {
      throw failed(apiOperation(path), { kind: "parse", status: "unknown" });
    }
    remaining();
    if (path.includes("/jobs?")) cache.set(path, result);
    return result;
  };
  try {
    const repo = z.literal("matchwire/matchwire").parse(process.env.GITHUB_REPOSITORY);
    const id = z.coerce.number().int().positive().safe();
    const runId = id.parse(process.env.GITHUB_RUN_ID),
      attempt = id.parse(process.env.GITHUB_RUN_ATTEMPT);
    const run = z
      .object({
        id: z.literal(runId),
        run_attempt: z.literal(attempt),
        path: z.literal(".github/workflows/harness-tests.yml"),
        event: z.enum(["workflow_dispatch", "schedule"]),
        repository: z.object({ full_name: z.literal(repo) }),
        head_branch: dailyBranch,
        head_sha: sourceSchema.shape.sha,
        created_at: z.iso.datetime(),
      })
      .parse(get(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}`));
    if (
      run.head_sha !== process.env.GITHUB_SHA ||
      run.head_branch !== process.env.GITHUB_REF_NAME ||
      run.event !== process.env.GITHUB_EVENT_NAME ||
      (run.head_branch !== "main" && run.event !== "workflow_dispatch")
    )
      throw new Error("current-binding");
    const allJobs = dailyJobs(get, runId, attempt);
    const paired = allJobs.some((j) => j.name === DAILY_START_JOB);
    if (paired && process.env.GITHUB_JOB !== "quality-daily-start")
      throw new Error("daily-start-owner");
    const jobs = allJobs.filter((j) => j.name === (paired ? DAILY_START_JOB : DAILY_JOB));
    if (jobs.length !== 1) throw new Error("daily-job-binding");
    const source = sourceSchema.parse({
      repo,
      branch: run.head_branch,
      workflow: "harness-tests.yml",
      runId,
      attempt,
      jobId: jobs[0]?.id,
      sha: run.head_sha,
    });
    const directory = mkdtempSync(join(tmpdir(), "quality-daily-"));
    const download = async (path: string) => {
      let operation: FailedRead["operation"] = "other";
      const read = async (url: string, api: boolean) => {
        const timeout = remaining();
        if (requests >= 200) {
          reason = "request-budget";
          throw new LimitReached();
        }
        requests++;
        operation = downloadOperation(path, api);
        const response = await fetch(url, {
          redirect: "manual",
          signal: AbortSignal.timeout(timeout),
          headers: api ? { Authorization: `Bearer ${process.env.GH_TOKEN ?? ""}` } : {},
        }).catch((error: unknown) => {
          throw failed(operation, fetchFailure(error));
        });
        remaining();
        return response;
      };
      let response = await read(`https://api.github.com/${path}`, true);
      if (response.status === 302) {
        const location = response.headers.get("location");
        const url = location && URL.canParse(location) ? new URL(location) : undefined;
        await response.body?.cancel();
        if (url?.protocol !== "https:" || url.username || url.password)
          throw new Error("download-redirect");
        response = await read(url.href, false);
      }
      if (response.status !== 200) {
        failed(operation, { kind: "http", status: response.status });
        await response.body?.cancel();
        throw new Error("download-status");
      }
      const chunks: Buffer[] = [];
      let bytes = 0;
      const reader = response.body?.getReader();
      if (!reader) throw new Error("download-body");
      for (;;) {
        const chunk = await reader.read().catch((error: unknown) => {
          throw failed(operation, fetchFailure(error));
        });
        remaining();
        if (chunk.done) break;
        bytes += chunk.value.length;
        if (bytes > 8388608) {
          await reader.cancel();
          throw new Error("download-size");
        }
        chunks.push(Buffer.from(chunk.value));
      }
      return Buffer.concat(chunks);
    };
    phase = "listing";
    const fresh = admissionListing(get, source, observedAt);
    const current = fresh.entries.find((e) => e.run.id === runId)?.run;
    // `created_at` stays out of this comparison: the listing and the attempt endpoint can
    // state one run's creation a second apart, and the run id already names the run.
    if (
      current &&
      (current.run_attempt !== attempt ||
        current.head_sha !== run.head_sha ||
        current.event !== run.event)
    )
      throw new Error("current-binding");
    phase = "restore";
    const prior = await restoreAdmission(get, download, fresh, directory, observedAt);
    phase = "classification";
    const classified = classifyAdmission(get, fresh, prior?.dailyAdmission);
    let complete =
      classified.complete &&
      current !== undefined &&
      classified.selected.some((r) => r.id === runId);
    try {
      remaining();
    } catch {
      complete = false;
    }
    if (!complete) {
      process.exitCode = 1;
      console.log(
        JSON.stringify({
          dailyStart: "incomplete",
          phase,
          reason: reason === "read-failed" ? "history-incomplete" : reason,
          requests,
          partial: classified.checkpoint.entries.filter((e) => e.jobs).length,
          ...(reason === "read-failed" ? {} : { cause: "limit" }),
          ...reads(),
        }),
      );
    }
    // The purposes are chosen after completeness is settled: an unreadable tree only moves
    // the choice to the least recently explored side, never the start to incomplete.
    const start =
      complete && current
        ? dailyReservation(current, classified.selected, paired, {
            explored: prior?.explored,
            changed: (candidates) => changedPurposes(get, repo, run.head_sha, candidates),
          })
        : undefined;
    return {
      run,
      jobs,
      directory,
      dailyAdmission: classified.checkpoint,
      start,
      // Each purpose's last reservation rides every start payload, complete or not.
      explored: carryExplored(prior?.explored ?? {}, start, source),
    };
  } catch (error) {
    process.exitCode = 1;
    console.log(
      JSON.stringify({
        dailyStart: "incomplete",
        phase,
        reason,
        requests,
        partial: 0,
        ...stopped(error),
        ...reads(),
      }),
    );
    throw new Error("daily-start-incomplete");
  }
}
