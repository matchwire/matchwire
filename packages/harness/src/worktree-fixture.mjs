// The repository pair the worktree suites start from: a bare `origin.git` and a
// `repo` with one commit pushed to `main`. Building it takes nine git
// processes, so a test file builds it once, as a template, and every test gets
// a copy of its own under a fresh temp root. A test may add worktrees, commits
// and config to its copy; nothing reaches the template or another copy.
//
// The pair holds one absolute path: the origin URL in `repo/.git/config`. The
// copy rewrites it to its own `origin.git` by editing the file, with no git
// process, and refuses a config where the template's path does not occur
// exactly once: a copy that kept it would push to the template.
//
// The one tracked file is `fixture.txt`, exported as `TRACKED_FILE`. It is not
// named like a README: this module is not a test file by name, and a module
// that names one of its package's own Markdown files reads as a build module
// naming a file the build leaves out (`scripts/turbo-root-inputs.test.mjs`).
//
// Node built-ins only: this runs before any install.
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** The file the template's one commit tracks, at the root of `repo`. */
export const TRACKED_FILE = "fixture.txt";

let template;

/** Built on first use; removed when the process that built it ends. */
function templateRoot() {
  if (template !== undefined) return template;
  const root = mkdtempSync(join(tmpdir(), "wtfixture-template-"));
  process.on("exit", () => rmSync(root, { recursive: true, force: true }));

  const origin = join(root, "origin.git");
  execFileSync("git", ["init", "--bare", "--initial-branch=main", origin]);

  const repo = join(root, "repo");
  execFileSync("git", ["init", "--initial-branch=main", repo]);
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "test");
  git(repo, "config", "commit.gpgsign", "false");
  writeFileSync(join(repo, TRACKED_FILE), "fixture\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  git(repo, "remote", "add", "origin", origin);
  git(repo, "push", "-u", "origin", "main");

  template = root;
  return template;
}

/**
 * A copy of the template pair for the test `t`, under a temp root named with
 * `prefix` and removed when the test ends: `{ root, repo }`, with the bare
 * origin at `<root>/origin.git`.
 */
export function worktreeFixture(t, prefix) {
  const from = templateRoot();
  const root = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  cpSync(from, root, { recursive: true });

  const config = join(root, "repo", ".git", "config");
  const parts = readFileSync(config, "utf8").split(join(from, "origin.git"));
  if (parts.length !== 2) {
    throw new Error(
      `worktree-fixture: the template's origin path occurs ${parts.length - 1} times in ${config}, not once`,
    );
  }
  writeFileSync(config, parts.join(join(root, "origin.git")));

  return { root, repo: join(root, "repo") };
}
