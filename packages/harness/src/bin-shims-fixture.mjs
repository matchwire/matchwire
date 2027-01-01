// Where the bins a suite spawns live (bin-shims.test.mjs,
// call-forms.test.mjs): pnpm writes a package's `bin` shims only
// into the `node_modules/.bin` of a package that DEPENDS on it, and no
// workspace package depends on the harness — the root because a root internal
// dependency enters turbo's global hash (ADR-0062), the product packages
// because the harness is a consumer repository's registry dependency, never
// the product's (ADR-0250; `scripts/turbo-root-inputs.test.mjs` pins both) —
// so the installed tree holds no shim at all. What the shim suites prove is
// that every entry guard recognises a SYMLINKED argv[1]: pnpm's shim execs
// `<dependent>/node_modules/@matchwire/harness/<bin>` through the symlink pnpm
// writes, and a guard that compares `import.meta.url` with argv[1] unrealpathed
// sees two different paths and exits 0 having done nothing. A temporary tree
// whose `node_modules/@matchwire/harness` is a symlink to the real package
// reproduces exactly that argv[1] without pnpm; the real shim under a registry
// install is covered by publish.yml's smoke.
//
// `EXPECTED` and `judge` are the verdict both suites that run a member from
// an empty root share: the shim suite, and call-forms.test.mjs, which runs the
// `pnpm exec` form of every member that the skills and their guides write that way.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_DIR = realpathSync(join(dirname(fileURLToPath(import.meta.url)), ".."));

/**
 * A fresh temporary tree whose `node_modules/<name>` is a symlink to
 * `packageDir`, and every `bin` of that package's manifest as the path pnpm's
 * shim would exec: `<tree>/node_modules/<name>/<bin target>`, THROUGH the
 * symlink, never realpathed. A manifest that declares no bin is a throw that
 * names the package, so a suite with nothing to spawn is red, never a silent
 * pass over an empty loop. The caller removes `root`.
 */
export function shimTree(packageDir = PACKAGE_DIR) {
  const manifest = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf8"));
  const names = Object.keys(manifest.bin ?? {});
  if (names.length === 0) {
    throw new Error(`${manifest.name} declares no bin; the shim suite has nothing to spawn`);
  }
  const root = mkdtempSync(join(tmpdir(), "mw-harness-shim-tree-"));
  const link = join(root, "node_modules", ...manifest.name.split("/"));
  mkdirSync(dirname(link), { recursive: true });
  symlinkSync(packageDir, link, "dir");
  const bins = Object.fromEntries(names.map((name) => [name, join(link, manifest.bin[name])]));
  return { root, link, bins };
}

