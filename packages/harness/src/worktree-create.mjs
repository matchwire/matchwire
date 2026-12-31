#!/usr/bin/env node
// Creates a unit from fresh origin/main, continues a branch that only origin
// holds from its tip, or attaches an explicitly owned reservation — the extracted
// body of `just worktree` (`pnpm exec mw-worktree-create`), in the
// same script+test shape as worktree-clean.mjs / worktree-sweep.mjs
// (docs/decisions/0074). Extraction exists so creation can GUARANTEE
// dependencies: all three local guard chains — the Stop gate
// (the stop-gate hook), the PostToolUse `pnpm exec biome format`
// hook, and lefthook's shared hook shims — resolve their binaries from the
// worktree root's node_modules, so a worktree created without installing
// silently runs with every guard disabled. Creation therefore finishes with
// `pnpm install --frozen-lockfile` run inside the new worktree; its `prepare`
// side effect (`lefthook install`) re-syncs the shared hook shims idempotently.
//
// Install failure keeps the worktree + branch in place (a visible non-zero
// exit beats rolling back to nothing) and tells the caller to rerun
// `pnpm install` inside the worktree. Creation failures (fetch / worktree add)
// propagate git's own stderr and never reach the install step.
//
// The path's prefix, the carry-over list and the words in front of the install
// are this checkout's `harness.config.mjs` values (docs/decisions/0250):
// `worktree.prefix`, `worktree.carryOver` and `launcher`. The install itself is
// the SessionStart hook's, `INSTALL_COMMAND`. The public file sets none of
// the three and gets their defaults: `../matchwire-<name>`, `.env`, no launcher.
//
// Test seam: MW_WORKTREE_CREATE_INSTALL_CMD overrides the whole install line,
// launcher included (whitespace-split, no shell — the same shape as
// stop-gate.mjs's MW_STOP_GATE_*_CMD); messages always label the canonical line.
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { INSTALL_COMMAND, writeDepsMarker } from "./deps-marker.mjs";
import { stripEnvBlock } from "./env-block.mjs";
import { HARNESS_CONFIG_FILE, loadHarnessConfig } from "./harness-config.mjs";
import { LEDGER_NAME } from "./progress-ledger.mjs";
import { ownedGitHubWorktree } from "./github-unit.ts";

