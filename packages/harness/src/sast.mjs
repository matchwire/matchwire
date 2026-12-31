#!/usr/bin/env node
// SAST (ADR-0039): the one place that holds the Opengrep pin, the rules, the
// set of files read and the suppression rule. `pnpm check` runs
// `node packages/harness/src/sast.mjs --changed`, which reads the files that
// differ from `main`; the CI `sast` job runs `--all`, which reads the whole
// set every time. A consumer repository runs `pnpm exec mw-sast` the same way.
//
// The binary is fetched once per machine into a shared cache outside the
// checkout and verified against the SHA-256 pinned below on every run. A fetch
// that meets an HTTP 5xx or a network failure, a time-out included, is tried
// once more a minute later, because the release host's outages are short; the
// second failure is red. Any other refusal, a digest that differs and a
// platform with no pinned asset end red at once: nothing here skips to green.
//
// Opengrep is always given `--config <the rules directory>`. Without it the
// tool defaults to `auto`, which sends the project's URL to an outside
// registry. The rules are copied into the package (`../sast-rules`, reached
// the same way from `src/` and from `dist/`), so a run reads nothing from
// outside but the binary.
//
// Opengrep exits 0 when it skips a file and rule pair that ran past the time
// limit, and its own line suppression accepts a bare `nosemgrep` that silences
// every rule on the line. So this member reads the JSON itself: every error in
// the result is red, every target Opengrep did not report as scanned is red,
// and a finding is suppressed only by a comment that names its rule, a reason
// and the date it was decided (`SUPPRESSION` below), with the tool's own
// suppression switched off.
//
// When Renovate moves VERSION, the four digests stay behind and every run
// refuses the new binary until they are copied from the release's assets in
// the same pull request (ADR-0039).
//
// Node built-ins only: the CI job runs this file without `pnpm install`.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { repoRoot } from "./repo-root.mjs";

export const VERSION = "2.1.0";

/** The release asset and its SHA-256 for each `${process.platform}-${process.arch}`. */
export const ASSETS = {
  "darwin-arm64": {
    file: "opengrep_osx_arm64",
    sha256: "0beb60121c3f1702c0aee34c0a7ca02599902f16676f54e4a95f317838f19bdd",
  },
  "darwin-x64": {
    file: "opengrep_osx_x86",
    sha256: "4009b6fa5c45e027835b54837eedf7aa5ea7d778c77a9f98f27cfbc463b2a0da",
  },
  "linux-arm64": {
    file: "opengrep_linux_aarch64",
    sha256: "3abfc87d66f208efd143a1b408d489af934cea7d9968ab1f37dca001f9886092",
  },
  "linux-x64": {
    file: "opengrep_linux_x86",
    sha256: "d6a68a84c01a3d8ee933f60847decf1b4d0fd7791a26833b32b95922baf28974",
  },
};

export const assetUrl = (file, version = VERSION) =>
  `https://github.com/opengrep/opengrep/releases/download/v${version}/${file}`;

export const RULES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "sast-rules");

/**
 * Seconds one rule may spend on one file. A pair past it is an error in the
 * result, which is red; `--timeout-threshold 0` keeps Opengrep from dropping
 * the file's remaining rules after a few such pairs.
 */
export const RULE_TIMEOUT_SECONDS = 120;

const SOURCE_EXTENSION = /\.(?:[cm]?js|jsx|[cm]?ts|tsx)$/;
/** A directory segment that holds tests, fixtures or mocks. */
const TEST_SEGMENTS = new Set([
  "test",
  "tests",
  "__tests__",
  "web-e2e",
  "e2e",
  "fixture",
  "fixtures",
  "testing",
  "mocks",
]);
/** A basename that marks a test, a fixture, a test helper or a story. */
const TEST_BASENAME = /\.(?:test|spec|fixture|stories)\.|-fixtures?\.[cm]?[jt]sx?$/;
/** Directory segments that only hold build output (biome.json does not read them either). */
const OUTPUT_SEGMENTS = new Set(["dist", "dist-types", ".next", ".source", ".turbo", "coverage"]);
/**
 * Paths not read, by prefix: design mocks, migration snapshots, seed data, the
 * generated trees biome.json does not read, the hook copies `agents:sync`
 * writes, the rules themselves, and the table declarations of the database
 * schema (ADR-0039: three rules spend minutes each on that one file, and it
 * declares tables and columns only).
 */
