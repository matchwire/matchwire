import { appendFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { DIAGNOSIS_JOB, dailyJobs, WRITER_JOB } from "@matchwire/evals/quality-collection";
import { artifactReceiptSchema } from "@matchwire/evals/quality-outcomes";
import {
  boundedBytes,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { collectionTransport } from "./quality-collection-transport";
import { failureKind } from "./quality-daily-records";
import { diagnosisResults, readDiagnosisCheckpoint } from "./quality-diagnosis-checkpoint";

/**
 * The writer job's two steps around `quality:write` (ADR-0223). `prepare` turns the document of
 * this run's diagnosis job into the writer's input files and reads no other run; `receipt`
 * records what the writer published. Neither holds the tracker's key.
 */
await using transport = collectionTransport(Date.now, undefined, true);
await using _report = {
  [Symbol.asyncDispose]: async () => {
    await transport[Symbol.asyncDispose]();
    console.log(JSON.stringify(transport.report()));
  },
};
const output = (key: string, value: string) =>
  appendFileSync(z.string().parse(process.env.GITHUB_OUTPUT), `${key}=${value}\n`);

/** The receipt in the environment, once its own run and job are read and are the expected ones. */
function ownReceipt(jobName: string) {
  const receipt = artifactReceiptSchema.parse(JSON.parse(process.env.SOURCE_RECEIPT ?? ""));
  const { source } = receipt;
  // A rerun of the writer alone reads the diagnosis of an earlier attempt.
  const isOwn =
    receipt.kind === "quality-checkpoint" &&
    source.repo === "matchwire/matchwire" &&
    source.workflow === "harness-tests.yml" &&
    source.branch === process.env.GITHUB_REF_NAME &&
    source.runId === Number(process.env.GITHUB_RUN_ID) &&
    (jobName === WRITER_JOB
      ? source.attempt === Number(process.env.GITHUB_RUN_ATTEMPT)
      : source.attempt <= Number(process.env.GITHUB_RUN_ATTEMPT));
  if (
    !isOwn ||
    !dailyJobs(transport.get, source.runId, source.attempt).some(
      (job) => job.id === source.jobId && job.name === jobName,
    )
  )
    throw new Error("receipt-source");
  return receipt;
}

function prepare() {
  const directory = join(z.string().parse(process.env.RUNNER_TEMP), "quality-writer");
  mkdirSync(directory, { recursive: true });
  const receipt = ownReceipt(DIAGNOSIS_JOB);
  const download = Object.assign(transport.download, { release: transport.release });
  const document = readDiagnosisCheckpoint(transport.get, download, receipt, directory);
  if (!document.selected) {
    output("ready", "false");
    console.log(JSON.stringify({ state: "nothing-to-write" }));
    return;
  }
  if (!diagnosisResults(document).length) throw new Error("diagnosis-results-missing");
  const files: [string, unknown][] = [
    ["inventory.json", document.selected],
    ["diagnoses.json", [receipt]],
    ...(document.restore ? [["restore.json", document.restore] as [string, unknown]] : []),
  ];
  const bytes = files.reduce((sum, [, value]) => sum + boundedBytes(value).length, 0);
  reserveStore(directory, "", bytes, STORE_BYTES);
  for (const [name, value] of files) saveJson(join(directory, name), value);
  output("restore", String(Boolean(document.restore)));
  output("ready", "true");
}

const stage = z.enum(["prepare", "receipt"]).parse(process.argv[2]);
try {
  if (stage === "prepare") prepare();
  else console.log(JSON.stringify({ dailyReceipt: 1, receipt: ownReceipt(WRITER_JOB) }));
} catch (error) {
  transport.failure(error);
  console.log(JSON.stringify({ state: "failed", stage, reason: failureKind(error) }));
  process.exitCode = 1;
}
