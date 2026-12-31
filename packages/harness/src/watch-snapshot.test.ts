import assert from "node:assert/strict";
import { test } from "node:test";
import { rollupRow } from "./layer-checks.mjs";
import { readSnapshot } from "./watch-snapshot.ts";
import { GitHubReadError, responseFailure } from "./github-read.ts";
const nodes = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: String(i), name: `row${i}` }));
const page = (n = 1, offset = 0) => ({
  totalCount: n,
  nodes: nodes(n).slice(offset, offset + 100),
  pageInfo: { hasNextPage: offset + 100 < n, endCursor: String(offset + 100) },
});
const response = (labels = page(), contexts = page()) => ({
  data: {
    repository: {
      pullRequest: {
        state: "OPEN",
        isDraft: false,
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        mergedAt: null,
        headRefOid: "a".repeat(40),
        labels,
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts } } }] },
      },
    },
  },
});
test("complete independent connections and retain snapshot/check projection", () => {
  let calls = 0;
  const result = JSON.parse(
    readSnapshot("a/b", 1, (_path, fields) => {
      calls++;
      if (calls === 1) {
        assert.ok(
          fields?.query?.startsWith(
            "query WatchSnapshot($labelsCursor: String, $contextsCursor: String)",
          ),
        );
        assert.ok(fields?.query?.includes("labels(first: 100, after: $labelsCursor)"));
        return response(page(101), page(1));
      }
      assert.equal(fields?.labelsCursor, "100");
      assert.doesNotMatch(fields?.query ?? "", /labels\(first: 100, after: null\)|contexts\(/);
      return response(page(101, 100), page());
    }),
  );
  assert.equal(calls, 2);
  assert.equal(result.labels.length, 101);
  assert.equal(result.statusCheckRollup.length, 1);
  const wire = response();
  Object.assign(
    wire.data.repository.pullRequest.commits.nodes[0]?.commit.statusCheckRollup.contexts.nodes[0] ??
      {},
    {
      __typename: "CheckRun",
      status: "COMPLETED",
      conclusion: "SUCCESS",
      checkSuite: { workflowRun: { workflow: { name: "CI" } } },
    },
  );
  const one = JSON.parse(readSnapshot("a/b", 1, () => wire));
  assert.equal(one.statusCheckRollup[0].workflowName, "CI");
  for (const key of [
    "state",
    "isDraft",
    "mergeStateStatus",
    "reviewDecision",
    "mergedAt",
    "headRefOid",
  ])
    assert.deepEqual(
      one[key],
      wire.data.repository.pullRequest[key as keyof typeof wire.data.repository.pullRequest],
    );
  assert.deepEqual(
    JSON.parse(readSnapshot("a/b", 1, () => response(page(0), page(0)))).statusCheckRollup,
    [],
  );
});
test("all malformed or drifting connections discard the read", () => {
  const cases = [
    (r: ReturnType<typeof response>) => {
      r.data.repository.pullRequest.labels.totalCount = 1.5;
    },
    (r: ReturnType<typeof response>) => {
      r.data.repository.pullRequest.labels.nodes = [];
    },
    (r: ReturnType<typeof response>) => {
      r.data.repository.pullRequest.labels.pageInfo.endCursor = "";
    },
    (r: ReturnType<typeof response>) => {
      r.data.repository.pullRequest.labels.nodes[1] =
        r.data.repository.pullRequest.labels.nodes[0]!;
    },
  ];
  for (const change of cases) {
    const r = response(page(101));
    change(r);
    assert.throws(() => readSnapshot("a/b", 1, () => r), GitHubReadError);
  }
  for (const drift of ["head", "count", "cursor", "duplicate", "partial"]) {
    let calls = 0;
    assert.throws(
      () =>
        readSnapshot("a/b", 1, () => {
          calls++;
          const r = response(page(201, calls === 1 ? 0 : 100));
          if (calls > 1) {
            if (drift === "head") r.data.repository.pullRequest.headRefOid = "b".repeat(40);
            if (drift === "count") r.data.repository.pullRequest.labels.totalCount++;
            if (drift === "cursor") r.data.repository.pullRequest.labels.pageInfo.endCursor = "100";
            if (drift === "duplicate") r.data.repository.pullRequest.labels.nodes[0] = nodes(1)[0]!;
            if (drift === "partial") return { ...r, errors: [{ message: "ordinary error" }] };
          }
          return r;
        }),
      GitHubReadError,
    );
    assert.equal(calls, 2);
  }
});
test("later-page errors preserve identity and never ask for another page; bound is twenty", () => {
  for (const error of [
    new Error("ordinary"),
    new GitHubReadError(responseFailure(429, [], Buffer.alloc(0), "github.com")),
  ]) {
    let calls = 0;
    assert.throws(
      () =>
        readSnapshot("a/b", 1, () => {
          if (++calls === 2) throw error;
          return response(page(201));
        }),
      (e) => e === error,
    );
    assert.equal(calls, 2);
  }
  let calls = 0;
  assert.throws(
    () => readSnapshot("a/b", 1, () => response(page(2001, 100 * calls++))),
    GitHubReadError,
  );
  assert.equal(calls, 20);
});

test("contexts page independently, null rollup is empty, and unknown rows remain judged", () => {
  let calls = 0;
  const result = JSON.parse(
    readSnapshot("a/b", 1, (_path, fields) => {
      calls++;
      if (calls > 1) assert.doesNotMatch(fields?.query ?? "", /labels\(/);
      return response(page(1), page(101, calls === 1 ? 0 : 100));
    }),
  );
  assert.equal(calls, 2);
  assert.equal(result.statusCheckRollup.length, 101);
  const r = response(page(0), page(0));
  const noRollup = JSON.parse(JSON.stringify(r));
  noRollup.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup = null;
  assert.deepEqual(JSON.parse(readSnapshot("a/b", 1, () => noRollup)).statusCheckRollup, []);
  const contexts =
    r.data.repository.pullRequest.commits.nodes[0]!.commit.statusCheckRollup.contexts;
  contexts.totalCount = 2;
  contexts.nodes = [
    {
      id: "status",
      name: "status",
      ...{
        __typename: "StatusContext",
        context: "deploy",
        state: "SUCCESS",
        targetUrl: "https://example.com",
      },
    },
    { id: "unknown", name: "unknown", ...{ __typename: "FutureContext" } },
  ];
  const rows = JSON.parse(readSnapshot("a/b", 1, () => r)).statusCheckRollup;
  assert.equal(rows[0].context, "deploy");
  assert.equal(rows[0].workflowName, null);
  assert.equal(rows[1].__typename, "FutureContext");
  assert.equal(rollupRow(rows[1]).green, false);
  for (const malformed of [
    null,
    {},
    { totalCount: 0, nodes: [], pageInfo: {} },
    { totalCount: -1, nodes: [], pageInfo: { hasNextPage: false } },
  ]) {
    const bad = JSON.parse(JSON.stringify(r));
    bad.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts = malformed;
    assert.throws(() => readSnapshot("a/b", 1, () => bad), GitHubReadError);
  }
});

test("unknown single-page head preserves refusal; it cannot authorize more pages", () => {
  for (const count of [1, 101]) {
    const r = JSON.parse(JSON.stringify(response(page(count))));
    r.data.repository.pullRequest.headRefOid = null;
    let calls = 0;
    const read = () => {
      calls++;
      return r;
    };
    if (count === 1) assert.equal(JSON.parse(readSnapshot("a/b", 1, read)).headRefOid, null);
    else assert.throws(() => readSnapshot("a/b", 1, read), GitHubReadError);
    assert.equal(calls, 1);
  }
});
