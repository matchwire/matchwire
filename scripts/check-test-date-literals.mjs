// Run-time date-literal sweep (ADR-0140) — the exit-code gate
// `pnpm dates:check` / CI runs.
//
// A date literal in a test that runs on the real clock is a time bomb in two
// shapes. A literal in the FUTURE flips the moment the calendar passes it:
// send-time re-reads and expiry checks turn over and every PR goes red at
// once. A literal in the RECENT PAST is the same bomb with the fuse the other
// way round: a writer seeds "today" as a fixed instant into a column a reader
// cuts with a floor of `now − N days`, and N days later the row falls out of
// the floor and the lane goes red on every head of main. ADR-0140 records both
// incidents. This sweep scans the two lanes that run on the real clock
// against a real database — the integration lane, and the e2e lane
// (Playwright specs + seed helpers, which drive a real server) — and fails on
// any string literal whose calendar day parses to LATER than the run's
// current UTC day, or to a day within RECENT_PAST_WINDOW_DAYS before it,
// today included.
//
// The judgment is one-directional and therefore time-stable (spec R3): a
// future literal already fails the PR that introduces it (future-at-commit ⊂
// future-at-run), and a past literal never becomes a violation later than
// the day it is written — the recent-past window admits a literal only from
// the future side, where it was red already, and lets it out after fourteen
// days. Green today is green tomorrow. No baseline ratchet is needed — the
// violation set converges to the literals that are dangerous right now.
//
// Escapes are explicit, never heuristic (ADR-0101, ADR-0140):
//   1. derive the date relative to now (`futureSlotStart` from
//      `@matchwire/db/testing`),
//   2. freeze the clock (`vi.setSystemTime` / `vi.useFakeTimers` anywhere in
//      the file exempts the whole file), or
//   3. annotate a stamp that is never compared to the real clock with
//      `// clock-free: <reason>` on the same or the immediately preceding
//      line — a fixed `NOW` handed to every reader as its clock is such a
//      stamp (it is compared to the injected clock, not the real one), and
//      the reason records that the writer checked every reader takes it.
//      Injection is never recognised per file: a file can inject `now` in
//      six places and forget the seventh (ADR-0140).
//
// Deterministic and dependency-free (node: built-ins only); regex scan over
// string literals, no AST (same stance as the ADR-0101 sweeps). Known
// limitation: only single-line string segments are scanned — a date inside a
// multi-line template literal body is not seen. Acceptable: the dangerous
// shape (`new Date("…")`, ICS assertion lines) is single-line in practice.
//
// The sweep runs against a LIVE tree (sibling tests in the node --test lane
// create and remove on-tree fixtures), so a file that vanishes between
// enumeration and read is a skip, never a crash — see scripts/sweep-fs.mjs.
import { readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { readFileIfPresent } from "./sweep-fs.mjs";

// MW_DATES_CHECK_ROOT and MW_DATES_CHECK_NOW are test-only seams so the
// CLI's exit-code contract can be exercised against a fixture repo at a
// fixed run instant (same shape as MW_SPECS_CHECK_ROOT); CI never sets them.
const REPO_ROOT =
  process.env.MW_DATES_CHECK_ROOT ?? join(dirname(fileURLToPath(import.meta.url)), "..");

/** The integration lane, by filename convention — never by vitest config. */
const INTEGRATION_SUFFIX = ".integration.test.ts";

/**
 * The e2e lane roots, relative to the repo root: every `.ts` under the
 * Playwright specs and their seed helpers. The lane runs against a real
 * server on the real clock, so the clock-freeze escape does not exist there
 * (`vi.setSystemTime` has no server to freeze) — its only escapes are
 * relative derivation and the `clock-free` annotation (ADR-0140). A numeric
 * `Date.UTC` is not a string literal and stays out of this sweep's reach;
 * the VRT seed carries none, and its own helper test keeps it that way.
 */
const E2E_ROOTS = ["apps/web-e2e/tests", "apps/web-e2e/helpers"];

/** A file containing either marker runs on a frozen clock — whole-file exempt. */
const CLOCK_FREEZE_MARKERS = ["vi.setSystemTime", "useFakeTimers"];

/**
 * How many days before the run day a past literal is still a violation
 * (today counts as day 0, so the window is fifteen calendar days wide). The
 * longest floor a test cannot inject a clock into is seven days (the SQL
 * `now() − interval` and `Date.now()` floors); seven more cover the gap
 * between writing the literal and the PR merging (ADR-0140).
 */
export const RECENT_PAST_WINDOW_DAYS = 14;

const DAY_MS = 24 * 60 * 60 * 1000;

/** `// clock-free: <reason>` — the reason is mandatory, same or previous line. */
const CLOCK_FREE_RE = /clock-free:\s*\S/;

// Single-line string segments ("…", '…', `…`). Multi-line template bodies are
// out of scope (see header). Escaped quotes inside a segment are handled.
const STRING_SEGMENT_RE = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\\n]|\\.)*`/g;

// Date shapes, years 2020–2099 (spec R2), longest alternative first so the
// partial form never shadows a full one:
//   compact RFC 5545  `YYYYMMDDTHHMMSSZ`
//   ISO               `YYYY-MM-DD` (+ optional time tail, display only)
//   partial           `YYYY-MM` (not followed by another -DD segment)
const DATE_TOKEN_RE =
  /(?<![0-9A-Za-z])(?:(20[2-9][0-9])([0-9]{2})([0-9]{2})T[0-9]{6}Z|(20[2-9][0-9])-([0-9]{2})-([0-9]{2})(?:[T ][0-9:.]+Z?)?|(20[2-9][0-9])-([0-9]{2})(?![0-9-]))(?![0-9A-Za-z])/g;

/** Parse one DATE_TOKEN_RE match into { y, m, d } (partial form ⇒ day 1). */
function parseMatch(match) {
  const [y, m, d] =
    match[1] !== undefined
      ? [match[1], match[2], match[3]]
      : match[4] !== undefined
        ? [match[4], match[5], match[6]]
        : [match[7], match[8], "01"];
  return { y: Number(y), m: Number(m), d: Number(d) };
}

/** UTC midnight of the instant's calendar day. */
function utcDayStart(instant) {
  return Date.UTC(instant.getUTCFullYear(), instant.getUTCMonth(), instant.getUTCDate());
}

/**
 * Classify one calendar day against the run day: `"future"` when it starts
 * strictly after today, `"recent-past"` when it lies within the window
 * (today included), `null` when it is legal.
 */
function classifyDay(dayStartMs, todayStartMs) {
  if (dayStartMs > todayStartMs) return "future";
  if (dayStartMs >= todayStartMs - RECENT_PAST_WINDOW_DAYS * DAY_MS) return "recent-past";
  return null;
}

/** Recursively collect files ending in `suffix` under dir (sorted for determinism). */
function collectFiles(dir, suffix, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(path, suffix, out);
    else if (entry.isFile() && entry.name.endsWith(suffix)) out.push(path);
  }
  return out;
}

/**
 * The lane under `root`: `apps/<name>/app` and `packages/<name>/src`
 * (spec R2 — the app/src level keeps generated + config trees out of scope).
 */
function integrationTestFiles(root) {
  const files = [];
  for (const [scanRoot, sub] of [
    ["apps", "app"],
    ["packages", "src"],
  ]) {
    const base = join(root, scanRoot);
    let entries;
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!entry.isDirectory()) continue;
      const laneRoot = join(base, entry.name, sub);
      try {
        if (!statSync(laneRoot).isDirectory()) continue;
      } catch {
        continue;
      }
      collectFiles(laneRoot, INTEGRATION_SUFFIX, files);
    }
  }
  return files;
}

/** The e2e lane under `root`: every `.ts` beneath the E2E_ROOTS trees. */
function e2eLaneFiles(root) {
  const files = [];
  for (const laneRoot of E2E_ROOTS) {
    collectFiles(join(root, ...laneRoot.split("/")), ".ts", files);
  }
  return files;
}

function hasClockFreeAnnotation(line, i, lines) {
  return CLOCK_FREE_RE.test(line) || (i > 0 && CLOCK_FREE_RE.test(lines[i - 1]));
}

function isNonDateLookalike(m, d) {
  return m < 1 || m > 12 || d < 1 || d > 31;
}

/**
 * Scan one file's text. Returns violations as { line, literal, kind }
 * (1-based line; `kind` is `"future"` or `"recent-past"`). `todayStartMs` =
 * UTC midnight of the run's calendar day; a literal violates when its
 * calendar day starts STRICTLY after it, or lies within
 * RECENT_PAST_WINDOW_DAYS before it (today included).
 * `clockFreezeExempt: false` disables the whole-file freeze-marker escape —
 * the e2e lane's server clock cannot be frozen, so a stray marker string
 * there must not silently exempt the file.
 */
export function scanFileText(text, todayStartMs, { clockFreezeExempt = true } = {}) {
  if (clockFreezeExempt && CLOCK_FREEZE_MARKERS.some((marker) => text.includes(marker))) return [];
  const lines = text.split(/\r?\n/);
  const violations = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (hasClockFreeAnnotation(line, i, lines)) continue;
    for (const segment of line.match(STRING_SEGMENT_RE) ?? []) {
      for (const match of segment.matchAll(DATE_TOKEN_RE)) {
        const { y, m, d } = parseMatch(match);
        if (isNonDateLookalike(m, d)) continue;
        const kind = classifyDay(Date.UTC(y, m - 1, d), todayStartMs);
        if (kind !== null) violations.push({ line: i + 1, literal: match[0], kind });
      }
    }
  }
  return violations;
}

/**
 * Run the sweep against `root`. Returns { violations, scanned } — violations
 * are { file, line, literal, kind } with `file` root-relative (posix
 * separators), `scanned` the same-form list of every file the sweep actually
 * read.
 */
export function checkTestDateLiterals(root, { now = new Date() } = {}) {
  const todayStartMs = utcDayStart(now);
  const violations = [];
  const scanned = [];
  const lanes = [
    { files: integrationTestFiles(root), clockFreezeExempt: true },
    { files: e2eLaneFiles(root), clockFreezeExempt: false },
  ];
  for (const lane of lanes) {
    for (const path of lane.files) {
      const text = readFileIfPresent(path);
      if (text === null) continue;
      const relative = path.slice(root.length + 1).replaceAll("\\", "/");
      scanned.push(relative);
      const options = { clockFreezeExempt: lane.clockFreezeExempt };
      for (const v of scanFileText(text, todayStartMs, options)) {
        violations.push({ file: relative, ...v });
      }
    }
  }
  return { violations, scanned };
}

/** The one-line verdict for a violation, by kind (the file:line prefix is the caller's). */
function describeViolation(v) {
  if (v.kind === "future") {
    return `future date literal \`${v.literal}\` at run time (UTC) — a real-clock test must not carry a date that expires (ADR-0140)`;
  }
  return `past date literal \`${v.literal}\` within ${RECENT_PAST_WINDOW_DAYS} days before the run day (UTC) — a fixed "today" read through a floor of now − N days drops out N days later, and the whole lane fails (ADR-0140)`;
}

