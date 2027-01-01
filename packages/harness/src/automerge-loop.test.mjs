import { consumerEnv } from "./review-consumer-fixtures.ts";
// Acceptance tests for automerge-loop.mjs (docs/decisions/0007): one list read,
// one run of the stack driver for each stack in it, and nothing for a pull
// request in no stack. `gh` is stubbed via PATH: every call is logged to
// $LOOP_TEST_LOG with the tokens it ran under, and answered from
// $LOOP_TEST_DIR. The stack driver and its gate run as their real selves under
// the same stub.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  PR_LIST_LIMIT,
  QUOTA_RESET_UNKNOWN,
  QUOTA_STILL_EXHAUSTED,
  failureSummary,
  quotaResetTooFar,
  quotaWait,
  selectStacks,
  stackOutcome,
  truncationWarning,
} from "./automerge-loop.mjs";
import { closureFile, closureFiles } from "./closure-fixture.mjs";
import { GH_ENVELOPE_HEAD } from "./gh-envelope-fixture.mjs";
import { GitHubReadError, responseFailure } from "./github-read.ts";
import { repoRoot } from "./repo-root.mjs";
import { MEMBERSHIP_MALFORMED_REASON } from "./stack-hold.mjs";

const SRC = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(SRC, "automerge-loop.mjs");
const REPO = "acme/widgets";
const PAT = "pat-token";
const GATE = "gate-token";
const LIST = `api repos/${REPO}/pulls?state=open&base=main&per_page=100 [tok=${PAT} gate=${GATE}]`;

// One head SHA per pull request number, so a check-run read names its layer.
const sha = (pr) => String(pr).padStart(40, "0");

const GH_STUB = `#!/bin/sh
${GH_ENVELOPE_HEAD}echo "$@ [tok=\${GH_TOKEN:-none} gate=\${GATE_TOKEN:-none}]" >> "$LOOP_TEST_LOG"
D="$LOOP_TEST_DIR"
case "$*" in
  *"pulls?state=open&base="*)
    if [ -f "$D/list-fail" ]; then echo "gh: HTTP 500 candidate list" >&2; exit 1; fi
    # \`list-answers\` holds one word per read still to come; \`quota\` answers
    # with \`quota-answer\` (a status and the headers a quota is read off).
    if [ -s "$D/list-answers" ]; then
      read -r st rest < "$D/list-answers"; echo "$rest" > "$D/list-answers"
      if [ "$st" = quota ]; then cat "$D/quota-answer" >&2; exit 1; fi
      if [ -n "$st" ] && [ "$st" != 200 ]; then echo "gh: HTTP $st" >&2; exit 1; fi
    fi
    cat "$D/list.json" ;;
  "api --method PUT "*"/merge-async "*)
    # Stacks merge by their top layer: \`submit-fail-N\` refuses the one topped by N.
    n="$*"; n="\${n##*pulls/}"; n="\${n%%/*}"
    if [ -f "$D/submit-fail-$n" ]; then echo "gh: HTTP 422" >&2; exit 1; fi
    echo '{"status":"merged","details":{"sha":"deadbeef"}}' ;;
  "api graphql"*) cat "$D/threads.json" ;;
  *"/check-runs?"*)
    echo '{"total_count":1,"check_runs":[{"name":"check","status":"completed","conclusion":"success","check_suite":{"id":1},"app":{"slug":"github-actions"}}]}' ;;
  *"/status") echo '{"state":"success","statuses":[]}' ;;
  *"/actions/runs?"*) echo '{"total_count":0,"workflow_runs":[]}' ;;
  *"pulls?state=open"*)
    if [ -f "$D/open-pulls-503" ]; then echo "gh: HTTP 503" >&2; exit 1; fi
    if [ -f "$D/open-pulls-quota" ]; then cat "$D/quota-answer" >&2; exit 1; fi
    cat "$D/open-pulls.json" ;;
  "api repos/$REPO/pulls/"*"/commits?"*)
    echo '[{"sha":"c","commit":{"message":"feat: one"}}]' ;;
  "api repos/$REPO/pulls/"*)
    n="\${2##*/}"; cat "$D/pull-$n.json" ;;
  *) echo "gh-stub: unmatched: $*" >&2; exit 1 ;;
esac
`;

