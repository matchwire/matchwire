import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { artifactName, envelopeSchema, sourceSchema } from "@matchwire/evals/quality-artifacts";
import { loadJson } from "@matchwire/evals/quality-storage";
import { dailyJobs } from "@matchwire/evals/quality-collection";
import { startSchema } from "../../backend/src/testing/quality-daily.ts";
import { producerSchema, readEvidence } from "../../backend/src/testing/quality-admission.ts";
import { saveActorDocument } from "../../backend/src/testing/quality-actor-run.ts";

export function uiDailySelection(env: NodeJS.ProcessEnv, sha: string) {
  const envelope = envelopeSchema.parse(loadJson(env.MW_DAILY_START ?? ""));
  const { start } = z.object({ start: startSchema }).parse(envelope.payload);
  assert.equal(envelope.kind, "quality-checkpoint");
  assert.equal(envelope.source.repo, "matchwire/matchwire");
  assert.equal(envelope.source.runId, Number(env.GITHUB_RUN_ID));
  assert.equal(envelope.source.attempt, 1);
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1");
  assert.equal(envelope.source.sha, sha);
  assert.equal(env.GITHUB_SHA, sha);
  assert.equal(env.GITHUB_JOB, "quality-daily-ui");
  assert.ok("version" in start && start.start);
  const trial = start.trials.find((t) => t.producer === "ui");
  assert.ok(trial);
  return trial;
}
/** The normal artifact envelope owns discovery evidence; reports never replace its record. */
export function publishUiDaily(store: string, raw: unknown, status: string) {
  const get = (path: string): unknown =>
    JSON.parse(
      execFileSync("gh", ["api", path], {
        encoding: "utf8",
        timeout: 30000,
        maxBuffer: 8388608,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  const repo = z.literal("matchwire/matchwire").parse(process.env.GITHUB_REPOSITORY);
  const runId = Number(process.env.GITHUB_RUN_ID),
    attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  assert.equal(attempt, 1);
  const run = z
    .object({ head_sha: sourceSchema.shape.sha, head_branch: sourceSchema.shape.branch })
    .parse(get(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}`));
  assert.equal(run.head_sha, process.env.GITHUB_SHA);
  const jobs = dailyJobs(get, runId, attempt).filter((job) => job.name === "Quality daily UI");
  assert.equal(jobs.length, 1);
  const source = sourceSchema.parse({
    repo,
    runId,
    attempt,
    jobId: jobs[0]?.id,
    sha: run.head_sha,
    branch: run.head_branch,
    workflow: "harness-tests.yml",
  });
  const record = raw === undefined ? undefined : readEvidence(raw);
  const trialId =
    record?.schemaVersion === "mixed-1" || record?.schemaVersion === "ui-1"
      ? record.trialId
      : undefined;
  const payload = record
    ? producerSchema.parse({
        version: 1,
        run: { id: runId, name: `daily-ui-${runId}` },
        job: { id: source.jobId, name: "quality-daily-ui" },
        trialId,
        record,
      })
    : { status, executed: false };
  const envelope = envelopeSchema.parse({ version: 1, kind: "quality-evidence", source, payload });
  const name = artifactName("quality-evidence", source);
  saveActorDocument(store, name, envelope);
  if (process.env.GITHUB_OUTPUT)
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `file=${join(store, name)}\nsource=${JSON.stringify(source)}\n`,
    );
}
