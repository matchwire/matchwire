import { resolve } from "node:path";
import { runEvalLive } from "./eval-live";

/**
 * `pnpm --filter @matchwire/evals eval:live` is how the nightly starts
 * Promptfoo: the same launch as `eval:ci` (the version pin stays in that one
 * script), with Promptfoo's own output withheld from the log and the
 * provider's wording renamed in `promptfoo-results.json` (ADR-0019). Ends with
 * Promptfoo's exit code. To read Promptfoo's own output, run `eval:ci`.
 */
process.exit(
  await runEvalLive({
    command: ["pnpm", "run", "eval:ci"],
    cwd: process.cwd(),
    outputPath: resolve("promptfoo-results.json"),
    print: (line) => console.log(line),
  }),
);
