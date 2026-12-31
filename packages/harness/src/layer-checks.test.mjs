// Acceptance tests for layer-checks.mjs: one rollup node normalises to
// the row shape the stall detector reads, and one head reduces to the GATE's own
// verdict — deploy previews excluded, the gate's own job and the zero-judged-rows
// floor applied, a CANCELLED fossil forgiven by a green sibling run, failing
// before pending; the batched payload is parsed fail-closed; and a stack's
// SIBLING layers are walked bottom-to-top with the watched PR skipped. Every case carries its own positive control, because a rule
// returning `null` too eagerly passes every negative assertion here —
// each pair is one fixture with one field changed.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { closureFile } from "./closure-fixture.mjs";
import { NO_JUDGED_ROWS_REASON, SELF_CHECK_NAME } from "./judged-rows.mjs";
import {
  CANCELLED_REQUIRED_REASON,
  CHECKS_PENDING_REASON,
  FAILING_CHECKS_REASON,
  LAYER_ROLLUPS_UNREADABLE_REASON,
  MAX_LAYERS,
  cancelledRequiredClause,
  layerChecksVerdict as layerChecksVerdictOf,
  parseLayerRollups,
  rollupRow,
  stackChecksHoldReason,
} from "./layer-checks.mjs";
import {
  LABELS_UNREADABLE_REASON,
  LAYERS_UNREADABLE_REASON,
  layerHoldReason,
} from "./stack-hold.mjs";

const SCRIPTS = dirname(fileURLToPath(import.meta.url));
const MODULE = join(SCRIPTS, "layer-checks.mjs");
// The closure map finds the gate in whichever directory holds it.
const GATE = closureFile("automerge-gate.mjs");

/** A CheckRun node, as `statusCheckRollup` carries it. */
const job = (
  name,
  conclusion = "SUCCESS",
  { status = "COMPLETED", workflow = "CI", run = 100 } = {},
) => ({
  name,
  status,
  conclusion,
  workflowName: workflow,
  detailsUrl: `https://github.com/acme/widgets/actions/runs/${run}/job/${run}9`,
});

/** A StatusContext node — commit statuses, the only preview producer here. */
const status = (context, state = "SUCCESS") => ({
  context,
  state,
  targetUrl: `https://deploy.example/${context}`,
});

test("AC-1 rollupRow normalises a CheckRun and a StatusContext, whole row pinned", () => {
  assert.deepEqual(rollupRow(job("check", "SUCCESS", { run: 31883976804 })), {
    name: "check",
    url: "https://github.com/acme/widgets/actions/runs/31883976804/job/318839768049",
    completed: true,
    preview: false,
    signal: false,
    state: null,
    green: true,
    cancelled: false,
    failed: false,
    succeeded: true,
    forgiving: true,
    workflow: "CI",
    // A STRING: the run id is a regex capture out of `detailsUrl`, and the
    // lineage keys on it by `===` — a number here would never match.
    run: "31883976804",
    checkRun: true,
  });
  assert.deepEqual(rollupRow(status("matchwire-dev - web", "PENDING")), {
    name: "matchwire-dev - web",
    url: "https://deploy.example/matchwire-dev - web",
    completed: false,
    preview: true,
    signal: false,
    state: "PENDING",
    green: false,
    cancelled: false,
    failed: false,
    succeeded: false,
    forgiving: false,
    workflow: null,
    run: null,
    checkRun: false,
  });
  // Anti-vacuity, and the fail-closed direction (see the module).
  assert.deepEqual(rollupRow({}), {
    name: "(unnamed)",
    url: "(no url)",
    completed: false,
    preview: false,
    signal: false,
    state: null,
    green: false,
    cancelled: false,
    failed: false,
    succeeded: false,
    forgiving: false,
    workflow: null,
    run: null,
    checkRun: true,
  });
});

const GREEN_HEAD = [job("check"), job("dco", "SKIPPED"), job("review", "SUCCESS")];
/** The clause of one head's verdict, or null for a green head. */
const reasonOf = (nodes, options) => layerChecksVerdictOf(nodes, options)?.reason ?? null;

