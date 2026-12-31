#!/usr/bin/env node
// Deterministic dependency bootstrap for agent session worktrees.
// `just worktree` already installs, but the worktrees Claude/Codex
// apps create themselves start without the packages' dependencies: with no
// node_modules, or with a copy of the original checkout's root one alone. That
// leaves the stop gate, the format hook, and lefthook silently fail-open. This
// script guarantees `pnpm install --frozen-lockfile` has completed before the
// guards need it:
//   - Claude: wired as the SessionStart hook (.claude/settings.json).
//   - Codex: the same SessionStart hook is deployed to .codex/hooks.json
//     (the event exists in codex 0.145), and the PostToolUse/Stop hooks call
//     ensureDeps() as a backstop, so the install completes before the first
//     commit or stop either way.
//   A worktree session of the Claude Code desktop app is the exception:
//   SessionStart and the format hook install into the original checkout
//   (CLAUDE_PROJECT_DIR names it), and only the stop gate installs into the
//   session's worktree, once that tree holds work found nowhere else
//   (stop-gate.mjs).
// Success is recorded in a marker file (node_modules/.mw-deps-ok) written only
// after a completed install — a bare `node_modules` directory is NOT proof
// (a failed install leaves a partial tree behind), and neither is a marker that
// was copied with the directory, because it names the checkout it was written
// for; without a marker of its own the install runs again, which for pnpm is an
// idempotent repair.
// The one definition of the command and the marker (its place and content) is
// `@matchwire/harness`'s `deps-marker.mjs`, which `just worktree`
// (`worktree-create.mjs`) writes after its own install, so that path is never
// double-installed. It is imported here by RELATIVE path, not by package name:
// this hook runs BEFORE the install it gates, in a worktree with no
// `node_modules` yet, where a bare specifier cannot resolve.
// An install failure is LOUD (stderr +
// non-zero exit / {ok:false}) — never silently ignored. A concurrent install
// (the atomic lock directory) is reported and skipped, not failed; a stale
// lock (older than 30 min — a killed install) is broken and retried.
// `just main-sync` runs this same entry after its fast-forward, with `--wait`:
// its caller goes on to run the installed tools, so there a concurrent install
// is waited for, and one that outlasts the wait is a failure (docs/decisions/0179).
// An install that `--wait` starts itself is stopped after ten minutes, the limit
// the runtimes put on the SessionStart hook, and that is a failed install too.
// The `launcher` of the consumer's `harness.config.mjs` goes in front of the
// command, read through hook-common by the CLI entry and handed in; the public
// tree has no config and no launcher. A config the reader rejects takes the
// install-failed exit, LOUD on both streams.
// Test seam: MW_ENSURE_DEPS_INSTALL_CMD overrides the executed command whole,
// launcher included (whitespace-split, no shell).
import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { depsCurrent, INSTALL_COMMAND, lockfileDigest, writeDepsMarker } from "./deps-marker.mjs";
import {
  HARNESS_CONFIG_DEFAULTS,
  loadHarnessConfig,
  readHookInput,
  resolveRepoRoot,
} from "./hook-common.mjs";

const STALE_LOCK_MS = 30 * 60 * 1000;
const LOCK_NAME = ".mw-ensure-deps.lock";
// How long `--wait` waits for another install. Test seam: MW_ENSURE_DEPS_WAIT_MS.
const WAIT_MS = 5 * 60 * 1000;
const WAIT_POLL_MS = 250;
// How long an install that `--wait` starts may take. Test seam:
// MW_ENSURE_DEPS_INSTALL_TIMEOUT_MS.
const INSTALL_TIMEOUT_MS = 10 * 60 * 1000;

// The install behind the config's launcher: the one line every
// notice about the install names, and what runs when the seam is unset.
export function installLine({ launcher }) {
  return `${launcher} ${INSTALL_COMMAND}`.split(/\s+/).filter(Boolean).join(" ");
}

