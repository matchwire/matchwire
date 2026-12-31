import { spawnSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot } from "../packages/harness/src/repo-root.mjs";

// Plans live outside this repository. Only these files stay here.
const support = new Set([
  "prd/README.md",
  "prd/_template.md",
  "specs/README.md",
  "specs/_template.md",
  "specs/archive/.gitkeep",
]);

const root = process.env.MW_SPECS_CHECK_ROOT ?? repoRoot();

function checkDirectory(directory: string) {
  for (const entry of readdirSync(join(root, directory), { withFileTypes: true })) {
    const path = `${directory}/${entry.name}`;
    if (entry.isDirectory()) checkDirectory(path);
    else if (!entry.isFile() || !support.has(path)) {
      console.error(`specs:check unexpected path: ${path}`);
      process.exitCode = 1;
    }
  }
}

for (const directory of ["prd", "specs"]) {
  const entry = lstatSync(join(root, directory), { throwIfNoEntry: false });
  if (!entry) continue;
  if (entry.isDirectory()) checkDirectory(directory);
  else {
    console.error(`specs:check expected a directory: ${directory}`);
    process.exitCode = 1;
  }
}
// The shared CLI follows links, so only hand it a tree that passed the walk.
if (process.exitCode) process.exit(process.exitCode);

if (
  "MW_REPO_ROOT" in process.env ||
  "MW_SPECS_CHECK_ROOT" in process.env ||
  lstatSync("specs", { throwIfNoEntry: false })
) {
  const cli = fileURLToPath(
    new URL("../packages/harness/src/check-specs-archive.mjs", import.meta.url),
  );
  const result = spawnSync(process.execPath, [cli], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
