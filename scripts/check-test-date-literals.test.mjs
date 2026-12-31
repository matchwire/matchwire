// Acceptance tests for check-test-date-literals.mjs (ADR-0140):
// detection across the three date shapes of a FUTURE literal and of a
// RECENT-PAST literal (within RECENT_PAST_WINDOW_DAYS before the run day,
// today included — the ADR-0140 incident's shape: "today" seeded as a fixed
// instant into a column read through a `now − N days` floor), the window's
// boundaries on both sides, the exemption forms (past dates older than the window,
// frozen-clock files, clock-free annotations, non-integration files), the
// e2e lane (tests/ + helpers/ scanned, no clock-freeze escape there — the
// server clock cannot be frozen), the judgment's time stability (the only
// way into the window is from the future side, where the literal was red
// already), the CLI's exit-code and message contract (driven end-to-end via
// the MW_DATES_CHECK_ROOT / MW_DATES_CHECK_NOW fixture seams), and the real
// tree's non-trivial sweep.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-test-date-literals.mjs", import.meta.url));
const REPO_ROOT = join(dirname(SCRIPT), "..");
const { checkTestDateLiterals, scanFileText, RECENT_PAST_WINDOW_DAYS } = await import(
  "./check-test-date-literals.mjs"
);

// A fixed "run instant" keeps the fixtures deterministic; 2099/2020 literals
// keep them correct relative to ANY real run instant as well, and the
// in-window fixtures are judged only against the fixed instant.
const NOW = new Date("2026-08-01T12:00:00Z");
const TODAY_START = Date.UTC(2026, 7, 1);
const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC midnight `days` calendar days after `dayStartMs` (negative = before). */
const daysFrom = (dayStartMs, days) => dayStartMs + days * DAY_MS;

/** ISO calendar day (`YYYY-MM-DD`) of a UTC midnight. */
const isoDay = (dayStartMs) => new Date(dayStartMs).toISOString().slice(0, 10);

/** Build a fixture repo root: `packages/fix/src` + `apps/site/app` + e2e lanes. */
function fixtureRoot(files = {}) {
  const root = mkdtempSync(join(tmpdir(), "dates-check-"));
  mkdirSync(join(root, "packages/fix/src"), { recursive: true });
  mkdirSync(join(root, "apps/site/app"), { recursive: true });
  mkdirSync(join(root, "apps/web-e2e/tests"), { recursive: true });
  mkdirSync(join(root, "apps/web-e2e/helpers"), { recursive: true });
  for (const [name, body] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), body);
  }
  return root;
}

// --- detection: the three date shapes, future ------------------------------

test("a future ISO literal in an integration test is a violation with file:line", () => {
  const root = fixtureRoot({
    "packages/fix/src/slots.integration.test.ts": 'const a = new Date("2099-01-15T10:00:00Z");\n',
  });
  const { violations } = checkTestDateLiterals(root, { now: NOW });
  assert.equal(violations.length, 1);
  assert.equal(violations[0].file, "packages/fix/src/slots.integration.test.ts");
  assert.equal(violations[0].line, 1);
  assert.equal(violations[0].kind, "future");
  assert.match(violations[0].literal, /^2099-01-15/);
  rmSync(root, { recursive: true, force: true });
});

test("the partial YYYY-MM form and the RFC 5545 compact form are both detected", () => {
  const root = fixtureRoot({
    "apps/site/app/route.integration.test.ts":
      'const month = "2099-01";\nconst stamp = "20990101T000000Z";\n',
  });
  const { violations } = checkTestDateLiterals(root, { now: NOW });
  assert.deepEqual(
    violations.map((v) => [v.line, v.literal, v.kind]),
    [
      [1, "2099-01", "future"],
      [2, "20990101T000000Z", "future"],
    ],
  );
  rmSync(root, { recursive: true, force: true });
});

