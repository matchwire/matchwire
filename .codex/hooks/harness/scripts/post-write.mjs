#!/usr/bin/env node
// Single PostToolUse entry point: run the steps strictly in order, today the
// formatter alone. Registering several hook commands ran them concurrently
// (observed on Codex), so a step that reads what an earlier one writes must be
// a step here, never a second hook. The first step inherits this process's
// stdin and reads the hook payload itself; later steps have no stdin.
// Nothing here reads the payload or hands it on, so no step waits on a pipe
// this script made (docs/decisions/0178). Exit 2 (model-visible warning) when
// any step failed; their stderr is forwarded verbatim. The deployed skills
// are not re-synced here: `pnpm agents:sync` runs `apm install`, and the stop
// gate's `pnpm agents:check` reports a source edited without it.
// Test seam: MW_POST_WRITE_STEPS overrides the step scripts (comma-separated
// paths; the FIRST step receives stdin, matching the real pipeline).
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const steps = process.env.MW_POST_WRITE_STEPS
  ? process.env.MW_POST_WRITE_STEPS.split(",").filter(Boolean)
  : [join(dirname(fileURLToPath(import.meta.url)), "format-changed.mjs")];

let failed = false;
steps.forEach((script, index) => {
  const result = spawnSync(process.execPath, [script], {
    stdio: [index === 0 ? "inherit" : "ignore", "pipe", "pipe"],
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) process.stderr.write(`post-write: ${script}: ${result.error.message}\n`);
  if (result.error || result.status !== 0) failed = true;
});
process.exit(failed ? 2 : 0);