test("AC-2 a green head holds nothing; a red row and a running row each name themselves", () => {
  assert.equal(reasonOf(GREEN_HEAD), null);
  // (a) COMPLETED and not green — one conclusion from GREEN_HEAD, its control.
  const failed = [job("check"), job("dco", "SKIPPED"), job("review", "FAILURE")];
  assert.equal(reasonOf(failed), `has ${FAILING_CHECKS_REASON} [review]`);
  // (b) not completed: one field again, with GitHub's null conclusion.
  const running = [
    job("check"),
    job("dco", "SKIPPED"),
    job("review", null, { status: "IN_PROGRESS" }),
  ];
  assert.equal(reasonOf(running), `has ${CHECKS_PENDING_REASON} [review]`);
  // (c) The order is `automerge-gate.mjs`'s: failing outranks pending.
  const both = [
    job("check"),
    job("db-int", null, { status: "IN_PROGRESS" }),
    job("review", "FAILURE"),
  ];
  assert.equal(reasonOf(both), `has ${FAILING_CHECKS_REASON} [review]`);
  // The clause names the ROWS, so a reader can act on it.
  const two = [job("check", "FAILURE"), job("review", "TIMED_OUT")];
  assert.equal(reasonOf(two), `has ${FAILING_CHECKS_REASON} [check,review]`);
  // The gate excludes its OWN job or it waits on itself (`judged-rows.mjs`).
  const self = [job("check"), job(SELF_CHECK_NAME, null, { status: "IN_PROGRESS" })];
  assert.equal(reasonOf(self), null);
  // …by NAME on the check-run side only: a status that borrowed it still blocks.
  const borrowed = [job("check"), status(SELF_CHECK_NAME, "PENDING")];
  assert.equal(reasonOf(borrowed), `has ${CHECKS_PENDING_REASON} [${SELF_CHECK_NAME}]`);
});

test("AC-3 a deploy preview is excluded — and the same fixture under another prefix is not", () => {
  // The gate merges this head (measured): holding it would suppress a
  // real stall forever.
  const preview = [...GREEN_HEAD, status("matchwire-dev - backend", "FAILURE")];
  assert.equal(reasonOf(preview), null);
  // One prefix of difference — without this half, a rule excluding EVERY status
  // satisfies the assertion above.
  const other = [...GREEN_HEAD, status("matchwire-prod - backend", "FAILURE")];
  assert.equal(reasonOf(other), `has ${FAILING_CHECKS_REASON} [matchwire-prod - backend]`);
});

test("the approval status is the layer's label; the merge hold's rows are judged and lift no floor", () => {
  // A red `claude-approved` status is the missing label, read off the layer.
  assert.equal(reasonOf([...GREEN_HEAD, status("claude-approved", "FAILURE")]), null);
  // A red or running hold row holds the layer, as it holds the gate: a held
  // layer holds the stack by its label whatever its rows say.
  const red = [...GREEN_HEAD, job("do-not-merge", "FAILURE", { workflow: "Merge hold" })];
  assert.equal(reasonOf(red), `has ${FAILING_CHECKS_REASON} [do-not-merge]`);
  const running = [
    ...GREEN_HEAD,
    job("approval-status", null, { workflow: "Merge hold", status: "IN_PROGRESS" }),
  ];
  assert.equal(reasonOf(running), `has ${CHECKS_PENDING_REASON} [approval-status]`);
  // Alone they lift no floor: they are on every head before any CI reports.
  const holdOnly = [job("do-not-merge", "SUCCESS", { workflow: "Merge hold" })];
  assert.equal(reasonOf(holdOnly), NO_JUDGED_ROWS_REASON);
  // The names are the hold's alone: a status named like the job still blocks,
  // and so does a check run named like the status.
  const borrowed = [
    ...GREEN_HEAD,
    status("do-not-merge", "FAILURE"),
    job("claude-approved", "FAILURE"),
  ];
  assert.equal(reasonOf(borrowed), `has ${FAILING_CHECKS_REASON} [claude-approved,do-not-merge]`);
});

