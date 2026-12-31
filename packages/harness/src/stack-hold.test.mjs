// Acceptance tests for stack-hold.mjs (docs/decisions/0150): the layer rule the
// whole-stack merge driver and the pull-request watcher share — which rows
// belong to a stack, which single layer holds it, when the open run is
// structurally unusable, and what an unreadable list answers. Pure functions, so
// every case here is a value in and a value out; the two callers' behaviour is
// pinned in their own files.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { APPROVED_LABEL } from "./approval-convention.mjs";
import { closureFile, closureFiles } from "./closure-fixture.mjs";
import {
  EMPTY_MERGED_LAYER_CLAUSE,
  LABELS_UNREADABLE_REASON,
  LAYERS_UNREADABLE_REASON,
  MAX_PAGES,
  MEMBERSHIP_LIST_UNREADABLE_REASON,
  MEMBERSHIP_MALFORMED_REASON,
  MEMBERSHIP_ROW_MISSING_REASON,
  OPEN_PULLS_PER_PAGE,
  OPEN_PULLS_TRUNCATED_REASON,
  emptyMergedDiff,
  gapPositions,
  headOpenPullsPath,
  layerHoldReason,
  layerRunReason,
  openPullsTruncated,
  parseOpenPullsPage,
  selectStackLayers,
  stackHoldReason,
  stackMembership,
} from "./stack-hold.mjs";

// A row in the shape both callers hand the rule: the merge driver's raw REST
// row, and the watcher's `--jq` projection of the same fields.
const layer = (
  number,
  position,
  { size = 2, stack = 7, draft = false, labels = [APPROVED_LABEL], sha = "cafe" } = {},
) => ({
  number,
  draft,
  labels: labels.map((name) => ({ name })),
  head: { sha },
  stack: { number: stack, size, position },
});

/** One page of the open-pull-request list, as the `--jq` projection prints it. */
const page = (rows) => `${JSON.stringify(rows)}\n`;

test("selectStackLayers keeps one stack's rows in position order and drops everything else", () => {
  const rows = [
    layer(58, 2),
    { number: 99, stack: null }, // an unstacked PR
    layer(70, 1, { stack: 8 }), // another stack entirely
    layer(57, 1),
    { number: 98 }, // no stack key at all
  ];
  // Identity, not a count: a filter that dropped the wrong row or a sort that
  // kept insertion order would both survive `length === 2`.
  assert.deepEqual(
    selectStackLayers(rows, 7).map((row) => row.number),
    [57, 58],
  );
  assert.deepEqual(
    selectStackLayers(rows, 8).map((row) => row.number),
    [70],
  );
  assert.deepEqual(selectStackLayers(rows, 9), []);
  assert.deepEqual(selectStackLayers("not a list", 7), []);
});

test("layerHoldReason names each hold with the clause the merge driver prints, and nothing when the layer is ready", () => {
  assert.equal(layerHoldReason(layer(57, 1)), null);
  // The strings themselves, by identity: they are the merge driver's own
  // wording, and the whole point of sharing them is that the two logs say the
  // same words about the same state. A regex would let either side drift.
  assert.equal(
    layerHoldReason(layer(57, 1, { draft: true })),
    "is a draft — mark it ready (gh pr ready 57)",
  );
  assert.equal(
    layerHoldReason(layer(57, 1, { labels: [APPROVED_LABEL, "do-not-merge"] })),
    'carries opt-out label "do-not-merge" (holds it and every layer above)',
  );
  assert.equal(layerHoldReason(layer(57, 1, { labels: [] })), `lacks ${APPROVED_LABEL}`);
  assert.equal(layerHoldReason(layer(57, 1, { sha: "" })), "has no head SHA");
  // All three opt-out spellings, case-insensitively — the label a human types is
  // not the label IaC created.
  for (const spelling of ["do-not-merge", "hold", "wip", "DO-NOT-MERGE", "Hold", "WIP"]) {
    assert.equal(
      layerHoldReason(layer(57, 1, { labels: [APPROVED_LABEL, spelling] })),
      `carries opt-out label "${spelling}" (holds it and every layer above)`,
      spelling,
    );
  }
  // Draft outranks opt-out outranks approval outranks head SHA: the first
  // reason found is the one reported, same order as the driver's skips.
  assert.equal(
    layerHoldReason(layer(57, 1, { draft: true, labels: ["hold"], sha: "" })),
    "is a draft — mark it ready (gh pr ready 57)",
  );
});