export const EXCLUDED_PREFIXES = [
  "docs/design/",
  "docs/db/",
  "packages/db/drizzle/meta/",
  "packages/db/data/",
  "packages/db/src/schema.ts",
  "packages/schema/contracts/",
  "packages/mcp/contracts/tools/",
  "packages/schema/src/vendor/",
  "packages/harness/sast-rules/",
  ".claude/hooks/harness/",
  ".codex/hooks/harness/",
];

/** Whether a repository-relative posix path belongs to the set this member reads. */
export function isScanned(path) {
  if (!SOURCE_EXTENSION.test(path)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => path === prefix || path.startsWith(prefix))) return false;
  const segments = path.split("/");
  const base = segments.pop() ?? "";
  if (base === "next-env.d.ts" || TEST_BASENAME.test(base)) return false;
  return !segments.some((segment) => TEST_SEGMENTS.has(segment) || OUTPUT_SEGMENTS.has(segment));
}

function git(root, args) {
  const run = spawnSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (run.error || run.status !== 0) {
    const detail = run.error?.message ?? run.stderr.trim().split("\n")[0];
    throw new SastError(`git ${args.join(" ")} failed: ${detail}`);
  }
  return run.stdout;
}

const nulList = (text) => text.split("\0").filter((entry) => entry.length > 0);

/** Tracked files and new files git does not ignore, that exist, in the set read; sorted. */
export function scannedFiles(root) {
  const listed = nulList(
    git(root, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
  );
  return [...new Set(listed)]
    .filter((path) => isScanned(path) && existsSync(join(root, path)))
    .sort();
}

/** The files of the set that differ from the merge base with `base`, including uncommitted and new files; sorted. */
export function changedFiles(root, base) {
  const mergeBase = git(root, ["merge-base", "HEAD", base]).trim();
  const changed = new Set([
    ...nulList(
      git(root, ["diff", "-z", "--name-only", "--no-renames", "--diff-filter=d", mergeBase]),
    ),
    ...nulList(git(root, ["ls-files", "-z", "--others", "--exclude-standard"])),
  ]);
  return scannedFiles(root).filter((path) => changed.has(path));
}

export class SastError extends Error {}

async function sha256Of(path) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

/** `$XDG_CACHE_HOME/matchwire/opengrep/<version>`, else under `~/.cache`. */
export function cacheDir(env = process.env, version = VERSION) {
  const base = env.XDG_CACHE_HOME || join(homedir(), ".cache");
  return join(base, "matchwire", "opengrep", version);
}

/**
 * One attempt to write `url` to `partial`: null when the body is written, else
 * why not, with `retry` set for the failures a second attempt may cure (an
 * HTTP 5xx, a thrown fetch, a body cut short or timed out). A local write that
 * fails takes the same path, which costs one wait before the same red.
 */
async function download(url, partial, timeoutMs) {
  let response;
  try {
    // nosemgrep: rules_lgpl_javascript_ssrf_rule-node-ssrf -- the URL is the pinned release asset from assetUrl (2026-12-15)
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    return { retry: true, reason: error.cause?.message ?? error.message };
  }
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    return { retry: response.status >= 500, reason: `HTTP ${response.status}` };
  }
  try {
    await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  } catch (error) {
    return { retry: true, reason: error.message };
  }
  return null;
}

/**
 * The verified binary's path: the cached copy when its digest is the pin,
 * else a fresh download written under a temporary name in the same directory,
 * verified, and renamed into place, so concurrent checkouts never read half a
 * file. A download that meets an HTTP 5xx or a network failure is tried once
 * more after `retryWaitMs`. Any failure is a SastError.
 */
