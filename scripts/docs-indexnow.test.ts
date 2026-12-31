import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { gfm } from "micromark-extension-gfm";
import { visit } from "unist-util-visit";
import { INDEXNOW_ENDPOINT } from "../packages/schema/src/boundary/indexnow.ts";
import {
  type ReceiptStore,
  type Receipts,
  type Stored,
  baselineReceipts,
} from "./docs-indexnow-receipts.ts";
import type { Pages } from "./docs-indexnow-rules.ts";
import { type Io, main, run } from "./docs-indexnow.ts";

const ORIGIN = "https://matchwire.dev";
const KEY = "planted-indexnow-key-0001";
const OTHER_KEY = "planted-indexnow-key-0002";
const SERVED_LINE = "key file: served under the key's own name";
const UNCHECKED_LINE = "key file: not checked (no key was given); this plan only reads";
const A = "a".repeat(40);
const B = "b".repeat(40);
const v = (digit: string) => digit.repeat(64);
const u = (path: string) => `${ORIGIN}${path}`;
const START = new Date("2000-01-01T00:00:00.000Z");
const HOUR = 3_600_000;

/** Everything any scenario printed, stored or threw: no secret may be in it. */
const LEAKS: string[] = [];
/** How often any scenario read an IndexNow response body. */
let BODY_READS = 0;

type Answer = { status: number; headers?: Record<string, string>; body?: string } | "down";
interface World {
  /** What the host answers at `/<key>.txt` for the key the run was given. */
  key: Answer;
  commits: (string | null)[];
  list: unknown;
  pages: Record<string, Answer>;
  indexnow: Answer[];
  record: string | null;
  conflict?: boolean;
}
const SERVED: Pages = { [u("/docs")]: v("1"), [u("/docs/a")]: v("2"), [u("/ja/docs")]: v("3") };
const world = (over: Partial<World> = {}): World => ({
  key: { status: 200, body: KEY },
  commits: [A],
  list: { origin: ORIGIN, pages: SERVED },
  pages: {},
  indexnow: [],
  record: JSON.stringify(baselineReceipts(ORIGIN, SERVED, START, A)),
  ...over,
});

async function act(mode: "plan" | "notify", w: World, at = START, given: string | null = KEY) {
  // `null` is a run that was handed no key at all.
  const keyInput = given ?? undefined;
  const calls: { method: string; url: string; body?: string }[] = [];
  const slept: number[] = [];
  const lines: string[] = [];
  const writes: string[] = [];
  let healthReads = 0;
  const respond = (answer: Answer | undefined) => {
    if (answer === undefined) return new Response(null, { status: 404 });
    if (answer === "down") throw new TypeError("fetch failed: planted network detail");
    return new Response(answer.status === 204 ? null : (answer.body ?? ""), answer);
  };
  const fetchFake = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, body: typeof init?.body === "string" ? init.body : undefined });
    // Every request is bounded and follows no redirect.
    assert.equal(init?.redirect, "manual", url);
    assert.ok(init?.signal instanceof AbortSignal, url);
    if (url === INDEXNOW_ENDPOINT) {
      const answer = w.indexnow.shift();
      if (answer === undefined || answer === "down") return respond(answer ?? "down");
      // Nothing is produced until someone reads: a read is counted, and what
      // it would have read is a planted string no output may carry.
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            BODY_READS += 1;
            controller.enqueue(new TextEncoder().encode("planted-response-body"));
            controller.close();
          },
        },
        { highWaterMark: 0 },
      );
      return new Response(body, answer);
    }
    if (given !== null && url === `${ORIGIN}/${given.trim()}.txt`) return respond(w.key);
    if (url === `${ORIGIN}/api/health`) {
      const commit = w.commits[Math.min(healthReads++, w.commits.length - 1)];
      return Response.json({ status: "ok", commit });
    }
    if (url === `${ORIGIN}/api/page-versions`)
      return typeof w.list === "string" ? new Response(w.list) : Response.json(w.list);
    return respond(
      w.pages[url] ??
        (url in SERVED || url in (w.list as { pages: Pages }).pages
          ? { status: 200 }
          : { status: 404 }),
    );
  }) as typeof fetch;
  let stored: Stored =
    w.record === null
      ? { found: false, branch: false }
      : { found: true, text: w.record, sha: "s0" };
  const store: ReceiptStore = {
    read: async () => stored,
    write: async (text, basis) => {
      assert.deepEqual(basis, stored, "a write names what it read");
      if (w.conflict) return false;
      writes.push(text);
      stored = { found: true, text, sha: `s${writes.length}` };
      return true;
    },
  };
  const io: Io = {
    fetch: fetchFake,
    store,
    now: () => at,
    sleep: async (ms) => void slept.push(ms),
    log: (line) => void lines.push(line),
  };
  const code = await run(mode, ORIGIN, io, keyInput);
  LEAKS.push(...lines, ...writes);
  const text = stored.found ? stored.text : null;
  let record: Receipts | null = null;
  try {
    record = JSON.parse(text ?? "null") as Receipts | null;
  } catch {}
  w.record = text;
  const posts = calls.filter(({ url }) => url === INDEXNOW_ENDPOINT);
  const pageGets = calls.filter(({ url }) => /\/docs(\/|$)/.test(new URL(url).pathname));
  return { code, calls, posts, pageGets, writes, slept, lines, record, text };
}