// A pull request in no stack, and layer `position` of two of stack `stack`, as
// the open list reports them.
const plain = (number) => ({
  number,
  draft: false,
  labels: [{ name: "claude-approved" }],
  base: { ref: "main" },
  head: { sha: sha(number), label: `acme:feature/pr-${number}` },
});
const layer = (number, stack, position, labels = ["claude-approved"]) => ({
  ...plain(number),
  labels: labels.map((name) => ({ name })),
  stack: { number: stack, size: 2, position, base: { ref: "main" } },
});
const bottom = (number, stack) => layer(number, stack, 1);

function makeFixture(t) {
  const root = mkdtempSync(join(tmpdir(), "automerge-loop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "gh"), GH_STUB);
  chmodSync(join(bin, "gh"), 0o755);
  const dir = join(root, "fixtures");
  mkdirSync(dir);
  const fixture = { bin, dir, log: join(root, "gh.log") };
  fixture.flag = (name) => writeFileSync(join(dir, name), "");
  fixture.json = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
  fixture.list = (rows) => fixture.json("list.json", rows);
  // What an exhausted quota answers, for every read told `quota`: the primary
  // limit resetting `resetInSeconds` from now, or a bare 429 that names no
  // reset. Returns the reset as the reader will print it.
  fixture.quota = (resetInSeconds) => {
    const reset = Math.floor(Date.now() / 1000) + (resetInSeconds ?? 0);
    writeFileSync(
      join(dir, "quota-answer"),
      resetInSeconds === undefined
        ? "gh: HTTP 429\n"
        : `header: x-ratelimit-remaining: 0\nheader: x-ratelimit-reset: ${reset}\ngh: HTTP 403\n`,
    );
    return new Date(reset * 1000).toISOString();
  };
  fixture.listAnswers = (words) => writeFileSync(join(dir, "list-answers"), `${words.join(" ")}\n`);
  return fixture;
}

/** Stacks of two, each given by its bottom, its number and its top's labels. */
function stacksFixture(t, stacks = [[1, 7]]) {
  const fixture = makeFixture(t);
  const layers = stacks.flatMap(([pr, stack, topLabels]) => [
    bottom(pr, stack),
    layer(pr + 1, stack, 2, topLabels),
  ]);
  fixture.list(layers.filter((row) => row.stack.position === 1));
  fixture.json("open-pulls.json", layers);
  for (const row of layers) fixture.json(`pull-${row.number}.json`, row);
  // No layer has an open review conversation.
  const reviewThreads = { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } };
  fixture.json("threads.json", {
    data: {
      repository: Object.fromEntries(
        layers.map(({ number }) => [`pr${number}`, { reviewThreads }]),
      ),
    },
  });
  return fixture;
}

function runLoop(fixture, env = {}) {
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      ...consumerEnv(fixture.dir),
      // No real pauses between read attempts (read-retry.ts).
      MW_READ_RETRY_DELAYS_MS: "0,0",
      // Nor while a quota wait is under way (automerge-loop.mjs).
      MW_AUTOMERGE_QUOTA_SLEEP_MS: "0",
      PATH: `${fixture.bin}${delimiter}${process.env.PATH}`,
      REPO,
      GH_TOKEN: PAT,
      GATE_TOKEN: GATE,
      LOOP_TEST_DIR: fixture.dir,
      LOOP_TEST_LOG: fixture.log,
      ...env,
    },
  });
  result.calls = existsSync(fixture.log)
    ? readFileSync(fixture.log, "utf8").trim().split("\n")
    : [];
  return result;
}

const count = (text, needle) => text.split(needle).length - 1;
const writes = (calls) => calls.filter((call) => /^pr merge |^api --method /.test(call));
const listReads = (calls) =>
  calls.filter((call) => call.startsWith(`api repos/${REPO}/pulls?state=open&base=`)).length;
const QUOTA_LINE = "GitHub quota exhausted; retry no earlier than";
const waitNotice = (reset) =>
  `::notice::automerge: GitHub quota exhausted at the candidate list; reset at ${reset} — waiting `;
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