// EEXIST → a live concurrent run (false), unless the lock is stale (a killed
// run left it behind) — then break it and take over. Any OTHER mkdir failure
// (EPERM, EACCES, …) propagates: it must surface as a failure, not masquerade
// as "already running". graphify-refresh.mjs takes its own lock with it too.
export function acquireLock(lock) {
  try {
    mkdirSync(lock);
    return true;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  let age;
  try {
    age = Date.now() - statSync(lock).mtimeMs;
  } catch {
    return false; // vanished between mkdir and stat — the racer is live
  }
  if (age < STALE_LOCK_MS) return false;
  rmSync(lock, { recursive: true, force: true });
  try {
    mkdirSync(lock);
    return true;
  } catch {
    return false;
  }
}

export function ensureDeps(root, { launcher } = HARNESS_CONFIG_DEFAULTS, installTimeoutMs) {
  if (depsCurrent(root)) return { ok: true, action: "present" };
  const lock = join(root, LOCK_NAME);
  let acquired;
  try {
    acquired = acquireLock(lock);
  } catch (error) {
    return { ok: false, action: "failed", detail: `cannot acquire install lock: ${error.message}` };
  }
  if (!acquired) return { ok: true, action: "locked" };
  try {
    // Read again under the lock: another install may have ended in between.
    if (depsCurrent(root)) return { ok: true, action: "present" };
    const cmd = process.env.MW_ENSURE_DEPS_INSTALL_CMD || installLine({ launcher });
    const [file, ...args] = cmd.split(/\s+/).filter(Boolean);
    const digest = lockfileDigest(root);
    const result = spawnSync(file, args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      timeout: installTimeoutMs,
    });
    if (result.error?.code === "ETIMEDOUT") {
      const limit = `${Math.round(installTimeoutMs / 1000)} s`;
      return { ok: false, action: "failed", detail: `\`${cmd}\` was stopped after ${limit}` };
    }
    if (result.error) return { ok: false, action: "failed", detail: result.error.message };
    if (result.status !== 0) {
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trimEnd();
      return {
        ok: false,
        action: "failed",
        detail: `\`${cmd}\` exited ${result.status}\n${output.slice(-2000)}`,
      };
    }
    writeDepsMarker(root, digest);
    return { ok: true, action: "installed" };
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// `ensureDeps`, except that a concurrent install is waited for and its result
// then judged by the marker, like any other.
function ensureDepsWaiting(root, config) {
  const waitMs = Number(process.env.MW_ENSURE_DEPS_WAIT_MS || WAIT_MS);
  const installTimeoutMs = Number(
    process.env.MW_ENSURE_DEPS_INSTALL_TIMEOUT_MS || INSTALL_TIMEOUT_MS,
  );
  const deadline = Date.now() + waitMs;
  for (;;) {
    const result = ensureDeps(root, config, installTimeoutMs);
    if (result.action !== "locked") return result;
    if (Date.now() >= deadline) {
      return {
        ok: false,
        action: "waited",
        detail: `another install still holds ${join(root, LOCK_NAME)} after ${Math.round(waitMs / 1000)} s`,
      };
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAIT_POLL_MS);
  }
}

// CLI entry (the SessionStart hook on both runtimes, and `just main-sync`):
// exit 0 unless the install failed, `--wait` ran out or the config is rejected.
// stdout is context-visible on SessionStart, so state what happened.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = resolveRepoRoot(readHookInput().cwd);
  let config;
  try {
    config = await loadHarnessConfig(root);
  } catch (error) {
    // The reader's message names the file and the key; nothing downstream can
    // run on a config it rejects, so this is the install-failed exit.
    const message = `ensure-deps: ${error.message} — local guards (stop-gate, format hook, lefthook) cannot run until this is fixed.\n`;
    process.stdout.write(message);
    process.stderr.write(message);
    process.exit(1);
  }
  const wait = process.argv.includes("--wait");
  const result = wait ? ensureDepsWaiting(root, config) : ensureDeps(root, config);
  if (result.action === "installed") {
    process.stdout.write(`ensure-deps: installed dependencies in ${root}.\n`);
  } else if (result.action === "locked") {
    process.stdout.write(`ensure-deps: another install is already running in ${root} — skipped.\n`);
  } else if (!result.ok) {
    const what =
      result.action === "waited"
        ? `no \`${installLine(config)}\` was started`
        : `\`${installLine(config)}\` FAILED`;
    const message = `ensure-deps: ${what} in ${root} — local guards (stop-gate, format hook, lefthook) cannot run until this is fixed.\n${result.detail}\n`;
    process.stdout.write(message);
    process.stderr.write(message);
    process.exit(1);
  }
}
