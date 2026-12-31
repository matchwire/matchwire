// Acceptance tests for repaint-cancelled.mjs (docs/decisions/0007):
// which merge rejections a repaint may answer, and which cancelled rows it may
// re-run. Every test here is a fence — the negative assertions are the point,
// because a repaint that fires too widely spends CI on rows GitHub never asked
// about and, in the approval case, strips the label the merge rests on.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import {
  MAX_REPAINT_TARGETS,
  NOT_NEWEST_SUITE,
  approvalMutatingWorkflowPaths,
  matchesCancelledRequiredCheckRejection,
  parseRequiredContexts,
  selectRepaintTargets,
} from "./repaint-cancelled.mjs";

// The stack GitHub refused with `2 of 9 required status checks are cancelled`
// (ADR-0007 records it): every check-run row and workflow run of its three
// rejected layers as they stood at the rejection — attempt 1, before a hand re-ran
// twelve of them. The file is the measurement the newest-suite fence rests on.
const MEASURED = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "repaint-cancelled-measured-stack.json"),
    "utf8",
  ),
);
const measuredHead = ({ sha, rows, runs }) => ({
  sha,
  rows: rows.map(([name, suite, conclusion]) => ({ name, suite, conclusion })),
  runs: runs.map(([id, workflow, suite, path, attempt, conclusion]) => ({
    id,
    workflow,
    suite,
    path,
    attempt,
    conclusion,
  })),
});

const REQUIRED = new Set(["cla", "db-int", "pg18-migrate-smoke", "check"]);
const APPROVAL_MUTATING = new Set([".github/workflows/claude-review.yml"]);

// A check-run row as the driver hands it over: every row on the head, with its
// conclusion. The default is the fossil, because every fence is asked about one;
// a green row is what the newest-suite fence reads beside it.
const row = (name, suite, conclusion = "cancelled") => ({ name, suite, conclusion });
const wfRun = (
  id,
  {
    workflow,
    suite,
    path = ".github/workflows/ci.yml",
    attempt = 1,
    conclusion = "cancelled",
  } = {},
) => ({ id, workflow, suite, path, attempt, conclusion });

// One head SHA — the ordinary case. `selectMany` builds a real multi-layer
// stack, which is what pins forgiveness to a single head.
const select = (rows, runs, overrides = {}) =>
  selectMany([{ sha: "sha-a", rows, runs }], overrides);
const selectMany = (heads, overrides = {}) =>
  selectRepaintTargets({
    heads,
    requiredContexts: REQUIRED,
    approvalMutatingPaths: APPROVAL_MUTATING,
    ...overrides,
  });
const reasonFor = (result, name) => result.decisions.find((d) => d.name === name)?.reason;

// A cancelled run plus the green sibling of the same workflow that makes the
// gate forgive it — the shape every repaintable row has.
const forgivenPair = (workflow, { cancelledId, cancelledSuite, path, attempt } = {}) => [
  wfRun(cancelledId, { workflow, suite: cancelledSuite, path, attempt }),
  wfRun(cancelledId + 1, {
    workflow,
    suite: cancelledSuite + 1,
    path,
    conclusion: "success",
  }),
];

test("AC1: both measured rejection wordings match", () => {
  assert.equal(
    matchesCancelledRequiredCheckRejection("3 of 4 required status checks are cancelled."),
    true,
  );
  assert.equal(
    matchesCancelledRequiredCheckRejection('Required status check "check" is cancelled.'),
    true,
  );
});

test("AC2: a rejection that is not a cancelled REQUIRED check never matches", () => {
  for (const message of [
    'Required status check "check" is expected.',
    "Pull Request is not mergeable: the base branch policy prohibits the merge.",
    // The anti-vacuity fixture: the word is present, the claim is not. A matcher
    // keyed on "cancelled" (or on required+check+cancelled appearing anywhere)
    // passes AC1 and fails here.
    "the merge was cancelled.",
    "",
  ]) {
    assert.equal(matchesCancelledRequiredCheckRejection(message), false, message);
  }
  for (const value of [undefined, null, 42, {}, ["3 of 4 required status checks are cancelled."]]) {
    assert.equal(matchesCancelledRequiredCheckRejection(value), false, String(value));
  }
});