test("scanFileText: tomorrow is future, today is recent-past, non-date lookalikes are nothing", () => {
  assert.deepEqual(
    scanFileText('new Date("2026-08-02")\n', TODAY_START).map((v) => v.kind),
    ["future"],
    "tomorrow",
  );
  assert.deepEqual(
    scanFileText('new Date("2026-08-01T23:59:59Z")\n', TODAY_START).map((v) => v.kind),
    ["recent-past"],
    "today",
  );
  assert.equal(scanFileText('const v = "v2026-13";\n', TODAY_START).length, 0, "month 13");
  assert.equal(scanFileText('const id = "120260801";\n', TODAY_START).length, 0, "digit-embedded");
  assert.equal(scanFileText("// comment 2099-01-01 unquoted\n", TODAY_START).length, 0, "comment");
});

// --- detection: the recent-past window (spec AC1) --------------------------

test("AC1: the window is closed on both sides — today and 14 days ago violate, 15 days ago does not", () => {
  assert.equal(RECENT_PAST_WINDOW_DAYS, 14, "the window width the ADR argues for");
  const at = (days) =>
    scanFileText(`new Date("${isoDay(daysFrom(TODAY_START, days))}")\n`, TODAY_START);
  assert.deepEqual(
    at(0).map((v) => v.kind),
    ["recent-past"],
    "the run day itself",
  );
  assert.deepEqual(
    at(-13).map((v) => v.kind),
    ["recent-past"],
    "13 days before",
  );
  assert.deepEqual(
    at(-14).map((v) => v.kind),
    ["recent-past"],
    "14 days before — the last day inside",
  );
  assert.deepEqual(at(-15), [], "15 days before — the first day outside");
});

test("AC1: all three date shapes are judged inside the window", () => {
  // Partial `YYYY-MM` parses to the 1st, so the run day 2026-08-01 puts "2026-08" on day 0.
  const root = fixtureRoot({
    "apps/site/app/shapes.integration.test.ts":
      'const iso = "2026-07-25";\nconst month = "2026-08";\nconst stamp = "20260725T000000Z";\n',
  });
  const { violations } = checkTestDateLiterals(root, { now: NOW });
  assert.deepEqual(
    violations.map((v) => [v.line, v.literal, v.kind]),
    [
      [1, "2026-07-25", "recent-past"],
      [2, "2026-08", "recent-past"],
      [3, "20260725T000000Z", "recent-past"],
    ],
  );
  rmSync(root, { recursive: true, force: true });
});

// --- the ADR-0140 incident line, verbatim (spec AC2) -------------------------

const FIXTURE_RUN_DAY = new Date("2026-09-24T09:00:00Z");
const FIXTURE_LINE = 'const DRAWN = new Date("2026-09-17T03:00:00Z");\n';

// --- the exemption forms (spec AC3, on in-window dates) ----------------------

test("(a) past date literals older than the window pass", () => {
  const root = fixtureRoot({
    "packages/fix/src/history.integration.test.ts":
      'const a = new Date("2020-01-15T10:00:00Z");\nconst b = "2025-12";\n',
  });
  assert.deepEqual(checkTestDateLiterals(root, { now: NOW }).violations, []);
  rmSync(root, { recursive: true, force: true });
});

test("(b) a file that freezes the clock is exempt as a whole — future and in-window alike", () => {
  for (const freeze of ["vi.setSystemTime(anchor);", "vi.useFakeTimers();"]) {
    const root = fixtureRoot({
      "packages/fix/src/frozen.integration.test.ts": `${freeze}\nconst a = new Date("2099-01-15");\nconst b = new Date("2026-07-25");\n`,
    });
    assert.deepEqual(checkTestDateLiterals(root, { now: NOW }).violations, [], freeze);
    rmSync(root, { recursive: true, force: true });
  }
});

