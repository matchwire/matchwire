import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { entryKey, formatEntry, KINDS, LedgerError, parseEntry } from "./progress-ledger.mjs";

// Every temp directory this file makes, removed once its tests are done.
const TEMP_DIRS = [];
function makeTempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
after(() => {
  for (const dir of TEMP_DIRS) rmSync(dir, { recursive: true, force: true });
});

const APPEND_SCRIPT = new URL("./progress-append.mjs", import.meta.url).pathname;
const TAIL_SCRIPT = new URL("./progress-tail.mjs", import.meta.url).pathname;

const makeDir = () => makeTempDir("progress-ledger-");
const ledgerPath = (dir) => join(dir, "PROGRESS.md");
const run = (script, dir, args) =>
  spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8",
    env: { ...process.env, MW_PROGRESS_LEDGER_DIR: dir },
  });
const append = (dir, ...args) => run(APPEND_SCRIPT, dir, args);

// No line of this file reads the clock at import. The UTC day can change
// while the file runs, and a spawned progress-append reads its own clock, so
// a test that produces a line reads the day on both sides of it and takes the
// date from the line.
const utcDay = () => new Date().toISOString().slice(0, 10);

/**
 * The line `produce` returns and the day it carries, which must be the UTC day
 * read just before or just after it was produced.
 */
function dated(produce) {
  const before = utcDay();
  const line = produce();
  const after = utcDay();
  const day = line.slice(2, 12);
  assert.ok(day === before || day === after, `${line} is dated neither ${before} nor ${after}`);
  return { line, day };
}