test("AC-4 a head with nothing judged floors on the gate's own constant", () => {
  const previewsOnly = [
    status("matchwire-dev - backend", "SUCCESS"),
    status("matchwire-dev - web", "SUCCESS"),
  ];
  // By IDENTITY against the shared constant, never by re-typing its spelling.
  assert.equal(reasonOf(previewsOnly), NO_JUDGED_ROWS_REASON);
  assert.equal(reasonOf([]), NO_JUDGED_ROWS_REASON);
  // Positive control: one judged row on the same head lifts the floor.
  assert.equal(reasonOf([...previewsOnly, job("check")]), null);
});

test("AC-5 a CANCELLED fossil is forgiven by a green sibling run, and condemned without one", () => {
  // Measured on real heads: `cancel-in-progress` leaves a permanent
  // CANCELLED row beside its successor's SUCCESS row under one workflow.
  const successor = job("commitlint", "SUCCESS", { workflow: "PR title", run: 32606007794 });
  const fossil = job("commitlint", "CANCELLED", { workflow: "PR title", run: 32606007000 });
  const forgiven = [...GREEN_HEAD, fossil, successor];
  assert.equal(reasonOf(forgiven), null);
  // The SAME fixture minus the successor's row — the negative control the draft
  // measured against the gate.
  const orphaned = [...GREEN_HEAD, fossil];
  assert.equal(reasonOf(orphaned), `has ${FAILING_CHECKS_REASON} [commitlint]`);
});

// The second fossil kind (ADR-0007), on the sibling-layer read. A FAILED
// row is forgiven by a LATER successful run of its workflow, placed by the run
// id inside `detailsUrl`; the same rows with the ids reversed stay red, and a
// forgiven FAILED row under a REQUIRED name is no hold (GitHub reads the newest
// suite, so there is nothing to repaint).
test("a FAILED fossil is forgiven by a LATER success run of its workflow, and condemned by an earlier one", () => {
  const failed = (run) => job("commitlint", "FAILURE", { workflow: "PR title", run });
  const success = (run) => job("commitlint", "SUCCESS", { workflow: "PR title", run });
  assert.equal(reasonOf([...GREEN_HEAD, failed(40313562211), success(40313742814)]), null);
  assert.equal(
    reasonOf([...GREEN_HEAD, success(40313562211), failed(40313742814)]),
    `has ${FAILING_CHECKS_REASON} [commitlint]`,
  );
  // Another workflow's later success, and a later run that only skipped, forgive
  // nothing — the rule's own negatives, seen through the rollup adapter.
  assert.equal(
    reasonOf([
      ...GREEN_HEAD,
      failed(40313562211),
      job("commitlint", "SUCCESS", { workflow: "CI", run: 40313742814 }),
    ]),
    `has ${FAILING_CHECKS_REASON} [commitlint]`,
  );
  assert.equal(
    reasonOf([
      ...GREEN_HEAD,
      failed(40313562211),
      job("commitlint", "SKIPPED", { workflow: "PR title", run: 40313742814 }),
    ]),
    `has ${FAILING_CHECKS_REASON} [commitlint]`,
  );
  // The rollup-only `success` is derived: a later run whose rows are ALL skipped
  // concluded `skipped`, which forgives a CANCELLED row (ADR-0007) and not this.
  const cancelled = job("commitlint", "CANCELLED", { workflow: "PR title", run: 40313562211 });
  const skippedLater = job("commitlint", "SKIPPED", { workflow: "PR title", run: 40313742814 });
  assert.equal(reasonOf([...GREEN_HEAD, cancelled, skippedLater]), null);
  // Under a REQUIRED name the forgiven FAILED row is green, not a hold.
  assert.equal(
    layerChecksVerdictOf([...GREEN_HEAD, failed(40313562211), success(40313742814)], {
      requiredContexts: new Set(["commitlint"]),
    }),
    null,
  );
});

test("AC-6 the two reasons are spelled exactly as automerge-gate.mjs prints them", () => {
  const gate = readFileSync(GATE, "utf8");
  const failingSkipCall = `skip("${FAILING_CHECKS_REASON}")`;
  const pendingSkipCall = `skip("${CHECKS_PENDING_REASON}")`;
  assert.ok(gate.includes(failingSkipCall), "gate lost its failing word");
  assert.ok(gate.includes(pendingSkipCall), "gate lost its pending word");
  // The order is the GATE's, read off it: a head carrying both must get one
  // answer from both instruments.
  assert.ok(
    gate.indexOf(failingSkipCall) < gate.indexOf(pendingSkipCall),
    "the gate now tests pending before failing — R4 no longer matches it",
  );
});