test("(c) a clock-free annotation on the same or the immediately preceding line exempts — future and in-window alike", () => {
  const root = fixtureRoot({
    "packages/fix/src/opaque.integration.test.ts":
      'const same = new Date("2099-01-15"); // clock-free: opaque stamp\n' +
      "// clock-free: opaque stamp\n" +
      'const previous = new Date("2099-02-15");\n' +
      'const NOW = new Date("2026-07-25T03:00:00Z"); // clock-free: injected clock — every reader takes now: NOW\n' +
      "// clock-free: injected clock — every reader takes now: NOW\n" +
      'const AT = new Date("2026-08-01T03:00:00Z");\n',
  });
  assert.deepEqual(checkTestDateLiterals(root, { now: NOW }).violations, []);
  rmSync(root, { recursive: true, force: true });
});

test("(c') a reason-less clock-free annotation does NOT exempt, and two lines up is too far", () => {
  for (const literal of ["2099-01-15", "2026-07-25"]) {
    const noReason = `const a = new Date("${literal}"); // clock-free:\n`;
    assert.equal(scanFileText(noReason, TODAY_START).length, 1, `reason is mandatory (${literal})`);
    const tooFar = `// clock-free: reason\nconst gap = 1;\nconst a = new Date("${literal}");\n`;
    assert.equal(
      scanFileText(tooFar, TODAY_START).length,
      1,
      `only the immediately preceding line (${literal})`,
    );
  }
});

test("symlinked entries are dropped at enumeration and never reach scanned", () => {
  const root = fixtureRoot({
    "packages/fix/src/real.integration.test.ts": "const a = 1;\n",
  });
  // The dirent-based collector reports a symlink as neither file nor
  // directory, so it never reaches the read — this pins that behavior. A
  // regular file deleted between enumeration and read cannot be reproduced
  // deterministically here; that path's tolerance is proven at the helper
  // level (sweep-fs.test.mjs).
  symlinkSync(
    join(root, "packages/fix/src/gone.integration.test.ts"),
    join(root, "packages/fix/src/vanished.integration.test.ts"),
  );
  const { violations, scanned } = checkTestDateLiterals(root, { now: NOW });
  assert.deepEqual(violations, []);
  assert.deepEqual(scanned, ["packages/fix/src/real.integration.test.ts"]);
  rmSync(root, { recursive: true, force: true });
});

test("(d) non-integration test files are out of scope", () => {
  const root = fixtureRoot({
    "packages/fix/src/unit.test.ts": 'const a = new Date("2099-01-15");\n',
    "packages/fix/src/module.ts": 'const a = new Date("2026-07-25");\n',
    "packages/fix/vitest.config.ts": 'const a = new Date("2099-01-15");\n', // outside src/
  });
  const { violations, scanned } = checkTestDateLiterals(root, { now: NOW });
  assert.deepEqual(violations, []);
  assert.deepEqual(scanned, []);
  rmSync(root, { recursive: true, force: true });
});

// --- the e2e lane (tests/ + helpers/, no clock-freeze escape) ----------------

test("e2e lane: future and in-window literals in specs and seed helpers are violations", () => {
  const root = fixtureRoot({
    "apps/web-e2e/tests/slots.spec.ts":
      "await client.query(`INSERT INTO interview_slots (starts_at)\n" +
      "       VALUES ('2099-08-01T10:00:00Z')`);\n",
    "apps/web-e2e/helpers/seed.ts":
      'const anchor = "2099-08-02";\nconst publishedAt = "2026-07-30T00:00:00Z";\n',
  });
  const { violations } = checkTestDateLiterals(root, { now: NOW });
  assert.deepEqual(
    violations.map((v) => [v.file, v.line, v.literal, v.kind]),
    [
      ["apps/web-e2e/tests/slots.spec.ts", 2, "2099-08-01T10:00:00Z", "future"],
      ["apps/web-e2e/helpers/seed.ts", 1, "2099-08-02", "future"],
      ["apps/web-e2e/helpers/seed.ts", 2, "2026-07-30T00:00:00Z", "recent-past"],
    ],
  );
  rmSync(root, { recursive: true, force: true });
});