test("AC3: only cancelled rows naming a REQUIRED context are repainted", () => {
  const runs = [
    ...forgivenPair(1, { cancelledId: 101, cancelledSuite: 11 }),
    ...forgivenPair(3, { cancelledId: 301, cancelledSuite: 31, path: ".github/workflows/e2e.yml" }),
    ...forgivenPair(5, { cancelledId: 501, cancelledSuite: 51, path: ".github/workflows/cla.yml" }),
  ];
  const result = select(
    [
      row("vrt", 31),
      row("check", 11),
      row("db-int", 11),
      row("pg18-migrate-smoke", 11),
      row("cla", 51),
    ],
    runs,
  );
  // One decision per row, and suite 11's three required rows fold into one re-run.
  assert.deepEqual(result.targets, [101, 501]);
  assert.equal(result.decisions.length, 5);
  assert.equal(reasonFor(result, "vrt"), "not-required-context");
  assert.equal(reasonFor(result, "check"), null);
  assert.equal(result.blocked, null);
});

function assertPathlessRunRefused() {
  const pathless = select(
    [row("check", 11)],
    forgivenPair(1, { cancelledId: 101, cancelledSuite: 11, path: null }),
  );
  assert.deepEqual(pathless.targets, []);
  assert.equal(reasonFor(pathless, "check"), "unresolvable-lineage");
}

test("AC4: a row the gate would not forgive is not repainted, and says why", () => {
  const lonely = select([row("check", 41)], [wfRun(401, { workflow: 4, suite: 41 })]);
  assert.deepEqual(lonely.targets, []);
  assert.equal(reasonFor(lonely, "check"), "no-green-sibling");

  const orphan = select(
    [row("check", 99)],
    forgivenPair(1, { cancelledId: 101, cancelledSuite: 11 }),
  );
  assert.deepEqual(orphan.targets, []);
  assert.equal(reasonFor(orphan, "check"), "unresolvable-lineage");

  // A resolvable run whose workflow FILE is unreadable can clear neither
  // remaining fence, so it is refused for the same reason.
  assertPathlessRunRefused();
});

test("AC4 (cross-layer): a green run on ANOTHER layer's head forgives nothing", () => {
  // Layer A carries the fossil and no green sibling of its own; layer B has the
  // green `ci.yml` run. Pooling the two heads would repaint 101 on evidence that
  // never ran against layer A's commit.
  const result = selectMany([
    { sha: "sha-a", rows: [row("check", 11)], runs: [wfRun(101, { workflow: 1, suite: 11 })] },
    {
      sha: "sha-b",
      rows: [],
      runs: [wfRun(102, { workflow: 1, suite: 12, conclusion: "success" })],
    },
  ]);
  assert.deepEqual(result.targets, []);
  assert.equal(reasonFor(result, "check"), "no-green-sibling");
  assert.equal(result.decisions[0].sha, "sha-a");
});

test("AC5: a workflow that writes the approval label is never repainted", () => {
  const result = select(
    [row("check", 61)],
    forgivenPair(6, {
      cancelledId: 601,
      cancelledSuite: 61,
      path: ".github/workflows/claude-review.yml",
    }),
  );
  assert.deepEqual(result.targets, []);
  assert.equal(reasonFor(result, "check"), "approval-mutating-workflow");
});

test("AC6: the exclusion set is derived from the workflow sources, not a name list", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "repaint-workflows-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "approves.yml"),
    "jobs:\n  review:\n    run: gh pr edit claude-approved\n",
  );
  writeFileSync(join(dir, "plain.yml"), "jobs:\n  check:\n    run: pnpm check\n");
  // Not a workflow file, and not scanned even though it spells the label.
  writeFileSync(join(dir, "notes.txt"), "claude-approved\n");
  // A DIRECTORY whose name would otherwise pass the extension filter: reading it
  // would throw, so `isFile()` is load-bearing rather than decorative.
  mkdirSync(join(dir, "nested.yml"));

  const paths = approvalMutatingWorkflowPaths(dir);
  assert.deepEqual([...paths], [".github/workflows/approves.yml"]);
  assert.ok(paths.size > 0, "an empty set would make AC5 vacuous");
  assert.equal(paths.has(".github/workflows/plain.yml"), false);
});

test("AC7: a run this mechanism already repainted is never repainted again", () => {
  const result = select(
    [row("check", 21)],
    forgivenPair(2, {
      cancelledId: 201,
      cancelledSuite: 21,
      path: ".github/workflows/llms.yml",
      attempt: 2,
    }),
  );
  assert.deepEqual(result.targets, []);
  assert.equal(reasonFor(result, "check"), "already-repainted");
});

