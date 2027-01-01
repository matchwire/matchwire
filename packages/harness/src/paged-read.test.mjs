// Acceptance tests for paged-read.mjs: the `total_count` envelope
// paging rule — pages concatenated in order, three ways to stop, and three ways
// to fail, every one of them a throw rather than a decision.
//
// These are the rule's UNIT tests, against an injected `api`. They are not the
// load-bearing instrument: what stops this rule from being quietly re-forked is
// that both drivers run it end to end through their own `gh` stubs and each
// refuses a short read in its own words (`automerge-gate.test.mjs`,
// `automerge-stack.test.mjs`). A private copy grown next door would leave every
// assertion in THIS file green.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { closureFile, closureFiles } from "./closure-fixture.mjs";
import { MAX_PAGES, PER_PAGE, PagedReadError, readPagedEnvelope } from "./paged-read.mjs";

function isPageOffEnd(pageNumber, pages) {
  return pageNumber < 1 || pageNumber > pages.length;
}

/**
 * An `api` that answers from a page table and records what it was asked for, so
 * a test can assert WHICH pages a read spent as well as what it returned.
 */
function fakeApi(pages) {
  const urls = [];
  const api = (url) => {
    urls.push(url);
    const pageNumber = Number(url.match(/[?&]page=(\d+)$/)?.[1]);
    // Indexed rather than defaulted with `??`, so a table entry of `null` is a
    // payload this api really answered with and not a page off the end.
    if (isPageOffEnd(pageNumber, pages)) return { total_count: 0, rows: [] };
    const payload = pages[pageNumber - 1];
    if (payload instanceof Error) throw payload;
    return payload;
  };
  return { api, urls };
}

const rows = (from, count) => Array.from({ length: count }, (_, index) => from + index);
const page = (total, values) => ({ total_count: total, rows: values });

test("pages are concatenated in order until the API's own count is reached", () => {
  const { api, urls } = fakeApi([page(5, rows(1, 3)), page(5, rows(4, 2))]);
  assert.deepEqual(readPagedEnvelope(api, "things?", "rows"), [1, 2, 3, 4, 5]);
  // The URL contract, which is half of what the callers' stubs answer against:
  // the base is used verbatim and the size and page number are appended in that
  // order, with the page number LAST.
  assert.deepEqual(urls, [
    `things?per_page=${PER_PAGE}&page=1`,
    `things?per_page=${PER_PAGE}&page=2`,
  ]);
});

test("a base ending in `&` is used verbatim too — the query is the caller's", () => {
  const { api, urls } = fakeApi([page(1, [1])]);
  assert.deepEqual(readPagedEnvelope(api, "runs?head_sha=abc&", "rows"), [1]);
  assert.deepEqual(urls, [`runs?head_sha=abc&per_page=${PER_PAGE}&page=1`]);
});

test("an empty page ends the read — and short of the count that is a partial read", () => {
  // The two halves are one state, so they are measured as one: stopping on an
  // empty page is what keeps a read from spending twenty requests on nothing,
  // and the identity below is what stops the rows it did collect from being
  // mistaken for all of them.
  const { api, urls } = fakeApi([page(9, rows(1, 4)), page(9, [])]);
  assert.throws(
    () => readPagedEnvelope(api, "things?", "rows"),
    (error) => {
      assert.equal(error.reason, "partial");
      assert.equal(error.fetched, 4);
      assert.equal(error.totalCount, 9);
      return true;
    },
  );
  assert.equal(urls.length, 2, "the read stopped at the empty page");
});

test("the count is taken from the FIRST page — a count that moves cannot move the target", () => {
  // A later page claiming more rows would otherwise walk the finish line along
  // with the read, which is the one shape where a partial read reports itself
  // complete.
  const { api } = fakeApi([page(2, rows(1, 2)), page(99, rows(3, 2))]);
  assert.deepEqual(readPagedEnvelope(api, "things?", "rows"), [1, 2]);
});

test("a page WIDER than the count still ends the read, and still has to match it", () => {
  const { api } = fakeApi([page(2, rows(1, 3))]);
  assert.throws(
    () => readPagedEnvelope(api, "things?", "rows"),
    (error) => error.reason === "partial" && error.fetched === 3 && error.totalCount === 2,
  );
});

