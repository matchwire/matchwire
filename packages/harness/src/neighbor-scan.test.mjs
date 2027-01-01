// Synthetic titles preserve the token overlaps and timing of the collisions
// in ADR-0180. The ranking and the guard must agree on the rendered scan.
//
// GUARD. Every spec directly under specs/ carries a
//     `## Neighbour-unit scan` section whose every record has its evidence
//     lines and exactly one known verdict (ADR-0180). What a scan enumerated,
//     when it ran and what it printed are for the judge and review to read.
//
// The walk is a readdirSync sweep, never a grep: completeness has to belong to
// something that cannot miss a file. Its failure mode is the opposite one —
// specs/ root is usually EMPTY, because step 9 archives the spec in the same
// commit that ships it, so at PR head the sweep normally has nothing to read
// and `[]` proves nothing. The gate therefore binds while the spec is still in
// root, before the draft's first commit and during the build's own
// `pnpm check` — it is not a CI backstop.
// Exercise the walk on a populated fixture even when this checkout has no specs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXCLUDED_FILES,
  FILED_WINDOW_HOURS,
  POOL_LIMIT,
  REACH_LINE,
  RECENT_DAYS,
  SCAN_HEADING,
  SEATS,
  checkScanSection,
  checkSpecsScan,
  filedLines,
  narrowPool,
  probeLines,
  rank,
  render,
  scanRecords,
  tokenize,
} from "./neighbor-scan.mjs";
import { repoRoot } from "./repo-root.mjs";

// The public side's specs/, justfile and template, under repoRoot().
const REPO_ROOT = repoRoot();
// A child handed stdin and awaited synchronously ends on its own timeout: no
// test time limit reaches a body blocked in a sync child (docs/decisions/0178).
const CHILD_TIMEOUT_MS = 150_000;

const REPOSITORY = "acme/core";
/** The canonical key of issue `n` in the fixtures' one repository. */
const key = (n) => `github:10:${n}:${n}`;
const issueUrl = (n) => `https://github.com/${REPOSITORY}/issues/${n}`;
/** An issue row: its key, its URL, and the fields a test gives it. */
const issue = (n, title, rest = {}) => ({ id: key(n), issueUrl: issueUrl(n), title, ...rest });
/** An open-PR row, in the shape `gh pr list --json` prints. */
const openPr = (number, headRefName, files) => ({
  number,
  url: `https://github.com/${REPOSITORY}/pull/${number}`,
  headRefName,
  files,
});

const TARGET = issue(1197, "unitレーン vitest worker-pool ユニット");

// Titles only. The description test adds one more token to the runner-up.
const POOL = [
  issue(1204, "vitest.base.ts unitレーン プール", { startedAt: "2026-08-16T01:07:40.118Z" }),
  issue(1198, "Edit unit.md", { startedAt: "2026-08-16T01:09:23.576Z" }),
  issue(1183, "Preview charts", { startedAt: "2026-08-16T00:53:13.138Z" }),
  issue(92, "Legal review", { startedAt: "2026-07-04T14:27:24.286Z" }),
  issue(819, "Configure authentication", { startedAt: "2026-07-25T16:50:37.672Z" }),
  issue(886, "Archive invoices", { startedAt: "2026-07-28T07:47:23.734Z" }),
  issue(824, "Enable notifications", { startedAt: "2026-08-10T10:50:14.661Z" }),
  issue(1081, "Export receipts", { startedAt: "2026-08-11T02:46:55.281Z" }),
];

const RESIDENTS = [92, 819, 886, 824, 1081].map(key);
const SCANNED_AT = "2026-08-16T01:09:34.247Z";

// --- (1) replay ---------------------------------------------------------------

test("the candidate sharing exactly three title tokens ranks first on titles alone", () => {
  const ranked = rank(TARGET, POOL);
  assert.equal(ranked[0].id, key(1204));
  assert.equal(ranked[0].score, 3);
  assert.deepEqual(ranked[0].shared, ["unit", "vitest", "レーン"]);
});

test("the runner-up is far behind and the resident issues score nothing", () => {
  // Rank 1 means little without separation: if everything scored 3 the ordering
  // would be an accident. `プール` and `pool` staying unshared is the honest
  // half of that — the tokenizer does not translate.
  const ranked = rank(TARGET, POOL);
  const byId = Object.fromEntries(ranked.map((entry) => [entry.id, entry]));
  assert.equal(ranked[1].id, key(1198));
  assert.ok(byId[key(1198)].score <= 1, `saw ${byId[key(1198)].score}`);
  for (const id of RESIDENTS) assert.equal(byId[id].score, 0, `${id} should share nothing`);
  assert.equal(ranked.length, POOL.length);
});

test("a description on the runner-up does not dislodge the three-token title match", () => {
  const withDescription = POOL.map((candidate) =>
    candidate.id === key(1198)
      ? {
          ...candidate,
          description: "Include ユニット",
        }
      : candidate,
  );
  const ranked = rank(TARGET, withDescription);
  assert.equal(ranked[0].id, key(1204));
  assert.equal(ranked[0].score, 3);
  const runnerUp = ranked.find((entry) => entry.id === key(1198));
  assert.ok(runnerUp.score < ranked[0].score, `saw ${runnerUp.score}`);
  assert.ok(runnerUp.shared.includes("ユニット"), "the description's tokens must be read");
});

test("tokenize drops bare numbers and keeps the short real words", () => {
  const tokens = tokenize("#1204 db/ts/ui の fix — レーンとプールを絞る 2394");
  assert.equal(tokens.has("1204"), false, "a bare issue number is not a subject");
  assert.equal(tokens.has("2394"), false, "nor is a PR number");
  for (const kept of ["db", "ts", "ui", "fix"]) assert.ok(tokens.has(kept), `lost ${kept}`);
  assert.ok(tokens.has("レーン"), "a katakana run is one token");
  assert.ok(tokens.has("プール"), "a katakana run is one token");
});

test("tokenize splits katakana on the katakana middle dot instead of gluing words", () => {
  const tokens = tokenize("ビジネス・アプリレビュー");
  assert.ok(tokens.has("ビジネス"));
  assert.ok(tokens.has("アプリレビュー"));
  assert.equal(tokens.has("ビジネス・アプリレビュー"), false);
});

test("tokenize reads half-width katakana and drops a run of bare prolonged marks", () => {
  const halfWidth = tokenize("ﾚｰﾝの床");
  assert.ok(halfWidth.has("ﾚｰﾝ"), "a half-width katakana run is still one token");
  assert.equal(tokenize("ーー").size, 0, "a run with no katakana letter carries no meaning");
});

test("an oversized population is narrowed by recency, and the narrowing is reported", () => {
  const crowd = Array.from({ length: 40 }, (_, index) => ({
    ...issue(2000 + index, `noise ${index}`),
    startedAt: index < 12 ? "2026-08-15T00:00:00.000Z" : "2026-05-01T00:00:00.000Z",
  }));
  assert.equal(narrowPool(POOL, SCANNED_AT).dropped, 0, "a normal population is untouched");
  const narrowed = narrowPool(crowd, SCANNED_AT);
  assert.equal(narrowed.pool.length, 12);
  assert.equal(narrowed.dropped, 28);
  assert.match(render(TARGET, crowd, SCANNED_AT, OPTIONS), /^narrowed: /m);
  // An unreadable timestamp must not empty the population: too many candidates
  // is a nuisance, none at all is a false CLEAR.
  assert.equal(narrowPool(crowd, "not-a-date").pool.length, crowd.length);
});

// --- what widening the population by CREATION TIME would actually do ---------
//
// A proposal added recently-FILED issues to the population, on the reading
// that an issue born mid-flight is invisible because the population holds only
// the issues in progress. ADR-0180 rejects it, first because the seat and
// the filing do not overlap in TIME at all, so the widening cannot reach the
// case it was proposed for. This test measures the SECOND reason, which is a
// property of the shipped `narrowPool` and is the one a reader would otherwise
// have to re-derive.
//
// `narrowPool` keeps a candidate whose `startedAt` is absent or unreadable
// (`Number.isNaN(started) ? true`), deliberately: an unstarted row carries no
// evidence that it is stale, and dropping it would be a false CLEAR. Every
// newly-filed row is exactly that shape. So once the widened population crosses
// `POOL_LIMIT`, the narrowing evicts ONLY real, long-lived
// candidates — the units actually in flight — and keeps every row the widening
// was bought for. Nothing here changes `narrowPool`; the point is that it
// already answers, and the answer runs the wrong way.
//
// The population is a recorded set of issues in progress at the replay's
// instant, MINUS the proposing unit itself, because `rank()` drops
// `candidate.id === target.id`. That leaves twelve, the base ADR-0180's widened
// cases are built on (12 + 23 = 35, + 63 = 75, + the 35-issue burst = 47).
// `scannedAt` below is the instant this replay is evaluated at, not a seat.
// The one row left out cannot change the finding: that unit started that
// morning, so it survives every narrowing below.
const POPULATION_2026_08_23 = [
  [886, "2026-07-28T07:47:23.734Z"],
  [819, "2026-07-25T16:50:37.672Z"],
  [824, "2026-08-10T10:50:14.661Z"],
  [1081, "2026-08-11T02:46:55.281Z"],
  [792, "2026-08-21T19:28:31.184Z"],
  [1351, "2026-08-22T19:57:17.940Z"],
  [1426, "2026-08-22T23:40:49.572Z"],
  [1352, "2026-08-22T23:44:58.577Z"],
  [1325, "2026-08-22T23:59:45.839Z"],
  [1323, "2026-08-22T23:59:57.156Z"],
  [1324, "2026-08-23T00:00:55.779Z"],
  [1261, "2026-08-23T00:01:07.089Z"],
].map(([n, startedAt]) => issue(n, `in flight ${n}`, { startedAt }));