function runGit(args) {
  const result = spawnSync("git", args, { stdio: "inherit" });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

const [name, branchArg, mode, ownedFile, ...extra] = process.argv.slice(2);
if (!name || (mode && (mode !== "--owned" || !ownedFile)) || extra.length) {
  console.error("usage: mw-worktree-create <name> [branch] [--owned retained.json]");
  process.exit(2);
}
if (!/^[a-zA-Z0-9._-]+$/.test(name)) {
  console.error(
    "worktree-create: name must contain only letters, numbers, dot, underscore or hyphen",
  );
  process.exit(2);
}

// This checkout's config, read from the root the `.env` and the ledger are
// read from, before any git runs: a malformed file creates nothing.
let config;
try {
  config = await loadHarnessConfig(process.cwd());
} catch (error) {
  console.error(`worktree-create: ${error.message}`);
  process.exit(1);
}
const { prefix, carryOver } = config.worktree;
if (carryOver.includes(LEDGER_NAME)) {
  console.error(
    `worktree-create: ${HARNESS_CONFIG_FILE}: worktree.carryOver must not list ${LEDGER_NAME} — the main worktree's ledger is carried by rule (docs/decisions/0110)`,
  );
  process.exit(1);
}
// The list names files: a directory would fail the copy after the worktree
// exists, so it is refused here, while nothing has been created.
for (const item of carryOver) {
  const source = join(process.cwd(), item);
  if (existsSync(source) && statSync(source).isDirectory()) {
    console.error(
      `worktree-create: ${HARNESS_CONFIG_FILE}: worktree.carryOver lists ${item}, which is a directory — list the files in it`,
    );
    process.exit(1);
  }
}
// The canonical install line — the launcher's words, then the command's —
// which the messages name even when the seam replaces what runs.
const INSTALL_LABEL = `${config.launcher} ${INSTALL_COMMAND}`
  .split(/\s+/)
  .filter(Boolean)
  .join(" ");

const branch = branchArg || name;
const worktreePath = resolve(process.cwd(), "..", `${prefix}${name}`);

// A branch that origin holds is continued from its tip, tracking it: a draft
// pushed before a hold, and the build claim on it, survive the draft's worktree
// being cleaned. Only a branch that origin lacks starts from fresh origin/main.
// origin itself answers (ls-remote): a branch deleted after its merge keeps its
// remote-tracking ref through an unpruned fetch, and reading that ref would
// restart a reopened issue from the merged branch. A git failure here (fetch or
// ls-remote down, a local branch of the same name) stops everything — install
// must never run against a worktree that was not created.
let owned;
if (mode) {
  const { attempt, expected } = JSON.parse(readFileSync(ownedFile, "utf8"));
  owned = ownedGitHubWorktree(attempt, expected, worktreePath, branch);
} else {
  const fetchStatus = runGit(["fetch", "origin"]);
  if (fetchStatus !== 0) process.exit(fetchStatus);
  const ref = `refs/heads/${branch}`;
  const lsRemote = spawnSync("git", ["ls-remote", "--exit-code", "--heads", "origin", ref], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  if (lsRemote.error) throw lsRemote.error;
  const lsStatus = lsRemote.status ?? 1;
  // 2 is ls-remote's "no such ref"; anything else but 0 is an unread answer.
  if (lsStatus !== 0 && lsStatus !== 2) process.exit(lsStatus);
  // The pattern matches by trailing path components, so the exact ref is read off the lines.
  const onOrigin = lsRemote.stdout.split("\n").some((line) => line.split("\t")[1] === ref);
  if (onOrigin) {
    console.log(`worktree-create: origin has ${branch} — continuing it from origin/${branch}`);
  }
  const addStatus = runGit(
    onOrigin
      ? ["worktree", "add", "--track", "-b", branch, worktreePath, `origin/${branch}`]
      : ["worktree", "add", worktreePath, "-b", branch, "origin/main"],
  );
  if (addStatus !== 0) process.exit(addStatus);
}

// Carry-overs: this checkout's files the config lists (`.env` alone on the
// public side), in the list's order, and the main worktree's untracked
// PROGRESS.md ledger (docs/decisions/0110), carried by rule and never by the
// list. Every one is optional — absence is not an error.
//
// The .env leg is COPY-ONLY by decision (docs/decisions/0125): the file is
// maintainer-owned, `just install` is its only creator, and no automated path
// seeds one. Absence therefore stays fail-open — but not silent: without the
// warning below, "`.env` carries over either way" breaks invisibly and the
// missing file resurfaces later as an unexplained local failure.
if (owned?.reused) {
  // Existing local carry-overs belong to this checkout, including intentional absence.
} else {
  for (const item of carryOver) {
    const source = join(process.cwd(), item);
    const target = join(worktreePath, item);
    if (existsSync(source)) {
      // Verbatim, file mode included (a nested path gets its directories).
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
      if (item === ".env") {
        // …then minus the `just ee-dev` block: that connection lives in THIS
        // checkout's node_modules, so carried over it would point the new
        // checkout at copies it does not have (docs/decisions/0248, 0125).
        const { text, hadBlock } = stripEnvBlock(readFileSync(target, "utf8"));
        if (hadBlock) writeFileSync(target, text);
      }
    } else if (item === ".env") {
      console.error(
        `worktree-create: no .env in ${process.cwd()} — nothing to carry over, so ${worktreePath} gets none either. Automation never creates one (docs/decisions/0125); run \`just install\` in the main checkout if you want it. Continuing.`,
      );
    } else {
      console.error(
        `worktree-create: no ${item} in ${process.cwd()} — nothing to carry over. Continuing.`,
      );
    }
  }
}
const worktreeList = spawnSync("git", ["worktree", "list", "--porcelain"], { encoding: "utf8" });
const mainWorktree = worktreeList.stdout?.match(/^worktree (.+)$/m)?.[1];
if (!owned?.reused && mainWorktree && existsSync(join(mainWorktree, LEDGER_NAME))) {
  copyFileSync(join(mainWorktree, LEDGER_NAME), join(worktreePath, LEDGER_NAME));
}

// node_modules must exist before the first edit/commit/Stop,
// so the guard trio is live from the start. --frozen-lockfile because a new
// worktree is a pushed tree — fresh origin/main or the tip of the branch it
// continues — installed by that tree's own lockfile: CI's exact resolution, no
// lockfile mutation, no interactive prompt. Runs with the new worktree as cwd
// so pnpm's `prepare` targets its root.
const installCmd = process.env.MW_WORKTREE_CREATE_INSTALL_CMD || INSTALL_LABEL;
owned?.revalidate();
const [installFile, ...installArgs] = installCmd.split(/\s+/).filter(Boolean);
console.log(`worktree-create: running \`${INSTALL_LABEL}\` in ${worktreePath}`);
const install = spawnSync(installFile, installArgs, { cwd: worktreePath, stdio: "inherit" });
if (install.error || (install.status ?? 1) !== 0) {
  console.error(
    `worktree-create: \`${INSTALL_LABEL}\` failed in ${worktreePath} — the worktree and branch ${branch} are left in place. Run \`pnpm install\` inside the worktree to make the local guards (stop-gate, biome format hook, lefthook) effective, then continue there.`,
  );
  process.exit(1);
}
// Use the same known-good marker the hook-side bootstrap writes; without it,
// ensure-deps would treat this fresh worktree's node_modules as a possible
// partial install and re-run pnpm once on the first hook.
writeDepsMarker(worktreePath);
console.log(`worktree-create: ${worktreePath} ready on ${branch} (dependencies installed)`);