/** One layer entry as the batched `--jq` projection prints it, `total` included. */
const entry = (pr, rows) => ({ pr, rows, total: rows.length });
const projected = (entries) => JSON.stringify(entries);
const ONE_LAYER = [entry(11, GREEN_HEAD)];

function assertProjectedShapeAccepted() {
  assert.deepEqual(parseLayerRollups(projected(ONE_LAYER)), ONE_LAYER);
  assert.deepEqual(parseLayerRollups("[]"), []);
  assert.equal(
    parseLayerRollups(projected(Array.from({ length: MAX_LAYERS }, (_, i) => entry(i + 1, []))))
      .length,
    MAX_LAYERS,
  );
}

function assertCiClausesStayClear() {
  const ci = [
    reasonOf([job("check", "FAILURE")]),
    reasonOf([job("check", null, { status: "QUEUED" })]),
    reasonOf([]),
  ];
  for (const clause of ci) {
    assert.notEqual(clause, LAYER_ROLLUPS_UNREADABLE_REASON);
    assert.notEqual(clause, LAYERS_UNREADABLE_REASON);
  }
}

test("AC-7 anything that is not the projected shape reads as unreadable", () => {
  const UNREADABLE = [
    ["not a string", 42],
    ["an empty string", ""],
    ["whitespace only", "   \n  "],
    ["prose", "gh: Not Found (HTTP 404)"],
    ["an error body", '{"message":"Not Found","status":"404"}'],
    ["a bare object", '{"pr":11,"rows":[]}'],
    ["an array of arrays", "[[1,2],[3,4]]"],
    ["an array of nulls", "[null]"],
    ["an entry with no pr", '[{"rows":[],"total":0}]'],
    ["an entry whose pr is a string", '[{"pr":"11","rows":[],"total":0}]'],
    ["an entry whose rows are not a list", '[{"pr":11,"rows":{},"total":0}]'],
    ["an entry with no total", '[{"pr":11,"rows":[]}]'],
    // The gate's own `fetched N, total_count=M`: a short rollup reads GREEN.
    ["a TRUNCATED rollup", '[{"pr":11,"rows":[],"total":37}]'],
    ["a total that overcounts the other way", '[{"pr":11,"rows":[{}],"total":0}]'],
    [
      "more layers than the valve allows",
      projected(Array.from({ length: MAX_LAYERS + 1 }, (_, i) => entry(i + 1, []))),
    ],
  ];
  for (const [what, payload] of UNREADABLE) {
    assert.equal(parseLayerRollups(payload), null, `${what}: fell open`);
  }
  // The accepting direction — the parser is not simply refusing everything.
  assertProjectedShapeAccepted();
  // Three observations, three words: a person holding the stack, a watcher blind
  // to the layer LIST, one blind to its CHECKS.
  assert.notEqual(LAYER_ROLLUPS_UNREADABLE_REASON, LAYERS_UNREADABLE_REASON);
  const CLAUSES = [
    layerHoldReason({ number: 11, draft: true }),
    layerHoldReason({ number: 11, labels: null }),
    layerHoldReason({ number: 11, labels: [{ name: "do-not-merge" }] }),
    layerHoldReason({ number: 11, labels: [] }),
    layerHoldReason({ number: 11, labels: [{ name: "claude-approved" }] }),
  ];
  // Anti-vacuity: every case above produced a clause, not a null.
  assert.ok(CLAUSES.every((clause) => typeof clause === "string" && clause !== ""));
  assert.ok(CLAUSES.includes(LABELS_UNREADABLE_REASON));
  for (const clause of CLAUSES) assert.notEqual(clause, LAYER_ROLLUPS_UNREADABLE_REASON);
  // …and the CI clauses stay clear of the words for an unreadable layer list and
  // for unreadable checks.
  assertCiClausesStayClear();
});