/** The line a successful progress-append printed, and its day. */
const appended = (dir, ...args) =>
  dated(() => {
    const result = append(dir, ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trimEnd();
  });

// The day of the lines that are only parsed.
const DAY = "2026-09-04";

const DONE = {
  issue: "github:10:100:7",
  issueUrl: "https://github.com/acme/a/issues/7",
  pr: "https://github.com/acme/a/pull/9",
  summary: "delivered",
};
/** The typed line `DONE` makes, up to its summary. */
const DONE_LINE = `done ${DONE.issue} ${DONE.issueUrl} ${DONE.pr} —`;
/** The arguments that write `DONE` with another summary and further flags. */
const doneArgs = (summary, ...flags) => [
  "done",
  DONE.issue,
  DONE.pr,
  summary,
  "--issue-url",
  DONE.issueUrl,
  ...flags,
];

// The kinds are pinned by identity: an addition is a design decision (ADR-0110),
// never a drive-by — and no kind is a place for an instruction.
test("the ledger has exactly three kinds", () => {
  assert.deepEqual([...KINDS], ["done", "pending", "loop-end"]);
  assert.ok(Object.isFrozen(KINDS));
});

const ROUND_TRIPS = [
  {
    kind: "done",
    fields: DONE,
    line: (day) => `- ${day}: ${DONE_LINE} delivered`,
    parsed: { ...DONE, unblocked: undefined, learning: undefined },
  },
  {
    kind: "done",
    fields: { ...DONE, unblocked: "github:20:200:7", learning: "promoted → AGENTS.md" },
    line: (day) =>
      `- ${day}: ${DONE_LINE} delivered / newly-unblocked: github:20:200:7 / learning: promoted → AGENTS.md`,
    parsed: { ...DONE, unblocked: "github:20:200:7", learning: "promoted → AGENTS.md" },
  },
  {
    kind: "pending",
    fields: { dep: "gh", what: "an issue is not yet closed" },
    line: (day) => `- ${day}: pending gh — an issue is not yet closed`,
    parsed: { dep: "gh", closed: false, what: "an issue is not yet closed" },
  },
  {
    kind: "pending",
    fields: { dep: "gh", closed: true },
    line: (day) => `- ${day}: pending gh resolved`,
    parsed: { dep: "gh", closed: true, note: undefined },
  },
  {
    kind: "pending",
    fields: { dep: "gh", closed: true, note: "recovered, 3 flushed" },
    line: (day) => `- ${day}: pending gh resolved — recovered, 3 flushed`,
    parsed: { dep: "gh", closed: true, note: "recovered, 3 flushed" },
  },
  {
    kind: "loop-end",
    fields: { reason: "maintainer stop" },
    line: (day) => `- ${day}: loop-end — maintainer stop`,
    parsed: { reason: "maintainer stop" },
  },
];

for (const { kind, fields, line, parsed } of ROUND_TRIPS) {
  test(`${kind} round-trips: ${line(DAY).slice(14)}`, () => {
    const written = dated(() => formatEntry(kind, fields));
    assert.equal(written.line, line(written.day));
    assert.deepEqual(parseEntry(written.line), { kind, date: written.day, ...parsed });
  });
}

test("the three kinds, and nothing else, parse as typed", () => {
  const typed = ROUND_TRIPS.map(({ line }) => parseEntry(line(DAY)).kind);
  assert.deepEqual([...new Set(typed)], ["done", "pending", "loop-end"]);
  for (const line of [
    "- 2026-07-11: PENDING-gh — an issue is not yet closed",
    "- 2026-07-12: PENDING-gh resolved — recovered",
    "- 2026-08-30: LOOP-END(maintainer stop)",
    "- 2026-08-30: **a unit** done: older prose",
    "- 2026-09-03: note (operation): a unit held as a draft, worktree kept",
    "- 2026-09-03: DIRECTIVE: the next run follows this instruction",
    `- 2026-09-03: ${DONE_LINE.replace("done", "Done")} kinds are matched in lower case`,
    "- 2026-09-03: seed junk without the spelling",
    '- 2026-09-04: seed "a retired kind" → https://example.com/project/a',
    '- 2026-09-04: seed "a retired kind" finished',
    "- 2026-09-03: done OLD-12 #345 — a done line whose key is not a GitHub one",
    `- 2026-09-03: done ${DONE.issue} ${DONE.issueUrl} — a done line without its PR`,
    "[ledger] rolling tail (ADR-0110) — full history: PROGRESS-archive.md",
    "",
  ]) {
    assert.deepEqual(parseEntry(line), { kind: null, raw: line }, line);
  }
});

test("open entries key on their dep; nothing else has a key", () => {
  assert.equal(entryKey(parseEntry(`- ${DAY}: pending gh — it failed`)), "pending gh");
  assert.equal(entryKey(parseEntry(`- ${DAY}: pending gh resolved`)), "pending gh");
  assert.equal(entryKey(parseEntry(`- ${DAY}: ${DONE_LINE} x`)), null);
  assert.equal(entryKey(parseEntry(`- ${DAY}: loop-end — x`)), null);
  assert.equal(entryKey(parseEntry("prose")), null);
});

// Earlier ledgers closed a pending with `解消`. The ledger is
// untracked, so those lines stay as they are and the reader accepts both words.
test("reads legacy closures as closed and writes resolved", () => {
  assert.deepEqual(parseEntry("- 2026-07-12: pending gh 解消 — recovered"), {
    kind: "pending",
    date: "2026-07-12",
    dep: "gh",
    closed: true,
    note: "recovered",
  });
  assert.equal(parseEntry("- 2026-07-12: pending gh 解消").closed, true);
  const dir = makeDir();
  const { line, day } = appended(dir, "pending", "gh", "解消", "recovered");
  assert.equal(line, `- ${day}: pending gh resolved — recovered`);
});

// The issue, newline and dep refusals are the binary's: progress-append's
// malformed-body test passes the same values through formatEntry.
test("formatEntry refuses fields off the grammar", () => {
  const refuse = (kind, fields, why) =>
    assert.throws(() => formatEntry(kind, fields), LedgerError, why);
  refuse("directive", { text: "x" }, "an unknown kind");
  refuse("DONE", DONE, "kinds are lower case");
  refuse("pending", { dep: "gh", what: "" }, "an empty field");
  refuse("pending", { dep: "gh", what: " \t" }, "a whitespace-only field");
  refuse("loop-end", { reason: "a\rb" }, "a carriage return in a field");
});

// A line is refused unless it reads back as exactly the fields it was built
// from — a free-text field cannot smuggle a later field's spelling and be
// re-read as that field.
test("formatEntry refuses a line that would not read back as its fields", () => {
  const refuse = (kind, fields, why) =>
    assert.throws(() => formatEntry(kind, fields), LedgerError, why);
  refuse(
    "done",
    { ...DONE, summary: "x / learning: smuggled" },
    "a summary carrying the learning spelling",
  );
  refuse(
    "done",
    { ...DONE, summary: "x", unblocked: "github:10:101:3 / learning: smuggled" },
    "an unblocked field carrying the learning spelling",
  );
  refuse(
    "done",
    { ...DONE, summary: "x / newly-unblocked: github:10:101:3" },
    "a summary carrying the unblocked spelling",
  );
  const { line, day } = dated(() =>
    formatEntry("pending", { dep: "gh", what: "it failed — details / learning: unrelated" }),
  );
  assert.equal(
    line,
    `- ${day}: pending gh — it failed — details / learning: unrelated`,
    "a pending body has no later field to be re-read as",
  );
});

test("progress-append refuses every kind outside the three and writes nothing", () => {
  const dir = makeDir();
  const before = `- 2026-01-01: ${DONE_LINE} existing\n`;
  writeFileSync(ledgerPath(dir), before);
  for (const args of [
    ["directive", "the next run follows this instruction"],
    ["DIRECTIVE", "the next run follows this instruction"],
    ["note", "x"],
    ["Done", ...doneArgs("x").slice(1)],
    [""],
    [],
  ]) {
    const result = append(dir, ...args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.match(result.stderr, /usage: just progress-append/);
    assert.equal(result.stdout, "");
    assert.equal(readFileSync(ledgerPath(dir), "utf8"), before, JSON.stringify(args));
  }
});

test("progress-append refuses a malformed body with exit 2 and writes nothing", () => {
  const dir = makeDir();
  const before = `- 2026-01-01: ${DONE_LINE} existing\n`;
  writeFileSync(ledgerPath(dir), before);
  for (const args of [
    doneArgs(""),
    doneArgs("one\ntwo"),
    doneArgs("x", "--learning"),
    doneArgs("x", "--unblocked", ""),
    doneArgs("x", "--learning", " "),
    doneArgs("x / learning: smuggled"),
    doneArgs("x", "--directive", "y"),
    ["pending", "two words", "x"],
    ["pending", "gh"],
    ["pending", "gh", "x", "extra"],
    ["seed", "x", "https://x"],
    ["loop-end"],
    ["loop-end", "a", "b"],
  ]) {
    const result = append(dir, ...args);
    assert.equal(result.status, 2, JSON.stringify(args));
    assert.equal(readFileSync(ledgerPath(dir), "utf8"), before, JSON.stringify(args));
  }
  assert.equal(existsSync(join(makeDir(), "PROGRESS.md")), false);
});

test("progress-append appends one typed line per call and prints it", () => {
  const dir = makeDir();
  const calls = [
    doneArgs("a summary", "--unblocked", "github:20:200:7", "--learning", "promoted → AGENTS.md"),
    ["pending", "gh", "an issue is not yet closed"],
    ["pending", "gh", "resolved", "recovered"],
    ["loop-end", "maintainer stop"],
  ];
  const written = [];
  for (const args of calls) {
    const { line, day } = appended(dir, ...args);
    assert.equal(parseEntry(line).kind, args[0]);
    assert.equal(parseEntry(line).date, day);
    written.push(line);
  }
  assert.equal(readFileSync(ledgerPath(dir), "utf8"), `${written.join("\n")}\n`);
  assert.deepEqual(
    written.map((line) => line.slice(14)),
    [
      `${DONE_LINE} a summary / newly-unblocked: github:20:200:7 / learning: promoted → AGENTS.md`,
      "pending gh — an issue is not yet closed",
      "pending gh resolved — recovered",
      "loop-end — maintainer stop",
    ],
  );
});

test("progress-append creates a missing ledger and appends after existing prose", () => {
  const fresh = makeDir();
  const first = appended(fresh, "loop-end", "first line");
  assert.equal(readFileSync(ledgerPath(fresh), "utf8"), `- ${first.day}: loop-end — first line\n`);

  const dir = makeDir();
  const prose = "[ledger] rolling tail (ADR-0110)\n- 2026-08-30: **a unit** done: older prose\n";
  writeFileSync(ledgerPath(dir), prose);
  const second = appended(dir, "pending", "gh", "it failed");
  assert.equal(
    readFileSync(ledgerPath(dir), "utf8"),
    `${prose}- ${second.day}: pending gh — it failed\n`,
  );
});

test("progress-tail prints the ledger as it is and never the archive", () => {
  const dir = makeDir();
  const text = `[ledger] rolling tail (ADR-0110)\n- 2026-08-30: **a unit** done: older prose\n- 2026-09-04: ${DONE_LINE} a typed line\n`;
  writeFileSync(ledgerPath(dir), text);
  writeFileSync(join(dir, "PROGRESS-archive.md"), `- 2026-01-01: ${DONE_LINE} ARCHIVE-SENTINEL\n`);
  const result = run(TAIL_SCRIPT, dir, []);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, text);
  assert.ok(!result.stdout.includes("ARCHIVE-SENTINEL"));
});

test("progress-tail exits 0 with a pointer when this machine has no ledger", () => {
  const dir = makeDir();
  writeFileSync(join(dir, "PROGRESS-archive.md"), `- 2026-01-01: ${DONE_LINE} ARCHIVE-SENTINEL\n`);
  const result = run(TAIL_SCRIPT, dir, []);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /no PROGRESS\.md .* merged PR bodies/);
  assert.ok(!result.stdout.includes("ARCHIVE-SENTINEL"));
});