test("e2e lane: a freeze marker does NOT exempt (the server clock cannot be frozen) — future or in-window", () => {
  const root = fixtureRoot({
    "apps/web-e2e/tests/frozen.spec.ts":
      'vi.useFakeTimers();\nconst a = new Date("2099-01-15");\nconst b = new Date("2026-07-25");\n',
  });
  const { violations } = checkTestDateLiterals(root, { now: NOW });
  assert.deepEqual(
    violations.map((v) => v.kind),
    ["future", "recent-past"],
    "the e2e lane has no clock-freeze escape",
  );
  rmSync(root, { recursive: true, force: true });
});

test("e2e lane: the clock-free annotation still exempts", () => {
  const root = fixtureRoot({
    "apps/web-e2e/helpers/opaque.ts":
      'const stamp = "2099-01-15"; // clock-free: opaque stamp\n' +
      'const seeded = "2026-07-25"; // clock-free: opaque stamp\n',
  });
  assert.deepEqual(checkTestDateLiterals(root, { now: NOW }).violations, []);
  rmSync(root, { recursive: true, force: true });
});

test("e2e lane: files outside tests/ and helpers/ are out of scope", () => {
  const root = fixtureRoot({
    "apps/web-e2e/playwright.config.ts": 'const a = new Date("2099-01-15");\n',
    "apps/web-e2e/scripts/tool.ts": 'const a = new Date("2026-07-25");\n',
  });
  const { violations, scanned } = checkTestDateLiterals(root, { now: NOW });
  assert.deepEqual(violations, []);
  assert.deepEqual(scanned, []);
  rmSync(root, { recursive: true, force: true });
});

// --- time stability (spec AC4, ADR-0140 R3) ---------------------------------

test("AC4: a literal is red from the future side through the window and never red again after it", () => {
  // Run the incident line on every calendar day from the day before the
  // literal to well past the window. The verdict sequence must be
  // future → recent-past → green with no green → red transition anywhere:
  // the window's only entrance is the future side, where the PR was red
  // already, so "green today" implies "green tomorrow".
  const literalDay = Date.UTC(2026, 8, 17);
  const verdicts = [];
  for (let day = -1; day <= RECENT_PAST_WINDOW_DAYS + 20; day++) {
    const kinds = scanFileText(FIXTURE_LINE, daysFrom(literalDay, day)).map((v) => v.kind);
    verdicts.push(kinds.length === 0 ? "green" : kinds[0]);
  }
  assert.equal(verdicts[0], "future", "the day before the literal: red as future");
  assert.equal(verdicts[1], "recent-past", "the literal's own day: red as recent-past");
  assert.equal(verdicts[1 + RECENT_PAST_WINDOW_DAYS], "recent-past", "the window's last day");
  assert.equal(verdicts[2 + RECENT_PAST_WINDOW_DAYS], "green", "the day after the window");
  const firstGreen = verdicts.indexOf("green");
  assert.ok(firstGreen > 0);
  assert.ok(
    verdicts.slice(firstGreen).every((v) => v === "green"),
    "once green, green on every later day",
  );
  assert.ok(
    verdicts.slice(0, firstGreen).every((v) => v !== "green"),
    "no green day precedes the first green day",
  );
  const runDay = daysFrom(Date.UTC(2026, 8, 24), 15);
  assert.deepEqual(
    scanFileText(FIXTURE_LINE, runDay),
    [],
    "D + 15 (the spec's later run) is green",
  );
});

// --- CLI contract (exit codes, ::error::, messages, fix hints) -------------

function runCli(root, env = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      MW_DATES_CHECK_ROOT: root,
      MW_DATES_CHECK_NOW: NOW.toISOString(),
      GITHUB_ACTIONS: "",
      ...env,
    },
  });
}

const RECENT_PAST_SENTENCE = /past date literal .* within 14 days before the run day/;
const FUTURE_SENTENCE = /future date literal/;