/** Exit code and stderr of each known bin against an empty root. */
export const EXPECTED = {
  "mw-new-adr": { status: 1, stderr: /Usage: mw-new-adr/ },
  "mw-renovate-liveness": { status: 2, stderr: /stdin is empty/ },
  "mw-check-specs-archive": { status: 1, stderr: /no specs\/ under .* MW_REPO_ROOT/ },
  "mw-sync-agents": { status: 1, stderr: /no apm\.yml under .* MW_REPO_ROOT/ },
  // No REPO and no number: usage() at exit 2, spelled by the bin name, no path.
  "mw-watch-pr": {
    status: 2,
    stderr: /^usage: REPO=<owner>\/<repo> pnpm exec mw-watch-pr <pr-number> /m,
  },
  // A guard that compares import.meta.url with argv[1] unrealpathed exits 0
  // through the shim having done nothing — the silent green this suite exists
  // to refuse. The two review CLIs refuse on the
  // review workflow's env before any mode could answer.
  "mw-review-prepare": { status: 1, stderr: /review-prepare: required environment value missing/ },
  "mw-review-reuse": { status: 1, stderr: /review-reuse: missing repository\/PR/ },
  "mw-automerge-loop": { status: 2, stderr: /pnpm exec mw-automerge-loop/ },
  "mw-automerge-stack": { status: 2, stderr: /pnpm exec mw-automerge-stack/ },
  "mw-automerge-enable": { status: 2, stderr: /^usage: .* pnpm exec mw-automerge-enable /m },
  // No mode and no event: usage, before the event is read or gh is spawned.
  "mw-merge-hold": { status: 2, stderr: /^usage: GITHUB_EVENT_PATH=<event\.json> / },
  // Usage, one line naming the missing input, or the sweep's real failure.
  "mw-worktree-create": { status: 2, stderr: /^usage: mw-worktree-create <name> \[branch\]/m },
  "mw-worktree-clean": { status: 2, stderr: /^usage: mw-worktree-clean <name> \[branch\]/m },
  "mw-worktree-sweep": { status: 1, stderr: /not a git repository/ },
  "mw-progress-append": { status: 2, stderr: /usage: just progress-append/ },
  "mw-progress-tail": { status: 2, stderr: /could not resolve the main worktree/ },
  "mw-compact-progress": { status: 2, stderr: /could not resolve the main worktree/ },
  "mw-sync-main-checkout": { status: 2, stderr: /could not resolve the main worktree/ },
  "mw-unit-activity": { status: 2, stderr: /usage: mw-unit-activity / },
  "mw-issue-scope": { status: 2, stderr: /^usage: mw-issue-scope <url>/m },
  "mw-unit-claim": { status: 2, stderr: /^usage: mw-unit-claim <issue-url>/m },
  "mw-neighbor-scan": { status: 2, stderr: /usage: pnpm exec mw-neighbor-scan < input\.json/ },
  // The missing ref, or usage spelled by the bin name.
  "mw-merged-gates": { status: 2, stderr: /merged-gates: no `ours` ref given/ },
  "mw-open-stack": { status: 2, stderr: /^usage: mw-open-stack \[--hold\]/m },
  "mw-verify-stack-sync": { status: 2, stderr: /^usage: mw-verify-stack-sync <base>/m },
  // Empty stdin is no request — the result line says so on stdout and
  // the refusal reaches stderr, so a guard that never ran stays distinguishable.
  "mw-harness-learning": {
    status: 1,
    stderr: /^mw-harness-learning: the request ended incomplete/,
  },
  // No window named — usage, before the repository is resolved or gh is spawned.
  "mw-main-reds": {
    status: 2,
    stderr: /^usage: \[REPO=<owner>\/<repo>\] pnpm exec mw-main-reds <hours> /m,
  },
  // No argument is a run that writes. The empty root is no checkout, so it
  // stops before gh or git is asked anything about a repository.
  "mw-update-apply": { status: 2, stderr: /^stop code=no-repository$/m },
  // The same: the empty root is no checkout, so no queue is read.
  "mw-error-apply": { status: 2, stderr: /^stop code=no-repository$/m },
  // No mode named: usage, before the work tree is read or the binary fetched.
  "mw-sast": { status: 2, stderr: /^usage: mw-sast --all \| --changed/m },
  "mw-harness-pin-age": { status: 2, stderr: /^harness-pin-age: cannot read .*package\.json/ },
  // No command named: usage, before the config is read or gh is spawned.
  "mw-scheduled-runs": {
    status: 2,
    stderr: /^usage: \[REPO=<owner>\/<repo>\] pnpm exec mw-scheduled-runs record <id> /m,
  },
};

/**
 * The verdict for one shim run. Every run — a known entry or a bin the table
 * does not know — must exit non-zero with something on stderr, so the silent
 * exit 0 of an entry guard that did not recognise argv[1] stays red with or
 * without an entry, and so does an exit 0 that prints a line. A known entry
 * also pins the exit code and the message.
 */
export function judge(name, run, expected) {
  assert.notEqual(run.status, 0, `${name} exited 0 from an empty root: ${run.stdout}`);
  assert.ok(run.stderr.length > 0, `${name} said nothing on stderr`);
  if (expected === undefined) return;
  assert.equal(run.status, expected.status, `${name}: ${run.stderr}`);
  assert.match(run.stderr, expected.stderr, name);
}
