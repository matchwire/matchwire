import {
  boundedBytes,
  reserveStore,
  saveBytes,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { startSchema, consumeDailyStart } from "./quality-daily";
import { exploredSchema } from "@matchwire/evals/quality-purposes";
import { dailyStart } from "./quality-daily-start";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  artifactName,
  sourceSchema,
  retrieveArtifact,
  ghDownload,
  type ArtifactReceipt,
} from "@matchwire/evals/quality-artifacts";
import {
  savedEnvelope,
  dailyAdmissionSchema,
  dailyBranch,
  dailyJobs,
  DAILY_JOB,
  DAILY_START_JOB,
  DAILY_UI_JOB,
} from "@matchwire/evals/quality-collection";
import { artifactReceiptSchema } from "@matchwire/evals/quality-outcomes";

const mode = process.argv[2];
const get = (path: string): unknown =>
  JSON.parse(
    execFileSync("gh", ["api", path], {
      encoding: "utf8",
      timeout: 30000,
      maxBuffer: 8388608,
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
const admission = mode === "start" ? await dailyStart() : undefined;
const repo = z.literal("matchwire/matchwire").parse(process.env.GITHUB_REPOSITORY);
const runId = Number(process.env.GITHUB_RUN_ID),
  attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
const run =
  admission?.run ??
  z
    .object({
      head_branch: dailyBranch,
      head_sha: sourceSchema.shape.sha,
      created_at: z.iso.datetime(),
    })
    .parse(get(`repos/${repo}/actions/runs/${runId}/attempts/${attempt}`));
const jobs =
  admission?.jobs ??
  dailyJobs(get, runId, attempt).filter(
    (j) =>
      j.name ===
      (process.env.GITHUB_JOB === "quality-daily-start"
        ? DAILY_START_JOB
        : process.env.GITHUB_JOB === "quality-daily-ui"
          ? DAILY_UI_JOB
          : DAILY_JOB),
  );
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
const directory = admission?.directory ?? mkdtempSync(join(tmpdir(), "quality-daily-"));
const output = (key: string, value: string) =>
  appendFileSync(z.string().parse(process.env.GITHUB_OUTPUT), `${key}=${value}\n`);
const receipt = (): ArtifactReceipt => ({
  source,
  kind: "quality-checkpoint",
  id: Number(process.env.ARTIFACT_ID),
  digest: `sha256:${process.env.ARTIFACT_DIGEST}`,
});
if (mode === "consume-start") {
  const admitted = consumeDailyStart(
    get,
    ghDownload,
    artifactReceiptSchema.parse(JSON.parse(process.env.SOURCE_RECEIPT ?? "")),
    source,
    process.env.GITHUB_JOB === "quality-daily-ui" ? "ui" : "mcp",
    directory,
  );
  output("start-file", admitted.path);
  output("trial", JSON.stringify(admitted.trial));
} else if (mode === "verify-start") {
  const acquired = retrieveArtifact(get, ghDownload, receipt(), directory);
  const payload = z
    .object({
      start: startSchema.optional(),
      dailyAdmission: dailyAdmissionSchema,
      explored: exploredSchema,
    })
    .parse(acquired.envelope.payload);
  if (!isDeepStrictEqual(payload.dailyAdmission.source, source))
    throw new Error("admission-binding");
  output("admission-receipt", JSON.stringify(receipt()));
  if (payload.start?.start) output("start-file", acquired.path);
} else if (mode === "admission-receipt") {
  const r = artifactReceiptSchema.parse(JSON.parse(process.env.SOURCE_RECEIPT ?? ""));
  if (!isDeepStrictEqual(r.source, source) || r.kind !== "quality-checkpoint")
    throw new Error("receipt-binding");
  console.log(JSON.stringify({ dailyAdmissionReceipt: 1, receipt: r }));
} else if (mode === "receipt") {
  const r = JSON.parse(process.env.SOURCE_RECEIPT ?? "") as ArtifactReceipt;
  if (JSON.stringify(r.source) !== JSON.stringify(source)) throw new Error("receipt-binding");
  console.log(JSON.stringify({ dailyReceipt: 1, receipt: r }));
} else if (admission) {
  const start = admission.start;
  const envelope = savedEnvelope(source, {
    ...(start ? { start } : {}),
    dailyAdmission: admission.dailyAdmission,
    explored: admission.explored,
  });
  const file = join(directory, artifactName(envelope.kind, source));
  const bytes = boundedBytes(envelope);
  reserveStore(directory, file, bytes.length, STORE_BYTES);
  saveBytes(file, bytes);
  output("start", String(start?.start ?? false));
  output("file", file);
  output("source", JSON.stringify(source));
} else throw new Error("daily-mode");
