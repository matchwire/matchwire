#!/usr/bin/env node
// Claude Code blocks a stop and returns stderr to the agent only on exit 2.
// Editing a skill or its deployed copy leaves the two out of sync until the
// next install. At Stop, agents:check uses `apm install --frozen` to detect
// that drift offline.
//
// Contract:
//   exit 0 — all checks green: silent (empty stdout/stderr), the stop
//            proceeds. The consecutive-block counter resets.
//   exit 2 — at least one check failed: ALL checks ran to completion (one
//            stop feeds back every failure at once) and stderr carries a
//            summary capped at 8,000 chars — the failing commands, the TAIL of
//            each failing check's output (biome / turbo+tsc put their error
//            summaries last), and the fix-then-stop instruction.
//   exit 1 — non-blocking notice, never a block: the dependency bootstrap
//            failed or is still running (the gate attempts
//            `pnpm install --frozen-lockfile`, behind the config's launcher,
//            itself instead of silently skipping), the gate itself errored (a
//            gate bug must never become a permanent block — a
//            `harness.config.mjs` the reader rejects lands here too, naming
//            the file and the key), or the runtime-neutral consecutive-block
//            cap released a stuck red (see below).
//
// The tree it checks is the one the session works in: the git toplevel of the
// hook payload's cwd, when that tree belongs to the same repository (the same
// `--git-common-dir`) as the root that `resolveRepoRoot` returns
// (hook-common.mjs; CLAUDE_PROJECT_DIR first). The Claude Code desktop app
// points CLAUDE_PROJECT_DIR and the hook's own cwd at the original checkout
// even in a worktree session, so the payload's cwd is the only place the
// session's worktree shows. A cwd outside git, or in another repository (a
// public clone nested in a private tree), leaves `resolveRepoRoot`'s root in
// charge.
//
// The gate checks only a tree that holds work found nowhere else: a change to
// a tracked file, or a commit that no remote ref reaches. Untracked files do
// not count (an add makes them count), and a pushed commit is CI's to judge.
// A tree without such work, such as the clean tree of a read-only session,
// stops silently before the config is read, with no install and no check, and
// its block count is cleared. A git command that fails (not a repository, no
// commit yet) counts as work, so the checks run.
//
// Re-blocks (`stop_hook_active: true`) stay exit 2 by design: the re-check is
// deterministic, so progress (= fixes) always converges to green. A truly
// unfixable red is released by the gate's OWN consecutive-block cap
// (MW_STOP_GATE_BLOCK_CAP, default 5, state in node_modules/.cache) — Claude's
// CLAUDE_CODE_STOP_HOOK_BLOCK_CAP is a Claude-only backstop and is NOT assumed
// to exist on other runtimes (Codex has no equivalent).
//
// The checks are the consumer's `harness.config.mjs` (`stopGate.checks`, a
// table of { key, command }) run in order under the config's
// `launcher`; the public defaults are agents / lint / typecheck, and
// `stopGate.fixedTextReserve` is what the gate keeps of its budget for the
// fixed lines below.
// Test seam: MW_STOP_GATE_<KEY>_CMD, one per row by the row's key (the
// defaults: AGENTS / LINT / TYPECHECK), overrides that check's command whole,
// launcher included (whitespace-split, no shell); the summary always calls a
// check by its row's `command`, without the launcher and whatever the seam ran.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ensureDeps, installLine } from "./ensure-deps.mjs";
import { loadHarnessConfig, readHookInput, resolveRepoRoot } from "./hook-common.mjs";

const STDERR_BUDGET = 8000;
const DEFAULT_BLOCK_CAP = 5;