test(`AC9: more than ${MAX_REPAINT_TARGETS} candidates repaints nothing and says how many`, () => {
  // One fossil per HEAD: the newest-suite fence admits one row per name and
  // workflow per head, so a single head could never reach the cap.
  // The cap bounds one rejection across the whole stack, so a stack of 51
  // layers each carrying one newest fossil is the shape that reaches it.
  const heads = [];
  for (let i = 0; i <= MAX_REPAINT_TARGETS; i += 1) {
    const cancelledId = 1000 + i * 10;
    heads.push({
      sha: `sha-${i}`,
      rows: [row("check", cancelledId)],
      runs: forgivenPair(i, { cancelledId, cancelledSuite: cancelledId }),
    });
  }
  const result = selectMany(heads);
  assert.deepEqual(result.targets, []);
  assert.match(result.blocked, /51 candidate run\(s\) exceed the 50 cap/);
});

function assertRulesetPayloadFailureModes() {
  assert.deepEqual(
    [
      ...parseRequiredContexts([
        {
          type: "required_status_checks",
          parameters: { required_status_checks: [{ context: "cla" }, { context: "check" }] },
        },
        { type: "deletion" },
      ]),
    ],
    ["cla", "check"],
  );
  assert.deepEqual([...parseRequiredContexts([{ type: "deletion" }])], []);
  for (const malformed of [
    null,
    undefined,
    { rules: [] },
    [{ type: "required_status_checks", parameters: {} }],
    [{ type: "required_status_checks", parameters: { required_status_checks: [{}] } }],
  ]) {
    assert.equal(parseRequiredContexts(malformed), null, JSON.stringify(malformed));
  }
}

test("AC13 (unit half): an unreadable fence input repaints nothing", () => {
  const rows = [row("check", 11)];
  const runs = forgivenPair(1, { cancelledId: 101, cancelledSuite: 11 });

  const noRequired = select(rows, runs, { requiredContexts: null });
  assert.deepEqual(noRequired.targets, []);
  assert.match(noRequired.blocked, /required contexts unreadable/);
  // The recipe still has something to offer: the fence that failed is not the
  // one that decides which runs are safe to name.
  assert.deepEqual(noRequired.candidates, [{ id: 101, path: ".github/workflows/ci.yml" }]);

  const noExclusions = select(rows, runs, { approvalMutatingPaths: null });
  assert.deepEqual(noExclusions.targets, []);
  assert.match(noExclusions.blocked, /approval-mutating workflow set unreadable/);
  assert.equal(noExclusions.candidates, null, "no run can be named safe without the exclusion set");

  // The ruleset payload's own failure modes, which is how `requiredContexts`
  // becomes null in the first place.
  assertRulesetPayloadFailureModes();
});

// The shape GitHub's own record settled (rule suite 5041111991, ADR-0078): the
// CI workflow's newest `check` is the fossil, and a cheap drift gate's green
// `check` sits in a newer suite. GitHub still reads the CI row, so it is the
// rejection's cause and its run is the target.
const crossWorkflowHead = () => ({
  rows: [row("check", 12), row("check", 11, "success"), row("check", 20, "success")],
  runs: [
    wfRun(101, { workflow: 1, suite: 12 }),
    wfRun(102, { workflow: 1, suite: 11, conclusion: "success" }),
    wfRun(200, {
      workflow: 2,
      suite: 20,
      path: ".github/workflows/llms.yml",
      conclusion: "success",
    }),
  ],
});

function assertOtherWorkflowNeverShadows() {
  const { rows, runs } = crossWorkflowHead();
  const crossWorkflow = select(rows, runs);
  assert.deepEqual(crossWorkflow.targets, [101]);
  assert.equal(reasonFor(crossWorkflow, "check"), null);
  assert.equal(crossWorkflow.widened, null);
}

// ---- the newest-suite fence and its insurance -------------------------------

