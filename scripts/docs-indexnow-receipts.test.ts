import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type IndexNowAnswer,
  INDEXNOW_STATUS_CASES,
  classifyIndexNowStatus,
} from "../packages/schema/src/boundary/indexnow.ts";
import {
  OVERDUE_MS,
  RECEIPTS_BRANCH,
  type Receipts,
  type Submitted,
  advanceReceipts,
  baselineReceipts,
  githubReceiptStore,
  isOverdue,
  isPaused,
  readReceipts,
} from "./docs-indexnow-receipts.ts";

const ORIGIN = "https://docs.example";
const TOKEN = "planted-github-token-0001";
const v = (digit: string) => digit.repeat(64);
const u = (path: string) => `${ORIGIN}${path}`;
const NOW = new Date("2000-01-01T00:00:00.000Z");
const later = (ms: number) => new Date(NOW.getTime() + ms);
const COMMIT = "0123456789abcdef0123456789abcdef01234567";

// AC12
const RECORD: Receipts = baselineReceipts(
  ORIGIN,
  { [u("/docs")]: v("1"), [u("/docs/a")]: v("2"), [u("/docs/gone")]: v("3") },
  NOW,
  COMMIT,
);
const sent = (answer: IndexNowAnswer, httpStatus: number | null, extra = {}): Submitted => ({
  updated: { [u("/docs/a")]: v("9"), [u("/docs/new")]: v("4") },
  removed: [u("/docs/gone")],
  httpStatus,
  answer,
  ...extra,
});

test("the first record is what is served, with nothing announced", () => {
  assert.deepEqual(RECORD, {
    schema: 1,
    origin: ORIGIN,
    pages: { [u("/docs")]: v("1"), [u("/docs/a")]: v("2"), [u("/docs/gone")]: v("3") },
    baseline: { at: NOW.toISOString(), commit: COMMIT },
  });
  assert.deepEqual(readReceipts(JSON.stringify(RECORD), ORIGIN), RECORD);
});

test("only what was confirmed and accepted moves the record", () => {
  for (const [status, answer] of [
    [200, "accepted"],
    [202, "accepted_key_pending"],
  ] as const) {
    const next = advanceReceipts(RECORD, [sent(answer, status)], later(1000), null);
    assert.deepEqual(next.pages, {
      [u("/docs")]: v("1"),
      [u("/docs/a")]: v("9"),
      [u("/docs/new")]: v("4"),
    });
    assert.deepEqual(next.receipt, {
      at: later(1000).toISOString(),
      commit: null,
      httpStatus: status,
      answer,
      updated: 2,
      removed: 1,
    });
    assert.equal("pending" in next, false);
    assert.deepEqual(next.baseline, RECORD.baseline);
    assert.deepEqual(readReceipts(JSON.stringify(next), ORIGIN), next);
  }
  // What was not confirmed is not in a submission: it keeps its recorded value.
  const partial = advanceReceipts(
    RECORD,
    [{ updated: { [u("/docs/new")]: v("4") }, removed: [], httpStatus: 200, answer: "accepted" }],
    NOW,
    COMMIT,
  );
  assert.equal(partial.pages[u("/docs/a")], v("2"));
  assert.equal(partial.pages[u("/docs/gone")], v("3"));
  assert.equal(partial.pages[u("/docs/new")], v("4"));
  assert.deepEqual(RECORD.pages[u("/docs/a")], v("2"), "the input record is not written to");
});

test("an unaccepted submission moves no version and is pending from its first failure", () => {
  const cases: [IndexNowAnswer, number | null][] = [
    ["server_error", 503],
    ["server_error", null],
    ["rate_limited", 429],
    ["rejected", 400],
    ["unauthorized", 403],
    ["unauthorized", 422],
  ];
  for (const [answer, status] of cases) {
    const first = advanceReceipts(RECORD, [sent(answer, status)], later(1000), COMMIT);
    assert.deepEqual(first.pages, RECORD.pages, answer);
    assert.equal("receipt" in first, false, answer);
    assert.equal(first.pending?.since, later(1000).toISOString());
    assert.equal(first.pending?.attempts, 1);
    assert.equal(first.pending?.answer, answer);
    assert.equal("until" in (first.pending ?? {}), answer === "rate_limited", answer);
    const second = advanceReceipts(first, [sent(answer, status)], later(9000), COMMIT);
    assert.equal(second.pending?.since, later(1000).toISOString(), "the first failure's time");
    assert.equal(second.pending?.attempts, 2);
    assert.deepEqual(readReceipts(JSON.stringify(second), ORIGIN), second);
    const healed = advanceReceipts(second, [sent("accepted", 200)], later(20_000), COMMIT);
    assert.equal("pending" in healed, false, answer);
    assert.equal(healed.pages[u("/docs/a")], v("9"));
  }
  const limited = advanceReceipts(
    RECORD,
    [sent("rate_limited", 429, { retryAfter: "120" })],
    NOW,
    COMMIT,
  );
  assert.equal(limited.pending?.until, later(120_000).toISOString());
  assert.equal(isPaused(limited, later(119_000)), true);
  assert.equal(isPaused(limited, later(120_000)), false);
  assert.equal(isPaused(RECORD, NOW), false);
  const failing = advanceReceipts(RECORD, [sent("server_error", 500)], NOW, COMMIT);
  assert.equal(isPaused(failing, later(1)), false, "a server error asks for no pause");
  assert.equal(isOverdue(failing, later(OVERDUE_MS)), false);
  assert.equal(isOverdue(failing, later(OVERDUE_MS + 1)), true);
  assert.equal(isOverdue(RECORD, later(10 * OVERDUE_MS)), false);
  // A run that sent nothing leaves an earlier failure standing.
  assert.deepEqual(advanceReceipts(failing, [], later(5), COMMIT), failing);
  // An earlier receipt stays while a later submission fails.
  const once = advanceReceipts(RECORD, [sent("accepted", 200)], NOW, COMMIT);
  const then = advanceReceipts(once, [sent("server_error", 500)], later(5), COMMIT);
  assert.deepEqual(then.receipt, once.receipt);
  assert.deepEqual(then.pages, once.pages);
});

