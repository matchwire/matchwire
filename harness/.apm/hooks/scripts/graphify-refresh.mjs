#!/usr/bin/env node
// Keeps the OPTIONAL graphify knowledge graph (graphify-out/, git-ignored)
// present and fresh. Everything here is a silent no-op when the `graphify`
// CLI is not installed — installing it is never required to contribute — and
// in CI, which owns its graphs separately (see `refresh`).
// Two trigger points share this script:
//   - Claude SessionStart hook (.claude/settings.json): a linked worktree
//     starts without graphify-out/ (git-ignored files are not checked out),
//     so seed it by copying the main checkout's graph, without the backups that
//     graphify keeps beside it — the copy carries the LLM-extracted cache/ that
//     an AST rebuild cannot recreate — then refresh.
//   - lefthook post-commit / post-merge: refresh after commits and pulls.
//     graphify's own `hook install` is deliberately not used: its stock hooks
//     exit immediately in linked worktrees, which is exactly where agent
//     sessions commit.
// The refresh (`graphify update .`, AST-only, no API cost) runs as a detached
// child so hooks and session start never wait on it; output goes to
// graphify-out/refresh.log. The child starts no update when a record proves that
// every input still equals the last clean refresh of this checkout; without that
// proof it updates. A lock directory in each checkout serializes its refreshes;
// a stale lock (a killed refresh) is reclaimed after 30 minutes.
// Test seams: MW_GRAPHIFY_BIN overrides CLI discovery, MW_GRAPHIFY_SYNC=1
// runs the refresh in the foreground.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireLock } from "./ensure-deps.mjs";
import { resolveRepoRoot } from "./hook-common.mjs";

const GRAPH = ["graphify-out", "graph.json"];
const REFRESH_LOCK_DIR = ".mw-graphify-refresh.lock";
const RECORD = ".mw-graphify-refresh.json";
// What a new worktree does not get from graphify-out/: graphify's dated backups,
// which no command reads, and the main checkout's log and record.
const NOT_COPIED = /^(\d{4}-\d{2}-\d{2}|refresh\.log|\.mw-graphify-refresh\.json)(\/|$)/;
// What `graphify update` never reads there either: every query writes it.
const QUERY_STAMP = join("cache", "last_query_stamp");

function findGraphifyBin() {
  if (process.env.MW_GRAPHIFY_BIN !== undefined) return process.env.MW_GRAPHIFY_BIN || null;
  const probe = spawnSync("sh", ["-c", "command -v graphify"], { encoding: "utf8" });
  const bin = probe.status === 0 ? probe.stdout.trim() : "";
  return bin.length > 0 ? bin : null;
}

// The main checkout's root, or null when `root` IS the main checkout (nothing
// to seed from) or the layout is not a linked worktree of a normal repository.
function resolveSeedSource(root) {
  const git = spawnSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
    cwd: root,
    encoding: "utf8",
  });
  if (git.status !== 0) return null;
  const common = git.stdout.trim();
  if (!common.endsWith(`${sep}.git`)) return null;
  const main = dirname(common);
  return main === root ? null : main;
}

function seedFromMain(root) {
  if (existsSync(join(root, ...GRAPH))) return false;
  const main = resolveSeedSource(root);
  if (main === null || !existsSync(join(main, ...GRAPH))) return false;
  const from = join(main, "graphify-out");
  cpSync(from, join(root, "graphify-out"), {
    recursive: true,
    filter: (source) => !NOT_COPIED.test(relative(from, source)),
  });
  return true;
}

function runUpdate(root, bin) {
  // PYTHONHASHSEED pinned so community clustering is deterministic run-to-run.
  const result = spawnSync(bin, ["update", "."], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, PYTHONHASHSEED: "0" },
  });
  return result.status ?? 1;
}

const sha256 = (data) => createHash("sha256").update(data).digest("hex");

// Throws for a directory or an unreadable file: its content cannot be computed.
function fingerprint(path) {
  const isLink = lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink();
  const link = isLink ? readlinkSync(path) : null;
  try {
    return [link, sha256(readFileSync(path))];
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
    return [link, "missing"];
  }
}

const digest = (base, paths) =>
  sha256(JSON.stringify(paths.map((path) => [path, fingerprint(resolve(base, path))])));