/** Rows the widening would ADD: filed, never started, so they carry no `startedAt`. */
const filedNotStarted = (count, prefix) =>
  Array.from({ length: count }, (_, index) => ({
    id: `${prefix}-${index}`,
    title: `filed ${prefix} ${index}`,
  }));

test("widening the population by creation time evicts the in-flight units and keeps the new rows", () => {
  const scannedAt = "2026-08-23T00:15:00.000Z";
  // The four candidates whose `startedAt` predates the recency floor. Derived
  // from the population and the shipped constant rather than typed, so a change
  // to `RECENT_DAYS` moves this expectation instead of silently disagreeing.
  const recencyMs = RECENT_DAYS * 24 * 60 * 60 * 1000;
  const floor = Date.parse(scannedAt) - recencyMs;
  const stale = POPULATION_2026_08_23.filter(
    (candidate) => Date.parse(candidate.startedAt) < floor,
  ).map((candidate) => candidate.id);
  assert.deepEqual(stale, [886, 819, 824, 1081].map(key));

  // A: today. Below the limit, so the narrowing is the identity and no unit in
  // flight is hidden from anybody.
  // B: plus the issues ready to start. C: plus the whole queue. D: plus one MEASURED
  // filing burst — 35 issues filed in 7 minutes 6 seconds, which is the shape
  // the proposal is meant to catch.
  const cases = [
    ["A current population", [], 12, 0],
    ["B plus the ready issues", filedNotStarted(23, "ready"), 31, 4],
    ["C plus the whole queue", filedNotStarted(63, "queued"), 71, 4],
    ["D plus the measured filing burst", filedNotStarted(35, "burst"), 43, 4],
  ];
  for (const [label, added, kept, dropped] of cases) {
    const widened = [...POPULATION_2026_08_23, ...added];
    const result = narrowPool(widened, scannedAt);
    assert.equal(result.pool.length, kept, `${label}: survivors`);
    assert.equal(result.dropped, dropped, `${label}: evictions`);
    // IDENTITY, not just the count: which rows left is the whole finding, and a
    // count alone would read the same if the narrowing dropped four new rows.
    const survived = new Set(result.pool.map((candidate) => candidate.id));
    assert.deepEqual(
      widened.filter((candidate) => !survived.has(candidate.id)).map((candidate) => candidate.id),
      widened.length > POOL_LIMIT ? stale : [],
      `${label}: the wrong candidates were evicted`,
    );
    // And not one of the rows the widening was bought for is ever dropped.
    for (const candidate of added) {
      assert.ok(survived.has(candidate.id), `${label}: ${candidate.id} was evicted after all`);
    }
  }

  // The direction stated as the property rather than as three coincidences: a
  // row with no `startedAt` survives a narrowing that a row started before the
  // floor does not, whatever else is in the population.
  const pair = narrowPool(
    [
      issue(886, "in flight 886", { startedAt: "2026-07-28T07:47:23.734Z" }),
      { id: "filed-now", title: "filed a moment ago" },
      ...filedNotStarted(30, "filler"),
    ],
    scannedAt,
  );
  assert.deepEqual(
    pair.pool.map((candidate) => candidate.id).filter((id) => !id.startsWith("filler")),
    ["filed-now"],
  );
});

// --- (2) the rendered section is exactly what the guard reads -----------------

/**
 * The seat every fixture below is written from unless it says otherwise, and
 * the declaration render() emits there. A LITERAL rather than a call into the
 * instrument: a fixture assembled by the code under test cannot disagree with
 * it. The one place the two are tied together is the round-trip test, which
 * asserts this exact string comes back out of render().
 */
const SEAT = "draft";
const TARGET_OK =
  'target: draft seat / github:10:1197:1197 https://github.com/acme/core/issues/1197 "vitest baseline" — this seat targeted only this unit\'s own issue, and says nothing about the issues this unit is about to file';

/**
 * One open-PR population and one set of paths, shared by the round-trip tests.
 * `files` carries `gh --json files`'s own shape (`{ path, … }`), so the fixture
 * is the command's output rather than a convenient reduction of it.
 */
const PROBE = {
  touching: ["packages/harness/src/neighbor-scan.mjs", "agents/commands/unit.md"],
  openPrs: [
    openPr(2640, "feature/gh-10-1301-l2", [
      { path: "agents/commands/unit.md" },
      { path: "justfile" },
    ]),
    openPr(2649, "claude/quirky-napier-e92528", [{ path: "apps/web/app/routes/x.tsx" }]),
  ],
};

/**
 * The filed sweep's input for the base fixture. THREE issues, one of them
 * outside the window, so the header's count is a measurement rather than the
 * array's length read back — the shape a fixture with everything in range
 * cannot tell apart.
 */
const FILED = {
  issues: [
    issue(1206, "vitest workers", { createdAt: "2026-08-16T00:52:10.000Z" }),
    issue(1207, "Empty report", { createdAt: "2026-08-16T01:05:02.000Z" }),
    issue(1100, "vitest metrics", { createdAt: "2026-08-15T12:00:00.000Z" }),
  ],
  excluding: [],
};

/** What a render needs besides the target and the pool. */
const OPTIONS = { repositories: [REPOSITORY], seat: SEAT, probe: PROBE, filed: FILED };

test("render's own output passes the guard, so an unacceptable output cannot exist", () => {
  const section = render(TARGET, POOL, SCANNED_AT, OPTIONS);
  assert.deepEqual(checkScanSection(section), []);
  assert.match(
    section,
    /^scanned: 2026-08-16T01:09:34Z \/ pool: GitHub acme\/core \/ 8 candidates$/m,
  );
  assert.ok(
    section
      .split("\n")
      .includes(
        `- ${key(1204)} (3: unit, vitest, レーン) started 2026-08-16T01:07:40Z ${issueUrl(1204)}`,
      ),
    section,
  );
});

test("render puts a blank line before the verdict, which is what survives prettier", () => {
  // Not cosmetic. `specs/**.md` is prettier-formatted (ADR-0061); with no blank
  // line the verdict is absorbed into the last list item as a lazy
  // continuation and comes back indented — a different section, silently.
  const section = render(TARGET, POOL, SCANNED_AT, {
    ...OPTIONS,
    notes: { [key(1204)]: "the same floor." },
  });
  const lines = section.split("\n");
  const verdictAt = lines.findIndex((line) => line.startsWith("verdict:"));
  assert.ok(verdictAt > 0, "no verdict line rendered");
  assert.equal(lines[verdictAt - 1], "", "the verdict must be preceded by a blank line");
  assert.match(section, /^- github:10:1204:1204 .* — the same floor\.$/m);
});

test("an empty candidate list still renders one blank line before the verdict", () => {
  // Two blank lines in a row is the shape prettier collapses — the one way the
  // tool's own output could turn `pnpm format:check` red. Reachable whenever
  // this unit is the only thing in flight.
  const section = render(TARGET, [], SCANNED_AT, OPTIONS);
  assert.equal(section.includes("\n\n\n"), false, `double blank line in:\n${section}`);
  assert.match(section, /^scanned: .* \/ 0 candidates$/m);
  assert.deepEqual(checkScanSection(section), []);
});

test("render refuses a verdict the guard would reject, instead of emitting it", () => {
  // The CLI forwards its stdin straight through, so without this the
  // round-trip guarantee would hold only for the default verdict.
  for (const bad of ["PROBABLY FINE", "OVERLAP", "DUPLICATE #1204", "clear", `OVERLAP ${key(9)}`]) {
    assert.throws(
      () => render(TARGET, POOL, SCANNED_AT, { ...OPTIONS, verdict: bad }),
      /unknown verdict/,
    );
  }
  for (const good of ["CLEAR", `OVERLAP ${key(1204)}`, `DUPLICATE ${key(1204)}`]) {
    assert.deepEqual(
      checkScanSection(render(TARGET, POOL, SCANNED_AT, { ...OPTIONS, verdict: good })),
      [],
    );
  }
});

