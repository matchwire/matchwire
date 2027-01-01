// The repository a harness script operates on, read off the cwd with one
// explicit seam (docs/decisions/0250).
//
// Every launcher runs these scripts from the repository root — `just`, the
// skills, `automerge.yml` and the test lanes — and `gh` and `git` read the
// cwd the same way. What must NOT be read is the script's own parent
// directory: under `@matchwire/harness` a script runs from
// `node_modules/@matchwire/harness/dist/`, whose parent holds no
// `.github/workflows`, and a reader that fails closed on that absence would
// refuse every run forever. Sibling scripts keep resolving off
// `import.meta.url` — they travel with the package.
//
// `MW_REPO_ROOT` names the root for a caller that must run from elsewhere and
// for the tests that plant a fixture root; the name follows the repository's
// `MW_*` seam convention (`MW_EE_DEV_ROOT`, `MW_TEST_LANES_DIR`). Nothing here
// checks that the directory is a repository: the readers fail closed on what
// they cannot read.
import { resolve } from "node:path";
import process from "node:process";

export const repoRoot = () => resolve(process.env.MW_REPO_ROOT ?? process.cwd());