test("only a fossil in the NEWEST check suite of its name and workflow is repainted; the shadowed one names the fence", () => {
  // Cancelled in suite 11, green sibling in suite 12: GitHub reads 12.
  const shadowed = select(
    [row("check", 11), row("check", 12, "success")],
    forgivenPair(1, { cancelledId: 101, cancelledSuite: 11 }),
  );
  assert.deepEqual(shadowed.targets, []);
  assert.equal(reasonFor(shadowed, "check"), NOT_NEWEST_SUITE);
  assert.equal(shadowed.widened, null);
  // One field of difference: the cancelled run's suite is the newer one.
  const newest = select(
    [row("check", 12), row("check", 11, "success")],
    [
      wfRun(101, { workflow: 1, suite: 12 }),
      wfRun(102, { workflow: 1, suite: 11, conclusion: "success" }),
    ],
  );
  assert.deepEqual(newest.targets, [101]);
  assert.equal(reasonFor(newest, "check"), null);
  // Newest per NAME AND WORKFLOW: another workflow's green `check` in a newer
  // suite shadows nothing (GitHub reads one row per workflow).
  assertOtherWorkflowNeverShadows();
  // A row the earlier fences refuse keeps ITS reason: the fence is last.
  const notRequired = select(
    [row("vrt", 11), row("vrt", 12, "success")],
    forgivenPair(3, { cancelledId: 301, cancelledSuite: 11, path: ".github/workflows/e2e.yml" }),
  );
  assert.equal(reasonFor(notRequired, "vrt"), "not-required-context");
  // Rows that are not cancelled are read by the fence and judged by nothing.
  assert.equal(newest.decisions.length, 1);
});

test("the measured stack — 2 of #4331's fossils, 5 across three layers, the rest not-newest-suite", () => {
  const requiredContexts = new Set(MEASURED.requiredContexts);
  const approvalMutatingPaths = new Set([".github/workflows/claude-review.yml"]);
  const [layer4331] = MEASURED.heads;
  assert.equal(layer4331.pr, 4331);
  const one = selectRepaintTargets({
    heads: [measuredHead(layer4331)],
    requiredContexts,
    approvalMutatingPaths,
  });
  assert.deepEqual([...one.targets].sort(), [35494322222, 35494322228]);
  assert.equal(one.blocked, null);
  assert.equal(one.widened, null);
  // The reasons of a run's REQUIRED rows: a CI run also leaves `vrt` and the
  // `db-int-*` lanes, which the first fence refuses for their own reason.
  const reasonsOf = (result, run) => [
    ...new Set(
      result.decisions
        .filter((d) => d.run === run && requiredContexts.has(d.name))
        .map((d) => d.reason),
    ),
  ];
  // The two runs the hand re-ran that GitHub never read: CI (its green sibling
  // sits in the newer suite) and gitleaks (same).
  assert.deepEqual(reasonsOf(one, 35494322218), [NOT_NEWEST_SUITE]);
  assert.deepEqual(reasonsOf(one, 35494322183), [NOT_NEWEST_SUITE]);
  assert.deepEqual(reasonsOf(one, 35494322228), [null]);
  assert.deepEqual(reasonsOf(one, 35494322222), [null]);
  // All three layers: five re-runs instead of the twelve a hand typed.
  const all = selectRepaintTargets({
    heads: MEASURED.heads.map(measuredHead),
    requiredContexts,
    approvalMutatingPaths,
  });
  assert.deepEqual(
    [...all.targets].sort(),
    [35494322157, 35494322158, 35494322169, 35494322222, 35494322228],
  );
  assert.equal(all.widened, null);
  // Anti-vacuity on the measurement itself: the fixture carries the green rows
  // the fence reads, and a selector that ignored them would repaint twelve.
  const cancelledOnly = selectRepaintTargets({
    heads: MEASURED.heads.map(measuredHead).map((head) => ({
      ...head,
      rows: head.rows.filter((r) => r.conclusion === "cancelled"),
    })),
    requiredContexts,
    approvalMutatingPaths,
  });
  assert.ok(cancelledOnly.targets.length > all.targets.length, "the green rows are load-bearing");
});

test("a green row whose workflow cannot be read shadows by name alone, and nothing throws", () => {
  // The cross-workflow head again, with one field of difference: the newer
  // green row's suite resolves to no run, so its workflow is unknown. It is
  // counted against every workflow of its name.
  const { rows, runs } = crossWorkflowHead();
  const orphanSuite = select(
    rows,
    runs.filter((run) => run.id !== 200),
  );
  assert.deepEqual(orphanSuite.targets, []);
  assert.equal(reasonFor(orphanSuite, "check"), NOT_NEWEST_SUITE);
  // A run that carries no workflow id is the same unknown.
  const noWorkflow = select(
    rows,
    runs.map((run) => (run.id === 200 ? { ...run, workflow: undefined } : run)),
  );
  assert.deepEqual(noWorkflow.targets, []);
  assert.equal(reasonFor(noWorkflow, "check"), NOT_NEWEST_SUITE);
  // Rows with no usable name or suite are read past, never thrown on.
  const malformed = select(
    [...rows, null, { name: "check" }, { suite: 99 }, { name: 7, suite: "x" }],
    runs,
  );
  assert.deepEqual(malformed.targets, [101]);
});

