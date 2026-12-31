#!/usr/bin/env node
// Fast-forwards the main worktree's `main` onto origin/main — the extracted
// body of `just main-sync` (`pnpm exec mw-sync-main-checkout`), in the same script+test shape as
// worktree-create.mjs / compact-progress.mjs (docs/decisions/0179).
//
// The loop reads its runbooks from that checkout AND runs its scripts/*.mjs
// from it, while nothing on the machine ever advances it: merges happen on
// GitHub, so only `origin/main` moves. `git fetch` cannot stand in for this —
// it moves refs and leaves the checkout byte-identical. A stale checkout does
// not fail loudly either: an old runbook simply reads, and an old script exits
// 0 with a plausible false observation, which is the worse half.
//
// Refuses rather than forces. Every refusal cause is maintainer-side state
// (WIP, a switched branch, unpushed commits) in a checkout this loop does not
// own, so the script reports and changes nothing: no reset, no checkout, no
// stash, no branch move, no install. The one command it runs that moves the
// checkout is `git merge --ff-only origin/main`. Untracked files never block
// it — the untracked loop ledger (docs/decisions/0110), `.env`
// (docs/decisions/0125), and graphify-out/ are exactly what must survive a sync.
//
// Idempotent: with the checkout and its installed dependencies both current it
// does nothing and exits 0, so callers run it unconditionally — the same
// contract as compact-progress.mjs.
//
// Once the checkout is at origin/main, its own `ensure-deps` hook brings
// `node_modules` to the lockfile. A repository that installs this package runs
// its instruments from there, so a fast-forward alone would leave the old
// instruments reading the new configuration. The hook owns the lock, the marker
// and the install command, and does nothing when the marker names this lockfile.
// It runs as a child from the checkout's deployed copy, not as an import: the
// install can replace the package this file was loaded from, and nothing is
// loaded from it after that.
//
// Keep this file free of non-`node:` imports (docs/decisions/0179). The
// checkout it repairs is by definition older than this instrument, so the
// in-tree entry points — the file itself, the `main-sync` recipe — are exactly
// what a stale enough checkout does not contain. Import-free, it runs straight from a blob:
//
//   git fetch origin && git show origin/main:packages/harness/src/sync-main-checkout.mjs \
//     | node --input-type=module -
//
// which is the only entry that cannot itself go stale. One relative import
// breaks that with `ERR_MODULE_NOT_FOUND`, and the breakage is observable only
// from the stale checkout that needs it — so a guard test pins the property
// instead (sync-main-checkout.test.mjs).
//
// Test seam: MW_SYNC_MAIN_DIR overrides main-worktree resolution, the same
// shape as compact-progress.mjs's MW_PROGRESS_LEDGER_DIR.
import { spawnSync } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { join } from "node:path";

const BRANCH = "main";
const REMOTE = "origin";
const REMOTE_REF = `${REMOTE}/${BRANCH}`;

// The loop's own instruments — the runbooks it READS and the scripts it RUNS
// (docs/decisions/0179). Drift here is the harm a stale checkout actually causes.
const INSTRUMENTS = [
  "LOOP.md",
  ".agents/skills/loop-issues/references/LOOP.md",
  ".claude/skills/loop-issues/references/LOOP.md",
  ".agents/skills/loop-issues/references/ISSUES.md",
  ".claude/skills/loop-issues/references/ISSUES.md",
  "AGENTS.md",
  "justfile",
  "harness/",
  ".claude/commands/",
  "scripts/",
  "packages/harness/src/",
];
const DRIFT_SAMPLE = 8;
// Where apm deploys the hook, in this repository and in every consumer.
const ENSURE_DEPS = ".claude/hooks/harness/scripts/ensure-deps.mjs";
// The hook ends by itself: it waits five minutes at most for another install and
// stops its own after ten. This limit is the backstop for a hook that hangs, so
// it is longer than the two together, and above ADR-0178's usual 150 s.
const ENSURE_DEPS_TIMEOUT_MS = 20 * 60 * 1000;