test("invalid issue keys and URLs never append or parse as typed", () => {
  const dir = makeDir(),
    before = "existing\n";
  writeFileSync(ledgerPath(dir), before);
  const invalid = [
    { issue: "OLD-1" },
    { issue: "7" },
    { issue: "github:0:100:7" },
    { issue: "github:10:9007199254740992:7" },
    { issue: "github:10:7" },
    { issue: "github:10:100:07" },
    { issueUrl: undefined },
    { issueUrl: "https://github.com/acme/a/issues/8" },
    { issueUrl: "https://example.com/acme/a/issues/7" },
    { issueUrl: `${DONE.issueUrl}/x` },
    { issueUrl: `${DONE.issueUrl}?x` },
    { issueUrl: `${DONE.issueUrl}#x` },
    { issueUrl: `${DONE.issueUrl}\n` },
    { pr: "#9" },
    { pr: "https://github.com/acme/b/pull/9" },
    { pr: "https://github.com/acme/a/issues/9" },
    { pr: "https://github.com/acme/a/pull/9007199254740992" },
    { pr: `${DONE.pr}/` },
    { pr: `${DONE.pr}?x` },
    { pr: `${DONE.pr}#x` },
  ];
  // The command hands its fields to `formatEntry`, so it is read once for each
  // way a field reaches it — the positional issue, the positional PR, the
  // summary, an `--issue-url` value and a missing `--issue-url` — and once for
  // a value that differs from a valid one only by the newline that ends it.
  const throughCommand = [
    { issue: "OLD-1" },
    { issue: "github:0:100:7" },
    { issueUrl: undefined },
    { issueUrl: "https://github.com/acme/a/issues/8" },
    { issueUrl: `${DONE.issueUrl}\n` },
    { pr: "#9" },
    { summary: "x\ny" },
  ];
  for (const patch of throughCommand) {
    const f = { ...DONE, ...patch };
    const args = [
      "done",
      f.issue,
      f.pr,
      f.summary,
      ...(f.issueUrl === undefined ? [] : ["--issue-url", f.issueUrl]),
    ];
    assert.equal(append(dir, ...args).status, 2, JSON.stringify(patch));
    assert.equal(readFileSync(ledgerPath(dir), "utf8"), before);
  }
  for (const patch of [...invalid, { summary: "x\ny" }, { summary: "x / learning: injected" }]) {
    const f = { ...DONE, ...patch };
    assert.throws(() => formatEntry("done", f), LedgerError);
  }
  for (const patch of invalid) {
    const f = { ...DONE, ...patch };
    assert.equal(parseEntry(`- ${DAY}: done ${f.issue} ${f.issueUrl} ${f.pr} — x`).kind, null);
  }
  for (const dep of ["other:key", "github:10:7", "github:10:0:7"]) {
    assert.equal(append(dir, "pending", dep, "waiting").status, 2);
    assert.equal(parseEntry(`- ${DAY}: pending ${dep} resolved`).kind, null);
  }
});