test("the stacks of a list: drafts and pull requests in no stack are left out, and an unreadable stack keeps its place", () => {
  const malformed = { ...plain(4), stack: { number: 9 } };
  assert.deepEqual(
    selectStacks([
      plain(1),
      { ...bottom(2, 7), draft: true },
      bottom(3, 8),
      malformed,
      { ...plain(5), stack: null },
    ]),
    [
      { pr: 3, stack: 8 },
      { pr: 4, reason: MEMBERSHIP_MALFORMED_REASON },
    ],
  );
  assert.equal(selectStacks({ not: "rows" }), null);
  assert.equal(selectStacks([{ number: "1" }]), null);
  assert.equal(selectStacks([null]), null);
});

test("a pull request in no stack is GitHub's to merge: approved and green, it costs the list read and nothing else", (t) => {
  const fixture = makeFixture(t);
  fixture.list([plain(1), plain(2)]);
  const result = runLoop(fixture);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(result.stdout, "");
  assert.deepEqual(result.calls, [LIST]);
});

test("the list: read for the default branch, and one that cannot be read is red", (t) => {
  const empty = makeFixture(t);
  empty.list([]);
  const none = runLoop(empty, { DEFAULT_BRANCH: "develop" });
  assert.equal(none.status, 0, none.stdout);
  assert.deepEqual(none.calls, [LIST.replace("base=main", "base=develop")]);

  const refused = makeFixture(t);
  refused.flag("list-fail");
  const red = runLoop(refused);
  assert.equal(red.status, 1, red.stdout);
  assert.match(
    red.stdout,
    /^::error::automerge: candidate list unreadable: GitHub answered 500 for repos\/acme\/widgets\/pulls\n$/,
  );
  assert.equal(red.calls.length, 3, "read three times, and nothing after the failed list");

  const wrong = makeFixture(t);
  wrong.list({ not: "rows" });
  const shape = runLoop(wrong);
  assert.equal(shape.status, 1, shape.stdout);
  assert.match(shape.stdout, /candidate list unreadable: not a list/);
});

test("a full window warns once, read off the pre-filter count", (t) => {
  assert.match(
    truncationWarning(PR_LIST_LIMIT),
    /::warning::automerge: the candidate window filled up/,
  );
  assert.match(truncationWarning(100), /the list returned 100 open PRs for a page of 100/);
  assert.equal(truncationWarning(99), null);

  const full = makeFixture(t);
  full.list(Array.from({ length: 100 }, (_, i) => ({ ...plain(i + 1), draft: true })));
  const result = runLoop(full);
  assert.equal(result.status, 0, result.stdout);
  assert.equal(count(result.stdout, "::warning::automerge: the candidate window filled up"), 1);
  assert.doesNotMatch(result.stdout, /::group::/, "drafts filled the window — still cut off");

  const short = makeFixture(t);
  short.list(Array.from({ length: 99 }, (_, i) => ({ ...plain(i + 1), draft: true })));
  assert.doesNotMatch(runLoop(short).stdout, /::warning::/);
});