function runCheck(name, command, cwd) {
  // Commands are plain word lists ("pnpm run lint", or a test fake) —
  // whitespace-split, no shell. A binary that cannot be spawned surfaces as
  // result.error = the internal-error path (exit 1), never a red check.
  const [file, ...args] = command.split(/\s+/).filter(Boolean);
  // maxBuffer: the 1MB default would turn a very red check (turbo+tsc can
  // exceed it) into ENOBUFS = the internal-error path — a fail-open exactly
  // when the gate matters most.
  const result = spawnSync(file, args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.error) throw result.error;
  return {
    name,
    status: result.status ?? 1,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function tailOf(text, budget) {
  const trimmed = text.trimEnd();
  if (trimmed.length === 0) return "(no output)";
  return trimmed.length <= budget ? trimmed : trimmed.slice(trimmed.length - budget);
}

// One git read: its trimmed stdout, or null when git fails or cannot spawn.
function gitRead(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return result.status === 0 && typeof result.stdout === "string" ? result.stdout.trim() : null;
}

function commonDir(tree) {
  const dir = gitRead(tree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!dir) return null;
  try {
    return realpathSync(dir);
  } catch {
    return null;
  }
}

// The session's tree when it shares the repository of `resolveRepoRoot`'s
// root; else that root.
function sessionTree(hookCwd, repoRoot) {
  if (typeof hookCwd !== "string" || hookCwd.length === 0) return repoRoot;
  const top = gitRead(hookCwd, ["rev-parse", "--show-toplevel"]);
  if (!top) return repoRoot;
  const ours = commonDir(top);
  return ours !== null && ours === commonDir(repoRoot) ? top : repoRoot;
}

// Work found only here: a change to a tracked file, or a commit that no
// remote ref reaches. A failed read counts as work.
function hasLocalOnlyWork(tree) {
  const changes = gitRead(tree, [
    "--no-optional-locks",
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
  if (changes !== "") return true;
  const unpushed = gitRead(tree, ["rev-list", "--max-count=1", "HEAD", "--not", "--remotes"]);
  return unpushed !== "";
}

// Runtime-neutral consecutive-block state. Lives under node_modules/.cache —
// per-checkout, never committed, and guaranteed to exist by the time the
// checks can run at all.
function blockStateFile(root) {
  return join(root, "node_modules", ".cache", "mw-stop-gate-blocks");
}

function readBlockCount(root) {
  try {
    const count = Number.parseInt(readFileSync(blockStateFile(root), "utf8"), 10);
    return Number.isInteger(count) && count >= 0 ? count : 0;
  } catch {
    return 0;
  }
}

function writeBlockCount(root, count) {
  const file = blockStateFile(root);
  if (count === 0) {
    rmSync(file, { force: true });
    return;
  }
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, String(count));
}

try {
  const input = readHookInput();
  const stopHookActive = input.stop_hook_active === true;
  const root = sessionTree(input.cwd, resolveRepoRoot(input.cwd));
  if (!hasLocalOnlyWork(root)) {
    writeBlockCount(root, 0);
    process.exit(0);
  }
  // The consumer's values: the launcher, the check table and the reserve. A
  // config the reader rejects throws into the internal-error exit below — a
  // notice, never a block.
  const config = await loadHarnessConfig(root);
  const { launcher, stopGate } = config;
  // "run `a`, `b` and `c`": the table's commands as written, for the two lines
  // that tell the agent what to get green.
  const names = stopGate.checks.map((check) => `\`${check.command}\``);
  const everyCheck =
    names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names[0];

  // Bootstrap the dependencies instead of skipping fail-open. `just worktree`
  // installs already; app-created session worktrees start bare or with a copy
  // of the original checkout's root node_modules, and a failed install can leave
  // a PARTIAL one behind — ensureDeps keys on its own known-good marker, not the
  // directory). A failed or
  // still-running install must not block stopping forever — but it is
  // reported loudly, never swallowed.
  const deps = ensureDeps(root, config);
  if (deps.action === "locked") {
    process.stderr.write(
      "stop-gate: skipped the stop checks — a dependency install is still running; stop again once it finishes.\n",
    );
    process.exit(1);
  }
  if (!deps.ok) {
    process.stderr.write(
      `stop-gate: skipped the stop checks — \`${installLine(config)}\` FAILED, so the checks cannot run. Fix the install before trusting this stop.\n${deps.detail ?? ""}\n`,
    );
    process.exit(1);
  }

  // Requirement 3: always run ALL checks to completion, so a single stop
  // attempt feeds back every failure at once. The table's order is the run
  // order; a seam named by the row's key replaces that row's command whole.
  const checks = stopGate.checks.map(({ key, command }) =>
    runCheck(
      command,
      process.env[`MW_STOP_GATE_${key.toUpperCase()}_CMD`] || `${launcher} ${command}`,
      root,
    ),
  );
  const failed = checks.filter((check) => check.status !== 0);
  if (failed.length === 0) {
    writeBlockCount(root, 0); // Requirement 2: green stays silent (and resets the cap).
    process.exit(0);
  }

  const cap = Number.parseInt(process.env.MW_STOP_GATE_BLOCK_CAP ?? "", 10);
  const blockCap = Number.isInteger(cap) && cap > 0 ? cap : DEFAULT_BLOCK_CAP;
  const blockCount = readBlockCount(root) + 1;
  if (blockCount > blockCap) {
    // The runtime-neutral release: after blockCap consecutive red stops the
    // gate stands down (exit 1 = notice, not a block) so a runtime without
    // Claude's own cap can never loop forever on an unfixable red.
    writeBlockCount(root, 0);
    process.stderr.write(
      `stop-gate: still red after ${blockCap} consecutive blocks — releasing this stop at the runtime-neutral cap. The checks REMAIN red: run ${everyCheck} and fix them before shipping.\n`,
    );
    process.exit(1);
  }
  writeBlockCount(root, blockCount);

  // The reserve covers the fixed lines (header, re-block note, instruction,
  // section separators); the rest of the budget is split across the tails.
  const perCheckBudget = Math.floor(
    Math.max(0, STDERR_BUDGET - stopGate.fixedTextReserve) / failed.length,
  );
  const lines = [
    `stop-gate: ${failed.map((check) => check.name).join(" and ")} failed — you cannot stop yet.`,
  ];
  if (stopHookActive) {
    lines.push(
      "stop-gate: this is a repeated block by this Stop hook (stop_hook_active) — the checks are still red.",
    );
  }
  for (const check of failed) {
    lines.push(`--- ${check.name} (exit ${check.status}) — output tail ---`);
    lines.push(tailOf(check.output, perCheckBudget));
  }
  lines.push(`stop-gate: fix the failures above and get ${everyCheck} green before stopping.`);
  // Requirement 4: hard cap so a pathological output can never flood the
  // agent's context (the reserve math keeps this slice a no-op in practice).
  process.stderr.write(`${lines.join("\n")}\n`.slice(0, STDERR_BUDGET));
  process.exit(2);
} catch (error) {
  // Requirement 7: a gate bug is a notice, never a block.
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(
    `stop-gate: internal error (${message}) — non-blocking; checks were not completed.\n`,
  );
  process.exit(1);
}