const layer = (number) => ({ number });
const RED = [job("check", "FAILURE")];
const PENDING = [job("db-int", null, { status: "IN_PROGRESS" })];

test("AC-8 the watched pull request is skipped, the LOWEST sibling is reported, a gap holds", () => {
  // The watched layer is the only red one, so skipping it leaves nothing to hold
  // on — the watcher's own boundary, made mechanical.
  assert.equal(
    stackChecksHoldReason({
      layers: [layer(11), layer(12)],
      payload: projected([entry(11, GREEN_HEAD), entry(12, RED)]),
      watchedPr: "12",
    }),
    null,
  );
  // Two non-green siblings: the BOTTOM one is the answer, because a stack merges
  // bottom-up. Pinned by pull request NUMBER, so a reversed walk is red.
  const lowest = stackChecksHoldReason({
    layers: [layer(11), layer(13), layer(12)],
    payload: projected([entry(11, PENDING), entry(13, RED), entry(12, GREEN_HEAD)]),
    watchedPr: "12",
  });
  // `kind` is the CLASS the caller latches on, beside the clause it prints: a
  // row list that changes while CI spins up is not a new observation.
  assert.deepEqual(lowest, {
    pr: 11,
    reason: `has ${CHECKS_PENDING_REASON} [db-int]`,
    kind: CHECKS_PENDING_REASON,
  });
  // A layer the payload does not carry: projection and layer list disagree.
  assert.deepEqual(
    stackChecksHoldReason({
      layers: [layer(11), layer(12)],
      payload: projected([entry(12, GREEN_HEAD)]),
      watchedPr: "12",
    }),
    {
      pr: 11,
      reason: LAYER_ROLLUPS_UNREADABLE_REASON,
      kind: LAYER_ROLLUPS_UNREADABLE_REASON,
    },
  );
  // An unreadable payload holds before any layer is walked at all.
  assert.deepEqual(stackChecksHoldReason({ layers: [layer(11)], payload: "gh: HTTP 500" }), {
    pr: null,
    reason: LAYER_ROLLUPS_UNREADABLE_REASON,
    kind: LAYER_ROLLUPS_UNREADABLE_REASON,
  });
  // Positive control for the whole walk: every sibling green answers null.
  assert.equal(
    stackChecksHoldReason({
      layers: [layer(11), layer(12)],
      payload: projected([entry(11, GREEN_HEAD), entry(12, GREEN_HEAD)]),
      watchedPr: "12",
    }),
    null,
  );
  // watch-pr.mjs omits the watched PR from the query. Skip it before
  // lookup or its missing entry will hold the whole stack.
  assert.equal(
    stackChecksHoldReason({
      layers: [layer(11), layer(12)],
      payload: projected([entry(11, GREEN_HEAD)]),
      watchedPr: "12",
    }),
    null,
  );
});