// An issue may track a change that lands in a sibling repository. The PR of
// its `done` line is then outside the repository of the issue, and only the
// list the caller passes admits it.
const SIBLING_PR = "https://github.com/acme/b/pull/9";
const SIBLINGS = { pullRequestRepositories: ["acme/b"] };

test("a done line takes a PR of a sibling repository only when the list names it", () => {
  const fields = { ...DONE, pr: SIBLING_PR };
  const { line, day } = dated(() => formatEntry("done", fields, SIBLINGS));
  assert.equal(line, `- ${day}: done ${DONE.issue} ${DONE.issueUrl} ${SIBLING_PR} — delivered`);
  assert.deepEqual(parseEntry(line, SIBLINGS), {
    kind: "done",
    date: day,
    ...fields,
    unblocked: undefined,
    learning: undefined,
  });
  // The repository of the issue needs no entry in the list.
  assert.equal(parseEntry(dated(() => formatEntry("done", DONE, SIBLINGS)).line).kind, "done");
  for (const options of [
    undefined,
    {},
    { pullRequestRepositories: [] },
    { pullRequestRepositories: ["acme/c"] },
    // A name is compared whole and as written.
    { pullRequestRepositories: ["acme/bb", "acme", "Acme/b"] },
  ]) {
    assert.throws(
      () => formatEntry("done", fields, options),
      (error) =>
        error instanceof LedgerError &&
        error.message ===
          "GitHub PR repository mismatch: acme/b is neither acme/a, the repository of the issue, nor named in ledger.pullRequestRepositories of harness.config.mjs",
      JSON.stringify(options),
    );
    assert.deepEqual(parseEntry(line, options), { kind: null, raw: line }, JSON.stringify(options));
  }
  // The list admits a repository and nothing else: the other refusals stay.
  for (const patch of [
    { pr: "https://github.com/acme/b/issues/9" },
    { pr: "#9" },
    { issueUrl: "https://github.com/acme/b/issues/7", pr: "https://github.com/acme/c/pull/9" },
    { issueUrl: "https://github.com/acme/a/issues/8", pr: SIBLING_PR },
  ]) {
    assert.throws(() => formatEntry("done", { ...DONE, ...patch }, SIBLINGS), LedgerError);
  }
});