const FIX_HINTS = [
  "derive the date from the run time — futureSlotStart(daysAhead) / icsUtcStamp(date) (@matchwire/db/testing)",
  "if the test needs one exact calendar day, freeze the whole clock with vi.setSystemTime / vi.useFakeTimers (this exempts the whole file; integration lane only, because e2e runs on the server's real clock)",
  "if the value is never compared with the real clock (a fixed NOW injected into every reader included), write `// clock-free: <reason>` on the same or the previous line, and make the reason what you checked about that line's readers",
];

/** The run instant: the seam when set (a garbage value is refused, never a silent green), else the real clock. */
function runInstant() {
  const seam = process.env.MW_DATES_CHECK_NOW;
  if (!seam) return new Date();
  const instant = new Date(seam);
  if (Number.isNaN(instant.getTime())) {
    console.error(`usage: MW_DATES_CHECK_NOW must be an ISO instant, got \`${seam}\``);
    process.exit(2);
  }
  return instant;
}

function main() {
  if (process.argv.length > 2) {
    console.error("usage: node scripts/check-test-date-literals.mjs");
    process.exit(2);
  }
  const { violations, scanned } = checkTestDateLiterals(REPO_ROOT, { now: runInstant() });
  if (violations.length === 0) {
    const e2eCount = scanned.filter((file) => file.startsWith("apps/web-e2e/")).length;
    console.log(
      `dates:check ok — scanned ${scanned.length - e2eCount} integration test file(s) and ${e2eCount} e2e file(s); no date literal is in the future or within ${RECENT_PAST_WINDOW_DAYS} days before the run day`,
    );
    process.exit(0);
  }
  const prefix = process.env.GITHUB_ACTIONS === "true" ? "::error::" : "";
  for (const v of violations) {
    console.error(`${prefix}${v.file}:${v.line} ${describeViolation(v)}`);
  }
  console.error(`dates:check — ${violations.length} violation(s). To fix one:`);
  for (const hint of FIX_HINTS) console.error(`  - ${hint}`);
  process.exit(1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