export async function ensureBinary({
  dir,
  url,
  sha256,
  fetchTimeoutMs = 600_000,
  retryWaitMs = 60_000,
}) {
  const target = join(dir, "opengrep");
  if (existsSync(target)) {
    const actual = await sha256Of(target);
    if (actual === sha256) return target;
    rmSync(target, { force: true });
  }
  mkdirSync(dir, { recursive: true });
  const partial = join(dir, `opengrep.${process.pid}.${Date.now()}.partial`);
  try {
    const first = await download(url, partial, fetchTimeoutMs);
    if (first !== null && !first.retry) {
      throw new SastError(`could not fetch ${url}: ${first.reason}`);
    }
    if (first !== null) {
      rmSync(partial, { force: true });
      const seconds = Math.round(retryWaitMs / 1000);
      console.error(
        `sast: could not fetch ${url}: ${first.reason}; trying once more in ${seconds}s`,
      );
      await sleep(retryWaitMs);
      const second = await download(url, partial, fetchTimeoutMs);
      if (second !== null) {
        throw new SastError(
          `could not fetch ${url}: ${first.reason}, and again ${seconds}s later: ${second.reason}`,
        );
      }
    }
    const actual = await sha256Of(partial);
    if (actual !== sha256) {
      throw new SastError(
        `${url} has SHA-256 ${actual}, not the pinned ${sha256} (a moved VERSION needs the release's four digests too, ADR-0039)`,
      );
    }
    chmodSync(partial, 0o755);
    renameSync(partial, target);
    return target;
  } finally {
    rmSync(partial, { force: true });
  }
}

/** The arguments Opengrep receives: the in-package rules only, JSON out, its own suppression off. */
export function opengrepArgs(targets, rulesDir = RULES_DIR) {
  return [
    "scan",
    "--config",
    rulesDir,
    "--json",
    "--disable-nosem",
    "--timeout",
    String(RULE_TIMEOUT_SECONDS),
    "--timeout-threshold",
    "0",
    "--quiet",
    "--",
    ...targets,
  ];
}

/**
 * A suppression: `nosemgrep: <rule id> -- <reason> (YYYY-MM-DD)` right after a
 * comment opener (`//` or `/*`) on the finding's line or the line above. An
 * issue that holds remaining work goes before the date: `(#12, YYYY-MM-DD)`.
 * The rule id is the id in the rule file; Opengrep reports it behind the rules
 * directory's dotted path.
 */
