import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { intake, readArtifact } from "./quality-intake";

const { values, positionals } = parseArgs({
  options: { replay: { type: "string" }, output: { type: "string" } },
  allowPositionals: true,
});
if (
  !values.output ||
  !isAbsolute(values.output) ||
  (values.replay ? positionals.length !== 0 || !isAbsolute(values.replay) : true)
)
  throw new Error("quality:intake --replay <absolute case> --output <absolute file>");
const executionSha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
let input: unknown;
try {
  input = await readArtifact(values.replay ?? "");
} catch {
  input = null;
}
// Mint before DB imports: standalone cleanup must never own another run's namespace.
process.env.MW_TEST_DB_KEY = `qi${randomBytes(6).toString("hex")}`;
const result = await intake(input, {
  executionSha,
  initialize: async () => {
    const db = await import("@matchwire/db/testing");
    await db.buildTemplateDatabase();
  },
  cleanup: async () => {
    const db = await import("@matchwire/db/testing");
    await db.dropTestDatabases();
  },
  createWorld: async () => {
    const { createQualityWorld } = await import("./quality-world");
    return createQualityWorld();
  },
});
await mkdir(dirname(values.output), { recursive: true });
await writeFile(values.output, JSON.stringify(result, null, 2), { mode: 0o600 });
console.log(
  JSON.stringify({
    decision: result.decision,
    worlds: result.worlds,
    completedChecks: result.completedChecks,
  }),
);
process.exitCode = result.decision === "passed" ? 0 : 1;