// `status` is -1, never 1, when git could not run at all (spawn failure, or
// death by signal): 1 is a MEANINGFUL exit for `merge-base --is-ancestor`, and
// conflating the two would read "git is missing" as "not an ancestor".
function git(dir, args) {
  const result = spawnSync("git", args, { cwd: dir, encoding: "utf8" });
  return {
    status: result.status ?? -1,
    stdout: (result.stdout ?? "").trim(),
    stderr: (result.stderr ?? "").trim(),
  };
}

function resolveMainWorktreeOrExit() {
  const override = process.env.MW_SYNC_MAIN_DIR;
  if (override) return override;
  // Read the first `worktree ` line ourselves rather than importing
  // worktree-safety.mjs's listWorktrees() — see the import-freedom note above.
  // A cwd that is not a repository makes this exit non-zero, and the loop is
  // instructed to run this and read what it printed, so that case gets a
  // sentence, not a stack trace.
  const listed = git(process.cwd(), ["worktree", "list", "--porcelain"]);
  const first = listed.status === 0 ? listed.stdout.match(/^worktree (.+)$/m)?.[1] : undefined;
  if (!first) {
    console.error(
      `main-sync: could not resolve the main worktree from \`git worktree list\` in ${process.cwd()} — run it from inside the repo, or set MW_SYNC_MAIN_DIR.`,
    );
    process.exit(2);
  }
  return first;
}

const short = (sha) => sha.slice(0, 9);

// How stale the checkout is, in the only terms that survive this failure mode:
// a two-tree diff has no merge-base in it, so it answers correctly in exactly
// the states where `rev-list --count` degenerates.
function reportInstrumentDrift(dir) {
  const drifted = git(dir, ["diff", "--name-only", "HEAD", REMOTE_REF, "--", ...INSTRUMENTS]);
  if (drifted.status !== 0) {
    // Distinguishable from "nothing drifted" on purpose — a silent absence
    // would read as a clean checkout, which is the failure this script exists
    // to prevent.
    console.error(
      `main-sync: could not measure instrument drift in ${dir} (is ${REMOTE_REF} fetched?).`,
    );
    return;
  }
  const files = drifted.stdout === "" ? [] : drifted.stdout.split("\n");
  if (files.length === 0) return;
  console.error(
    `main-sync: the checkout is stale — ${files.length} of the loop's own instruments differ from ${REMOTE_REF}:`,
  );
  for (const file of files.slice(0, DRIFT_SAMPLE)) console.error(`main-sync:   ${file}`);
  if (files.length > DRIFT_SAMPLE) {
    console.error(`main-sync:   … and ${files.length - DRIFT_SAMPLE} more`);
  }
  console.error(
    `main-sync: until it is fixed, work degraded (docs/decisions/0179): read runbooks with \`git show ${REMOTE_REF}:<path>\`, and run scripts/*.mjs from the in-flight unit's worktree, not from ${dir}.`,
  );
}

// Brings the installed dependencies to the lockfile of a checkout that is at
// `sha`, or exits 1 with the reason.
function ensureInstalled(dir, sha) {
  if (!existsSync(join(dir, "pnpm-lock.yaml"))) return;
  const hook = join(dir, ENSURE_DEPS);
  const ran = existsSync(hook)
    ? // The real path: the hook runs as a command only under the path it was loaded from.
      spawnSync(process.execPath, [realpathSync(hook), "--wait"], {
        cwd: dir,
        encoding: "utf8",
        input: JSON.stringify({ cwd: dir }),
        timeout: ENSURE_DEPS_TIMEOUT_MS,
        // The hook prefers this variable to its cwd, and a session started in
        // another checkout carries that checkout's path in it.
        env: { ...process.env, CLAUDE_PROJECT_DIR: dir },
      })
    : { status: null, error: new Error(`${hook} is missing`) };
  if (ran.status === 0) {
    process.stdout.write(ran.stdout);
    return;
  }
  console.error(ran.error ? `main-sync: ${ran.error.message}` : ran.stderr.trimEnd());
  console.error(
    `main-sync: ${dir} itself is at ${short(sha)}, the tip of ${REMOTE_REF}, but its installed dependencies may not match its pnpm-lock.yaml — do not run the installed tools from it; fix the cause above, then rerun \`just main-sync\`.`,
  );
  process.exit(1);
}