export const SUPPRESSION =
  /(?:\/\/|\/\*)\s*nosemgrep:\s*(?<rule>[\w.-]+)\s+--\s+(?<reason>\S.*?)\s+\((?:(?<issue>#\d+),\s*)?(?<date>\d{4}-\d{2}-\d{2})\)/g;

const ruleMatches = (checkId, rule) => checkId === rule || checkId.endsWith(`.${rule}`);

/** Whether line `line` (1-based) of `lines`, or the line above it, suppresses `checkId`. */
export function isSuppressed(lines, line, checkId) {
  for (const text of [lines[line - 1], lines[line - 2]]) {
    if (text === undefined) continue;
    for (const match of text.matchAll(SUPPRESSION)) {
      if (ruleMatches(checkId, match.groups.rule)) return true;
    }
  }
  return false;
}

/**
 * The verdict on one Opengrep JSON result: the error lines, the targets the
 * result does not report as scanned, the unsuppressed findings, and the count
 * suppressed. `readLines(path)` returns a file's lines.
 */
export function judgeResult(result, targets, readLines) {
  const errors = (result.errors ?? []).map((error) => {
    const where = [error.path, error.rule_id].filter(Boolean).join(" ");
    const message = String(error.message ?? "").split("\n")[0];
    return `${where ? `${where} ` : ""}${error.type ?? "error"}: ${message}`.trim();
  });
  const scanned = result.paths?.scanned;
  const unread = Array.isArray(scanned)
    ? targets.filter((target) => !scanned.includes(target))
    : [...targets];
  const findings = [];
  let suppressed = 0;
  const cache = new Map();
  for (const finding of result.results ?? []) {
    if (!cache.has(finding.path)) cache.set(finding.path, readLines(finding.path));
    if (isSuppressed(cache.get(finding.path), finding.start.line, finding.check_id)) {
      suppressed += 1;
      continue;
    }
    const rule = finding.check_id.split(".").pop();
    const message = String(finding.extra?.message ?? "")
      .trim()
      .split("\n")[0];
    findings.push(`${finding.path}:${finding.start.line} ${rule} ${message}`);
  }
  findings.sort();
  return { errors, unread, findings, suppressed };
}

const USAGE =
  "usage: mw-sast --all | --changed [--base <ref>]  (run at the root of a git work tree)";

export function parseArgs(argv) {
  const [mode, ...rest] = argv;
  if (mode === "--all" && rest.length === 0) return { mode: "all" };
  if (mode === "--changed") {
    if (rest.length === 0) return { mode: "changed", base: "origin/main" };
    if (rest.length === 2 && rest[0] === "--base" && rest[1]) {
      return { mode: "changed", base: rest[1] };
    }
  }
  return null;
}

function isWorkTreeRoot(root) {
  const run = spawnSync("git", ["rev-parse", "--show-toplevel"], { cwd: root, encoding: "utf8" });
  if (run.error || run.status !== 0) return false;
  return realpathSync(run.stdout.trim()) === realpathSync(root);
}

async function main() {
  const started = Date.now();
  const args = parseArgs(process.argv.slice(2));
  const root = repoRoot();
  if (args === null || !existsSync(root) || !isWorkTreeRoot(root)) {
    console.error(USAGE);
    process.exit(2);
  }
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  const fail = (lines, summary) => {
    for (const line of lines) console.error(`${prefix}${line}`);
    console.error(`sast: ${summary}`);
    process.exit(1);
  };
  try {
    const targets = args.mode === "all" ? scannedFiles(root) : changedFiles(root, args.base);
    const scope = args.mode === "all" ? "every file in the set" : `files changed from ${args.base}`;
    if (targets.length === 0 && args.mode === "all") {
      fail(["the set read is empty: no implementation file matched"], "cannot run");
    }
    if (targets.length === 0) {
      console.log(`sast ok — 0 files read (${scope}), 0 suppressed, 0s`);
      return;
    }
    if (!existsSync(RULES_DIR) || !statSync(RULES_DIR).isDirectory()) {
      fail([`no rules at ${RULES_DIR}`], "cannot run");
    }
    const platform = `${process.platform}-${process.arch}`;
    const asset = ASSETS[platform];
    if (asset === undefined) {
      fail([`no Opengrep ${VERSION} asset is pinned for ${platform}`], "cannot run");
    }
    const binary = await ensureBinary({
      dir: cacheDir(),
      url: assetUrl(asset.file),
      sha256: asset.sha256,
    });
    const run = spawnSync(binary, opengrepArgs(targets), {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 512 * 1024 * 1024,
    });
    let result;
    try {
      result = JSON.parse(run.stdout);
    } catch {
      const detail = (run.error?.message ?? run.stderr ?? "").trim().split("\n").slice(-5);
      fail([`opengrep exited ${run.status} without a JSON result`, ...detail], "cannot run");
    }
    const verdict = judgeResult(result, targets, (path) =>
      readFileSync(join(root, path), "utf8").split("\n"),
    );
    const seconds = Math.round((Date.now() - started) / 1000);
    const red = [
      ...verdict.errors.map((line) => `opengrep error: ${line}`),
      ...verdict.unread.map((path) => `not read: ${path}`),
      ...verdict.findings,
    ];
    if (red.length > 0 || run.status !== 0) {
      if (run.status !== 0 && red.length === 0) red.push(`opengrep exited ${run.status}`);
      fail(
        red,
        `${verdict.findings.length} finding(s), ${verdict.errors.length} error(s), ${verdict.unread.length} file(s) not read, ${verdict.suppressed} suppressed — ${targets.length} files (${scope}), ${seconds}s`,
      );
    }
    console.log(
      `sast ok — ${targets.length} files read (${scope}), ${verdict.suppressed} suppressed, ${seconds}s`,
    );
  } catch (error) {
    if (error instanceof SastError) fail([error.message], "cannot run");
    throw error;
  }
}

// realpath both sides (the test-lanes.mjs idiom): through the bin shim argv[1]
// is the symlinked path while import.meta.url is resolved, and a bare equality
// would skip main() and exit 0 — a silent green from a gate.
if (
  process.argv[1] !== undefined &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  await main();
}