test("a record this code did not write for this origin is not read", () => {
  const full = advanceReceipts(
    advanceReceipts(RECORD, [sent("accepted", 200)], NOW, COMMIT),
    [sent("rate_limited", 429, { retryAfter: "60" })],
    later(5),
    COMMIT,
  );
  const text = JSON.stringify(full);
  assert.deepEqual(readReceipts(text, ORIGIN), full);
  assert.equal(readReceipts(text, "https://other.example"), null);
  const DROP = Symbol("drop");
  const broken: [string, string[], unknown][] = [
    ["schema", ["schema"], 2],
    ["origin", ["origin"], "https://other.example"],
    ["pages missing", ["pages"], DROP],
    ["a foreign URL", ["pages", "https://other.example/docs"], v("1")],
    ["a version", ["pages", u("/docs")], "latest"],
    ["baseline", ["baseline"], DROP],
    ["baseline time", ["baseline", "at"], "yesterday"],
    ["baseline commit", ["baseline", "commit"], "abc"],
    ["receipt answer", ["receipt", "answer"], "indexed"],
    ["receipt answer unaccepted", ["receipt", "answer"], "server_error"],
    ["receipt status", ["receipt", "httpStatus"], 202],
    ["receipt count", ["receipt", "updated"], -1],
    ["pending answer", ["pending", "answer"], "accepted"],
    ["pending since", ["pending", "since"], 5],
    ["pending until", ["pending", "until"], "later"],
    ["pending attempts", ["pending", "attempts"], 1.5],
  ];
  for (const [label, path, value] of broken) {
    const copy = JSON.parse(text) as Record<string, unknown>;
    const parent = path.slice(0, -1).reduce((at, key) => at[key] as Record<string, unknown>, copy);
    const key = path.at(-1) as string;
    assert.ok(Object.hasOwn(parent, key) || path[0] === "pages", label);
    if (value === DROP) delete parent[key];
    else parent[key] = value;
    assert.equal(readReceipts(JSON.stringify(copy), ORIGIN), null, label);
  }
  for (const other of ["", "{", "null", "[]", '"text"', "<html></html>"])
    assert.equal(readReceipts(other, ORIGIN), null, other);
  assert.deepEqual(
    readReceipts(JSON.stringify({ ...RECORD, pages: {} }), ORIGIN)?.pages,
    {},
    "every page removed is a state",
  );
});

test("no key of the record and no answer says a page is in a search index", () => {
  const INDEXED = /index|crawl|rank|listed|serp|search/i;
  const full = advanceReceipts(
    advanceReceipts(RECORD, [sent("accepted", 200)], NOW, COMMIT),
    [sent("rate_limited", 429)],
    later(5),
    COMMIT,
  );
  const words: string[] = [];
  const walk = (value: unknown, underPages: boolean) => {
    if (typeof value !== "object" || value === null) return;
    for (const [key, child] of Object.entries(value)) {
      // The page URLs are data, not vocabulary.
      if (!underPages) words.push(key);
      walk(child, key === "pages");
    }
  };
  walk(full, false);
  assert.deepEqual([...new Set(words)].sort(), [
    "answer",
    "at",
    "attempts",
    "baseline",
    "commit",
    "httpStatus",
    "origin",
    "pages",
    "pending",
    "receipt",
    "removed",
    "schema",
    "since",
    "until",
    "updated",
  ]);
  const answers = [
    ...new Set(INDEXNOW_STATUS_CASES.map(([status]) => classifyIndexNowStatus(status))),
  ];
  assert.equal(answers.length, 6);
  assert.deepEqual(
    [...words, ...answers].filter((word) => INDEXED.test(word)),
    [],
  );
  assert.equal(INDEXED.test("indexed"), true);
});