test("CLI: future violation → exit 1 with file:line, the literal, the future sentence and the three fixes; ::error:: on CI", () => {
  const root = fixtureRoot({
    "packages/fix/src/slots.integration.test.ts": 'const a = new Date("2099-01-15T10:00:00Z");\n',
  });
  const plain = runCli(root);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /packages\/fix\/src\/slots\.integration\.test\.ts:1/);
  assert.match(plain.stderr, /2099-01-15T10:00:00Z/);
  assert.match(plain.stderr, FUTURE_SENTENCE);
  assert.doesNotMatch(plain.stderr, RECENT_PAST_SENTENCE);
  assert.match(plain.stderr, /futureSlotStart/);
  assert.match(plain.stderr, /setSystemTime/);
  assert.match(plain.stderr, /clock-free/);
  assert.doesNotMatch(plain.stderr, /::error::/);
  const ci = runCli(root, { GITHUB_ACTIONS: "true" });
  assert.equal(ci.status, 1);
  assert.match(ci.stderr, /::error::packages\/fix\/src\/slots\.integration\.test\.ts:1/);
  rmSync(root, { recursive: true, force: true });
});

test("AC2/AC5: the incident line on its run day → exit 1 with file:line, the literal, the recent-past sentence and the three fixes", () => {
  const root = fixtureRoot({
    "packages/db/src/candidate-decisions.integration.test.ts": FIXTURE_LINE,
  });
  const result = runCli(root, { MW_DATES_CHECK_NOW: FIXTURE_RUN_DAY.toISOString() });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /packages\/db\/src\/candidate-decisions\.integration\.test\.ts:1/);
  assert.match(result.stderr, /2026-09-17T03:00:00Z/);
  assert.match(result.stderr, RECENT_PAST_SENTENCE);
  assert.doesNotMatch(result.stderr, FUTURE_SENTENCE);
  assert.match(result.stderr, /futureSlotStart/);
  assert.match(result.stderr, /setSystemTime/);
  assert.match(result.stderr, /clock-free/);
  // The same fixture is green once the window has passed (AC4 at the CLI).
  const later = runCli(root, {
    MW_DATES_CHECK_NOW: new Date(daysFrom(FIXTURE_RUN_DAY.getTime(), 15)).toISOString(),
  });
  assert.equal(later.status, 0, later.stderr);
  rmSync(root, { recursive: true, force: true });
});

test("CLI: a garbage MW_DATES_CHECK_NOW is refused with exit 2, never a silent green", () => {
  const root = fixtureRoot({
    "packages/fix/src/slots.integration.test.ts": 'const a = new Date("2099-01-15T10:00:00Z");\n',
  });
  const result = runCli(root, { MW_DATES_CHECK_NOW: "garbage" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /MW_DATES_CHECK_NOW/);
  rmSync(root, { recursive: true, force: true });
});

test("AC5: clean tree → exit 0, and the green line names both the future and the 14-day past rule", () => {
  const root = fixtureRoot({
    "packages/fix/src/ok.integration.test.ts": 'const a = new Date("2020-01-15");\n',
  });
  const result = runCli(root);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /1 integration test file\(s\)/);
  assert.match(
    result.stdout,
    /no date literal is in the future or within 14 days before the run day/,
  );
  rmSync(root, { recursive: true, force: true });
});

// --- the sweep over the real tree is non-trivial ------------------------------
// Zero violations on the real tree is `pnpm dates:check`'s verdict in CI. That
// CLI is green over a walk that read nothing, so the floor stays here; which
// roots the walk reads is pinned by the fixture lanes above.

test("real repository: the sweep reads a non-trivial set of test files", () => {
  const { scanned } = checkTestDateLiterals(REPO_ROOT);
  assert.ok(
    scanned.length >= 40,
    `expected ≥40 test files, scanned ${scanned.length} — the lane roots moved?`,
  );
});
