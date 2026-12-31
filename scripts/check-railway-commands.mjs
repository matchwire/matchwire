// Railway command-shape guard — the exit-code gate `pnpm railway:check` / CI runs.
//
// Railway executes `startCommand` / `preDeployCommand` / `buildCommand` WITHOUT
// a shell: the string is parsed as one command, and everything from a shell
// operator onward is silently dropped — no error, no log line, and the
// deployment still reports SUCCESS. A chained preDeploy therefore runs only its
// first command, which is how dev/PR-preview databases ended up migrated but
// never seeded (ADR-0088).
//
// The silence is the whole problem: nothing about a truncated chain is
// observable at deploy time, so the gate has to be static. Chain steps inside a
// package.json script instead (`pnpm run railway:predeploy`) — pnpm runs script
// bodies through a shell, so `&&` keeps its meaning there.
//
// Deterministic and dependency-free (node: built-ins only): the railway/*.json
// files ARE the contract, so parsing them is the whole check.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// MW_RAILWAY_CHECK_ROOT is a test-only seam so the CLI's exit-code / ::error::
// contract can be exercised against a fixture repo; CI never sets it.
const REPO_ROOT =
  process.env.MW_RAILWAY_CHECK_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

/** Repo-root-relative directory holding the Railway config-as-code files. */
const RAILWAY_DIR = "railway";

/** The manifest keys Railway execs directly, and their JSON path. */
const COMMAND_KEYS = [
  ["build", "buildCommand"],
  ["deploy", "startCommand"],
  ["deploy", "preDeployCommand"],
];

// Shell operators that silently truncate (or re-route) a Railway command.
// Ordered longest-first so the scan below claims `&&` before its `&` prefix.
const SHELL_OPERATORS = ["&&", "||", ">>", "$(", ";", "|", "&", ">", "<", "`"];

/**
 * The distinct operators present in `command`, longest-match-first so `a && b`
 * reports `&&` and not also the `&` inside it. Order follows first appearance.
 */
export function shellOperatorsIn(command) {
  const found = [];
  for (let i = 0; i < command.length; ) {
    const hit = SHELL_OPERATORS.find((op) => command.startsWith(op, i));
    if (hit === undefined) {
      i += 1;
      continue;
    }
    if (!found.includes(hit)) found.push(hit);
    i += hit.length;
  }
  return found;
}

/** Recursively collect *.json paths under `dir`, repo-root-relative, sorted. */
function railwayConfigFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith(".json")) found.push(relative(root, full).split("\\").join("/"));
    }
  };
  const base = join(root, RAILWAY_DIR);
  walk(base);
  return found;
}

/**
 * Every Railway command carrying a shell operator, as
 * `{ file, key, command, operators }`. An empty array means the gate passes.
 */
export function checkRailwayCommands(root = REPO_ROOT) {
  const violations = [];
  for (const file of railwayConfigFiles(root)) {
    const config = JSON.parse(readFileSync(join(root, file), "utf8"));
    for (const [section, key] of COMMAND_KEYS) {
      const command = config[section]?.[key];
      if (typeof command !== "string") continue;
      const operators = shellOperatorsIn(command);
      if (operators.length > 0) violations.push({ file, key, command, operators });
    }
  }
  return violations;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const violations = checkRailwayCommands();
  for (const { file, key, command, operators } of violations) {
    console.error(
      `::error file=${file}::${key} uses shell operators (${operators.join(" ")}) — Railway runs it without a shell and drops everything after the first command. Move the chain into a package.json script and call that. Command: ${command}`,
    );
  }
  if (violations.length > 0) {
    console.error(`${violations.length} Railway command(s) rely on a shell.`);
    process.exit(1);
  }
  console.log("Railway commands are shell-free.");
}