test("an unreadable label array holds in its own words", () => {
  // `[]` for a non-list would read as "no opt-out label and no approval": a
  // hold for the wrong reason, named as if the row were legible.
  for (const labels of [null, undefined, "do-not-merge", { name: "hold" }, 7]) {
    const row = { number: 57, draft: false, labels, head: { sha: "cafe" }, stack: {} };
    assert.equal(layerHoldReason(row), LABELS_UNREADABLE_REASON, JSON.stringify(labels));
  }
  // Non-vacuity: a real list in the same shape is not held.
  assert.equal(layerHoldReason(layer(57, 1)), null);
});

test("a stack number that is not a number selects nothing instead of throwing", () => {
  // Both callers validate it first, so this is the pure function keeping its own
  // promise rather than a reachable bug: it must ANSWER, and the answer must
  // fall through to a hold.
  const rows = [{ number: 98 }, { number: 99 }];
  assert.deepEqual(selectStackLayers(rows, undefined), []);
  assert.deepEqual(selectStackLayers(rows, "7"), []);
  assert.equal(
    layerRunReason(selectStackLayers(rows, undefined), 2),
    "no open layers found for the stack",
  );
});

test("layerRunReason refuses an empty set, a gap, and a run that stops below the top", () => {
  assert.equal(layerRunReason([layer(57, 1), layer(58, 2)], 2), null);
  // A stack whose bottom layers already merged: the run starts above 1 and is
  // still contiguous to the top, which is the normal mid-merge state.
  assert.equal(layerRunReason([layer(58, 2), layer(59, 3)], 3), null);
  assert.equal(layerRunReason([], 2), "no open layers found for the stack");
  assert.equal(layerRunReason("not a list", 2), "no open layers found for the stack");
  assert.equal(
    layerRunReason([layer(57, 1, { size: 3 }), layer(59, 3, { size: 3 })], 3),
    "open layers are not a contiguous run to the top (positions [1,3], size 3)",
  );
  assert.equal(
    layerRunReason([layer(57, 1, { size: 3 }), layer(58, 2, { size: 3 })], 3),
    "open layers are not a contiguous run to the top (positions [1,2], size 3)",
  );
});

function assertNoGapsWhenUnreadable() {
  assert.deepEqual(gapPositions([], 3), []);
  assert.deepEqual(gapPositions("not a list", 3), []);
  assert.deepEqual(gapPositions([{ stack: { position: "x" } }], 3), []);
  assert.deepEqual(gapPositions([layer(57, 1)], "not a size"), []);
}

test("gapPositions names every hole above the lowest open layer, missing top included", () => {
  // The empty-diff accident's aftermath (ADR-0150): open 1..3 of 4 — the auto-merged top IS the gap.
  assert.deepEqual(
    gapPositions(
      [layer(55, 1, { size: 4 }), layer(56, 2, { size: 4 }), layer(57, 3, { size: 4 })],
      4,
    ),
    [4],
  );
  // A mid-run hole, and a hole plus a missing top.
  assert.deepEqual(gapPositions([layer(55, 1, { size: 3 }), layer(57, 3, { size: 3 })], 3), [2]);
  assert.deepEqual(gapPositions([layer(55, 1, { size: 4 }), layer(57, 3, { size: 4 })], 4), [2, 4]);
  // Bottom layers that merged legitimately are NOT gaps.
  assert.deepEqual(gapPositions([layer(58, 2, { size: 3 }), layer(59, 3, { size: 3 })], 3), []);
  assert.deepEqual(gapPositions([layer(57, 1), layer(58, 2)], 2), []);
  // No open anchor, or nothing readable, answers [] — complete convergence is
  // verify-stack-sync's net, at the sync itself.
  assertNoGapsWhenUnreadable();
});

function assertUnmergedIsDifferentPhenomenon() {
  assert.equal(emptyMergedDiff({ merged: false, additions: 0, deletions: 0 }), false);
  assert.equal(emptyMergedDiff({}), false);
  assert.equal(emptyMergedDiff(null), false);
}

test("emptyMergedDiff answers the accident shape, and unreadable counters answer null — never a verdict", () => {
  assert.equal(emptyMergedDiff({ merged: true, additions: 0, deletions: 0 }), true);
  assert.equal(emptyMergedDiff({ merged: true, additions: 3, deletions: 1 }), false);
  // Closed without merge, or still open: a different phenomenon, not this one.
  assertUnmergedIsDifferentPhenomenon();
  // merged but the counters are unreadable: the caller must print undetermined.
  assert.equal(emptyMergedDiff({ merged: true }), null);
  assert.equal(emptyMergedDiff({ merged: true, additions: "0", deletions: 0 }), null);
  // The clause is one spelling, shared with the driver's print.
  assert.equal(
    EMPTY_MERGED_LAYER_CLAUSE,
    "a middle layer marked merged on an empty diff — its content has not reached main",
  );
});

