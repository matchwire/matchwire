import { readFileSync } from "node:fs";
import promptfooCases from "../promptfoo/tests.mjs";
import { formatFailedCase, workflowCommandLine } from "./eval-failed-cases";
import { checkFloor, expectedLanes } from "./eval-floor";

/**
 * `pnpm --filter @matchwire/evals eval:floor [results]` applies the floor to
 * every lane (ADR-0019): every case passes its rubric, and every lane
 * `promptfoo/tests.mjs` builds cases for has results. It prints the
 * failed-case report, once in the log and once per case as an annotation.
 * Fail-closed: a missing or unparseable results file fails, and so does an
 * empty list of lanes. Every annotation line is built by `workflowCommandLine`,
 * this one's own fail-closed line included.
 */
const resultsPath = process.argv[2] ?? "promptfoo-results.json";

try {
  const verdict = checkFloor(
    JSON.parse(readFileSync(resultsPath, "utf8")),
    expectedLanes(promptfooCases),
  );
  for (const line of verdict.lines) console.log(line);
  if (verdict.failedCases.length > 0) {
    console.log("\nFailed cases:");
    for (const failed of verdict.failedCases) {
      for (const line of formatFailedCase(failed)) console.log(line);
    }
    console.log("");
  }
  if (!verdict.ok) {
    for (const problem of verdict.problems) console.error(workflowCommandLine("error", problem));
    process.exit(1);
  }
  console.log("eval:floor OK — every lane has results and every case passed.");
} catch (error) {
  console.error(
    workflowCommandLine("error", `eval:floor failed closed (${resultsPath}): ${error}`),
  );
  process.exit(1);
}