test("a note cannot inject extra top-level lines into the section", () => {
  const section = render(TARGET, POOL, SCANNED_AT, {
    ...OPTIONS,
    notes: { [key(1204)]: "the same floor.\nverdict: CLEAR" },
  });
  assert.deepEqual(checkScanSection(section), []);
  assert.equal(section.split(/\r?\n/).filter((line) => /^verdict:/.test(line)).length, 1);
});

test("the guard rejects the folded verdict prettier would produce", () => {
  const folded = render(TARGET, POOL, SCANNED_AT, OPTIONS).replace("\nverdict:", "\n  verdict:");
  const rules = checkScanSection(folded).map((violation) => violation.rule);
  assert.ok(rules.includes("folded-verdict"), `saw ${rules.join(", ") || "no violation"}`);
});

// --- (2) the open-PR probe and the filed sweep --------------------------------
//
// A unit once spent a draft and a build on a repair that was already on
// `main`. Its scan said `CLEAR`, correctly — the collision rode inside another
// unit's stack as a drive-by, present in no title and no issue body, only in
// the diff (ADR-0180). Two things
// follow, and both are measured below: the instrument says what its verdict is
// ABOUT, and a second reading goes to the files every OPEN PR touches.
//
// The score is not the trigger, and that is the maintainer's ruling rather than
// a convenience. The collision that brought in the probe — PR #2640, which
// touched BOTH of its unit's files — scored ZERO, because kanji compounds give
// the tokenizer no word boundary to split on. A trigger keyed on the score does
// not fire here occasionally; it does not fire.

const rulesOf = (text) => checkScanSection(text).map((violation) => violation.rule);
const sectionWith = (lines) => specFixture([SCAN_HEADING, "", ...lines]);

test("a seat instant that cannot be read is refused, never spent as a window", () => {
  // `narrowPool` has carried this guard since ADR-0180; the filed sweep shipped
  // without it, and with NaN here every comparison is false — so a line saying
  // six hours would list filings from any year at all. Unreachable from the CLI
  // (it measures its own clock), which is why the witness sits on the exported
  // API instead of in the refusals table below.
  const filed = {
    issues: [
      issue(1, "t", { createdAt: "2020-01-01T00:00:00Z" }),
      issue(2, "t", { createdAt: "2027-01-01T00:00:00Z" }),
    ],
    excluding: [],
  };
  assert.throws(() => filedLines(TARGET, filed, "not an instant"), /the seat time/);
  assert.throws(() => render(TARGET, [], "not an instant", { ...OPTIONS, filed }), {
    neighborScanInput: true,
  });
  // Non-vacuity: the same input with a readable instant renders, and renders
  // only what the window holds.
  const lines = filedLines(TARGET, filed, "2027-01-01T00:00:00Z");
  assert.match(lines[0], /swept 1 filed/);
});

test("the folded probe and filed lines prettier would produce are red", () => {
  const section = render(TARGET, POOL, SCANNED_AT, OPTIONS);
  for (const [key, folded] of [
    ["probed", section.replace("\nprobed:", "\n  probed:")],
    ["filed", section.replace("\nfiled:", "\n  filed:")],
  ]) {
    assert.ok(rulesOf(folded).includes(`folded-${key}`), `${key}: ${rulesOf(folded).join(", ")}`);
  }
});

// A duplicate can share a title with the proposed filing even when the parent issue has no
// words in common.

/** An existing issue when the second filing starts. */
const EXISTING_ISSUE = issue(1250, "discovery connectedClient realm fixture", {
  startedAt: "2026-08-16T13:56:23Z",
});

/** The unit that was running — the target the draft seat points at. */
const RUNNING_UNIT = issue(1124, "MCP サマリ");

/** What that unit was about to FILE — the target the filing seat points at. */
const TO_FILE = {
  title: "Check discovery-language connectedClient realm",
};

test("the duplicate filing that ADR-0180 records: the unit's own target scores zero on the very issue it duplicated", () => {
  // Including the existing issue in the pool cannot help when the titles share no words.
  const missed = rank(RUNNING_UNIT, [EXISTING_ISSUE]);
  assert.equal(
    missed.length,
    1,
    "The ranking must include the existing issue even when its score is zero",
  );
  assert.equal(missed[0].score, 0);
  assert.deepEqual(missed[0].shared, []);
  assert.deepEqual([...tokenize(RUNNING_UNIT.title)], ["mcp", "サマリ"]);
});

test("the duplicate filing that ADR-0180 records: the issue about to be FILED as the target ranks it first, on titles alone", () => {
  const caught = rank(TO_FILE, [EXISTING_ISSUE, issue(886, "Archive invoices")]);
  assert.equal(caught[0].id, EXISTING_ISSUE.id, "the duplicate's own issue must sort first");
  assert.equal(caught[0].score, 3);
  assert.deepEqual(caught[0].shared, ["connectedclient", "discovery", "realm"]);
  assert.equal(caught[1].score, 0);
});