function assertMaxPagesCap() {
  const full = page(Array.from({ length: 3 }, (_, index) => ({ number: index })));
  assert.notEqual(parseOpenPullsPage(full.repeat(MAX_PAGES)), null);
  assert.equal(parseOpenPullsPage(full.repeat(MAX_PAGES + 1)), null);
}

test("parseOpenPullsPage passes a page of rows and calls everything else unreadable", () => {
  assert.deepEqual(parseOpenPullsPage(page([{ number: 57 }])), [{ number: 57 }]);
  // Multiple pages concatenate in order, which is what `--paginate` prints.
  assert.deepEqual(parseOpenPullsPage(`${page([{ number: 57 }])}${page([{ number: 58 }])}`), [
    { number: 57 },
    { number: 58 },
  ]);
  // One page holding zero rows is a real observation and parses; it is
  // layerRunReason's job to refuse it structurally.
  assert.deepEqual(parseOpenPullsPage(page([])), []);
  for (const unreadable of [
    "", // no page at all — the caller is itself an open PR, so this is no list
    "   \n\n",
    '{"message":"Not Found"}', // the 404 body `gh` prints to STDOUT
    "gh: could not resolve to a Repository", // prose from a wrapper that exited 0
    "null",
    "[[{}]]", // a nested array, not a page of rows
    "[3]", // a page of numbers
    "[null]",
    undefined,
    42,
  ]) {
    assert.equal(parseOpenPullsPage(unreadable), null, JSON.stringify(unreadable));
  }
  // A read wider than this rule will vouch for. `MAX_PAGES` full pages is the
  // most it accepts; one more page and the list stops being evidence.
  assertMaxPagesCap();
});

test("stackHoldReason reports the lowest holding sibling, by real PR number", () => {
  const stack = { number: 7, size: 3 };
  const held = page([
    layer(57, 1, { size: 3, labels: [APPROVED_LABEL, "do-not-merge"] }),
    layer(58, 2, { size: 3 }),
    layer(59, 3, { size: 3, draft: true }),
  ]);
  assert.deepEqual(stackHoldReason({ pages: held, stack, watchedPr: 58 }), {
    pr: 57,
    reason: 'carries opt-out label "do-not-merge" (holds it and every layer above)',
  });
  // Every layer clear: no hold, which is what lets a caller declare a stall.
  const clear = page([
    layer(57, 1, { size: 3 }),
    layer(58, 2, { size: 3 }),
    layer(59, 3, { size: 3 }),
  ]);
  assert.equal(stackHoldReason({ pages: clear, stack, watchedPr: 58 }), null);
});

test("stackHoldReason never explains the WATCHED pull request's own state", () => {
  // A self-hold is already in the watcher's merge condition and already in its
  // log (`labels=[…]`), so reaching this rule means self is clear — and a rule
  // that answered for self would report a hold the caller placed on itself.
  const stack = { number: 7, size: 2 };
  const rows = page([layer(57, 1, { labels: [APPROVED_LABEL, "hold"] }), layer(58, 2)]);
  assert.equal(stackHoldReason({ pages: rows, stack, watchedPr: 57 }), null);
  assert.deepEqual(stackHoldReason({ pages: rows, stack, watchedPr: 58 }), {
    pr: 57,
    reason: 'carries opt-out label "hold" (holds it and every layer above)',
  });
});

function assertStructuralRefusalWording(stack) {
  const gap = page([layer(57, 1, { size: 3 }), layer(59, 3, { size: 3 })]);
  assert.deepEqual(stackHoldReason({ pages: gap, stack: { number: 7, size: 3 }, watchedPr: 59 }), {
    pr: null,
    reason: "open layers are not a contiguous run to the top (positions [1,3], size 3)",
  });
  assert.deepEqual(stackHoldReason({ pages: page([]), stack, watchedPr: 58 }), {
    pr: null,
    reason: "no open layers found for the stack",
  });
}

