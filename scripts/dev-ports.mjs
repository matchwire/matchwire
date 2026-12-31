#!/usr/bin/env node
// Prints the dev port for a role (`web`, `backend` or `docs`). The main checkout
// keeps the canonical defaults; two kinds of checkout derive stable ports from
// their absolute path instead, so parallel checkouts never fight over ports:
//   - a linked git worktree (`.git` is a file pointing under `/worktrees/`);
//   - a plain clone whose directory is named exactly `core-checkout` — the
//     public checkout an EE worktree carries under `core-checkout/`, the name
//     the private tree's `scripts/e2e-lane.mjs` fixes (ADR-0071). A
//     plain clone is the head of its own `git worktree list`, so no git-level
//     signal separates it from a user's main clone; the directory name does.
// The MCP endpoint needs no port of its own — it is mounted at /mcp on the
// backend origin. The docs port is the web port plus a fixed offset, so one
// hash of the path gives a checkout all three.
import { execSync } from "node:child_process";
import { basename } from "node:path";

const DEFAULTS = { web: 5173, backend: 8080, docs: 3000 };
const DOCS_OFFSET = 5000;
const EE_CORE_CHECKOUT_DIR = "core-checkout";

function git(args) {
  return execSync(`git ${args}`, { encoding: "utf8" }).trim();
}

function derivedPorts(top) {
  let hash = 0;
  for (const char of top) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  // Even/odd pair in 15000-19999: below the ephemeral range, clear of common
  // dev defaults (3000/5173/8080), and stable for a given checkout path.
  const web = 15000 + (hash % 2500) * 2;
  // Docs lands in 20000-24998: its own band, still below the ephemeral range.
  return { web, backend: web + 1, docs: web + DOCS_OFFSET };
}

const role = process.argv[2];
if (!Object.hasOwn(DEFAULTS, role)) {
  console.error("usage: dev-ports.mjs <web|backend|docs>");
  process.exit(2);
}

const isLinkedWorktree = git("rev-parse --git-dir").includes("/worktrees/");
// `--show-toplevel` is symlink-resolved, so one checkout gets one pair
// whichever path reaches it.
const top = git("rev-parse --show-toplevel");
const isCoreCheckout = basename(top) === EE_CORE_CHECKOUT_DIR;
// Callers splice this output into env vars (`MW_WEB_PORT=…` in the justfile),
// so it must be the bare decimal and nothing else. console.log would pass the
// number through util.inspect, which colourises it whenever FORCE_COLOR is set
// — even into a pipe — and the consumer's Number() then reads NaN.
process.stdout.write(
  `${(isLinkedWorktree || isCoreCheckout ? derivedPorts(top) : DEFAULTS)[role]}\n`,
);