test("AC-9 the module starts no subprocess and reads no environment", () => {
  const source = readFileSync(MODULE, "utf8");
  // The import set as a CLOSED WORLD — and read WITHOUT lexing the file. A
  // hand-written reader of JavaScript fails OPEN on the forms it does not know:
  // the words of a doc comment, `"/*"` inside a STRING, a REGEX literal such as
  // `/[/*]/`. ADR-0190 is the standing answer to that pattern: a formal language
  // is read by its own parser. This pin needs none, because it does not parse.
  // A STATIC import is a line beginning `import ` at column zero — prettier and
  // biome guarantee that shape, and nothing else in a formatted file starts
  // that way (a comment starts `//` or `*`, and an indented line is not at
  // column zero). Pinning those lines by identity closes the world: any added
  // import, under any specifier, computed or not, is a new line here and is red.
  // The identity is also what makes an empty, wrong or truncated read red.
  const importLines = source.split("\n").filter((line) => line.startsWith("import "));
  assert.deepEqual(importLines, [
    'import { APPROVED_LABEL, isMergeHoldJob } from "./approval-convention.mjs";',
    'import { isDeployPreview } from "./deploy-preview.mjs";',
    'import { NO_JUDGED_ROWS_REASON, hasNoJudgedRows, isJudgedRow } from "./judged-rows.mjs";',
    'import { SUPERSEDING_CONCLUSIONS, supersedeCancelled } from "./supersede-cancelled.mjs";',
  ]);
  // Match the word `import`, optional whitespace and `(` in the raw source.
  // This catches computed module names and also rejects matches in prose.
  assert.doesNotMatch(source, /\bimport\s*\(/, "layer-checks.mjs takes a dynamic import");
  // The one door neither pin reaches — the global fetch — named rather than
  // implied, because the module's invariant is that the CALLER fetches. It is a spelling
  // ban and it bans that spelling: `const grab = fetch;` is a measured residue.
  assert.ok(!source.includes("fetch("), "layer-checks.mjs reaches the network itself");
  // The call spellings stay beside the set because a named ban reads in the
  // failure message, and because `process` is not an import at all. The reach,
  // stated rather than assumed: `process.env` is pinned here, and `process`
  // under any other spelling (`const { env } = process;`) is outside it. No
  // other test turns red on either one: planted into the verdict function, the
  // subprocess, the environment read, a file read, the global fetch and a
  // dynamic import all leave the watcher's tests green (measured).
  const FORBIDDEN = ["child_process", "execFileSync", "spawnSync", ["process", "env"].join(".")];
  for (const token of FORBIDDEN) {
    assert.ok(!source.includes(token), `layer-checks.mjs reaches for ${token}`);
  }
});

function assertCompositePassesSetThrough(ackedRed, acknowledged) {
  const layers = [{ number: 11 }, { number: 12 }, { number: 13 }];
  const payload = JSON.stringify([
    { pr: 11, rows: ackedRed, total: 2 },
    { pr: 13, rows: [job("check"), job("sbom-scan", "FAILURE"), job("lint", "FAILURE")], total: 3 },
  ]);
  assert.deepEqual(stackChecksHoldReason({ layers, payload, watchedPr: 12, acknowledged }), {
    pr: 13,
    kind: FAILING_CHECKS_REASON,
    reason: "has failing checks [lint]",
  });
  assert.deepEqual(stackChecksHoldReason({ layers, payload, watchedPr: 12 }), {
    pr: 11,
    kind: FAILING_CHECKS_REASON,
    reason: "has failing checks [sbom-scan]",
  });
}

test("AC-10 `acknowledged` forgives a sibling's COMPLETED red by name, and nothing else", () => {
  const acknowledged = new Set(["sbom-scan"]);
  const ackedRed = [job("check"), job("sbom-scan", "FAILURE")];
  // Forgiven by name: the head reads green modulo the set…
  assert.equal(reasonOf(ackedRed, { acknowledged }), null);
  // …and the SAME rows without the option hold exactly as today (positive control).
  assert.equal(reasonOf(ackedRed), "has failing checks [sbom-scan]");
  assert.equal(reasonOf(ackedRed, {}), "has failing checks [sbom-scan]");
  // A pending row keeps holding whatever its name: the stack has not settled.
  assert.deepEqual(
    layerChecksVerdictOf([job("check"), job("sbom-scan", null, { status: "IN_PROGRESS" })], {
      acknowledged,
    }),
    { kind: CHECKS_PENDING_REASON, reason: "has checks pending [sbom-scan]" },
  );
  // An acknowledged row is still a judged row: alone on a head it lifts the floor
  // rather than reading as `no checks yet`.
  assert.equal(reasonOf([job("sbom-scan", "FAILURE")], { acknowledged }), null);
  assert.equal(reasonOf([], { acknowledged }), NO_JUDGED_ROWS_REASON);
  // A red under any OTHER name holds, and the clause names only that one.
  assert.equal(
    reasonOf([...ackedRed, job("lint", "FAILURE")], { acknowledged }),
    "has failing checks [lint]",
  );
  // Anything that is not a Set forgives nothing — fail-closed.
  for (const notASet of [["sbom-scan"], "sbom-scan", { has: () => true }, null]) {
    assert.equal(
      reasonOf(ackedRed, { acknowledged: notASet }),
      "has failing checks [sbom-scan]",
      String(notASet),
    );
  }
  // …and the composite passes the set through to every sibling.
  assertCompositePassesSetThrough(ackedRed, acknowledged);
});

function assertPositiveControls(head, fossil, required) {
  assert.equal(layerChecksVerdictOf(head), null);
  assert.equal(layerChecksVerdictOf(head, { requiredContexts: null }), null);
  assert.equal(layerChecksVerdictOf(head, { requiredContexts: ["mutation"] }), null);
  assert.equal(layerChecksVerdictOf(head, { requiredContexts: new Set(["vrt"]) }), null);
  assert.deepEqual(layerChecksVerdictOf([job("check"), fossil], { requiredContexts: required }), {
    kind: FAILING_CHECKS_REASON,
    reason: "has failing checks [mutation]",
  });
}

function assertTwoNamesOnOneLayer(twoFossils, required) {
  assert.deepEqual(layerChecksVerdictOf(twoFossils, { requiredContexts: required }).names, [
    "dco",
    "mutation",
  ]);
  assert.equal(
    cancelledRequiredClause(11, ["dco", "mutation"]),
    "cancelled required row on #11: dco (+1 more)",
  );
  assert.equal(cancelledRequiredClause(11, ["dco"]), "cancelled required row on #11: dco");
}

test("a forgiven CANCELLED row whose name is REQUIRED is a hold of its own kind, named", () => {
  const required = new Set(["mutation", "dco", "check"]);
  // The shape ADR-0007 records: `mutation.yml` ran twice on one head, one run was
  // cancelled, the other is green — the gate forgives the fossil, GitHub reads
  // it as the newest row and refuses the stack merge on it.
  const fossil = job("mutation", "CANCELLED", { workflow: "Mutation", run: 1 });
  const sibling = job("mutation", "SUCCESS", { workflow: "Mutation", run: 2 });
  const head = [job("check"), fossil, sibling];
  assert.deepEqual(layerChecksVerdictOf(head, { requiredContexts: required }), {
    kind: CANCELLED_REQUIRED_REASON,
    reason: "cancelled required row: mutation",
    names: ["mutation"],
  });
  // Positive controls, one field of difference each. No set: the pre-existing
  // green (the silence this kind exists to end). A name GitHub does not
  // require: green — that row cannot be the rejection's cause. No green
  // sibling: the gate's own word, `failing checks`, exactly as before.
  assertPositiveControls(head, fossil, required);
  // The gate's two kinds come first: a red or a running row on the same head
  // is what the layer says, since the fossil only matters once the rest is green.
  assert.equal(
    layerChecksVerdictOf([...head, job("lint", "FAILURE")], { requiredContexts: required }).kind,
    FAILING_CHECKS_REASON,
  );
  assert.equal(
    layerChecksVerdictOf([...head, job("e2e", null, { status: "IN_PROGRESS" })], {
      requiredContexts: required,
    }).kind,
    CHECKS_PENDING_REASON,
  );
  // Two names on one layer: sorted, the first spoken, the rest counted.
  const twoFossils = [
    ...head,
    job("dco", "CANCELLED", { workflow: "DCO", run: 3 }),
    job("dco", "SUCCESS", { workflow: "DCO", run: 4 }),
  ];
  assertTwoNamesOnOneLayer(twoFossils, required);
  // The composite names the LAYER in the clause and reports the lowest one.
  const layers = [{ number: 11 }, { number: 12 }, { number: 13 }];
  const payload = JSON.stringify([
    { pr: 11, rows: twoFossils, total: twoFossils.length },
    { pr: 13, rows: head, total: head.length },
  ]);
  assert.deepEqual(
    stackChecksHoldReason({ layers, payload, watchedPr: 12, requiredContexts: required }),
    {
      pr: 11,
      kind: CANCELLED_REQUIRED_REASON,
      reason: "cancelled required row on #11: dco (+1 more)",
    },
  );
  // Without the required names, the same stack reads clear.
  assert.equal(stackChecksHoldReason({ layers, payload, watchedPr: 12 }), null);
  // The kind is what the watcher's latch compares, and it is neither of the gate's.
  assert.notEqual(CANCELLED_REQUIRED_REASON, FAILING_CHECKS_REASON);
  assert.notEqual(CANCELLED_REQUIRED_REASON, CHECKS_PENDING_REASON);
});