test("an unreadable list, and a list without the watched PR, hold under their OWN reason word", () => {
  const stack = { number: 7, size: 2 };
  const clear = page([layer(57, 1), layer(58, 2)]);
  // The gh call failed: the caller passes null.
  assert.deepEqual(stackHoldReason({ pages: null, stack, watchedPr: 58 }), {
    pr: null,
    reason: LAYERS_UNREADABLE_REASON,
  });
  assert.deepEqual(stackHoldReason({ pages: "gh: HTTP 500", stack, watchedPr: 58 }), {
    pr: null,
    reason: LAYERS_UNREADABLE_REASON,
  });
  // The one row this rule can verify against its own arguments is absent, so
  // nothing else in the list is evidence either.
  assert.deepEqual(stackHoldReason({ pages: clear, stack, watchedPr: 99 }), {
    pr: null,
    reason: LAYERS_UNREADABLE_REASON,
  });
  // Structural refusals keep the driver's wording and are NOT the unreadable
  // word: "this list is broken" and "I could not read a list" are different
  // things to tell a reader, and only one of them has a person behind it.
  assertStructuralRefusalWording(stack);
  // And every hold clause a PERSON can cause is distinct from the unreadable
  // word, by identity, so a caller printing either one cannot borrow the other's
  // vocabulary.
  const humanClauses = [
    LABELS_UNREADABLE_REASON,
    layerHoldReason(layer(57, 1, { draft: true })),
    layerHoldReason(layer(57, 1, { labels: [APPROVED_LABEL, "do-not-merge"] })),
    layerHoldReason(layer(57, 1, { labels: [] })),
    layerHoldReason(layer(57, 1, { sha: "" })),
  ];
  assert.equal(humanClauses.includes(LAYERS_UNREADABLE_REASON), false);
  assert.equal(new Set(humanClauses).size, humanClauses.length);
});

function assertWalkFoundOptOutFiles(walked) {
  assert.notEqual(walked.length, 0, "the walk found no scripts at all");
  // `test-lanes.mjs` is public-only and stays in `scripts/`, so the
  // walk has to reach that directory too; the other three are package members.
  for (const required of [
    "stack-hold.mjs",
    "watch-pr.mjs",
    "automerge-stack.mjs",
    "test-lanes.mjs",
  ]) {
    assert.equal(walked.includes(required), true, `${required} was not walked`);
  }
}

test("the opt-out label spelling lives in exactly one file in the closure", () => {
  // The detector is ORDER-INDEPENDENT, and it matches a whole alternation BRANCH
  // rather than a substring. Both halves were measured. A substring needle finds
  // only the alternation written in the order this file happens to spell it, so a
  // reintroduced literal with the words reordered — or a subset of them — walks
  // straight past it. But a substring needle also FIRES on `placeholder`,
  // `threshold`, `stakeholder`, `household`, `withhold` and `wipe`, so the next
  // person to write an unrelated `/^(placeholder|…)$/i` inherits this test's red.
  // Anchoring each word between `(`, `|` and `)` catches every order and every
  // subset while an unrelated word that merely CONTAINS one is not a match, and
  // neither is a bare label name in fixture data.
  //
  // It is the only guard on the merge driver's side: a driver that drops `hold`
  // and `wip` from the layers it holds (`/^(hold|wip)$/i` filtered out before
  // `layerHoldReason`) leaves every behaviour test green; only the watcher's AC-7
  // turns red on the same subset, and only on the watcher (measured).
  //
  // This file is dropped from the walk by its own path. The fragments are what
  // keep a verbatim replace-all over the label name from rewriting the ban into
  // vacuity.
  const optOutLiteral = new RegExp(
    `/\\^\\((?:\\?:)?(?:[^)|]*\\|)*(${"do-not-"}merge|hold|wip)(?:\\|[^)|]*)*\\)\\$/i`,
  );
  const closure = closureFiles();
  const walked = [...closure.keys()]
    .filter((name) => name.endsWith(".mjs"))
    .filter((name) => closure.get(name) !== fileURLToPath(import.meta.url))
    .sort();
  // Anti-vacuity: the walk found files, and it found the files this claim is
  // ABOUT (a member of each of the closure's two directories among them).
  assertWalkFoundOptOutFiles(walked);
  assert.deepEqual(
    walked.filter((name) => optOutLiteral.test(readFileSync(closureFile(name, closure), "utf8"))),
    // Spelled beside the approval label, which every reader of either imports;
    // `stack-hold.mjs` re-exports it for the readers that came through it.
    ["approval-convention.mjs"],
  );
});