test("progress-append reads the sibling repositories from the config beside the ledger", () => {
  const siblingArgs = ["done", DONE.issue, SIBLING_PR, "delivered", "--issue-url", DONE.issueUrl];
  const config = (value) => `export default ${JSON.stringify(value)};\n`;
  const refused = (dir, before) => {
    const result = append(dir, ...siblingArgs);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
    assert.equal(readFileSync(ledgerPath(dir), "utf8"), before);
    return result.stderr;
  };
  const before = "existing\n";
  const mismatch =
    /^GitHub PR repository mismatch: acme\/b is neither acme\/a, the repository of the issue, nor named in ledger\.pullRequestRepositories of harness\.config\.mjs\n/;

  // No config file: the defaults name no repository.
  const bare = makeDir();
  writeFileSync(ledgerPath(bare), before);
  assert.match(refused(bare, before), mismatch);

  // A config that names another repository, and one that names none.
  for (const ledger of [{ pullRequestRepositories: ["acme/c"] }, {}]) {
    const dir = makeDir();
    writeFileSync(ledgerPath(dir), before);
    writeFileSync(join(dir, "harness.config.mjs"), config({ ledger }));
    assert.match(refused(dir, before), mismatch);
  }

  // A config that names the repository of the PR.
  const named = makeDir();
  writeFileSync(ledgerPath(named), before);
  writeFileSync(
    join(named, "harness.config.mjs"),
    config({ ledger: { pullRequestRepositories: ["acme/c", "acme/b"] } }),
  );
  const { line, day } = appended(named, ...siblingArgs);
  assert.equal(line, `- ${day}: done ${DONE.issue} ${DONE.issueUrl} ${SIBLING_PR} — delivered`);
  assert.equal(readFileSync(ledgerPath(named), "utf8"), `${before}${line}\n`);
  // The repository of the issue is still accepted beside it.
  assert.equal(append(named, ...doneArgs("same repository")).status, 0);

  // A config that cannot be read stops a `done` line and names the file; the
  // kinds that read no config are still written.
  const broken = makeDir();
  writeFileSync(ledgerPath(broken), before);
  writeFileSync(join(broken, "harness.config.mjs"), config({ ledger: { repositories: [] } }));
  assert.match(refused(broken, before), /^harness\.config\.mjs: unknown key ledger\.repositories /);
  assert.equal(append(broken, ...doneArgs("same repository")).status, 2);
  assert.equal(readFileSync(ledgerPath(broken), "utf8"), before);
  assert.equal(append(broken, "loop-end", "maintainer stop").status, 0);
});