/** A fetch that answers nothing and counts: a run swallows a throwing one as a host that is down. */
function noRequest() {
  const urls: string[] = [];
  const fetchFake = (async (input: string | URL | Request) => {
    urls.push(String(input));
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  return { fetch: fetchFake, urls };
}
const PLAN_ARGV = ["plan", "--origin", ORIGIN];

const CHANGED: Pages = { [u("/docs")]: v("1"), [u("/docs/a")]: v("9"), [u("/docs/new")]: v("4") };
const changedWorld = (over: Partial<World> = {}) =>
  world({
    list: { origin: ORIGIN, pages: CHANGED },
    pages: { [u("/ja/docs")]: { status: 404 } },
    indexnow: [{ status: 200 }],
    ...over,
  });
const SENT = [u("/docs/a"), u("/docs/new"), u("/ja/docs")];

test("A10 dark: a notify that was given no key prints one line and makes no request", async () => {
  for (const given of [null, "", " ", "\n\t "]) {
    const result = await act("notify", changedWorld(), START, given);
    assert.equal(result.code, 0, JSON.stringify(given));
    assert.deepEqual(result.calls, []);
    assert.equal(result.writes.length, 0);
    assert.deepEqual(result.lines, [
      "dark: no IndexNow key was given (MW_DOCS_INDEXNOW_KEY); nothing is sent",
    ]);
  }
});

test("A11 a value that is no key a host may serve stops a notify and a plan before any request", async () => {
  for (const mode of ["notify", "plan"] as const)
    for (const given of [
      "planted",
      "planted_indexnow_key",
      "indexnow-key",
      ` ${"p".repeat(129)} `,
    ]) {
      const result = await act(mode, changedWorld(), START, given);
      assert.equal(result.code, 1, given);
      assert.deepEqual(result.calls, []);
      assert.equal(result.writes.length, 0);
      assert.deepEqual(result.lines, [
        "::error::docs-indexnow: MW_DOCS_INDEXNOW_KEY is not an IndexNow key a host may serve",
      ]);
    }
});

test("A12 the key is read trimmed, at /<key>.txt and nowhere else, and a host that serves it lets the run go on", async () => {
  for (const given of [KEY, ` ${KEY}\n`]) {
    const result = await act("notify", world(), START, given);
    assert.equal(result.code, 0);
    assert.deepEqual(result.calls[0], { method: "GET", url: u(`/${KEY}.txt`), body: undefined });
    assert.equal(result.calls.filter(({ url }) => url.endsWith(".txt")).length, 1);
    assert.deepEqual(result.lines.slice(0, 1), [SERVED_LINE]);
  }
});

test("A12 a host that does not serve the given key yet ends the run green after that one GET, with a warning", async () => {
  for (const mode of ["notify", "plan"] as const) {
    const result = await act(mode, changedWorld({ key: { status: 404, body: KEY } }));
    assert.equal(result.code, 0, mode);
    assert.deepEqual(result.calls, [{ method: "GET", url: u(`/${KEY}.txt`), body: undefined }]);
    assert.equal(result.writes.length, 0);
    assert.deepEqual(result.lines, [
      "::warning::docs-indexnow: this host does not serve the key it was given; nothing is sent",
    ]);
  }
});

test("A12 a key file that is not exactly the given key stops the run before anything is sent or written", async () => {
  const bad: [Answer, string][] = [
    [{ status: 200, body: `${KEY}\n` }, "the key file is not the key that was given (HTTP 200)"],
    [
      { status: 200, body: "<!doctype html><title>docs</title>" },
      "the key file is not the key that was given (HTTP 200)",
    ],
    [{ status: 200, body: "" }, "the key file is not the key that was given (HTTP 200)"],
    [{ status: 200, body: OTHER_KEY }, "the key file is not the key that was given (HTTP 200)"],
    [
      { status: 301, headers: { location: `https://elsewhere.example/${KEY}.txt` } },
      "the key file answered HTTP 301",
    ],
    [{ status: 308, headers: { location: "/other" } }, "the key file answered HTTP 308"],
    [{ status: 500, body: KEY }, "the key file answered HTTP 500"],
    [{ status: 503 }, "the key file answered HTTP 503"],
    ["down", "the key file answered HTTP none"],
  ];
  for (const mode of ["notify", "plan"] as const)
    for (const [key, reason] of bad) {
      const result = await act(mode, changedWorld({ key }));
      assert.equal(result.code, 1, JSON.stringify(key));
      assert.equal(result.posts.length, 0);
      assert.equal(result.writes.length, 0);
      assert.equal(result.pageGets.length, 0);
      assert.deepEqual(result.lines, [`::error::docs-indexnow: ${reason}`]);
      // The one URL read is the key's own file; a host that is down is asked twice.
      assert.deepEqual([...new Set(result.calls.map(({ url }) => url))], [u(`/${KEY}.txt`)]);
    }
});

test("AC15 baseline: with no record the first run records what is served and sends nothing; the next does nothing", async () => {
  const w = world({ record: null, indexnow: [{ status: 200 }] });
  const first = await act("notify", w);
  assert.equal(first.code, 0);
  assert.deepEqual(first.record, baselineReceipts(ORIGIN, SERVED, START, A));
  assert.equal(first.writes.length, 1);
  assert.equal(first.posts.length + first.pageGets.length, 0);
  const second = await act("notify", w);
  assert.equal(second.code, 0);
  assert.equal(second.writes.length + second.posts.length + second.pageGets.length, 0);
});

test("AC16 a deployment that changed nothing reads no page, sends nothing and writes nothing", async () => {
  // A release that failed or skipped the docs leaves the previous deployment
  // answering: an older commit, the same pages.
  for (const commits of [[A], [B], [null]]) {
    const result = await act("notify", world({ commits, indexnow: [{ status: 200 }] }));
    assert.equal(result.code, 0);
    assert.equal(result.pageGets.length + result.posts.length + result.writes.length, 0);
  }
});

test("AC17 a mixed change is one POST of the confirmed URLs under this host's key, recorded for 200 and 202", async () => {
  for (const [status, answer] of [
    [200, "accepted"],
    [202, "accepted_key_pending"],
  ] as const) {
    const result = await act(
      "notify",
      changedWorld({ indexnow: [{ status }] }),
      new Date(+START + HOUR),
    );
    assert.equal(result.code, 0);
    assert.equal(result.posts.length, 1);
    const body: unknown = JSON.parse(result.posts[0]?.body ?? "");
    assert.deepEqual(body, {
      host: "matchwire.dev",
      key: KEY,
      keyLocation: `https://matchwire.dev/${KEY}.txt`,
      urlList: SENT,
    });
    assert.deepEqual(result.lines.slice(0, 1), [SERVED_LINE]);
    assert.deepEqual(result.pageGets.map(({ url }) => url).sort(), SENT);
    assert.deepEqual(result.record?.pages, CHANGED);
    assert.deepEqual(result.record?.receipt, {
      at: new Date(+START + HOUR).toISOString(),
      commit: A,
      httpStatus: status,
      answer,
      updated: 2,
      removed: 1,
    });
    assert.equal("pending" in (result.record ?? {}), false);
    assert.equal(result.writes.length, 1);
  }
});

test("AC18 an unconfirmed page is left out, the rest is sent and recorded, and the run is red", async () => {
  const w = changedWorld({
    pages: {
      [u("/ja/docs")]: { status: 200 },
      [u("/docs/new")]: { status: 200, headers: { "x-robots-tag": "noindex" } },
    },
  });
  const result = await act("notify", w);
  assert.equal(result.code, 1);
  assert.deepEqual(JSON.parse(result.posts[0]?.body ?? "").urlList, [u("/docs/a")]);
  assert.deepEqual(result.record?.pages, { ...SERVED, [u("/docs/a")]: v("9") });
  // Nothing confirmed: nothing is sent and the record is not written at all.
  const none = await act(
    "notify",
    changedWorld({
      pages: {
        [u("/ja/docs")]: { status: 307, headers: { location: "/docs" } },
        [u("/docs/a")]: { status: 500 },
        [u("/docs/new")]: { status: 404 },
      },
    }),
  );
  assert.equal(none.code, 1);
  assert.equal(none.posts.length + none.writes.length, 0);
  // A page that never answers is asked twice, then left out like the others.
  const down = await act(
    "notify",
    changedWorld({ pages: { [u("/docs/a")]: "down", [u("/ja/docs")]: { status: 410 } } }),
  );
  assert.equal(down.code, 1);
  assert.equal(down.pageGets.filter(({ url }) => url === u("/docs/a")).length, 2);
  assert.deepEqual(JSON.parse(down.posts[0]?.body ?? "").urlList, [u("/docs/new"), u("/ja/docs")]);
});

test("AC19 server errors are tried three times and tolerated for a day; a 429 is obeyed, not retried", async () => {
  const w = changedWorld({ indexnow: [{ status: 500 }, "down", { status: 503 }] });
  const failed = await act("notify", w);
  assert.equal(failed.code, 0);
  assert.equal(failed.posts.length, 3);
  assert.deepEqual(failed.slept, [5_000, 20_000]);
  assert.deepEqual(failed.record?.pages, SERVED);
  assert.deepEqual(failed.record?.pending, {
    since: START.toISOString(),
    attempts: 1,
    answer: "server_error",
  });
  w.indexnow = [{ status: 500 }, { status: 500 }, { status: 500 }];
  assert.equal((await act("notify", w, new Date(+START + 24 * HOUR))).code, 0);
  w.indexnow = [{ status: 500 }, { status: 500 }, { status: 500 }];
  const overdue = await act("notify", w, new Date(+START + 24 * HOUR + 1));
  assert.equal(overdue.code, 1);
  assert.equal(overdue.record?.pending?.since, START.toISOString());
  assert.equal(overdue.record?.pending?.attempts, 3);
  w.indexnow = [{ status: 500 }, { status: 200 }];
  const healed = await act("notify", w, new Date(+START + 25 * HOUR));
  assert.equal(healed.code, 0);
  assert.deepEqual(healed.slept, [5_000]);
  assert.deepEqual(healed.record?.pages, CHANGED);
  assert.equal("pending" in (healed.record ?? {}), false);

  const limited = changedWorld({ indexnow: [{ status: 429, headers: { "retry-after": "1800" } }] });
  const first = await act("notify", limited);
  assert.equal(first.code, 0);
  assert.equal(first.posts.length, 1);
  assert.deepEqual(first.slept, []);
  assert.equal(first.record?.pending?.until, new Date(+START + HOUR / 2).toISOString());
  limited.indexnow = [{ status: 200 }];
  const early = await act("notify", limited, new Date(+START + HOUR / 2 - 1));
  assert.equal(early.code, 0);
  assert.equal(early.posts.length + early.pageGets.length + early.writes.length, 0);
  const late = await act("notify", limited, new Date(+START + HOUR / 2));
  assert.equal(late.code, 0);
  assert.equal(late.posts.length, 1);
  assert.deepEqual(late.record?.pages, CHANGED);
});

test("AC20 a refusal of the request or the key is one call, no version moved, and a red run", async () => {
  for (const [status, answer] of [
    [400, "rejected"],
    [403, "unauthorized"],
    [422, "unauthorized"],
  ] as const) {
    const result = await act("notify", changedWorld({ indexnow: [{ status }, { status: 200 }] }));
    assert.equal(result.code, 1, String(status));
    assert.equal(result.posts.length, 1);
    assert.deepEqual(result.slept, []);
    assert.deepEqual(result.record?.pages, SERVED);
    assert.equal(result.record?.pending?.answer, answer);
  }
});

test("AC21 a deployment that changes during the run sends nothing and writes nothing", async () => {
  const result = await act("notify", changedWorld({ commits: [A, B] }));
  assert.equal(result.code, 0);
  assert.equal(result.posts.length + result.writes.length, 0);
  assert.equal(result.pageGets.length, 3);
  assert.match(result.lines.join("\n"), /::warning::.*deployment changed/);
});

test("AC22 an unreadable record is never overwritten, and a lost write is a red run", async () => {
  for (const record of [
    "",
    "{",
    "<html>",
    JSON.stringify({ schema: 2 }),
    JSON.stringify(baselineReceipts("https://other.example", {}, START, A)),
  ]) {
    const result = await act("notify", changedWorld({ record }));
    assert.equal(result.code, 1, record);
    assert.equal(result.posts.length + result.writes.length + result.pageGets.length, 0);
    assert.equal(result.text, record, "left exactly as it was");
  }
  const conflict = await act("notify", changedWorld({ conflict: true }));
  assert.equal(conflict.code, 1);
  assert.equal(conflict.posts.length, 1, "the notification had gone out");
  assert.deepEqual(conflict.record?.pages, SERVED);
  assert.equal((await act("notify", world({ record: null, conflict: true }))).code, 1);
});

test("a refused page list or an unnamed deployment stops the run before any page is read", async () => {
  const lists: unknown[] = [
    { origin: "https://other.example", pages: CHANGED },
    { origin: ORIGIN, pages: { ...CHANGED, [u("/api/health")]: v("1") } },
    { origin: ORIGIN, pages: {} },
    "<html>not json</html>",
  ];
  for (const list of lists) {
    const result = await act("notify", changedWorld({ list }));
    assert.equal(result.code, 1, JSON.stringify(list));
    assert.equal(result.posts.length + result.writes.length + result.pageGets.length, 0);
  }
  const unnamed = await act("notify", changedWorld({ commits: ["not-a-commit"] }));
  assert.equal(unnamed.code, 1);
  assert.equal(unnamed.posts.length + unnamed.writes.length, 0);
});

test("a failure with nothing left to announce is settled without a POST", async () => {
  const w = changedWorld({ indexnow: [{ status: 429 }] });
  await act("notify", w);
  w.list = { origin: ORIGIN, pages: SERVED };
  const settled = await act("notify", w, new Date(+START + HOUR));
  assert.equal(settled.code, 0);
  assert.equal(settled.posts.length + settled.pageGets.length, 0);
  assert.equal("pending" in (settled.record ?? {}), false);
});

test("a pause that outlasts the day turns the run red without sending", async () => {
  const w = changedWorld({ indexnow: [{ status: 500 }, { status: 500 }, { status: 500 }] });
  await act("notify", w);
  w.indexnow = [{ status: 429, headers: { "retry-after": "7200" } }];
  const limited = await act("notify", w, new Date(+START + 23 * HOUR));
  assert.equal(limited.code, 0);
  assert.equal(limited.record?.pending?.since, START.toISOString());
  assert.equal(limited.record?.pending?.until, new Date(+START + 25 * HOUR).toISOString());
  w.indexnow = [{ status: 200 }];
  const paused = await act("notify", w, new Date(+START + 24 * HOUR));
  assert.equal(paused.code, 0, "paused, and a day is not yet over");
  const overdue = await act("notify", w, new Date(+START + 24 * HOUR + 1));
  assert.equal(overdue.code, 1);
  assert.equal(overdue.posts.length + overdue.pageGets.length + overdue.writes.length, 0);
});

test("more URLs than one submission carries go in several, and none follows an unaccepted one", async () => {
  const many: Pages = { ...SERVED };
  for (let index = 0; index < 10_001; index += 1) many[u(`/docs/p${index}`)] = v("5");
  const list = { origin: ORIGIN, pages: many };
  const both = await act("notify", world({ list, indexnow: [{ status: 200 }, { status: 429 }] }));
  assert.equal(both.code, 0);
  assert.deepEqual(
    both.posts.map(({ body }) => (JSON.parse(body ?? "") as { urlList: string[] }).urlList.length),
    [10_000, 1],
  );
  assert.equal(Object.keys(both.record?.pages ?? {}).length, 3 + 10_000);
  assert.equal(both.record?.receipt?.updated, 10_000);
  assert.equal(both.record?.pending?.answer, "rate_limited");
  const stopped = await act(
    "notify",
    world({ list, indexnow: [{ status: 429 }, { status: 200 }] }),
  );
  assert.equal(stopped.posts.length, 1);
  assert.deepEqual(stopped.record?.pages, SERVED);
});

test("AC23 plan prints what a notify would send, and posts and writes nothing", async () => {
  const result = await act("plan", changedWorld());
  assert.equal(result.code, 0);
  assert.equal(result.posts.length + result.writes.length, 0);
  for (const url of SENT)
    assert.ok(
      result.lines.some((line) => line.endsWith(`: ${url}`)),
      url,
    );
  assert.equal(
    result.calls.every(({ method }) => method === "GET"),
    true,
  );
  const unconfirmed = await act(
    "plan",
    changedWorld({ pages: { [u("/ja/docs")]: { status: 200 } } }),
  );
  assert.equal(unconfirmed.code, 1, "a plan with an unconfirmed page is red too");
  assert.equal(unconfirmed.posts.length + unconfirmed.writes.length, 0);
  assert.deepEqual(result.lines.slice(0, 1), [SERVED_LINE]);
  // Without a key the plan says the key file was not checked, and reads on the same.
  const keyless = await act("plan", changedWorld(), START, null);
  assert.equal(keyless.code, 0);
  assert.equal(keyless.posts.length + keyless.writes.length, 0);
  assert.deepEqual(keyless.lines, [UNCHECKED_LINE, ...result.lines.slice(1)]);
  assert.equal(
    keyless.calls.some(({ url }) => url.endsWith(".txt")),
    false,
  );
  const baseline = await act("plan", world({ record: null }));
  assert.equal(baseline.code, 0);
  assert.equal(baseline.writes.length + baseline.pageGets.length, 0);
  assert.deepEqual(
    baseline.lines.filter((line) => line.startsWith("baseline:")),
    ["baseline: no record yet; a notify would record it and send nothing"],
  );
});

test("unusable input is exit 2 before any request", async () => {
  const lines: string[] = [];
  const outside = noRequest();
  const io = (store: ReceiptStore | null): Io => ({
    fetch: outside.fetch,
    store,
    now: () => START,
    sleep: async () => {},
    log: (line) => {
      lines.push(line);
      LEAKS.push(line);
    },
  });
  for (const origin of ["http://matchwire.dev", "https://matchwire.dev/", "matchwire.dev", ""])
    assert.equal(await run("notify", origin, io({} as ReceiptStore), KEY), 2, origin);
  lines.length = 0;
  assert.equal(await run("notify", ORIGIN, io(null), KEY), 2);
  assert.deepEqual(lines, [
    "::error::docs-indexnow: notify needs GITHUB_REPOSITORY and GITHUB_TOKEN for the record",
  ]);
  // With no key a notify is off before it asks for anything else: dark, not unusable.
  for (const given of [undefined, "", " \n"]) {
    lines.length = 0;
    assert.equal(await run("notify", ORIGIN, io(null), given), 0);
    assert.deepEqual(lines, [
      "dark: no IndexNow key was given (MW_DOCS_INDEXNOW_KEY); nothing is sent",
    ]);
  }
  // A plan with no way to the record says so; it never prints the baseline
  // line for a record it did not look for.
  lines.length = 0;
  assert.equal(await run("plan", ORIGIN, io(null), KEY), 2);
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.match(lines[0] ?? "", /^::error::docs-indexnow: .*GITHUB_REPOSITORY/);
  assert.equal(lines.join("\n").includes("baseline"), false);
  assert.deepEqual(outside.urls, []);
});

test("the command line gives a plan no record without a repository named owner/repo", async () => {
  for (const env of [{}, { GITHUB_REPOSITORY: "" }, { GITHUB_REPOSITORY: "matchwire" }]) {
    const lines: string[] = [];
    const outside = noRequest();
    const code = await main(PLAN_ARGV, env, { ...outside, log: (line) => lines.push(line) });
    assert.equal(code, 2, JSON.stringify(env));
    assert.deepEqual(outside.urls, [], JSON.stringify(env));
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0] ?? "", /^::error::docs-indexnow: plan needs GITHUB_REPOSITORY/);
  }
});