const dir = resolveMainWorktreeOrExit();

// Every exit from here to the fast-forward leaves the checkout exactly as it
// was found.
function refuse(reason, recovery) {
  console.error(`main-sync: refused — ${reason}`);
  console.error(`main-sync: recover by ${recovery}`);
  console.error("main-sync: nothing changed — no reset, no checkout, no stash, by design.");
  reportInstrumentDrift(dir);
  process.exit(1);
}

// Fetch first, on purpose: it is the cheap half and it touches no working
// tree, so it stays outside the precondition gate below.
const fetched = git(dir, ["fetch", REMOTE]);
if (fetched.status !== 0) {
  console.error(`main-sync: \`git fetch ${REMOTE}\` failed in ${dir}`);
  if (fetched.stderr) console.error(fetched.stderr);
  // An offline or de-authenticated wake is the loop's most frequent degraded
  // state, and the drift measurement needs no network — it reads the refs the
  // last successful fetch left behind.
  reportInstrumentDrift(dir);
  process.exit(1);
}

// P1 — the main worktree is on `main`. A detached HEAD (a bisect, an
// interrupted rebase or merge, a bare checkout of a SHA) ends up here too.
const head = git(dir, ["symbolic-ref", "--short", "HEAD"]);
if (head.status !== 0 || head.stdout !== BRANCH) {
  refuse(
    head.status === 0
      ? `the main worktree ${dir} is on \`${head.stdout}\`, not \`${BRANCH}\``
      : `the main worktree ${dir} is on a detached HEAD, not \`${BRANCH}\``,
    `checking \`${BRANCH}\` back out there yourself (finish or abort any rebase/merge first), then rerunning \`just main-sync\``,
  );
}

// P2 — no modified tracked files. Stricter than git's own --ff-only, which
// only guards the files the merge touches: the point is not to move a
// checkout out from under the maintainer's work in progress.
const dirty = git(dir, ["status", "--porcelain", "--untracked-files=no"]);
if (dirty.status !== 0) {
  console.error(`main-sync: \`git status\` failed in ${dir}`);
  if (dirty.stderr) console.error(dirty.stderr);
  process.exit(1);
}
if (dirty.stdout !== "") {
  refuse(
    `${dir} has modified tracked files:\n${dirty.stdout}`,
    "committing or setting that work aside yourself, then rerunning `just main-sync` — untracked files never block a sync (PROGRESS.md, PROGRESS-archive.md, .env and graphify-out/ are left alone)",
  );
}

const before = git(dir, ["rev-parse", "HEAD"]);
const remoteMain = git(dir, ["rev-parse", REMOTE_REF]);
if (before.status !== 0 || remoteMain.status !== 0) {
  console.error(`main-sync: could not resolve HEAD or ${REMOTE_REF} in ${dir}`);
  process.exit(1);
}

if (before.stdout === remoteMain.stdout) {
  console.log(`main-sync: already up to date at ${short(before.stdout)}`);
  // An earlier sync may have moved the lockfile without an install after it.
  ensureInstalled(dir, before.stdout);
  process.exit(0);
}