test("the page cap bounds the read, and reaching it is not an answer", () => {
  // `MAX_PAGES` full pages against a count that needs one more: the read stops,
  // and stopping at the cap is refused exactly like stopping anywhere else short
  // of the count. Nothing here reads the cap as evidence.
  const pages = Array.from({ length: MAX_PAGES + 5 }, (_, index) =>
    page(MAX_PAGES * PER_PAGE + 1, rows(index * PER_PAGE + 1, PER_PAGE)),
  );
  const { api, urls } = fakeApi(pages);
  assert.throws(
    () => readPagedEnvelope(api, "things?", "rows"),
    (error) => error.reason === "partial" && error.fetched === MAX_PAGES * PER_PAGE,
  );
  assert.equal(urls.length, MAX_PAGES);
});

test("a read that ends exactly on the cap with the count reached is complete", () => {
  // The positive control for the test above: same page count, a count the rows
  // actually reach. Without it, "the cap was hit" and "the read was short" are
  // not distinguishable from the refusal alone.
  const pages = Array.from({ length: MAX_PAGES }, (_, index) =>
    page(MAX_PAGES * PER_PAGE, rows(index * PER_PAGE + 1, PER_PAGE)),
  );
  const { api, urls } = fakeApi(pages);
  assert.equal(readPagedEnvelope(api, "things?", "rows").length, MAX_PAGES * PER_PAGE);
  assert.equal(urls.length, MAX_PAGES);
});

test("each of the three failures throws its own reason, and nothing exits", () => {
  // One table, because what the callers switch on is the REASON and not the
  // message: the gate maps each to a skip sentence of its own and the merge
  // driver refuses to repaint on any of them.
  const boom = new Error("gh: HTTP 403");
  for (const [why, pages, reason] of [
    ["the request threw", [boom], "query"],
    ["the request threw on a LATER page", [page(200, rows(1, 100)), boom], "query"],
    ["no count at all", [{ rows: [] }], "malformed"],
    ["a count that is not a number", [{ total_count: "3", rows: [] }], "malformed"],
    ["the list is not an array", [{ total_count: 3, rows: null }], "malformed"],
    ["the list is missing", [{ total_count: 3 }], "malformed"],
    ["the payload is not an object", [null], "malformed"],
    ["fewer rows than the count", [page(3, rows(1, 1)), page(3, [])], "partial"],
  ]) {
    const { api } = fakeApi(pages);
    assert.throws(
      () => readPagedEnvelope(api, "things?", "rows"),
      (error) => {
        assert.ok(error instanceof PagedReadError, why);
        assert.equal(error.reason, reason, why);
        assert.equal(error.key, "rows", why);
        // A partial read's message carries its two numbers; a query error keeps what threw.
        if (reason === "partial") {
          assert.equal(error.message, "fetched 1 rows, API total_count=3", why);
        }
        if (reason === "query") assert.equal(error.cause, boom, why);
        return true;
      },
      why,
    );
  }
});

test("the rule reads whatever key it is given — the two endpoints differ", () => {
  const checkRuns = { total_count: 1, check_runs: ["a"], workflow_runs: [] };
  assert.deepEqual(
    readPagedEnvelope(() => checkRuns, "c?", "check_runs"),
    ["a"],
  );
  // …and the OTHER key of the same payload is empty, which is a malformed read
  // for a caller that asked for it and had it silently answered.
  assert.throws(
    () => readPagedEnvelope(() => ({ total_count: 1, check_runs: ["a"] }), "c?", "workflow_runs"),
    (error) => error.reason === "malformed",
  );
});

function assertWalkFoundRequired(walked) {
  assert.notEqual(walked.length, 0, "the walk found no scripts at all");
  for (const required of [
    "paged-read.mjs",
    "automerge-gate.mjs",
    "automerge-stack.mjs",
    "review-reuse.mjs",
    "review-receipt.ts",
    "review-fixtures.ts",
    "review-consumer-fixtures.ts",
    "review-trigger.ts",
    "watch-pr.mjs",
    // The two the narrowing below removes, so removing the narrowing's SUBJECT
    // is red as well.
    "automerge-stack.test.mjs",
    "automerge-gate.test.mjs",
  ]) {
    assert.equal(walked.includes(required), true, `${required} was not walked`);
  }
}

