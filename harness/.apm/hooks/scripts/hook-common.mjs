// Shared plumbing for the hook scripts. `node:` built-ins and relative paths
// only, like every hook script, because hooks must run before `pnpm install`.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

// The consumer-side values the hooks read — the launcher in front of every tool
// command, the stop gate's checks and the formatters — re-exported from the
// sibling `harness-config.mjs`. That file and ensure-deps' `deps-marker.mjs` are
// byte copies of the `@matchwire/harness` modules of the same names, because
// the apm package cannot reach outside `harness/` and the npm package cannot
// reach outside its own `src/` (harness-pins.test.mjs pins the bytes equal).
// Every hook reads the config through here; none spells the sibling's path
// itself.
export { HARNESS_CONFIG_DEFAULTS, loadHarnessConfig, taskOwnerFor } from "./harness-config.mjs";

// Hook stdin is advisory input, never a verdict: invalid/empty JSON only means
// "no hook payload".
export function readHookInput() {
  try {
    const input = JSON.parse(readFileSync(0, "utf8"));
    if (typeof input === "object" && input !== null) return input;
  } catch {
    // fall through
  }
  return {};
}

// Resolve the checkout root a hook must operate on. Claude sets
// CLAUDE_PROJECT_DIR; Codex runs hooks with neither that env nor a guaranteed
// cwd contract, so fall back to the hook payload's cwd, then to
// `git rev-parse --show-toplevel` (correct even when the hook starts in a
// subdirectory), then to the process cwd. This prevents a hook started in a
// subdirectory from silently checking the wrong tree. In a worktree session of
// the Claude Code desktop app, CLAUDE_PROJECT_DIR names the original checkout,
// not the session's worktree: only the payload's cwd names that, and the stop
// gate reads it there itself.
export function resolveRepoRoot(hookCwd) {
  if (process.env.CLAUDE_PROJECT_DIR?.length) return process.env.CLAUDE_PROJECT_DIR;
  const start = typeof hookCwd === "string" && hookCwd.length > 0 ? hookCwd : process.cwd();
  const git = spawnSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: start,
    encoding: "utf8",
  });
  const hasGitToplevel =
    git.status === 0 && typeof git.stdout === "string" && git.stdout.trim().length > 0;
  if (hasGitToplevel) {
    return git.stdout.trim();
  }
  return start;
}