// P3 — the merge really is a fast-forward, asked as a fast-forward question.
// `git rev-list --count origin/main..HEAD` is NOT that question: where the two
// tips share no ancestor it returns the whole length of local `main`, and the
// mirror count returns the whole length of the remote, as a shallow checkout
// shows (docs/decisions/0179). `merge-base` asks it directly and never
// degenerates.
const ancestor = git(dir, ["merge-base", "--is-ancestor", "HEAD", REMOTE_REF]);
// 0 = ancestor, 1 = not an ancestor, anything else = git itself failed. Reading
// an error as "not an ancestor" would let a broken invocation be reported as a
// confident classification, which is the defect this check exists to prevent.
if (ancestor.status !== 0 && ancestor.status !== 1) {
  console.error(`main-sync: \`git merge-base --is-ancestor\` failed in ${dir}`);
  if (ancestor.stderr) console.error(ancestor.stderr);
  reportInstrumentDrift(dir);
  process.exit(1);
}
if (ancestor.status !== 0) {
  const base = git(dir, ["merge-base", "HEAD", REMOTE_REF]);
  // Same rule again: `merge-base` exits 1 for "no merge base" and >1 on error.
  if (base.status !== 0 && base.status !== 1) {
    console.error(`main-sync: \`git merge-base\` failed in ${dir}`);
    if (base.stderr) console.error(base.stderr);
    reportInstrumentDrift(dir);
    process.exit(1);
  }
  if (base.status === 0 && base.stdout !== "") {
    // A real fork point exists, so the counts around it mean what they say.
    const ahead = git(dir, ["rev-list", "--count", `${REMOTE_REF}..HEAD`]);
    refuse(
      `local \`${BRANCH}\` in ${dir} has ${ahead.status === 0 ? ahead.stdout : "some"} commit(s) that ${REMOTE_REF} does not — it has diverged from ${short(base.stdout)}, so no fast-forward exists`,
      `saving them on a branch yourself — \`git -C ${dir} branch ${BRANCH}-local HEAD && git -C ${dir} push ${REMOTE} ${BRANCH}-local\` — then checking that branch on GitHub and moving \`${BRANCH}\` by hand, then rerunning \`just main-sync\`; this never forces \`${BRANCH}\``,
    );
  }
  // No common ancestor at all. Report WHICH of the two causes it is — the
  // counts are meaningless here and are deliberately not printed.
  const shallow = git(dir, ["rev-parse", "--is-shallow-repository"]);
  if (shallow.status === 0 && shallow.stdout === "true") {
    refuse(
      `${dir} is a SHALLOW clone: \`${BRANCH}\` (${short(before.stdout)}) and ${REMOTE_REF} (${short(remoteMain.stdout)}) have no common ancestor, because the grafted history in between is absent — whether \`${BRANCH}\` ALSO carries local commits of its own cannot be told until it is deepened`,
      `deepening that checkout — \`git -C ${dir} fetch --unshallow ${REMOTE}\`, or \`git -C ${dir} fetch --deepen=<n> ${REMOTE}\` to bound it — then rerunning \`just main-sync\`; this never forces \`${BRANCH}\`, and it is a maintainer-side fetch on purpose (main-sync must stay instant on every wake)`,
    );
  }
  refuse(
    `\`${BRANCH}\` (${short(before.stdout)}) and ${REMOTE_REF} (${short(remoteMain.stdout)}) in ${dir} are unrelated histories — no common ancestor and the checkout is not shallow, so this is a different remote or a re-created repository`,
    `checking \`git -C ${dir} remote -v\` against the repository you expect, and re-cloning if it is the wrong one; this never forces \`${BRANCH}\``,
  );
}

const behind = git(dir, ["rev-list", "--count", `HEAD..${REMOTE_REF}`]);
if (behind.status !== 0) {
  console.error(`main-sync: \`git rev-list\` failed in ${dir}`);
  if (behind.stderr) console.error(behind.stderr);
  process.exit(1);
}

const merged = git(dir, ["merge", "--ff-only", REMOTE_REF]);
if (merged.status !== 0) {
  console.error(`main-sync: \`git merge --ff-only ${REMOTE_REF}\` failed in ${dir}`);
  if (merged.stderr) console.error(merged.stderr);
  console.error("main-sync: git aborts before writing, so the checkout is unchanged.");
  reportInstrumentDrift(dir);
  process.exit(1);
}

const after = git(dir, ["rev-parse", "HEAD"]);
if (after.status !== 0) {
  console.error(`main-sync: could not read HEAD in ${dir} after the fast-forward`);
  process.exit(1);
}
console.log(
  `main-sync: ${dir} fast-forwarded ${short(before.stdout)} → ${short(after.stdout)} (+${behind.stdout} commits)`,
);
ensureInstalled(dir, after.stdout);