test("the envelope paging rule has exactly one implementation in the closure", () => {
  // AC7, and it is the SECONDARY instrument. It is a text scan over a flat
  // directory listing, so its reach is short and worth stating rather than
  // discovering. It is escaped by a read spelled differently — `gh api
  // --paginate` (which needs no explicit `page=`), a query built through `URLSearchParams`,
  // a `while` loop, or a URL held in a variable — by
  // a count read as `payload["total_count"]` or destructured out of the payload
  // rather than reached through a dot, by a file that is neither `.mjs` nor `.ts`, and by
  // anything in a SUBDIRECTORY, because the closure walk is not recursive. The
  // closure is the UNION of `scripts/` and this package's `src/`. What catches
  // a re-fork REGARDLESS of spelling is each caller's behaviour tests, where a
  // private copy that reads short and proceeds is red — in
  // `automerge-gate.test.mjs`, `automerge-stack.test.mjs`, `main-reds.test.mjs`,
  // `watch-pr.test.mjs` and the receipt's A6 tests in
  // `review-reuse.test.mjs`. This scan is the net for a SECOND copy appearing
  // at all, early, with the file named. Who else imports the rule is not pinned: a new caller is a
  // legitimate change.
  //
  // This file is dropped from the walk by its own path, because unlike the
  // module it guards it spells both halves itself.
  const envelopeRead = /\.total_count\b/;
  // The page PARAMETER, not the substring. A bare `/page=/` reads `per_page=`
  // as paging and was measured calling watch-pr.mjs a pager —
  // the same prefix confusion that made both `gh` stubs answer every page with
  // page one's rows.
  const pageParameter = /[?&]page=/;
  const closure = closureFiles();
  const walked = [...closure.keys()]
    .filter((name) => /\.(mjs|ts)$/.test(name))
    .filter((name) => closure.get(name) !== fileURLToPath(import.meta.url))
    .sort();
  const read = (name) => readFileSync(closureFile(name, closure), "utf8");
  // Anti-vacuity: the walk found files, and it found every file this claim is
  // ABOUT — including the two drivers, which must appear in NO bucket below
  // because they now import the rule instead of spelling it.
  assertWalkFoundRequired(walked);

  // The claim is about PRODUCTION files, and the narrowing is measured rather
  // than assumed innocent: `automerge-stack.test.mjs` spells both halves as
  // FIXTURE data — `forgivenCheckRuns.total_count` beside a probe URL carrying
  // `&page=2` — so including the test files would make this red on a file that
  // implements nothing. The walk proves those files exist, not that excluded
  // files contain no production code. Moving paging into an excluded test or
  // fixture remains outside this secondary detector's reach; the consumer
  // behavior tests independently refuse incomplete responses.
  // review-fixtures.ts builds envelopes. The injected transport in
  // review-consumer-fixtures.ts uses commits/<head>/pulls as a single-page
  // fixture key. Neither file implements production paging.
  const production = walked.filter(
    (name) =>
      !name.endsWith(".test.mjs") &&
      !name.endsWith(".test.ts") &&
      name !== "review-fixtures.ts" &&
      name !== "review-consumer-fixtures.ts",
  );
  const halves = new Map(
    production.map((name) => {
      const source = read(name);
      return [name, [envelopeRead.test(source), pageParameter.test(source)]];
    }),
  );
  assert.deepEqual(
    production.filter((name) => halves.get(name).every(Boolean)),
    ["paged-read.mjs"],
    "a second file pages a total_count envelope — import ./paged-read.mjs instead of spelling the loop again",
  );

  // The near-miss: no file reads a total_count envelope without paging.
  assert.deepEqual(
    production.filter((name) => halves.get(name)[0] && !halves.get(name)[1]),
    // A scope may be a search that GitHub cuts at 1,000 matches. `gh` follows
    // the pages, and the resolver reports the cut instead of refusing it.
    ["issue-scope.mjs"],
    "reads a total_count envelope without paging — name it here with why one request is enough",
  );
});