test("admitting a row can shrink the targets — a head whose fence now selects something no longer trips the insurance", () => {
  // `check`: CI's fossil in its newest suite, shadowed only by another
  // workflow. `dco`: a fossil shadowed by its own workflow's newer green run,
  // already at attempt 2 — the insurance's trigger. Under a name-only ranking
  // nothing passed, the insurance fired and both runs were re-run; now `check`
  // passes, so the insurance stays quiet and `dco`'s unread fossil is left.
  const { rows, runs } = crossWorkflowHead();
  const result = select(
    [...rows, row("dco", 30), row("dco", 31, "success")],
    [
      ...runs,
      wfRun(301, { workflow: 3, suite: 30, path: ".github/workflows/dco.yml" }),
      wfRun(302, {
        workflow: 3,
        suite: 31,
        path: ".github/workflows/dco.yml",
        attempt: 2,
        conclusion: "success",
      }),
    ],
    { requiredContexts: new Set(["check", "dco"]) },
  );
  assert.deepEqual(result.targets, [101]);
  assert.equal(result.widened, null);
  assert.equal(reasonFor(result, "dco"), NOT_NEWEST_SUITE);
});

// The name-only ranking, as an oracle: a row is shadowed when ANY row of its
// name sits in a newer suite on the head.
const hasNewerSuiteOfName = (head, decision) =>
  head.rows.some(
    (r) =>
      r?.name === decision.name &&
      typeof r?.suite === "number" &&
      typeof decision.suite === "number" &&
      r.suite > decision.suite,
  );

function assertWideningPerHead(rows, fossilPair) {
  const elsewhere = selectMany([
    { sha: "sha-a", rows, runs: fossilPair },
    {
      sha: "sha-b",
      rows: [],
      runs: [wfRun(200, { workflow: 2, suite: 20, attempt: 2, conclusion: "success" })],
    },
  ]);
  assert.deepEqual(elsewhere.targets, []);
  assert.equal(elsewhere.widened, null);
}

test("the insurance — nothing newest on a head already re-run once widens to its attempt-1 fossils, and only then", () => {
  const rows = [row("check", 11), row("check", 12, "success")];
  const fossilPair = forgivenPair(1, { cancelledId: 101, cancelledSuite: 11 });
  // Nothing was ever re-run on this head: the fence holds, targets stay empty.
  const first = select(rows, fossilPair);
  assert.deepEqual(first.targets, []);
  assert.equal(first.widened, null);
  assert.equal(first.blocked, null);
  // A run at attempt 2 on the head (another workflow, green): this mechanism
  // or a hand already fired here and the merge is still refused.
  const second = select(rows, [
    ...fossilPair,
    wfRun(200, {
      workflow: 2,
      suite: 20,
      path: ".github/workflows/llms.yml",
      attempt: 2,
      conclusion: "success",
    }),
  ]);
  assert.deepEqual(second.targets, [101]);
  assert.match(second.widened, /newest-suite fence selected nothing on a head already re-run once/);
  assert.equal(reasonFor(second, "check"), null);
  // Per head SHA: the attempt-2 run on ANOTHER layer's head widens nothing here.
  assertWideningPerHead(rows, fossilPair);
  // Never past a newest fossil: when the fence DID select something, nothing
  // is widened even with attempt-2 runs about.
  const selected = select(
    [row("check", 12), row("check", 11, "success"), row("cla", 31), row("cla", 32, "success")],
    [
      wfRun(101, { workflow: 1, suite: 12 }),
      wfRun(102, { workflow: 1, suite: 11, conclusion: "success" }),
      wfRun(301, { workflow: 3, suite: 31, path: ".github/workflows/dco.yml" }),
      wfRun(302, {
        workflow: 3,
        suite: 32,
        path: ".github/workflows/dco.yml",
        conclusion: "success",
      }),
      wfRun(200, {
        workflow: 2,
        suite: 20,
        path: ".github/workflows/llms.yml",
        attempt: 2,
        conclusion: "success",
      }),
    ],
  );
  assert.deepEqual(selected.targets, [101]);
  assert.equal(selected.widened, null);
  assert.equal(reasonFor(selected, "cla"), NOT_NEWEST_SUITE);
});