function assertFilingSeatReversal(rendered) {
  assert.match(rendered.filing, /^target: filing seat \/ to be filed "/m);
  assert.ok(rendered.filing.includes("says nothing about this unit's own issue"));
  assert.ok(rendered.draft.includes("says nothing about the issues this unit is about to file"));
}

test("every seat renders a declaration the guard accepts, and says which seat it is", () => {
  const rendered = {
    draft: render(TARGET, POOL, SCANNED_AT, OPTIONS),
    filing: render(TO_FILE, POOL, SCANNED_AT, { ...OPTIONS, seat: "filing" }),
  };
  assert.deepEqual(Object.keys(rendered), Object.keys(SEATS));
  for (const [seat, section] of Object.entries(rendered)) {
    assert.deepEqual(checkScanSection(section), [], seat);
    const line = section.split(/\r?\n/).find((row) => row.startsWith("target:"));
    assert.ok(line, `${seat}: no target line`);
    assert.ok(line.includes(SEATS[seat].label), `${seat}: the record does not name its seat`);
    assert.equal(section.split(/\r?\n/)[section.split(/\r?\n/).indexOf(line) - 1], "");
  }
  // The filing seat names the target it has no number for, and says the OTHER
  // object — this unit's own issue — is what it is silent about. That reversal
  // is the whole difference between the filing seat and the draft seat.
  assertFilingSeatReversal(rendered);
  // TARGET_OK is the literal every fixture in this file is built from; this is
  // where it is tied to what the instrument actually emits.
  assert.equal(
    render(issue(1197, "vitest baseline"), [], SCANNED_AT, OPTIONS)
      .split(/\r?\n/)
      .find((row) => row.startsWith("target:")),
    TARGET_OK,
  );
});

test("a seat that was never declared, or an unnameable target, throws instead of rendering", () => {
  // The same refusal `probe` and `scannedAt` already make, for the same reason:
  // a default would let the run that never happened be spelled exactly like the
  // one that did.
  for (const seat of [undefined, null, "", "filing seat", "FILING", "file"]) {
    assert.throws(
      () => render(TARGET, POOL, SCANNED_AT, { ...OPTIONS, seat }),
      /unknown seat/,
      `seat ${JSON.stringify(seat)} rendered`,
    );
  }
  // An empty title is the ONE new way to buy a false CLEAR, and it arrives with
  // the filing seat: the draft seat takes its title from the issue, this one off
  // the caller's hand, and `rank()` over an empty token set scores every
  // candidate zero. Measured rather than asserted — the section it would render
  // is indistinguishable from an honest clean one.
  assert.equal(rank({ title: "" }, [EXISTING_ISSUE])[0].score, 0);
  for (const title of [undefined, "", "   ", "\n"]) {
    assert.throws(
      () => render({ title }, POOL, SCANNED_AT, { ...OPTIONS, seat: "filing" }),
      /target\.title is empty/,
      `title ${JSON.stringify(title)} rendered`,
    );
  }
  // And a unit seat with no number is refused, because `to be filed` is the filing
  // seat's stand-in and nothing else's.
  assert.throws(() => render({ title: "t" }, POOL, SCANNED_AT, OPTIONS), /target\.id is empty/);
  assert.doesNotThrow(() =>
    render({ title: "t" }, POOL, SCANNED_AT, { ...OPTIONS, seat: "filing" }),
  );
});

function assertCatchStaysNarrow() {
  const defect = runCli({ pool: 5 });
  assert.equal(defect.status, 1, `a defect must not be dressed as a refusal: ${defect.stderr}`);
  assert.match(defect.stderr, /\n\s+at /, "a defect keeps its stack trace");
  assert.doesNotMatch(defect.stderr, /^neighbor-scan: /);
}

test("a prototype key is not a seat, and every refusal leaves the CLI at exit 2", () => {
  // `SEATS["toString"]` is `Object.prototype.toString` — truthy, so a `!spec`
  // check let it through and rendered `targeted only undefined, …`
  // at exit 0. `__proto__` also switched the id check off, because
  // `spec.unnamed` came back `undefined` rather than `null`.
  for (const seat of ["toString", "__proto__", "hasOwnProperty", "valueOf", "constructor"]) {
    assert.throws(
      () => render(TARGET, POOL, SCANNED_AT, { ...OPTIONS, seat }),
      /unknown seat/,
      `${seat} rendered`,
    );
  }
  // Exit 2 and one line, never exit 1 and a stack trace: `probe` and
  // `scannedAt` already answer that way, and a refusal that looks like a crash
  // reads as an instrument fault rather than as bad input.
  // Each input is otherwise complete, and each refusal is read by its own words,
  // so no row can pass on somebody else's refusal.
  const row = { id: key(2), issueUrl: issueUrl(2), title: "t" };
  const refusals = {
    prototypeSeat: [{ seat: "toString" }, /`seat` is required/],
    unknownSeat: [{ seat: "nope" }, /`seat` is required/],
    nullSeat: [{ seat: null }, /`seat` is required/],
    // The build seat was retired (ADR-0180): it is refused like any unknown seat.
    buildSeat: [{ seat: "build" }, /`seat` is required/],
    emptyTitle: [{ seat: "filing", target: { title: "  " } }, /target\.title is empty/],
    unitSeatNoId: [{ target: { title: "t" } }, /target\.id is empty/],
    unknownVerdict: [{ verdict: "BOGUS" }, /unknown verdict "BOGUS"/],
    noRepositories: [{ repositories: undefined }, /`repositories` is required/],
    targetWithoutUrl: [{ target: { id: key(2), title: "t" } }, /gh api repos\/.* --jq \.id/],
    poolRowWithoutKey: [{ pool: [{ ...row, id: "I_kwDOnode" }] }, /the issue row .*I_kwDOnode/],
    filedRowWithoutUrl: [
      { filed: { issues: [{ ...row, issueUrl: undefined }] } },
      /the issue row .* does not agree/,
    ],
    nullProbe: [{ probe: null }, /`probe` is required/],
    emptyTouching: [{ probe: { touching: [], openPrs: [] } }, /probe\.touching is empty/],
    nonArrayTouching: [{ probe: { touching: "a", openPrs: [] } }, /probe\.touching is empty/],
    nonArrayOpenPrs: [{ probe: { touching: ["a"], openPrs: 5 } }, /probe\.openPrs is not an array/],
    badPrNumber: [
      { probe: { touching: ["a"], openPrs: [{ ...openPr(1, "b", []), number: "#1.5" }] } },
      /the probe\.openPrs row .*#1\.5/,
    ],
    probeRowWithoutUrl: [
      { probe: { touching: ["a"], openPrs: [{ ...openPr(1, "b", []), url: undefined }] } },
      /--json number,url,headRefName,files/,
    ],
    // Reject non-array inputs for both fields with the same CLI error code.
    nonArrayFiledIssues: [{ filed: { issues: "x" } }, /filed\.issues is not an array/],
    nonArrayExcluding: [
      { filed: { issues: [], excluding: 7 } },
      /filed\.excluding is not an array/,
    ],
  };
  const results = Object.entries(refusals).map(([name, [patch, words]]) => [
    name,
    runCli(patch),
    words,
  ]);
  results.push(["badJson", runCliRaw("not json"), /stdin cannot be read as JSON/]);
  for (const [name, result, words] of results) {
    assert.equal(result.status, 2, `${name}: exit ${result.status}\n${result.stderr}`);
    assert.equal(result.stdout, "", `${name}: a refused run must not emit a section`);
    assert.match(result.stderr, /^neighbor-scan: /m, `${name}: ${result.stderr}`);
    assert.match(result.stderr, words, name);
    assert.doesNotMatch(result.stderr, /\n\s+at /, `${name}: a stack trace, not a message`);
  }
  // And the catch stays NARROW, which is the half no assertion covered: with
  // the re-throw deleted — a blanket catch — every test once stayed green.
  // A shape this file does not deliberately refuse keeps its stack trace and
  // exit 1.
  assertCatchStaysNarrow();
});

test("the CLI refuses to run without a seat rather than defaulting one", () => {
  const refused = runCli({ seat: undefined });
  assert.equal(refused.status, 2, refused.stdout);
  assert.equal(refused.stdout, "", "a refused run must not emit a section");
  assert.match(refused.stderr, /seat/, "the message must name the field it refused");
  assert.match(refused.stderr, /filing/, "and the seat that is easiest to skip");
  const filed = runCli({
    seat: "filing",
    target: { title: "the content about to be filed" },
  });
  assert.equal(filed.status, 0, filed.stderr);
  assert.match(
    filed.stdout,
    /^target: filing seat \/ to be filed "the content about to be filed" — /m,
  );
});

test("a record with neither a probe nor its fail-open marker is red", () => {
  const noProbe = sectionWith([...SECTION_OK.filter((l) => l !== PROBED_OK), "verdict: CLEAR"]);
  assert.deepEqual(rulesOf(noProbe), ["missing-probe"]);
  // A record written before the count line existed carries one line per open
  // PR and stays green: the guard asks for a `probed:` line, not its shape.
  const oldShape = sectionWith([
    ...SECTION_OK.map((line) =>
      line === PROBED_OK ? "probed: #2394 (feature/x) — no shared paths" : line,
    ),
    "verdict: CLEAR",
  ]);
  assert.deepEqual(rulesOf(oldShape), []);
  // Fail open, the way SCAN-UNAVAILABLE does: `gh` down is not a reason to stop.
  const failOpen = sectionWith([
    ...SECTION_OK.map((line) =>
      line === PROBED_OK ? "PROBE-UNAVAILABLE: gh not authenticated" : line,
    ),
    "verdict: CLEAR",
  ]);
  assert.deepEqual(rulesOf(failOpen), []);
});

test("the verdict is owed per record, exactly once", () => {
  // Seated on the flattened section, "at least one `verdict:`" let a two-seat
  // section drop one ruling and stay green, and let one record carry `CLEAR`
  // and `DUPLICATE` side by side. Same per-record loop as the probe.
  const second = "scanned: 2026-08-16T03:05:24Z / pool: GitHub acme/core / 8 candidates";
  const seat = (lines) => [
    second,
    "",
    TARGET_OK,
    "",
    FILED_OK,
    "",
    PROBED_OK,
    "",
    REACH_LINE,
    "",
    ...lines,
  ];
  const bothRuled = sectionWith([...SECTION_OK, "verdict: CLEAR", "", ...seat(["verdict: CLEAR"])]);
  assert.deepEqual(rulesOf(bothRuled), []);
  const secondUnruled = sectionWith([...SECTION_OK, "verdict: CLEAR", "", ...seat([])]);
  const [only] = checkScanSection(secondUnruled);
  assert.deepEqual(rulesOf(secondUnruled), ["missing-verdict"]);
  assert.ok(only.message.includes(second), only.message);
  assert.match(only.message, /One verdict per seat/);
  const firstUnruled = sectionWith([...SECTION_OK, "", ...seat(["verdict: CLEAR"])]);
  assert.deepEqual(rulesOf(firstUnruled), ["missing-verdict"]);
  assert.ok(checkScanSection(firstUnruled)[0].message.includes(SECTION_OK[0]));
  const neither = sectionWith([...SECTION_OK, "", ...seat([])]);
  assert.deepEqual(rulesOf(neither), ["missing-verdict", "missing-verdict"]);
  const duplicate = `verdict: DUPLICATE ${key(1204)} ${issueUrl(1204)}`;
  const twice = sectionWith([...SECTION_OK, "verdict: CLEAR", "", duplicate]);
  assert.deepEqual(rulesOf(twice), ["extra-verdict"]);
  assert.match(checkScanSection(twice)[0].message, /has 2 `verdict:` lines/);
  assert.deepEqual(scanRecords(twice)[0].verdict, ["verdict: CLEAR", duplicate]);
  // The spelling check still reads the whole section: a second verdict that
  // is ALSO misspelled is both counted and refused.
  assert.deepEqual(rulesOf(sectionWith([...SECTION_OK, "verdict: CLEAR", "", "verdict: MAYBE"])), [
    "unknown-verdict",
    "extra-verdict",
  ]);
});

function assertScoreIndependence(allZero) {
  const scored = sectionWith(allZero).replaceAll(" (0) started", " (3: unit) started");
  assert.notEqual(scored, sectionWith(allZero));
  assert.deepEqual(rulesOf(scored), ["missing-probe"]);
}

test("a record whose candidates ALL score zero still owes a probe", () => {
  // The named measurement of this check's reach, and the whole reason the
  // trigger is not the score: under the design the issue originally asked for —
  // descend only on a candidate scoring one or more — this exact section was
  // GREEN, and it is the section the probe's founding collision lives in.
  const allZero = [
    "scanned: 2026-08-16T01:09:34Z / pool: GitHub acme/core / 2 candidates",
    "",
    TARGET_OK,
    "",
    `- ${key(886)} (0) started 2026-07-28T07:47:23Z ${issueUrl(886)} — a company filing procedure`,
    `- ${key(1301)} (0) started 2026-08-20T13:48:38Z ${issueUrl(1301)} — a collision check between parallel units`,
    "",
    FILED_OK,
    "",
    REACH_LINE,
    "",
    "verdict: CLEAR",
  ];
  assert.deepEqual(rulesOf(sectionWith(allZero)), ["missing-probe"]);
  // Score-independence, mutated rather than claimed: raising every score to
  // three changes nothing the guard says.
  assertScoreIndependence(allZero);
  // And the counterfactual run rather than described: one probe line clears it.
  const probed = sectionWith([...allZero.slice(0, 4), PROBED_OK, ...allZero.slice(4)]);
  assert.deepEqual(rulesOf(probed), []);
});

test("the probe is judged per record, so the draft's cannot answer for the filing's", () => {
  // Two seats write under one heading, and pooling would let one seat's
  // evidence cover the other's silence.
  const twoSeats = sectionWith([
    ...SECTION_OK,
    "verdict: CLEAR",
    "",
    "scanned: 2026-08-16T03:05:24Z / pool: GitHub acme/core / 8 candidates",
    "",
    FILING_TARGET_OK,
    "",
    FILED_OK,
    "",
    REACH_LINE,
    "",
    "verdict: CLEAR",
  ]);
  assert.deepEqual(rulesOf(twoSeats), ["missing-probe"]);
  // A second section carrying NO record at all: `missing-scanned` used to read
  // the flattened section, so the draft seat's `scanned:` answered for it and
  // every per-record check simply had nothing to run over.
  const secondSectionRecordless = specFixture([
    SCAN_HEADING,
    "",
    ...SECTION_OK,
    "verdict: CLEAR",
    "",
    SCAN_HEADING,
    "",
    "verdict: CLEAR",
  ]);
  assert.deepEqual(rulesOf(secondSectionRecordless), ["missing-scanned"]);
  const records = scanRecords(twoSeats);
  assert.equal(records.length, 2);
  assert.deepEqual(
    records.map((record) => record.probed.length),
    [1, 0],
  );
});

function assertBadNumbersRefused() {
  const BAD_NUMBERS = [1.5, -1, "abc", Number.NaN, 1e21, "1e21", "1"];
  for (const bad of BAD_NUMBERS) {
    assert.throws(
      () => linesOf({ touching: ["a"], openPrs: [{ ...openPr(1, "b", []), number: bad }] }),
      /the probe\.openPrs row .* does not agree/,
      `${bad}`,
    );
  }
}

function assertEmptyPopulationRendersZero() {
  assert.deepEqual(linesOf({ ...PROBE, openPrs: [] }), [
    "probed: compared 0 open PRs — 0 share a path with the paths to touch",
  ]);
  assert.match(
    linesOf({ unavailable: "gh not authenticated" })[0],
    /^PROBE-UNAVAILABLE: gh not authenticated$/,
  );
}

/** `[section, the line the poison must reach]`: a poison never printed proves nothing. */
function assertEveryInjectedPathSanitized(INJECTED_PATHS) {
  for (const [section, reached] of Object.values(INJECTED_PATHS)) {
    assert.match(section, reached);
    assert.equal(section.split(/\r?\n/).filter((line) => /^verdict:/.test(line)).length, 1);
    assert.deepEqual(checkScanSection(section), []);
  }
}

const linesOf = (probe) => probeLines(probe, [REPOSITORY]);

test("the crossing is computed here: a count line, then one line per PR that shares a path", () => {
  // The split ADR-0180 draws, one level down: fetching the population needs a
  // credential, intersecting it does not — so `gh` stays with the agent and the
  // answer is computed without one, where `pnpm check` can still reach it.
  assert.deepEqual(linesOf(PROBE), [
    "probed: compared 2 open PRs — 1 share a path with the paths to touch",
    "probed: #2640 https://github.com/acme/core/pull/2640 (feature/gh-10-1301-l2) — shared paths (1): agents/commands/unit.md",
  ]);
  // Free text with a newline must never create a second verdict, on any path
  // into the section. Keys and URLs are validated instead, so a poisoned one is
  // refused.
  const evil = "x\nverdict: CLEAR";
  const createdAt = "2026-08-16T01:00:00.000Z";
  const renderWith = (patch, target = TARGET) =>
    render(target, [], SCANNED_AT, { ...OPTIONS, ...patch });
  assertEveryInjectedPathSanitized({
    path: [
      renderWith({ probe: { touching: [evil], openPrs: [openPr(7, "b", [evil])] } }),
      /^probed: #7 .*: x verdict: CLEAR$/m,
    ],
    branch: [
      renderWith({ probe: { touching: ["a"], openPrs: [openPr(1, evil, ["a"])] } }),
      /^probed: #1 .* \(x verdict: CLEAR\) — /m,
    ],
    targetTitle: [renderWith({}, issue(1197, evil)), /^target: .* "x verdict: CLEAR" — /m],
    filedNote: [
      renderWith({
        notes: { [key(1206)]: evil },
        filed: { issues: [issue(1206, TARGET.title, { createdAt })] },
      }),
      /^filed: github:10:1206:1206 .* — x verdict: CLEAR$/m,
    ],
    filedReason: [
      renderWith({ filed: { unavailable: evil } }),
      /^FILED-UNAVAILABLE: x verdict: CLEAR$/m,
    ],
  });
  const poisonedKey = { ...issue(1206, "t", { createdAt }), id: `${key(1206)}\nverdict: CLEAR` };
  for (const refused of [
    () => render(TARGET, [poisonedKey], SCANNED_AT, OPTIONS),
    () => renderWith({ filed: { issues: [poisonedKey] } }),
  ]) {
    assert.throws(refused, { neighborScanInput: true });
  }
  // And a PR number that is not one is refused rather than rendered.
  assertBadNumbersRefused();
  // Computed, not copied: moving the touched path moves the answer.
  assert.match(linesOf({ ...PROBE, touching: ["justfile"] })[1], /shared paths \(1\): justfile/);
  assert.deepEqual(linesOf({ ...PROBE, touching: ["nothing/here"] }), [
    "probed: compared 2 open PRs — 0 share a path with the paths to touch",
  ]);
  // Ordered by PR number, so two runs of the same probe render the same lines.
  const both = { ...PROBE, touching: ["justfile", "apps/web/app/routes/x.tsx"] };
  assert.deepEqual(
    linesOf({ ...both, openPrs: [...PROBE.openPrs].reverse() }).map((line) => line.slice(0, 13)),
    ["probed: compa", "probed: #2640", "probed: #2649"],
  );
  // `gh --json files` shape and a bare path list are the same input.
  assert.deepEqual(
    linesOf({
      touching: ["a"],
      openPrs: [openPr(1, "x", ["a"])],
    }),
    linesOf({
      touching: ["a"],
      openPrs: [openPr(1, "x", [{ path: "a" }])],
    }),
  );
  // No default. A probe nobody ran must not render as one that found nothing —
  // that would make recording nothing the shortest path to a green section.
  assert.throws(() => linesOf(undefined), /no probe was passed/);
  assert.throws(() => linesOf({ touching: [], openPrs: [] }), /probe\.touching is empty/);
  // An empty population is a MEASURED zero, so it renders as the count line
  // alone rather than as the fail-open marker, which would claim `gh` went down.
  assertEmptyPopulationRendersZero();
  // A reason with a newline in it cannot inject a top-level line.
  assert.deepEqual(linesOf({ unavailable: "gh\nverdict: CLEAR" }), [
    "PROBE-UNAVAILABLE: gh verdict: CLEAR",
  ]);
});

// --- (2) the guard fails on the shapes it exists to catch ---------------------

const PROBED_OK = "probed: compared 1 open PRs — 0 share a path with the paths to touch";
const FILING_TARGET_OK =
  'target: filing seat / to be filed "vitest workers" — this seat targeted only the content about to be filed, and says nothing about this unit\'s own issue';
const FILED_OK = `filed: swept 2 filed in the 6 hours before the seat (excluded 0 of this session's own filings) — score 0 for 2: ${key(1206)} ${issueUrl(1206)}, ${key(1207)} ${issueUrl(1207)}`;

const SECTION_OK = [
  "scanned: 2026-08-16T01:09:34Z / pool: GitHub acme/core / 8 candidates",
  "",
  TARGET_OK,
  "",
  FILED_OK,
  "",
  PROBED_OK,
  "",
  REACH_LINE,
  "",
  "",
];

/** A minimal spec body with the given scan section lines spliced in. */
function specFixture(sectionLines) {
  return ["---", "status: draft", "---", "", "# fixture", "", ...sectionLines, ""].join("\n");
}

test("the guard fails a spec with no section, no verdict, or an unknown verdict", () => {
  const cases = [
    ["missing-section", specFixture(["## Acceptance criteria", "", "- [ ] something"])],
    ["missing-verdict", specFixture([SCAN_HEADING, "", ...SECTION_OK])],
    [
      "missing-scanned",
      specFixture([
        SCAN_HEADING,
        "",
        "pool: GitHub acme/core / 8 candidates",
        "",
        "verdict: CLEAR",
      ]),
    ],
    ["unknown-verdict", specFixture([SCAN_HEADING, "", ...SECTION_OK, "verdict: PROBABLY FINE"])],
  ];
  for (const [rule, text] of cases) {
    const rules = checkScanSection(text).map((violation) => violation.rule);
    assert.ok(rules.includes(rule), `expected ${rule}, saw ${rules.join(", ") || "nothing"}`);
  }
});

test("a fenced illustration of the format is not a record of a scan", () => {
  // Found by running this guard against its own spec, whose R2 quotes the
  // section inside a ```markdown fence. Reading the illustration would accept
  // a spec that documents the scan and never runs it — and, worse, the quoted
  // `verdict: CLEAR | OVERLAP <key> | DUPLICATE <key>` placeholder would then
  // be judged as a real verdict.
  const quoted = specFixture([
    "## Behavior",
    "",
    "```markdown",
    SCAN_HEADING,
    "",
    ...SECTION_OK,
    "verdict: CLEAR | OVERLAP <key> | DUPLICATE <key>",
    "```",
  ]);
  assert.deepEqual(
    checkScanSection(quoted).map((violation) => violation.rule),
    ["missing-section"],
  );
});

test("a longer fence is not closed by a shorter marker inside it", () => {
  // CommonMark requires the closer to be at least as long as the opener. Read
  // naively, an inner ``` line closes a ```` block and everything after it goes
  // unmasked — so a fully quoted illustration would count as a real record.
  const quoted = specFixture([
    "## Behavior",
    "",
    "````markdown",
    "```",
    SCAN_HEADING,
    "",
    ...SECTION_OK,
    "verdict: CLEAR",
    "````",
  ]);
  assert.deepEqual(
    checkScanSection(quoted).map((violation) => violation.rule),
    ["missing-section"],
  );
});

test("a second section of the same name is checked too, not shadowed by the first", () => {
  // Both seats write here, so the guard must read every block — otherwise a
  // good draft record would launder a bad filing one.
  const twoSections = specFixture([
    SCAN_HEADING,
    "",
    ...SECTION_OK,
    "verdict: CLEAR",
    "",
    SCAN_HEADING,
    "",
    ...SECTION_OK,
    "verdict: PROBABLY FINE",
  ]);
  assert.ok(
    checkScanSection(twoSections)
      .map((violation) => violation.rule)
      .includes("unknown-verdict"),
  );
});

test("the guard passes a well-formed section and the fail-open marker alike", () => {
  const accepted = [
    specFixture([SCAN_HEADING, "", ...SECTION_OK, "verdict: CLEAR"]),
    specFixture([
      SCAN_HEADING,
      "",
      ...SECTION_OK,
      `verdict: OVERLAP ${key(1204)} ${issueUrl(1204)}`,
    ]),
    specFixture([
      SCAN_HEADING,
      "",
      ...SECTION_OK,
      `verdict: DUPLICATE ${key(1204)} ${issueUrl(1204)}`,
    ]),
    specFixture([
      SCAN_HEADING,
      "",
      "SCAN-UNAVAILABLE: gh answered 401 2026-08-16T01:09:34Z",
      "",
      TARGET_OK,
      "",
      FILED_OK,
      "",
      PROBED_OK,
      "",
      REACH_LINE,
      "",
      "verdict: CLEAR",
    ]),
  ];
  for (const text of accepted) assert.deepEqual(checkScanSection(text), []);
});

test("the sweep reads specs/ root from disk and reports per-file violations", () => {
  const root = mkdtempSync(join(tmpdir(), "mw-neighbor-scan-"));
  try {
    mkdirSync(join(root, "specs"));
    const write = (name, body) => writeFileSync(join(root, "specs", name), body);
    assert.equal(SCAN_HEADING, "## Neighbour-unit scan");
    const record = [...SECTION_OK, "verdict: CLEAR", ""];
    const good = sectionWith([...record, ...record, ...record]);
    assert.deepEqual(checkScanSection(good), []);
    assert.equal(scanRecords(good).length, 3);
    write("gh-10-1-good.md", good);
    write("gh-10-2-bad.md", specFixture(["## 近傍ユニットスキャン", "", ...record]));
    // Excluded from the walk the same way specs:check excludes them.
    write("README.md", "# specs");
    write("_template.md", SCAN_HEADING);
    const { violations, checked } = checkSpecsScan(root);
    assert.equal(checked, 2, "README.md and _template.md are not specs");
    assert.deepEqual(
      violations.map((violation) => [violation.file, violation.rule]),
      [["gh-10-2-bad.md", "missing-section"]],
    );
    assert.match(violations[0].message, /pnpm exec mw-neighbor-scan < input\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A search restricted to issues in progress would miss both duplicates while they wait.

/** Synthetic titles for the sixth collision. */
const ISSUE_1464 = issue(1464, "match.integration.test.ts sample rows", {
  createdAt: "2026-08-23T14:44:21.909Z",
});
const ISSUE_1465 = issue(1465, "Sort match.integration.ts", {
  createdAt: "2026-08-23T15:54:08.774Z",
});
/** A third filing from the same window — present so the sweep has a zero to fold. */
const ISSUE_1466 = issue(1466, "Translate guide", { createdAt: "2026-08-23T16:04:12.879Z" });
const SIXTH_COLLISION_SEATS = [
  ["filing", { id: "", title: ISSUE_1465.title }, "2026-08-23T15:53:28Z", ISSUE_1464.id],
  ["draft", ISSUE_1464, "2026-08-23T21:44:22Z", ISSUE_1465.id],
];
const SIXTH_COLLISION_FILED = { issues: [ISSUE_1464, ISSUE_1465, ISSUE_1466], excluding: [] };

test("the sixth collision's counterpart is first on the filed line at both seats", () => {
  for (const [seat, target, at, counterpart] of SIXTH_COLLISION_SEATS) {
    const [header, first] = filedLines(target, SIXTH_COLLISION_FILED, at);
    assert.match(header, /swept \d+ filed/, `${seat}: the header must declare what it swept`);
    assert.match(
      first,
      new RegExp(`^filed: ${counterpart} \\(3: integration, match, ts\\) created `),
      `${seat}: ${first}`,
    );
    // And the section it goes into round-trips through the guard, which is what
    // makes the shape above an output the guard cannot reject.
    const section = render(target, [], at, { ...OPTIONS, seat, filed: SIXTH_COLLISION_FILED });
    assert.deepEqual(checkScanSection(section), []);
  }
});

test("the window is the whole of that reach: at five hours the draft seat misses", () => {
  // The boundary MEASURED rather than asserted. The distances are 1h 9m 6.1s
  // from the filing seat and 5h 50m 13.2s from the draft seat, so six hours is
  // the smallest whole window covering both — and the draft seat clears it by
  // 9m 46.8s, which is why the ADR calls the draft seat's reach luck.
  assert.equal(FILED_WINDOW_HOURS, 6);
  const found = (windowHours) =>
    SIXTH_COLLISION_SEATS.map(([seat, target, at, counterpart]) =>
      filedLines(target, SIXTH_COLLISION_FILED, at, { windowHours }).some((line) =>
        line.startsWith(`filed: ${counterpart} (`),
      )
        ? seat
        : null,
    ).filter(Boolean);
  assert.deepEqual(found(6), ["filing", "draft"]);
  assert.deepEqual(found(5), ["filing"]);
});

test("every id goes onto the record and the line count is the scored ones plus one", () => {
  // A 46-candidate seat, which is the worst one in the tree. Half of them share
  // a token with the target and half do not, so the split is exercised in both
  // directions rather than by a fixture that can only produce one of them.
  const at = "2026-08-22T06:43:30Z";
  const issues = Array.from({ length: 46 }, (_, index) => ({
    ...issue(1384 + index, `${index % 2 === 0 ? "webhook" : "calendar"} example ${index}`),
    createdAt: new Date(Date.parse(at) - (index + 1) * 60_000).toISOString(),
  }));
  const target = issue(1237, "Webhook delivery");
  const lines = filedLines(target, { issues, excluding: [] }, at);
  const scored = lines.filter((line) => /^filed: github:\S+ \(\d+: /.test(line));
  assert.equal(scored.length, 23, "half the fixture shares the target's token");
  assert.equal(lines.length, scored.length + 1, "one header, then one line per scored candidate");
  // Every id is on the record — the trade the header's count is there to make
  // countable, and the reason the score is never a filter.
  const printed = new Set(lines.join("\n").match(/github:[\d:]+/g));
  assert.deepEqual([...printed].sort(), issues.map((issue) => issue.id).sort());
  // The zero-scoring half is ONE line, not 23.
  assert.equal(lines.filter((line) => line.includes("score 0 for 23")).length, 1);
  // And with nothing scoring, the whole sweep is a single line — the shape that
  // makes a score-keyed line show nothing at all at a seat like this one.
  const noneScore = filedLines(issue(1237, "Calendarless"), { issues, excluding: [] }, at);
  assert.equal(noneScore.length, 1);
});

test("the filing seat's own burst is excluded on the caller's declaration and counted", () => {
  // The filing seat sits inside its own burst — measured across the seats
  // in `specs/`, its median row count is 10 against draft's 3 — so what this
  // session filed is declared rather than guessed at.
  const at = "2026-08-23T21:51:48Z";
  const declared = filedLines(
    ISSUE_1464,
    { ...SIXTH_COLLISION_FILED, excluding: [ISSUE_1466.id] },
    at,
  );
  assert.match(
    declared[0],
    /swept 1 filed in the 6 hours before the seat \(excluded 1 of this session's own filings\)/,
  );
  assert.ok(!declared.join("\n").includes(ISSUE_1466.id), "a declared filing must not be listed");
  // With nothing declared the line still renders, and says so — an empty
  // exclusion list is a measurement, not a reason to drop the count.
  assert.match(
    filedLines(ISSUE_1464, SIXTH_COLLISION_FILED, at)[0],
    /excluded 0 of this session's own filings/,
  );
  // The target's own issue is its own filing too, so it never appears in the list
  // it is being ranked against.
  const selfAt = "2026-08-23T15:00:00Z";
  assert.match(
    filedLines(ISSUE_1464, SIXTH_COLLISION_FILED, selfAt)[0],
    /swept 0 filed in the 6 hours before the seat \(excluded 1 of this session's own filings\)/,
  );
  // An unreadable instant is COUNTED, never placed on one side of the window.
  const unreadable = filedLines(
    ISSUE_1464,
    { issues: [issue(9, "t", { createdAt: "not a date" })], excluding: [] },
    at,
  );
  assert.match(unreadable[0], /and 1 whose createdAt is unreadable/);
});

function assertMissingSweepRefused() {
  const refused = runCli({ filed: undefined });
  assert.equal(refused.status, 2, refused.stdout);
  assert.equal(refused.stdout, "", "a refused run must not emit a section");
  assert.match(refused.stderr, /`filed` is required/);
  assert.match(refused.stderr, /gh issue list --state all --json id,number,title,url,createdAt/);
}

test("a record with neither a filed sweep nor its fail-open marker is red", () => {
  const noFiled = sectionWith([
    ...SECTION_OK.filter((line) => line !== FILED_OK),
    "verdict: CLEAR",
  ]);
  assert.deepEqual(rulesOf(noFiled), ["missing-filed"]);
  // The fail-open marker clears it, the same shape `PROBE-UNAVAILABLE:` takes.
  const unavailable = sectionWith([
    ...SECTION_OK.map((line) => (line === FILED_OK ? "FILED-UNAVAILABLE: gh answered 401" : line)),
    "verdict: CLEAR",
  ]);
  assert.deepEqual(rulesOf(unavailable), []);
  // The prettier-folded form is a violation rather than an accepted spelling.
  const folded = render(TARGET, POOL, SCANNED_AT, OPTIONS).replace("\nfiled:", "\n  filed:");
  assert.ok(rulesOf(folded).includes("folded-filed"), rulesOf(folded).join(", "));
  // And the CLI refuses a missing sweep rather than defaulting one, the stance
  // `probe` and `seat` already take.
  assertMissingSweepRefused();
});

// --- (2) the live tree --------------------------------------------------------

const hasSpecs = lstatSync(join(REPO_ROOT, "specs"), { throwIfNoEntry: false }) !== undefined;
test("specs/_template.md keeps the heading of the scan section", { skip: !hasSpecs }, () => {
  // The template is the file every spec is copied from, and the guard reads a
  // section only under this exact heading. The guard cannot read the template
  // itself (it is excluded), so the shared anchor is held here.
  const lines = readFileSync(join(REPO_ROOT, "specs/_template.md"), "utf8").split(/\r?\n/);
  assert.ok(
    lines.some((line) => line.trim() === SCAN_HEADING),
    `specs/_template.md must keep the \`${SCAN_HEADING}\` heading`,
  );
});

test("the sweep over specs/ root reports the cardinality it actually read", {
  skip: !hasSpecs,
}, () => {
  // `expect(hits).toEqual([])` passes just as happily over nothing, and specs/
  // root is normally empty — so assert WHAT WAS SWEPT against an independently
  // computed list, not only that the sweep found no violations.
  const eligible = readdirSync(join(REPO_ROOT, "specs"), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => entry.name)
    .filter((name) => !EXCLUDED_FILES.has(name));
  const { violations, checked } = checkSpecsScan(REPO_ROOT);
  assert.equal(checked, eligible.length, `swept ${checked}, specs/ root holds ${eligible.length}`);
  for (const name of EXCLUDED_FILES) {
    assert.ok(
      existsSync(join(REPO_ROOT, "specs", name)),
      `specs/${name} must exist to be excluded`,
    );
  }
  assert.deepEqual(
    violations.map(
      (violation) => `specs/${violation.file} [${violation.rule}] ${violation.message}`,
    ),
    [],
  );
});

// --- (3) the record's instant is measured by the CLI itself ----------------
//
// A unit once hand-wrote a `scanned:` value into its spec and it rode through
// `pnpm check`: main() preferred the caller's `scannedAt` over its own clock.
// The CLI now measures the instant and refuses a caller-supplied one, so a
// pasted record carries the tool's own time (docs/decisions/0180).

const CLI = fileURLToPath(new URL("./neighbor-scan.mjs", import.meta.url));

/** Run the CLI over stdin, the way the `unit` skill's step 2 does. */
function runCliRaw(input) {
  return spawnSync(process.execPath, [CLI], {
    input,
    encoding: "utf8",
    timeout: CHILD_TIMEOUT_MS,
  });
}

/** Run it on a complete input with `patch` over it; `undefined` drops a field. */
function runCli(patch = {}) {
  return runCliRaw(JSON.stringify({ ...OPTIONS, target: issue(1, "t"), pool: [], ...patch }));
}

test("the CLI takes the record's instant from its own clock", () => {
  const before = Date.now();
  const result = runCli();
  const after = Date.now();
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(checkScanSection(result.stdout), []);
  const scanned = /^scanned: (\S+)/m.exec(result.stdout)?.[1];
  assert.ok(scanned, `no scanned: line in\n${result.stdout}`);
  const at = new Date(scanned).getTime();
  // render() truncates to whole seconds, so the floor is `before`'s own second.
  assert.ok(at >= Math.floor(before / 1000) * 1000, `${scanned} predates the run`);
  assert.ok(at <= after, `${scanned} postdates the run`);
});

test("the CLI refuses to run without a probe rather than defaulting one", () => {
  // Same shape as the refusal below, for the same reason: a default would let
  // "I ran no probe" render as "the probe found nothing", and the caller would
  // watch a green `pnpm check` confirm it. The message has to carry the command
  // to run, because the population is the part the CLI cannot fetch itself.
  const refused = runCli({ probe: undefined });
  assert.equal(refused.status, 2, refused.stdout);
  assert.match(refused.stderr, /gh pr list --state open --json number,url,headRefName,files/);
  assert.equal(refused.stdout, "");
  // The empty-stdin usage names every read the caller owes.
  const usage = runCliRaw("");
  assert.equal(usage.status, 2, usage.stdout);
  assert.match(usage.stderr, /gh pr list --state open --json number,url,headRefName,files/);
  assert.match(usage.stderr, /gh issue list --state all --json id,number,title,url,createdAt/);
  assert.match(usage.stderr, /gh api repos\/<owner>\/<repo>\/issues\/<number> --jq \.id/);
  assert.match(usage.stderr, /"repositories":\["owner\/repo"\]/);
  const accepted = runCli();
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /^probed: #2640 /m);
});

test("the CLI refuses a caller-supplied scannedAt rather than ignoring it", () => {
  // Ignoring it would leave the caller believing its time was recorded.
  const result = runCli({ scannedAt: "2026-08-20T14:52:00Z" });
  assert.equal(result.status, 2, `expected exit 2, got ${result.status}: ${result.stderr}`);
  assert.equal(result.stdout, "", "a refused run must not emit a section");
  assert.match(result.stderr, /scannedAt/, "the message must name the field it refused");
  assert.match(result.stderr, /measures the record time itself/, "and say what happens instead");
});

// --- (4) several repositories in one scan ------------------------------------

const GH_AT = "2026-08-23T22:00:00Z";
const ghRow = (repo, issueId, title = "ledger") => ({
  id: `github:${repo}:${issueId}:7`,
  issueUrl: `https://github.com/acme/r${repo}/issues/7`,
  title,
  startedAt: "2026-08-23T21:00:00Z",
  createdAt: "2026-08-23T20:00:00Z",
});
const GH_TARGET = ghRow(10, 100),
  GH_OTHER = ghRow(20, 200);
const ghOptions = (seat = "draft", verdict = "CLEAR") => ({
  seat,
  verdict,
  repositories: ["acme/r10", "acme/r20"],
  probe: {
    touching: ["scripts/a.ts"],
    openPrs: [
      {
        number: 9,
        url: "https://github.com/acme/r20/pull/9",
        headRefName: "feature/gh-20-7-l2",
        files: ["scripts/a.ts"],
      },
    ],
  },
  filed: { issues: [GH_TARGET, GH_OTHER, ghRow(10, 101, "unrelated")], excluding: [GH_TARGET.id] },
  notes: { [GH_OTHER.id]: "independent\njudgment" },
});

test("scans over two repositories round-trip all seats/verdicts through Prettier", async () => {
  const { format } = await import("prettier");
  for (const seat of Object.keys(SEATS))
    for (const verdict of ["CLEAR", `OVERLAP ${GH_OTHER.id}`, `DUPLICATE ${GH_OTHER.id}`]) {
      const section = render(GH_TARGET, [GH_TARGET, GH_OTHER], GH_AT, ghOptions(seat, verdict));
      const formatted = await format(section, { parser: "markdown" });
      assert.deepEqual(checkScanSection(formatted), []);
      const records = scanRecords(formatted);
      assert.equal(records.length, 1);
      assert.ok(formatted.includes("pool: GitHub acme/r10, acme/r20 / 1 candidates"));
      assert.ok(
        formatted.includes(`${GH_OTHER.startedAt} ${GH_OTHER.issueUrl} — independent judgment`),
      );
      assert.ok(
        formatted.includes(
          `verdict: ${verdict}${verdict === "CLEAR" ? "" : ` ${GH_OTHER.issueUrl}`}`,
        ),
      );
      assert.ok(
        formatted.includes("score 0 for 1: github:10:101:7 https://github.com/acme/r10/issues/7"),
      );
      assert.ok(
        formatted.includes(
          "probed: #9 https://github.com/acme/r20/pull/9 (feature/gh-20-7-l2) — shared paths (1)",
        ),
      );
      assert.ok(!formatted.includes(`- ${GH_TARGET.id} (`));
    }
});

test("the scope and every supplied identity/probe are validated before rendering", () => {
  const invalid = [
    { repositories: undefined },
    { repositories: [] },
    { repositories: ["acme/r10", "acme/r10"] },
    { repositories: ["acme/r10\n"] },
    { repositories: ["acme/r10"] },
    { verdict: "OVERLAP github:30:300:7" },
    { verdict: "OVERLAP #7" },
    { filed: { issues: [{ ...GH_OTHER, issueUrl: undefined }] } },
    { filed: { issues: [{ ...GH_OTHER, issueUrl: "https://github.com/acme/r10/issues/7" }] } },
    ...[
      "https://github.com/acme/r20/issues/9",
      "https://github.com/acme/r20/pull/8",
      "https://github.com/acme/other/pull/9",
      undefined,
    ].map((url) => ({
      probe: { ...ghOptions().probe, openPrs: [{ ...ghOptions().probe.openPrs[0], url }] },
    })),
  ];
  for (const patch of invalid)
    assert.throws(
      () => render(GH_TARGET, [GH_OTHER], GH_AT, { ...ghOptions(), ...patch }),
      (error) => error.neighborScanInput === true,
      JSON.stringify(patch),
    );
  for (const patch of [
    { id: "OLD-7" },
    { id: "github:10:0:7" },
    { id: "github:10:100:7\n" },
    { issueUrl: undefined },
    { issueUrl: `${GH_TARGET.issueUrl}\n` },
    { issueUrl: "https://github.com/acme/r10/issues/8" },
  ]) {
    assert.throws(
      () => render({ ...GH_TARGET, ...patch }, [], GH_AT, ghOptions()),
      (error) => error.neighborScanInput === true,
    );
  }
  const section = render({ title: "proposed" }, [], GH_AT, {
    ...ghOptions("filing"),
    filed: { issues: [] },
  });
  assert.ok(section.includes("pool: GitHub acme/r10, acme/r20 / 0 candidates"));
  assert.ok(section.includes(`${SEATS.filing.unnamed} "proposed"`));
});

test("unavailable sources retain reasons and remaining evidence", () => {
  const options = ghOptions();
  // The fail-open marker in the place of the `scanned:` line, over the target,
  // filed and probe lines: the reader accepts it.
  const unavailable = render(GH_TARGET, [], GH_AT, options).replace(
    /^scanned: .*$/m,
    "SCAN-UNAVAILABLE: native pool unavailable 2026-08-23T21:00:00Z",
  );
  assert.ok(unavailable.includes(GH_OTHER.issueUrl));
  assert.deepEqual(checkScanSection(unavailable), []);
  for (const source of ["probe", "filed"]) {
    const section = render(GH_TARGET, [GH_OTHER], GH_AT, {
      ...options,
      [source]: { unavailable: `${source} failed` },
    });
    assert.ok(section.includes(`${source.toUpperCase()}-UNAVAILABLE: ${source} failed`));
    assert.ok(section.includes(GH_OTHER.issueUrl));
    assert.deepEqual(checkScanSection(section), []);
  }
});

test("a probe row that also carries its repository must agree with its url", () => {
  // The url is the validated identity and already names the repository, so a
  // `repository` naming another owner/name is a row assembled from two
  // listings.
  const options = ghOptions();
  const [pr] = options.probe.openPrs;
  const agreeing = { ...options.probe, openPrs: [{ ...pr, repository: "acme/r20" }] };
  assert.deepEqual(probeLines(agreeing, options.repositories), [
    "probed: compared 1 open PRs — 1 share a path with the paths to touch",
    "probed: #9 https://github.com/acme/r20/pull/9 (feature/gh-20-7-l2) — shared paths (1): scripts/a.ts",
  ]);
  assert.deepEqual(
    probeLines(agreeing, options.repositories),
    probeLines(options.probe, options.repositories),
  );
  for (const repository of ["acme/zzz", "acme/r20\nverdict: CLEAR"]) {
    const disagreeing = { ...options.probe, openPrs: [{ ...pr, repository }] };
    assert.throws(
      () => render(GH_TARGET, [GH_OTHER], GH_AT, { ...options, probe: disagreeing }),
      /the probe\.openPrs row .* does not agree/,
    );
  }
});

test("the standing spec walk rejects planted verdict errors", () => {
  const root = mkdtempSync(join(tmpdir(), "github-scan-"));
  try {
    mkdirSync(join(root, "specs"));
    const section = render(
      GH_TARGET,
      [GH_OTHER],
      GH_AT,
      ghOptions("draft", `OVERLAP ${GH_OTHER.id}`),
    );
    const valid = `verdict: OVERLAP ${GH_OTHER.id} ${GH_OTHER.issueUrl}`;
    writeFileSync(join(root, "specs", "gh-10-7-valid.md"), section);
    const malformed = [
      "verdict: OVERLAP #7",
      `verdict: OVERLAP ${GH_OTHER.id}`,
      `verdict: DUPLICATE github:20:0:7 ${GH_OTHER.issueUrl}`,
      `verdict: OVERLAP ${GH_OTHER.id} https://github.com/acme/r20/issues/8`,
      `${valid}/`,
      `${valid}?x`,
      `${valid}#x`,
      `verdict: OVERLAP ${GH_OTHER.id} https://example.com/acme/r20/issues/7`,
    ];
    malformed.forEach((line, i) => {
      writeFileSync(join(root, "specs", `gh-20-${i + 1}-bad.md`), section.replace(valid, line));
    });
    const result = checkSpecsScan(root);
    assert.equal(result.checked, malformed.length + 1);
    assert.equal(result.violations.length, malformed.length);
    assert.ok(
      result.violations.every((v) => v.rule === "unknown-verdict" && v.file.endsWith("-bad.md")),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