test("the record's home is one file on its own branch, written over exactly what was read", async () => {
  const requests: {
    method: string;
    path: string;
    body: Record<string, unknown> | null;
    auth: string | null;
  }[] = [];
  const answers: [number, unknown][] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    requests.push({
      method: init?.method ?? "GET",
      path: String(input).replace("https://api.github.com/repos/matchwire/matchwire/", ""),
      body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      auth: headers.get("authorization"),
    });
    const [status, body] = answers.shift() ?? [500, { message: `echo ${TOKEN}` }];
    return Response.json(body, { status });
  }) as typeof fetch;
  const store = githubReceiptStore({
    fetch: fake,
    repository: "matchwire/matchwire",
    token: TOKEN,
    file: "matchwire.dev.json",
  });
  const text = '{"schema":1}\n';
  const content = Buffer.from(text).toString("base64");
  assert.equal(RECEIPTS_BRANCH, "indexnow-receipts");

  answers.push([200, { content, sha: "blob1" }]);
  assert.deepEqual(await store.read(), { found: true, text, sha: "blob1" });
  answers.push([404, {}], [200, {}]);
  assert.deepEqual(await store.read(), { found: false, branch: true });
  answers.push([404, {}], [404, {}]);
  assert.deepEqual(await store.read(), { found: false, branch: false });
  assert.deepEqual(
    requests.map(({ method, path }) => `${method} ${path}`),
    [
      "GET contents/matchwire.dev.json?ref=indexnow-receipts",
      "GET contents/matchwire.dev.json?ref=indexnow-receipts",
      "GET git/ref/heads/indexnow-receipts",
      "GET contents/matchwire.dev.json?ref=indexnow-receipts",
      "GET git/ref/heads/indexnow-receipts",
    ],
  );
  assert.ok(requests.every(({ auth }) => auth === `Bearer ${TOKEN}`));

  requests.length = 0;
  answers.push([200, {}], [201, {}], [409, {}], [422, {}]);
  assert.equal(await store.write(text, { found: true, text: "old", sha: "blob1" }, "m"), true);
  assert.equal(await store.write(text, { found: false, branch: true }, "m"), true);
  assert.equal(await store.write(text, { found: true, text: "old", sha: "stale" }, "m"), false);
  assert.equal(await store.write(text, { found: false, branch: true }, "m"), false);
  assert.deepEqual(
    requests.map(({ method, path, body }) => [method, path, body]),
    [
      [
        "PUT",
        "contents/matchwire.dev.json",
        { message: "m", content, branch: "indexnow-receipts", sha: "blob1" },
      ],
      [
        "PUT",
        "contents/matchwire.dev.json",
        { message: "m", content, branch: "indexnow-receipts" },
      ],
      [
        "PUT",
        "contents/matchwire.dev.json",
        { message: "m", content, branch: "indexnow-receipts", sha: "stale" },
      ],
      [
        "PUT",
        "contents/matchwire.dev.json",
        { message: "m", content, branch: "indexnow-receipts" },
      ],
    ],
  );

  // No branch yet: a parentless commit holding only the record.
  requests.length = 0;
  answers.push([201, { sha: "tree1" }], [201, { sha: "commit1" }], [201, {}]);
  assert.equal(await store.write(text, { found: false, branch: false }, "m"), true);
  assert.deepEqual(
    requests.map(({ method, path, body }) => [method, path, body]),
    [
      [
        "POST",
        "git/trees",
        { tree: [{ path: "matchwire.dev.json", mode: "100644", type: "blob", content: text }] },
      ],
      ["POST", "git/commits", { message: "m", tree: "tree1", parents: [] }],
      ["POST", "git/refs", { ref: "refs/heads/indexnow-receipts", sha: "commit1" }],
    ],
  );
  answers.push([201, { sha: "tree1" }], [201, { sha: "commit1" }], [422, {}]);
  assert.equal(await store.write(text, { found: false, branch: false }, "m"), false);

  // Anything else is an error that names the step and the status, never the body.
  for (const attempt of [
    () => store.read(),
    () => store.write(text, { found: true, text: "old", sha: "blob1" }, "m"),
    () => store.write(text, { found: false, branch: false }, "m"),
  ]) {
    const error = await attempt().then(
      () => assert.fail("must throw"),
      (thrown: Error) => thrown,
    );
    assert.match(error.message, /^receipts: .* answered HTTP 500$/);
    assert.equal(error.message.includes(TOKEN), false);
    assert.equal(String(error.stack).includes(TOKEN), false);
  }
  const anonymous = githubReceiptStore({
    fetch: fake,
    repository: "matchwire/matchwire",
    token: undefined,
    file: "matchwire.dev.json",
  });
  answers.push([200, { content, sha: "blob1" }]);
  await anonymous.read();
  assert.equal(requests.at(-1)?.auth, null);
});