// No optional locks, so that no git command of the session finds the index
// locked. No global excludes file, because graphify does not read it. A warning
// counts as a failure, because the list can then be incomplete.
function git(root, ...args) {
  const flags = ["--no-optional-locks", "-c", "core.excludesFile=/dev/null"];
  const result = spawnSync("git", [...flags, ...args], { cwd: root, maxBuffer: 2 ** 30 });
  if (result.status !== 0 || result.stderr.length > 0) throw new Error(`git ${args[0]} failed`);
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
}

function listFiles(root, ...args) {
  const list = git(root, "ls-files", "-z", "--others", "--exclude-standard", ...args);
  return [...new Set(list.split("\0").filter(Boolean))].sort();
}

// Import resolution tests whether ignored files exist. graphify skips the
// folders left out here. The worktrees have a filter, because a pathspec does
// not hide a repository.
function listIgnored(root) {
  const skipped = [":(exclude,glob)**/node_modules/**", ":(exclude,glob)**/.turbo/**"];
  const names = listFiles(root, "--ignored", "--", ":(exclude)graphify-out", ...skipped);
  return names.filter((name) => !name.startsWith(".claude/worktrees/"));
}

// The inputs of `graphify update .`. A reader throws when it cannot compute its
// value.
const INPUTS = {
  // graphify applies the exclude file to tracked files too. It also looks for a
  // tsconfig above the checkout, whose effect is not computed here.
  files(root) {
    for (let folder = root; folder !== dirname(folder); ) {
      folder = dirname(folder);
      const config = ["tsconfig.json", "jsconfig.json"].find((n) => existsSync(join(folder, n)));
      if (config) throw new Error(`${config} above the checkout`);
    }
    const exclude = git(root, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
    return digest(root, [...listFiles(root, "--cached"), exclude.trimEnd()]);
  },
  // A tsconfig can extend an ignored .json file.
  ignored(root) {
    const names = listIgnored(root);
    if (names.some((name) => name.endsWith("/"))) throw new Error("a nested repository");
    const json = names.filter((name) => name.endsWith(".json"));
    return sha256(JSON.stringify(names)) + digest(root, json);
  },
  // The results of the earlier refresh.
  out(root) {
    const out = join(root, "graphify-out");
    const files = readdirSync(out, { recursive: true, withFileTypes: true })
      .filter((entry) => !entry.isDirectory())
      .map((entry) => relative(out, join(entry.parentPath, entry.name)));
    const read = files.filter((file) => !NOT_COPIED.test(file) && file !== QUERY_STAMP);
    return digest(out, read.sort());
  },
  // The parsers can change while graphify's own version stays. What a
  // GRAPHIFY_* variable changes is not computed. The root keeps a record that was
  // copied from another checkout from matching.
  tool(root, bin) {
    const version = spawnSync(bin, ["--version"], { encoding: "utf8" });
    const path = realpathSync(bin);
    const lib = join(dirname(dirname(path)), "lib");
    const packages = readdirSync(lib)
      .flatMap((python) => readdirSync(join(lib, python, "site-packages")))
      .filter((name) => name.endsWith(".dist-info"));
    const isSet = Object.keys(process.env).some((name) => name.startsWith("GRAPHIFY_"));
    if (version.status !== 0 || packages.length === 0 || isSet) throw new Error("unknown tool");
    return sha256(JSON.stringify([root, version.stdout, path, packages.sort()]));
  },
};

function orNull(read) {
  try {
    return read();
  } catch {
    return null;
  }
}

const readInputs = (root, bin) =>
  Object.fromEntries(Object.keys(INPUTS).map((k) => [k, orNull(() => INPUTS[k](root, bin))]));

const differing = (names, values, other) =>
  names.filter((name) => values[name] === null || values[name] !== other?.[name]);

// Whether the record covers every file that the update read, and no input file
// was written, made or removed meanwhile. The change times of the files and of
// all folders above them also show what was undone again. graphify reads its
// memory/ too, but every update changes graphify-out/ itself.
function readOnlyCoveredFiles(root, startedAt) {
  const memory = listFiles(root, "--ignored", "--", "graphify-out/memory");
  const covered = new Set([...listFiles(root, "--cached"), ...memory]);
  const paths = new Set(["graphify-out"]);
  for (let path of [...covered, ...listIgnored(root)]) {
    for (; !paths.has(path); path = dirname(path)) paths.add(path);
  }
  paths.delete("graphify-out");
  const manifest = JSON.parse(readFileSync(join(root, "graphify-out", "manifest.json"), "utf8"));
  const changedAt = (file) => lstatSync(join(root, file), { throwIfNoEntry: false })?.ctimeMs ?? 0;
  return (
    Object.keys(manifest).every((file) => covered.has(file)) &&
    [...paths].every((path) => changedAt(path) < startedAt)
  );
}

function updateUnlessUnchanged(root, bin) {
  const say = (text) => console.log(`[graphify-refresh ${new Date().toISOString()}] ${text}`);
  const record = join(root, "graphify-out", RECORD);
  const startedAt = Date.now();
  const before = readInputs(root, bin);
  const recorded = orNull(() => JSON.parse(readFileSync(record, "utf8")));
  const unproven = differing(Object.keys(INPUTS), before, recorded);
  if (unproven.length === 0) {
    say("update skipped: inputs unchanged");
    return 0;
  }
  // Deleted first, so that a refresh that fails or is killed leaves no record.
  rmSync(record, { force: true });
  say(`inputs changed or not computable: ${unproven.join(", ")}`);
  say(`update start in ${root}`);
  const status = runUpdate(root, bin);
  say(`update done (exit ${status})`);
  const after = readInputs(root, bin);
  const isProof =
    status === 0 &&
    differing(["files", "ignored", "tool"], after, before).length === 0 &&
    orNull(() => readOnlyCoveredFiles(root, startedAt));
  if (isProof) writeFileSync(record, JSON.stringify(after));
  return status;
}

function refresh(root) {
  // CI builds and serves its own graph from the PR head (docs/decisions/0128)
  // and loads this repo's project settings, so the SessionStart hook fires
  // inside that review job — where a background rebuild would burn the
  // 2-vCPU runner and rewrite graph.json underneath the live MCP server.
  if (process.env.CI) return { action: "ci" };
  const bin = findGraphifyBin();
  if (bin === null) return { action: "absent" };
  const seeded = seedFromMain(root);
  if (!existsSync(join(root, ...GRAPH))) return { action: "no-graph" };
  const lock = join(root, "graphify-out", REFRESH_LOCK_DIR);
  if (!acquireLock(lock)) return { action: "locked", seeded };
  if (process.env.MW_GRAPHIFY_SYNC === "1") {
    try {
      const status = updateUnlessUnchanged(root, bin);
      return { action: status === 0 ? "refreshed" : "failed", seeded };
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
  const log = openSync(join(root, "graphify-out", "refresh.log"), "a");
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--run-update"], {
    cwd: root,
    detached: true,
    stdio: ["ignore", log, log],
    env: process.env,
  });
  child.unref();
  return { action: "started", seeded };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "--run-update") {
    // Detached child: updates unless nothing changed, then releases the lock the
    // parent acquired — the lock must outlive the parent process.
    const root = process.cwd();
    const bin = findGraphifyBin();
    const lock = join(root, "graphify-out", REFRESH_LOCK_DIR);
    let status = 1;
    try {
      status = bin === null ? 1 : updateUnlessUnchanged(root, bin);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
    process.exit(status);
  }
  // Never read hook stdin here: lefthook keeps a job's stdin open, so a
  // readFileSync(0) EOF-wait would hang every commit. CLAUDE_PROJECT_DIR and
  // the process cwd (git hooks start at the repo root) already locate the
  // checkout in every trigger context.
  const root = resolveRepoRoot();
  const result = refresh(root);
  // stdout is context-visible on SessionStart: say something only when there
  // is a graph to talk about — non-installers get zero noise.
  if (result.seeded) {
    process.stdout.write(`graphify-refresh: seeded ${root}/graphify-out from the main checkout.\n`);
  }
  if (result.action === "started" || result.action === "refreshed") {
    process.stdout.write(
      "graphify-refresh: checking the knowledge graph in the background (graphify-out/refresh.log).\n",
    );
  }
}