test("openPullsTruncated answers true only for a read that ENDED at the cap on a full page", () => {
  // AC-1. The table is the whole rule: the cap alone proves nothing (a list can
  // legitimately finish on the last allowed page) and a full page alone proves
  // nothing (any page below the cap is followed by another request). Only the
  // conjunction is the state where a well-formed list is not the whole list.
  const shortPageRowCount = OPEN_PULLS_PER_PAGE - 1;
  for (const [pages, lastPageRowCount, expected, why] of [
    [MAX_PAGES, OPEN_PULLS_PER_PAGE, true, "the cap reached with a full page"],
    [MAX_PAGES, shortPageRowCount, false, "the cap reached, last page short"],
    [MAX_PAGES - 1, OPEN_PULLS_PER_PAGE, false, "a full page below the cap ends the read"],
    [1, 0, false, "one empty page — layerRunReason's refusal, not this one"],
    [0, 0, false, "no page at all — parseOpenPullsPage's refusal, not this one"],
    [MAX_PAGES, 0, false, "the cap reached on an empty page"],
    [1, shortPageRowCount, false, "a single short page is a complete read"],
    // Neither bound is an equality: a caller that overshot either one is in the
    // same state, and reading `=== ` there would answer false for a WIDER read
    // than the one this rule already refuses.
    [MAX_PAGES + 1, OPEN_PULLS_PER_PAGE, true, "past the cap"],
    [MAX_PAGES, OPEN_PULLS_PER_PAGE + 1, true, "a page wider than asked for"],
  ]) {
    assert.equal(
      openPullsTruncated(pages, lastPageRowCount),
      expected,
      `${pages}/${lastPageRowCount} — ${why}`,
    );
  }
  // An input this rule cannot read answers in the direction that HOLDS — the
  // same promise selectStackLayers keeps for a non-numeric stack number. Both
  // arguments are derived from the read itself, so no caller can reach these.
  for (const unreadable of [undefined, null, "20", 19.5, Number.NaN, [], {}]) {
    assert.equal(
      openPullsTruncated(unreadable, OPEN_PULLS_PER_PAGE),
      true,
      `pages=${String(unreadable)}`,
    );
    assert.equal(openPullsTruncated(MAX_PAGES, unreadable), true, `rows=${String(unreadable)}`);
  }
});

test("the truncation clause is its own word — not either query-failure, not the unreadable one", () => {
  // AC-3's half that belongs to the rule rather than to the driver's log. A
  // failed query returned NOTHING and a truncated one returned SOMETHING, so a
  // reader holding only the log has to be able to tell them apart; identity
  // against the driver's two existing clauses is what fixes that.
  const driverQueryFailures = [
    "query failed (open pull request list)",
    "query failed (malformed open pull request list)",
  ];
  for (const clause of [
    ...driverQueryFailures,
    LAYERS_UNREADABLE_REASON,
    LABELS_UNREADABLE_REASON,
  ]) {
    assert.notEqual(OPEN_PULLS_TRUNCATED_REASON, clause);
  }
  // …and it is not merely DIFFERENT, it carries the distinguishing word. A
  // clause that read `query failed (open pull request list truncated)` would
  // pass the identity check above while telling the log reader the read failed.
  assert.doesNotMatch(OPEN_PULLS_TRUNCATED_REASON, /query failed/);
  assert.match(OPEN_PULLS_TRUNCATED_REASON, /truncated/);
  // The numbers come from the constants, so a cap that moves cannot leave the
  // sentence claiming the old one.
  assert.match(OPEN_PULLS_TRUNCATED_REASON, new RegExp(`${MAX_PAGES}-page cap`));
  assert.match(OPEN_PULLS_TRUNCATED_REASON, new RegExp(`${OPEN_PULLS_PER_PAGE}-row page`));
});