test("append, tail and compact keep every row and close only the whole issue key", () => {
  const dir = makeDir();
  const keys = [DONE.issue, "github:20:200:7", "github:10:101:7"];
  for (const dep of keys) assert.equal(append(dir, "pending", dep, "waiting").status, 0);
  assert.equal(append(dir, "pending", keys[0], "resolved", "recovered").status, 0);
  for (let n = 0; n < 8; n++) assert.equal(append(dir, ...doneArgs("x".repeat(80))).status, 0);
  assert.equal(append(dir, ...doneArgs(DONE.summary)).status, 0);
  const before = readFileSync(ledgerPath(dir), "utf8");
  assert.equal(run(TAIL_SCRIPT, dir, []).stdout, before);
  const compact = spawnSync(
    process.execPath,
    [new URL("./compact-progress.mjs", import.meta.url).pathname],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        MW_PROGRESS_LEDGER_DIR: dir,
        MW_PROGRESS_COMPACT_MAX_BYTES: "400",
        MW_PROGRESS_COMPACT_KEEP_BYTES: "200",
        MW_PROGRESS_COMPACT_MIN_KEEP_LINES: "1",
      },
    },
  );
  assert.equal(compact.status, 0, compact.stderr);
  const after = run(TAIL_SCRIPT, dir, []).stdout;
  assert.ok(after.includes(DONE.issueUrl) && after.includes(DONE.pr));
  const pending = after
    .split("\n")
    .map(parseEntry)
    .filter((row) => row.kind === "pending");
  assert.deepEqual(pending.map((row) => row.dep).sort(), keys.slice(1).sort());
  assert.ok(pending.every((row) => !row.closed));
  assert.ok(
    readFileSync(join(dir, "PROGRESS-archive.md"), "utf8").includes(`pending ${keys[0]} resolved`),
  );
});