// The four fences (required, forgiven, not approval-mutating, attempt 1), as an
// independent oracle over one head — the set every target must come from.
const fourFenceRuns = ({ rows, runs }, required, excluded) => {
  const bySuite = new Map(runs.map((run) => [run.suite, run]));
  const green = (workflow, run) =>
    runs.some(
      (r) =>
        r.workflow === workflow && r.id !== run && ["success", "skipped"].includes(r.conclusion),
    );
  const ids = new Set();
  for (const r of rows) {
    if (r.conclusion !== "cancelled" || !required.has(r.name)) continue;
    const origin = bySuite.get(r.suite);
    if (
      !origin ||
      !green(origin.workflow, origin.id) ||
      excluded.has(origin.path) ||
      origin.attempt !== 1
    )
      continue;
    ids.add(origin.id);
  }
  return ids;
};

function assertCandidatesSupersetOfTargets(result) {
  const candidateIds = new Set((result.candidates ?? []).map((c) => c.id));
  for (const id of result.targets) assert.ok(candidateIds.has(id));
}

test("property: targets are a duplicate-free subset of the four-fence set, fence or insurance", () => {
  const NAMES = ["check", "dco", "mutation", "vrt"];
  const REQ = new Set(["check", "dco", "mutation"]);
  const PATHS = [
    ".github/workflows/ci.yml",
    ".github/workflows/dco.yml",
    ".github/workflows/claude-review.yml",
  ];
  const runArb = fc
    .record({
      id: fc.integer({ min: 1, max: 12 }),
      // `undefined`: a run whose workflow cannot be read.
      workflow: fc.constantFrom(1, 2, 3, undefined),
      suite: fc.integer({ min: 1, max: 12 }),
      path: fc.constantFrom(...PATHS),
      attempt: fc.constantFrom(1, 1, 1, 2),
      conclusion: fc.constantFrom("cancelled", "success", "skipped", "failure"),
    })
    .map((run) => ({ ...run, id: run.id * 100 }));
  const rowArb = fc.record({
    name: fc.constantFrom(...NAMES),
    suite: fc.integer({ min: 1, max: 12 }),
    conclusion: fc.constantFrom("cancelled", "cancelled", "success", "skipped", null),
  });
  const headArb = fc
    .record({ rows: fc.array(rowArb, { maxLength: 12 }), runs: fc.array(runArb, { maxLength: 8 }) })
    .map((head) => ({
      ...head,
      // One run per suite, as the API guarantees (`check_suite_id` is a run's).
      runs: [...new Map(head.runs.map((run) => [run.suite, run])).values()],
    }));
  fc.assert(
    fc.property(fc.array(headArb, { minLength: 1, maxLength: 3 }), (heads) => {
      const input = heads.map((head, index) => ({ sha: `sha-${index}`, ...head }));
      const result = selectRepaintTargets({
        heads: input,
        requiredContexts: REQ,
        approvalMutatingPaths: new Set([".github/workflows/claude-review.yml"]),
      });
      const allowed = new Set();
      for (const head of input) {
        const excludedPaths =
          result.candidates === null ? new Set() : new Set([".github/workflows/claude-review.yml"]);
        for (const id of fourFenceRuns(head, REQ, excludedPaths)) allowed.add(id);
      }
      assert.equal(new Set(result.targets).size, result.targets.length, "a run twice");
      for (const id of result.targets)
        assert.ok(allowed.has(id), `run ${id} cleared no four-fence check`);
      // …and the recipe's candidates are a superset of the targets.
      assertCandidatesSupersetOfTargets(result);
      // …and the fence only ever excludes a row a name-only ranking excludes
      // too: pairing the name with its workflow admits more rows, never fewer.
      // (A widened result has no excluded row left to ask about.)
      for (const decision of result.decisions) {
        if (decision.reason !== NOT_NEWEST_SUITE) continue;
        const head = input.find((h) => h.sha === decision.sha);
        assert.ok(hasNewerSuiteOfName(head, decision), "excluded with no newer suite of its name");
      }
    }),
    { numRuns: 300 },
  );
});