test("both open-list readers ask for the shared page size, and only stack-hold.mjs declares it", () => {
  // AC-6. This endpoint has two ENUMERATING readers that judge from the whole
  // list — the merge driver acts on it and the watcher reports on it — so a
  // page size spelled per-reader moves one side's truncation cap and not the
  // other's, which is precisely the asymmetry the shared constant closed. No behaviour test
  // sees that: both readers' gh stubs ignore `per_page` and always answer full
  // pages, so a reader asking for 50 rows, or taking a second `OPEN_PULLS_PER_PAGE`
  // declared in another module, passes every driver and watcher test (measured).
  // A different page CAP, truncation predicate or truncation reason in the
  // driver is red in `automerge-stack.test.mjs`'s AC-2/3/5 and AC-4 (measured),
  // so this pins the page size and nothing else.
  //
  // The detector is anchored on the ENDPOINT and never on the number: `100` is
  // a legitimate page size for other endpoints in both files. The query string
  // is matched whole and the open-list question is asked of it separately,
  // because parameter ORDER is not part of the spelling. Assembled with
  // `new RegExp` from strings instead of regex literals, so a quote inside a
  // pattern cannot be read as a string delimiter by a source sweep.
  const DQUOTE = '"';
  const DELIMITERS = ["`", DQUOTE, "'"].join("");
  const pullsUrl = new RegExp(`pulls\\?[^${DELIMITERS}\\n]*`, "g");
  const isOpenList = (url) => /[?&]state=open(?:&|$)/.test(url);
  const perPageInUrl = /[?&]per_page=([^&\s]+)/;
  const pageSizesIn = (text) =>
    [...text.matchAll(pullsUrl)]
      .map((match) => match[0])
      .filter(isOpenList)
      .map((url) => url.match(perPageInUrl)?.[1] ?? null);

  const closure = closureFiles();
  const read = (name) => readFileSync(closureFile(name, closure), "utf8");
  for (const reader of ["automerge-stack.mjs", "watch-pr.mjs"]) {
    assert.deepEqual(pageSizesIn(read(reader)), ["${OPEN_PULLS_PER_PAGE}"], reader);
  }
  const walked = [...closure.keys()]
    .filter((name) => /\.(mjs|ts)$/.test(name))
    .filter((name) => closure.get(name) !== fileURLToPath(import.meta.url));
  assert.deepEqual(
    walked.filter((name) => /^export const OPEN_PULLS_PER_PAGE\b/m.test(read(name))),
    ["stack-hold.mjs"],
  );
});

test("stackMembership reads a pull request's stack off its list row: stacked, unstacked or unreadable", () => {
  const row = (stack) => ({ number: 56, stack });
  const stack = { number: 7560, position: 1, size: 4, base: { ref: "main" } };
  // The measured shape (2026-12-15): the row carries the stack and its base.
  assert.deepEqual(stackMembership([{ number: 55 }, row(stack)], 56), {
    state: "stacked",
    stack: { number: 7560, position: 1, size: 4, base: { ref: "main" } },
  });
  // The number may arrive as the decimal string a command line hands over.
  assert.equal(stackMembership([row(stack)], "56").state, "stacked");
  // A row with no `stack` key, or `null`, is a pull request in no stack.
  assert.deepEqual(stackMembership([{ number: 56 }], 56), { state: "unstacked" });
  assert.deepEqual(stackMembership([row(null)], 56), { state: "unstacked" });
  // Not a list, or no row for the pull request: nothing here is evidence.
  for (const rows of [null, undefined, {}, "[]"]) {
    assert.deepEqual(stackMembership(rows, 56), {
      state: "unreadable",
      reason: MEMBERSHIP_LIST_UNREADABLE_REASON,
    });
  }
  assert.deepEqual(stackMembership([{ number: 55, stack }], 56), {
    state: "unreadable",
    reason: MEMBERSHIP_ROW_MISSING_REASON,
  });
  // A `stack` that is there but is not a stack: each condition alone.
  for (const malformed of [
    {},
    "7560",
    { ...stack, number: "7560" },
    { ...stack, number: 0 },
    { ...stack, number: 1.5 },
    { ...stack, position: undefined },
    { ...stack, position: 0 },
    { ...stack, size: -1 },
    { ...stack, position: 5, size: 4 },
  ]) {
    assert.deepEqual(
      stackMembership([row(malformed)], 56),
      { state: "unreadable", reason: MEMBERSHIP_MALFORMED_REASON },
      JSON.stringify(malformed),
    );
  }
  // A missing stack base is still a membership; the caller says it has no branch.
  assert.deepEqual(stackMembership([row({ number: 7, position: 2, size: 2 })], 56).stack.base, {
    ref: undefined,
  });
});

test("headOpenPullsPath asks the open list for one head branch, encoded, at the shared page size", () => {
  assert.equal(
    headOpenPullsPath("matchwire:feature/stack-head"),
    `pulls?state=open&head=matchwire%3Afeature%2Fstack-head&per_page=${OPEN_PULLS_PER_PAGE}`,
  );
  for (const label of [undefined, null, "", 42]) assert.equal(headOpenPullsPath(label), null);
});
