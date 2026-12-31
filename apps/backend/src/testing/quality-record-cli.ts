import { readEvidence } from "./quality-admission";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { MAX_RECORD_BYTES, resultOf } from "./quality-record";
import { runQualityReplay } from "./quality-record-owner";
const { values } = parseArgs({
  options: {
    replay: { type: "string" },
    output: { type: "string" },
    "budget-ms": { type: "string" },
  },
});
if (!values.replay || !values.output || !isAbsolute(values.replay) || !isAbsolute(values.output))
  throw new Error(
    "quality:replay --replay <absolute evidence JSON> --output <absolute JSON> [--budget-ms <1..1800000>]",
  );
const output = values.output;
if (resolve(values.replay) === resolve(output)) throw new Error("input and output must differ");
const inputStat = await stat(values.replay);
const outputStat = await stat(output).catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return null;
  throw error;
});
const isOutputAlias =
  outputStat && inputStat.dev === outputStat.dev && inputStat.ino === outputStat.ino;
if (isOutputAlias) throw new Error("input and output must differ");
await mkdir(dirname(output), { recursive: true });
const save = async (result: unknown) => {
  const pending = `${output}.${process.pid}.pending`;
  await writeFile(pending, JSON.stringify(result), { mode: 0o600 });
  await rename(pending, output);
};
const abort = new AbortController();
const stop = () => abort.abort();
process.once("SIGTERM", stop);
process.once("SIGINT", stop);
let result: Record<string, unknown>;
let validated = false;
try {
  if ((await stat(values.replay)).size > MAX_RECORD_BYTES) throw new Error("invalid input");
  const bytes = await readFile(values.replay);
  if (bytes.length > MAX_RECORD_BYTES) throw new Error("invalid input");
  const record = readEvidence(JSON.parse(bytes.toString()));
  const budgetMs = Number(values["budget-ms"] ?? 180000);
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 1800000)
    throw new Error("invalid budget");
  validated = true;
  const executionSha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
    timeout: 5000,
  }).trim();
  result = await runQualityReplay(record, executionSha, {
    databaseUrl: process.env.DATABASE_URL ?? "",
    budgetMs,
    signal: abort.signal,
    checkpoint: async (record) =>
      save({
        ...(record.schemaVersion === 2
          ? resultOf(record)
          : { verdict: "incomplete", termination: record.termination }),
        record,
      }),
  });
} catch {
  result = {
    verdict: "incomplete",
    termination: validated ? "environment_error" : "invalid_input",
  };
}
process.removeListener("SIGTERM", stop);
process.removeListener("SIGINT", stop);
await save(result);
process.exitCode = result.verdict === "passed" ? 0 : 1;