test("the stack driver's exit code is the contract: 0 merged, 1 quiet, 5 a notice, else an error", (t) => {
  assert.deepEqual(stackOutcome(0, 7, 1), {
    line: "stack #7 merged",
    failed: false,
  });
  assert.deepEqual(stackOutcome(1, 7, 1), { line: null, failed: false });
  assert.deepEqual(stackOutcome(5, 7, 1), {
    line:
      "::notice::stack #7 (PR #1) was not merged: GitHub refused it for a cancelled required " +
      "check, and mw-automerge-stack re-ran every run it chose — not counted as a failure; " +
      "the next automerge trigger re-evaluates",
    failed: false,
  });
  assert.deepEqual(stackOutcome(4, 7, 1), {
    line: "::error::stack #7 (PR #1): mw-automerge-stack exited 4",
    failed: true,
  });

  // Every layer ready and green: the REAL driver merges the stack.
  const ready = runLoop(stacksFixture(t));
  assert.equal(ready.status, 0, ready.stdout);
  assert.match(ready.stdout, /automerge-stack: all 2 layer\(s\) ready/);
  assert.match(ready.stdout, /\nstack #7 merged\n::endgroup::\n$/);
  assert.equal(writes(ready.calls).length, 1);
  assert.match(writes(ready.calls)[0], /\/pulls\/2\/merge-async /);

  // The top layer lacks approval: the driver explains, the loop adds nothing.
  const quiet = runLoop(stacksFixture(t, [[1, 7, []]]));
  assert.equal(quiet.status, 0, quiet.stdout);
  assert.match(quiet.stdout, /automerge-stack: skip: layer #2 lacks claude-approved/);
  assert.doesNotMatch(quiet.stdout, /\nstack #7 merged\n|::error::/);
  assert.deepEqual(writes(quiet.calls), []);
});

test("a failed stack is named at the end and does not strand the one behind it", (t) => {
  assert.equal(failureSummary([]), null);
  const fixture = stacksFixture(t, [
    [1, 7],
    [3, 8],
  ]);
  fixture.flag("submit-fail-2");
  const result = runLoop(fixture);
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /::error::stack #7 \(PR #1\): mw-automerge-stack exited 4\n/);
  assert.match(result.stdout, /\nstack #8 merged\n/);
  assert.match(
    result.stdout,
    /::error::automerge: failed for #1 — reasons are in the grouped log above\n$/,
  );
});

test("a stack that cannot be read is red and named, and the next one still merges", (t) => {
  const fixture = stacksFixture(t, [[3, 8]]);
  fixture.list([{ ...plain(1), stack: { number: 7 } }, bottom(3, 8)]);
  const result = runLoop(fixture);
  assert.equal(result.status, 1, result.stdout);
  assert.ok(
    result.stdout.startsWith(
      `::group::PR #1\n::error::PR #1: its stack is unreadable — ${MEMBERSHIP_MALFORMED_REASON}\n::endgroup::\n`,
    ),
    result.stdout,
  );
  assert.match(result.stdout, /\nstack #8 merged\n/);
  assert.match(result.stdout, /::error::automerge: failed for #1 — /);
});

test("tokens: the list and the stack merge run under the PAT, a layer's gate under GATE_TOKEN", (t) => {
  const { calls } = runLoop(stacksFixture(t));
  const under = (needle) => {
    const call = calls.find((line) => line.includes(needle));
    assert.ok(call, `no call carries ${needle}: ${calls.join("\n")}`);
    return call.match(/\[tok=(\S+) gate=(\S+)\]$/).slice(1);
  };
  assert.deepEqual(under("pulls?state=open&base=main"), [PAT, GATE]);
  assert.deepEqual(under("/merge-async "), [PAT, GATE]);
  assert.deepEqual(under(`commits/${sha(2)}/check-runs`), [GATE, GATE]);
});

test("a read the driver could not make fails its stack with that read's sentence", (t) => {
  const fixture = stacksFixture(t);
  fixture.flag("open-pulls-503");
  const result = runLoop(fixture);
  assert.equal(result.status, 1, result.stdout);
  assert.match(
    result.stdout,
    /automerge-stack: unread: GitHub answered 503 for repos\/acme\/widgets\/pulls\n/,
  );
  assert.match(result.stdout, /::error::PR #1: stack #7 unread — GitHub answered 503/);
});

test("a quota spent after the list turns the run red and names every stack it left unread", (t) => {
  const fixture = stacksFixture(t, [
    [1, 7],
    [3, 8],
  ]);
  const reset = fixture.quota(1200);
  fixture.flag("open-pulls-quota");
  const result = runLoop(fixture);
  assert.equal(result.status, 1, result.stdout);
  for (const [pr, stack] of [
    [1, 7],
    [3, 8],
  ])
    assert.ok(
      result.stdout.includes(`::error::PR #${pr}: stack #${stack} unread — ${QUOTA_LINE} ${reset}`),
      result.stdout,
    );
  assert.match(result.stdout, /::error::automerge: failed for #1 #3 — /);
  assert.deepEqual(writes(result.calls), []);
});

test("a driver killed by a signal is a failure that names the signal", (t) => {
  const fixture = stacksFixture(t);
  // Loaded into every process of the run; only the driver ends itself.
  const preload = join(fixture.dir, "kill-driver.mjs");
  writeFileSync(
    preload,
    'if (process.argv[1]?.endsWith("automerge-stack.mjs")) process.kill(process.pid, "SIGKILL");\n',
  );
  const result = runLoop(fixture, { NODE_OPTIONS: `--import=${pathToFileURL(preload)}` });
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stdout, /::error::stack #7 \(PR #1\): mw-automerge-stack exited SIGKILL\n/);
});

test("a transient failure of the list is read again, and not once the run's pauses are spent", (t) => {
  const once = stacksFixture(t);
  once.listAnswers([503]);
  const green = runLoop(once);
  assert.equal(green.status, 0, green.stdout);
  assert.equal(listReads(green.calls), 2);
  assert.match(green.stdout, /\nstack #7 merged\n/);

  // The ledger is the run's clock; a test holds it by handing in a spent one.
  const spent = stacksFixture(t);
  spent.listAnswers([503]);
  const ledger = join(spent.dir, "ledger");
  writeFileSync(ledger, "wait 60000\n");
  const red = runLoop(spent, { MW_READ_RETRY_LEDGER: ledger, MW_READ_RETRY_DELAYS_MS: "1,1" });
  assert.equal(red.status, 1, red.stdout);
  assert.equal(listReads(red.calls), 1, "no pause left, so no second read");
});

/**
 * The files of the closure (`scripts/` ∪ this package's `src/`, keyed by
 * basename; tests excluded) whose executable text builds the merge verb as
 * argv — `["pr", "merge"` — the shape every `gh` call in the closure takes. `//` lines are dropped and the rest is scanned as ONE string, so the
 * multi-line array Biome writes for a long argv is caught as well as the
 * single-line one, and a mention in a `//` comment or a recipe string (`gh pr
 * merge …`, no brackets) never counts. Not reached, named rather than implied:
 * a block-comment or JSDoc line spelling the bracketed form (a false positive), a
 * trailing comment between the two tokens (an escape Biome never emits), an argv
 * assembled by `push`/`split`, a `.cjs`, `.ts` or `.mts` file, a subdirectory.
 */
function mergeVerbFiles(files) {
  const read = (name) => readFileSync(files.get(name), "utf8");
  const verb = new RegExp(`\\[\\s*"${"pr"}",\\s*"${"merge"}"`);
  const executable = (text) =>
    text
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join(" ");
  return [...files.keys()]
    .filter((name) => name.endsWith(".mjs") && !name.endsWith(".test.mjs"))
    .filter((name) => verb.test(executable(read(name))))
    .sort();
}

test("two scripts spell the merge verb: the one that turns GitHub's auto-merge on, and the step that carries Renovate pull requests", () => {
  // The walk is over BOTH directories: a member of each is named, so
  // a walk that lost one is red with the file named, never vacuously green.
  const closure = closureFiles();
  assert.equal(dirname(closure.get("automerge-loop.mjs")), SRC);
  assert.equal(dirname(closureFile("test-lanes.mjs", closure)), join(repoRoot(), "scripts"));
  // `update-apply.mjs` merges a Renovate pull request the update reader
  // judged `merge-as-is`, within its own bounds (ADR-0209 rule 4), and
  // `automerge-enable.mjs` asks GitHub for the merge of an approved one
  // (ADR-0007). The loop and the stack driver spell none: a stack merges through
  // its own endpoint (ADR-0150). A third file here is a merge no decision allows.
  assert.deepEqual(mergeVerbFiles(closure), ["automerge-enable.mjs", "update-apply.mjs"]);
});

test("usage: no REPO or no GATE_TOKEN exits 2 before any gh call", (t) => {
  for (const missing of ["REPO", "GATE_TOKEN"]) {
    const fixture = makeFixture(t);
    fixture.list([bottom(1, 7)]);
    const result = runLoop(fixture, { [missing]: "" });
    assert.equal(result.status, 2, `${missing}: ${result.stderr}`);
    assert.match(result.stderr, /^usage:.* pnpm exec mw-automerge-loop$/m);
    assert.deepEqual(result.calls, [], `${missing}: gh was called`);
  }
});

test("the decision: a reset 172 seconds away is waited for 174 seconds, and only a known reset within five minutes is waited for, once", () => {
  const at = (iso) => Date.parse(iso);
  const observedAt = at("2026-11-26T23:27:01Z");
  const failure = responseFailure(
    403,
    ["x-ratelimit-remaining", "0", "x-ratelimit-reset", String(at("2026-11-26T23:29:53Z") / 1000)],
    Buffer.from("{}"),
    "github.com",
    observedAt,
    false,
    "repos/acme/widgets/pulls",
  );
  // The sentence the three red runs ended on, to the letter.
  assert.equal(
    new GitHubReadError(failure).message,
    "GitHub quota exhausted; retry no earlier than 2026-11-26T23:29:53.000Z",
  );
  assert.deepEqual(quotaWait(failure, observedAt, false), { waitMs: 174_000 });
  assert.deepEqual(quotaWait(failure, observedAt, true), {
    refusal: QUOTA_STILL_EXHAUSTED,
  });

  const now = at("2026-11-26T23:00:00Z");
  const resetIn = (ms) => ({ retryAt: now + ms });
  assert.deepEqual(quotaWait(resetIn(300_000), now, false), {
    waitMs: 302_000,
  });
  assert.deepEqual(quotaWait(resetIn(300_001), now, false), {
    refusal: quotaResetTooFar(6),
  });
  assert.deepEqual(quotaWait(resetIn(1_200_000), now, false), {
    refusal: quotaResetTooFar(20),
  });
  assert.deepEqual(quotaWait(resetIn(-500), now, false), { waitMs: 2_000 }, "a reset just passed");
  assert.deepEqual(quotaWait({ retryAt: null }, now, false), {
    refusal: QUOTA_RESET_UNKNOWN,
  });
  assert.deepEqual(quotaWait({ retryAt: null }, now, true), {
    refusal: QUOTA_STILL_EXHAUSTED,
  });
});

test("a quota that resets in two minutes is waited out, the list is read once more, and the stack merges", (t) => {
  const fixture = stacksFixture(t);
  const reset = fixture.quota(120);
  fixture.listAnswers(["quota"]);
  // The wait is outside the pause budget: made with the budget spent, and
  // never written to the ledger.
  const ledger = join(fixture.dir, "ledger");
  writeFileSync(ledger, "wait 60000\n");
  const result = runLoop(fixture, { MW_READ_RETRY_LEDGER: ledger });
  assert.equal(result.status, 0, result.stdout);
  assert.match(
    result.stdout,
    new RegExp(
      `^${escaped(waitNotice(reset))}1[12]\\ds, until [0-9T:.-]+Z, then reading once more\n::group::PR #1\n`,
    ),
  );
  assert.equal(count(result.stdout, "::notice::"), 1);
  assert.equal(listReads(result.calls), 2, "the refused read and the one after the wait");
  assert.match(result.stdout, /\nstack #7 merged\n/);
  assert.equal(readFileSync(ledger, "utf8"), "wait 60000\n");
});

test("a quota that is far from its reset, unknown or still exhausted after the one wait ends the run red", (t) => {
  for (const [resetIn, answers, refusal, reads] of [
    [1200, ["quota", "quota"], quotaResetTooFar(20), 1],
    [undefined, ["quota"], QUOTA_RESET_UNKNOWN, 1],
    [120, ["quota", "quota", "quota"], QUOTA_STILL_EXHAUSTED, 2],
  ]) {
    const fixture = stacksFixture(t);
    const reset = fixture.quota(resetIn);
    fixture.listAnswers(answers);
    const result = runLoop(fixture);
    assert.equal(result.status, 1, result.stdout);
    const quota =
      resetIn === undefined
        ? "GitHub quota exhausted; retry timing unknown"
        : `${QUOTA_LINE} ${reset}`;
    assert.ok(
      result.stdout.endsWith(
        `::error::automerge: candidate list unreadable: ${quota} — ${refusal}\n`,
      ),
      result.stdout,
    );
    assert.equal(count(result.stdout, "::notice::"), reads - 1);
    assert.equal(result.calls.length, reads, "nothing is read after the stop");
  }
});