/** Every documented `plan` command, in a code span or a block: its variables and its arguments. */
function documentedPlans(markdown: string) {
  const tree = fromMarkdown(markdown, {
    extensions: [gfm()],
    mdastExtensions: [gfmFromMarkdown()],
  });
  const plans: { env: Record<string, string>; argv: string[] }[] = [];
  visit(tree, (node) => {
    if (node.type !== "inlineCode" && node.type !== "code") return;
    for (const line of node.value.split("\n")) {
      const words = line.split(/\s+/).filter((word) => word !== "");
      const script = words.findIndex((word) => word.endsWith("docs-indexnow.ts"));
      if (script === -1 || !words.includes("plan")) continue;
      assert.deepEqual(words.slice(script - 1, script + 1), ["node", "scripts/docs-indexnow.ts"]);
      const assignments = words.slice(0, script - 1).map((word) => word.split("="));
      for (const pair of assignments) assert.equal(pair.length, 2, line);
      plans.push({ env: Object.fromEntries(assignments), argv: words.slice(script + 1) });
    }
  });
  return plans;
}

/** Runs one documented command as an operator would — no key in hand — and names what was requested. */
async function follow({ env, argv }: { env: Record<string, string>; argv: string[] }) {
  const urls: string[] = [];
  const lines: string[] = [];
  const fetchFake = (async (input: string | URL | Request) => {
    const url = String(input);
    urls.push(url);
    if (url === `${ORIGIN}/api/health`) return Response.json({ status: "ok", commit: A });
    if (url === `${ORIGIN}/api/page-versions`)
      return Response.json({ origin: ORIGIN, pages: SERVED });
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const code = await main(argv, env, { fetch: fetchFake, log: (line) => lines.push(line) });
  LEAKS.push(...lines);
  return { code, urls, lines };
}

test("the documented plan command is one that reads the record", async () => {
  const command = "node scripts/docs-indexnow.ts plan --origin https://matchwire.dev";
  const fence = "```";
  const planted = `Run \`${command}\` first.\n\n${fence}sh\n${command.replace(".ts ", ".ts  ")}\n${fence}\n`;
  const [bare, fenced, ...more] = documentedPlans(planted);
  assert.deepEqual(bare, { env: {}, argv: PLAN_ARGV });
  assert.deepEqual(fenced, bare, "a block and a second space are read like a span");
  assert.deepEqual(more, []);
  const stopped = await follow(bare as NonNullable<typeof bare>);
  assert.equal(stopped.code, 2, "the command without its variable reads nothing");
  assert.deepEqual(stopped.urls, []);

  const policy = readFileSync(new URL("../docs/crawler-policy.md", import.meta.url), "utf8");
  const plans = documentedPlans(policy);
  assert.ok(plans.length > 0, "the policy documents a plan command");
  for (const documented of plans) {
    const result = await follow(documented);
    assert.equal(result.code, 0, result.lines.join("\n"));
    const record = `https://api.github.com/repos/${documented.env.GITHUB_REPOSITORY}/contents/matchwire.dev.json?ref=indexnow-receipts`;
    assert.ok(result.urls.includes(record), result.urls.join("\n"));
    assert.deepEqual(result.lines.slice(0, 1), [UNCHECKED_LINE]);
    assert.ok(
      result.lines.includes("baseline: no record yet; a notify would record it and send nothing"),
    );
    assert.equal(
      result.urls.some((url) => url.endsWith(".txt")),
      false,
      "a plan with no key reads no key file",
    );
  }
});

test("the command line hands the run MW_DOCS_INDEXNOW_KEY and reads no other variable for a key", async () => {
  const lines: string[] = [];
  const outside = noRequest();
  const log = (line: string) => {
    lines.push(line);
    LEAKS.push(line);
  };
  const OWN = ["GITHUB_REPOSITORY", "GITHUB_TOKEN", "MW_DOCS_INDEXNOW_KEY"];
  /**
   * An environment that records every read. A name of the script's own that
   * it is not given is absent; every other name there is holds a key.
   */
  const recording = (given: Record<string, string>) => {
    const read = new Set<string>();
    const env = new Proxy(given as Record<string, string | undefined>, {
      get(target, name) {
        if (typeof name !== "string") return undefined;
        read.add(name);
        if (name in target) return target[name];
        return OWN.includes(name) ? undefined : OTHER_KEY;
      },
    });
    return { env, read };
  };
  const base = { GITHUB_REPOSITORY: "matchwire/matchwire", GITHUB_TOKEN: "planted-token" };
  const argv = ["notify", "--origin", ORIGIN];
  // No key under its own name — absent, or empty as an unset secret arrives —
  // is a dark run, whatever every other variable holds, the app's
  // MW_INDEXNOW_KEY included.
  const dark = recording({ ...base });
  for (const { env, read } of [dark, recording({ ...base, MW_DOCS_INDEXNOW_KEY: "" })]) {
    lines.length = 0;
    assert.equal(await main(argv, env, { ...outside, log }), 0);
    assert.deepEqual(outside.urls, []);
    assert.match(lines.join("\n"), /^dark: /);
    assert.deepEqual([...read].sort(), OWN);
  }
  // Given the key, the first request is its own file; this host answers 404 everywhere.
  lines.length = 0;
  const keyed = recording({ ...base, MW_DOCS_INDEXNOW_KEY: ` ${KEY}\n` });
  assert.equal(await main(argv, keyed.env, { ...outside, log }), 0);
  assert.deepEqual(outside.urls, [u(`/${KEY}.txt`)]);
  assert.match(lines.join("\n"), /^::warning::docs-indexnow: this host does not serve the key/);
  assert.deepEqual([...keyed.read].sort(), OWN);
  // And the process's own environment is reached in one place, the line that
  // hands it to `main`: a second read inside the script bypasses the record above.
  const source = readFileSync(new URL("./docs-indexnow.ts", import.meta.url), "utf8");
  assert.equal(source.split("process.env").length - 1, 1);
});

test("a failure that carries the key in its message is reported without it", async () => {
  const lines: string[] = [];
  const fetchFake = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url === u(`/${KEY}.txt`)) return new Response(KEY);
    if (url === `${ORIGIN}/api/health`) return Response.json({ status: "ok", commit: A });
    if (url === `${ORIGIN}/api/page-versions`)
      return Response.json({ origin: ORIGIN, pages: SERVED });
    // The record's store: a failure whose message quotes the key.
    throw new Error(`planted failure quoting ${KEY}`);
  }) as typeof fetch;
  const env = {
    GITHUB_REPOSITORY: "matchwire/matchwire",
    GITHUB_TOKEN: "planted-token",
    MW_DOCS_INDEXNOW_KEY: KEY,
  };
  const code = await main(["notify", "--origin", ORIGIN], env, {
    fetch: fetchFake,
    log: (line) => lines.push(line),
  });
  LEAKS.push(...lines);
  assert.equal(code, 1);
  assert.deepEqual(lines.slice(0, 2), [SERVED_LINE, `pages served: 3 (commit ${A})`]);
  assert.equal(lines.length, 3, lines.join("\n").replaceAll(KEY, "<key>"));
  assert.match(lines[2] ?? "", /^::error::docs-indexnow: /);
  for (const line of lines) assert.equal(line.includes(KEY), false);
});

