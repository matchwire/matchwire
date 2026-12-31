import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { artifactName, sourceSchema, ghDownload } from "@matchwire/evals/quality-artifacts";
import {
  dailyJobs,
  DIAGNOSIS_JOB,
  DIAGNOSIS_START_JOB,
  savedEnvelope,
  saveJson,
} from "@matchwire/evals/quality-collection";
import { artifactReceiptSchema } from "@matchwire/evals/quality-outcomes";
import {
  boundedBytes,
  loadJson,
  reserveStore,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { collectDailyInventory } from "./quality-daily";
import { admitCollected } from "./quality-admission";
import { diagnoseRevisions } from "./quality-revisions";
import { diagnoseCause } from "./quality-cause";
import {
  diagnosisCheckpointSchema,
  remainingDiagnosis,
  selectedTrials,
  selectDiagnosis,
  checkDiagnosisCheckpoint,
  diagnosisResults,
  trialStart,
  type DiagnosisCheckpoint,
  type DiagnosisResult,
} from "./quality-diagnosis-checkpoint";

const REUSE_CHECK_BUDGET_MS = 30000;
const mode = process.argv[2];
const safely = <T>(read: () => T): T => {
  try {
    return read();
  } catch {
    throw new Error("diagnosis-prepare-unavailable");
  }
};
const get = (path: string): unknown =>
  safely(() =>
    JSON.parse(
      execFileSync("gh", ["api", path], {
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 8388608,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    ),
  );
const runId = Number(process.env.GITHUB_RUN_ID),
  attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const jobName =
  process.env.GITHUB_JOB === "quality-diagnosis-start" ? DIAGNOSIS_START_JOB : DIAGNOSIS_JOB;
const jobs = safely(() => dailyJobs(get, runId, attempt)).filter((j) => j.name === jobName);
if (jobs.length !== 1) throw new Error("diagnosis-job-binding");
const source = safely(() =>
  sourceSchema.parse({
    repo: "matchwire/matchwire",
    workflow: "harness-tests.yml",
    branch: process.env.GITHUB_REF_NAME ?? "",
    runId,
    attempt,
    jobId: jobs[0]?.id,
    sha: process.env.GITHUB_SHA,
  }),
);
const output = (key: string, value: string) =>
  safely(() => appendFileSync(z.string().parse(process.env.GITHUB_OUTPUT), `${key}=${value}\n`));
const directory = safely(() => mkdtempSync(join(tmpdir(), "quality-producer-")));
if (mode === "receipt") {
  const r = safely(() => artifactReceiptSchema.parse(JSON.parse(process.env.SOURCE_RECEIPT ?? "")));
  if (!isDeepStrictEqual(r.source, source)) throw new Error("receipt-source");
  console.log(JSON.stringify({ dailyReceipt: 1, receipt: r }));
} else {
  if (mode !== "run") throw new Error("diagnosis-mode");
  // What this job's own selection step left; the originals are authenticated again below.
  const payload: DiagnosisCheckpoint = safely(() =>
    checkDiagnosisCheckpoint(loadJson(z.string().parse(process.env.SELECTION_FILE))),
  );
  if (payload.selected) {
    const inventory = payload.selected;
    if (
      !isDeepStrictEqual(
        collectDailyInventory(get, ghDownload, inventory.evidence, directory),
        inventory,
      )
    )
      throw new Error("inventory-mismatch");
    const previous = diagnosisResults(payload);
    const selected = selectedTrials(payload).map((trial) => {
      const start = trialStart(payload.starts, inventory, trial);
      if (!start) throw new Error("start-missing");
      return { trial, start };
    });
    const results: DiagnosisResult[] = [];
    const pending = new Set<string>();
    // A stop ends the trial under diagnosis as a deadline and starts no further trial.
    let stopped = false;
    let current: AbortController | undefined;
    const stop = () => {
      stopped = true;
      current?.abort();
    };
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    try {
      // Serially, each within what is left of its own start.
      for (const { trial, start } of selected) {
        if (stopped) {
          pending.add("deadline");
          continue;
        }
        const abort = new AbortController();
        current = abort;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const admission = admitCollected(
            get,
            ghDownload,
            artifactReceiptSchema.parse(inventory.evidence.find((e) => e.id === trial.artifactId)),
            directory,
          );
          const existing = previous.find((r) => r.diagnosis.occurrence === trial.occurrence);
          const remainingMs = remainingDiagnosis(start, Date.now());
          timer = setTimeout(() => abort.abort(), remainingMs || REUSE_CHECK_BUDGET_MS);
          const diagnosed = await diagnoseRevisions(admission, {
            repository: resolve("../.."),
            directory,
            databaseUrl: process.env.DATABASE_URL ?? "",
            budgetMs: remainingMs || REUSE_CHECK_BUDGET_MS,
            signal: abort.signal,
            existing: existing?.diagnosis,
            reuseOnly: remainingMs === 0,
          });
          const diagnosis = diagnosed.diagnosis;
          let finding = diagnosed.reused ? (existing?.finding ?? null) : null;
          let usage: number | "unknown" = "unknown",
            status = diagnosed.reused ? "reused" : diagnosis.classification;
          const shouldDiagnoseCause =
            (!diagnosed.reused || !finding) &&
            diagnosis.classification === "bug" &&
            remainingDiagnosis(start, Date.now()) > 0;
          if (shouldDiagnoseCause) {
            const command = execFileSync("which", ["claude"], {
              encoding: "utf8",
              timeout: 5000,
            }).trim();
            if (
              execFileSync(command, ["--version"], { encoding: "utf8", timeout: 10000 })
                .trim()
                .split(" ")[0] !== "2.1.236"
            )
              throw new Error("diagnosis-version");
            const result = await diagnoseCause(admission, diagnosis, {
              repository: resolve("../.."),
              command,
              oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "",
              signal: abort.signal,
              budgetMs: remainingDiagnosis(start, Date.now()),
            });
            finding = result.finding ?? null;
            usage = result.usage;
            status = result.status;
          }
          results.push({ start: start.identity, inventory, diagnosis, finding, status, usage });
          if (diagnosis.pending !== "none") pending.add(diagnosis.pending);
          if (diagnosis.classification === "bug" && !finding) pending.add("cause-unconfirmed");
        } catch (error) {
          // One trial's failure costs that trial its result and the run its exit code;
          // the trials after it are still diagnosed and what exists is published.
          console.error(error instanceof Error ? error.message : "diagnosis-failed");
          pending.add("incomplete");
          process.exitCode = 1;
        } finally {
          clearTimeout(timer);
        }
      }
    } finally {
      process.removeListener("SIGTERM", stop);
      process.removeListener("SIGINT", stop);
    }
    // Wall time is spent on every selected start, the ones never reached included.
    for (const { start } of selected)
      start.consumedMs = Math.max(
        start.consumedMs,
        Math.min(start.limitMs, Date.now() - Date.parse(start.startedAt)),
      );
    selectDiagnosis(
      payload,
      inventory,
      selected.map(({ trial }) => trial.occurrence),
      results,
    );
    payload.pending = ["writer", ...pending];
  }
  const file = safely(() => {
    const safe = diagnosisCheckpointSchema.parse(payload);
    const file = join(directory, artifactName("quality-checkpoint", source));
    const envelope = savedEnvelope(source, JSON.parse(JSON.stringify(safe)));
    reserveStore(directory, file, boundedBytes(envelope).length, STORE_BYTES);
    saveJson(file, envelope);
    return file;
  });
  output("file", file);
  output("source", JSON.stringify(source));
  console.log(
    JSON.stringify({
      starts: payload.starts.length,
      selected: !!payload.selected,
      // One entry per selected trial, in the selection's order: its result's status, or null.
      statuses: selectedTrials(payload).map(
        (trial) =>
          diagnosisResults(payload).find((r) => r.diagnosis.occurrence === trial.occurrence)
            ?.status ?? null,
      ),
      pending: payload.pending,
    }),
  );
}