test("A15 another key over the same record announces the same URLs, under its own name", async () => {
  const bodies = [];
  for (const given of [KEY, OTHER_KEY]) {
    const served = changedWorld({ key: { status: 200, body: given } });
    const result = await act("notify", served, START, given);
    assert.equal(result.code, 0, given);
    bodies.push(JSON.parse(result.posts[0]?.body ?? "") as Record<string, unknown>);
    assert.equal(result.text?.includes(given), false, "the record holds no key");
  }
  const [first, second] = bodies as [Record<string, unknown>, Record<string, unknown>];
  assert.deepEqual(first.urlList, second.urlList);
  assert.deepEqual(first.urlList, SENT);
  assert.equal(second.key, OTHER_KEY);
  assert.equal(second.keyLocation, `https://matchwire.dev/${OTHER_KEY}.txt`);
});

// The token never enters a run: only the record's store holds it, and that
// store's own suite pins what its errors carry.
test("AC24 no line printed and no record written above carries the key, and no response body was read", () => {
  assert.ok(LEAKS.length > 100, String(LEAKS.length));
  assert.equal(BODY_READS, 0, "no IndexNow response body was read");
  assert.ok(
    LEAKS.some((line) => line.includes(u("/docs/a"))),
    "the public URLs are printed",
  );
  for (const line of LEAKS) {
    assert.equal(line.includes(KEY), false, line);
    assert.equal(line.includes("planted"), false, line);
  }
});
