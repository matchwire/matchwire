import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import {
  decodeEnvelope,
  GitHubReadError,
  githubRead,
  quotaExhausted,
  readMemory,
  responseFailure,
  transient,
  unreadable,
  type ReadFailure,
} from "./github-read.ts";
import { readJson } from "./watch-snapshot.ts";
import { admitReview, downloadReceipt } from "./review-receipt.ts";
import { commit, conditionalGh, fixture, repo } from "./review-fixtures.ts";
import { readPagedEnvelope, PagedReadError } from "./paged-read.mjs";

const observed = Date.UTC(2030, 0, 1);
const primary = [
  "x-ratelimit-remaining",
  "0",
  "x-ratelimit-reset",
  String((observed + 60000) / 1000),
];
const secondary = Buffer.from(
  JSON.stringify({
    message:
      "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
    documentation_url:
      "https://docs.github.com/rest/overview/rate-limits-for-the-rest-api#about-secondary-rate-limits",
  }),
);
const failure = () => responseFailure(403, primary, Buffer.alloc(0), "github.com", observed);

test("A1: quota classification and timing retain only allowlisted facts", () => {
  for (const [status, headers, body, kind, delay] of [
    [403, primary, "", "primary", 60000],
    [429, primary, "", "primary", 60000],
    [403, [...primary, "retry-after", "120"], "", "primary", 120000],
    [429, ["retry-after", "2"], "", "quota", 2000],
    [403, ["retry-after", "2"], secondary, "secondary", 2000],
    [429, ["retry-after", "2"], secondary, "secondary", 2000],
    [429, [], secondary, "secondary", null],
    [429, [...primary, "retry-after", "120"], secondary, "primary", 120000],
    [403, [], "secondary rate limit", "http", null],
    [
      403,
      [],
      JSON.stringify({ message: "permission denied; secondary rate limit documentation" }),
      "http",
      null,
    ],
    [
      403,
      [],
      JSON.stringify({ message: "You have exceeded a secondary rate limit." }),
      "secondary",
      null,
    ],
    [401, primary, secondary, "http", null],
    [403, [], "permission denied", "http", null],
    [200, primary, "{}", "http", null],
    [200, primary, secondary, "http", null],
    [null, [], "secret", "unreadable", null],
    [403, ["x-ratelimit-remaining", "0"], "", "primary", null],
    [429, [], "", "quota", null],
    [403, [...primary, "retry-after", "secret"], "", "primary", null],
    [403, [...primary, "retry-after", "1", "Retry-After", "2"], "", "primary", null],
    [403, [...primary, "x-ratelimit-reset", "0"], "", "primary", null],
    [429, ["retry-after", new Date(observed + 10000).toUTCString()], "", "quota", 10000],
    [429, ["retry-after", new Date(observed - 1000).toUTCString()], "", "quota", null],
    [429, ["retry-after", "0"], "", "quota", null],
  ] as const) {
    const f = responseFailure(status, [...headers], Buffer.from(body), "github.com", observed);
    assert.equal(f.kind, kind);
    assert.equal(f.retryAt, delay === null ? null : observed + delay);
    assert.deepEqual(Object.keys(f).sort(), [
      "host",
      "kind",
      "observedAt",
      "reason",
      "remaining",
      "resetAt",
      "retryAfter",
      "retryAt",
      "shape",
      "status",
      "target",
    ]);
    assert.doesNotMatch(
      JSON.stringify(new GitHubReadError(f)),
      /secret|permission|documentation_url/,
    );
  }
});

test("A2: CLI envelopes preserve decoded body and reject incomplete framing", () => {
  for (const version of ["1.1", "2.0"]) {
    const bytes = Buffer.from(
      `HTTP/${version} 200 OK\nTransfer-Encoding: chunked\r\n\r\nunchanged\r\n`,
    );
    assert.equal(decodeEnvelope(bytes).body.toString(), "unchanged\r\n");
  }
  const duplicate = decodeEnvelope(
    Buffer.from("HTTP/2.0 429 Too Many Requests\nRetry-After: 1\r\nRetry-After: 2\r\n\r\n{}"),
  );
  assert.equal(
    responseFailure(duplicate.status, duplicate.headers, duplicate.body, "github.com", observed)
      .retryAt,
    null,
  );
  assert.throws(
    () => decodeEnvelope(Buffer.from(`HTTP/1.1 200 OK\nX-Fill: ${"x".repeat(81921)}\r\n\r\n`)),
    GitHubReadError,
  );
  for (const text of ["", "HTTP/1.1 403 Forbidden\nRetry-After: 1", "secret\r\n\r\n"])
    assert.throws(() => decodeEnvelope(Buffer.from(text)), GitHubReadError);
});

test("A2: installed gh JSON/diff and failures retain actual envelopes without stderr or debug leakage", async (t) => {
  let calls = 0;
  const server = createServer((req, res) => {
    calls++;
    if (req.url?.startsWith("/graphql")) {
      res.writeHead(200, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 60),
        "retry-after": "2",
      });
      res.end(
        JSON.stringify({
          data: { secret: "fixture-secret" },
          errors: [
            {
              type: req.url.endsWith("primary") ? "RATE_LIMITED" : "OTHER",
              message: req.url.endsWith("secondary")
                ? "You have exceeded a secondary rate limit."
                : "fixture-secret",
            },
          ],
        }),
      );
    } else if (req.url === "/quota") {
      res.writeHead(403, {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(Math.ceil(Date.now() / 1000) + 60),
      });
      res.end('{"message":"fixture-secret"}');
    } else if (req.url === "/large") {
      res.writeHead(200);
      res.end("x".repeat(8192));
    } else if (req.url === "/truncated") {
      res.writeHead(200, { "Content-Length": "9999" });
      res.end("fixture-secret");
    } else {
      res.writeHead(200);
      res.end(req.headers.accept?.includes("diff") ? "diff\nunchanged\n" : '{"ok":true}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert(address && typeof address !== "string");
  const read = async (path: string, diff = false, limit = 65536) => {
    const code = `import { githubRead } from ${JSON.stringify(new URL("./github-read.ts", import.meta.url).href)};try { console.log(JSON.stringify({body:githubRead(${JSON.stringify(`http://127.0.0.1:${address.port}${path}`)},${JSON.stringify(diff ? "application/vnd.github.diff" : "application/json")},process.env,${limit},${JSON.stringify(path.startsWith("/graphql") ? { query: "query { viewer { login } }" } : {})}).toString()})); } catch(e) { console.log(JSON.stringify({message:e.message,failure:e.failure,cause:e.cause})); }`;
    const result = await promisify(execFile)(
      process.execPath,
      ["--input-type=module", "-e", code],
      {
        env: { ...process.env, GH_TOKEN: "fixture-secret", GH_HOST: "github.com", GH_DEBUG: "api" },
        timeout: 35000,
      },
    );
    assert.doesNotMatch(result.stdout + result.stderr, /fixture-secret/);
    return JSON.parse(result.stdout);
  };
  assert.deepEqual(await read("/json"), { body: '{"ok":true}' });
  assert.deepEqual(await read("/diff", true), { body: "diff\nunchanged\n" });
  assert.equal((await read("/quota")).failure.kind, "primary");
  assert.equal((await read("/large", false, 1024)).failure.kind, "unreadable");
  assert.equal((await read("/truncated")).failure.kind, "unreadable");
  for (const kind of ["primary", "secondary", "ordinary"]) {
    const result = await read(`/graphql-${kind}`);
    assert.equal(result.failure.kind, kind === "ordinary" ? "http" : kind);
    assert.equal(result.failure.status, 200);
  }
  assert.equal(calls, 8);
});

test("A2/A4: quota discards earlier pages and stops the actual admission chain at every read", async () => {
  const error = new GitHubReadError(failure());
  let pages = 0;
  assert.throws(
    () =>
      readPagedEnvelope(
        () => {
          pages++;
          if (pages === 2) throw error;
          return { total_count: 101, rows: Array.from({ length: 100 }, (_, id) => ({ id })) };
        },
        "page?",
        "rows",
      ),
    (e: unknown) => e instanceof PagedReadError && e.cause === error,
  );
  assert.equal(pages, 2);
  const make = () => {
    const f = fixture();
    f.current.run.status = "completed";
    f.current.run.conclusion = "success";
    f.data.set("repos/example/repo/actions/workflows/claude-review.yml", {
      id: 90,
      path: ".github/workflows/claude-review.yml",
      state: "active",
    });
    return f;
  };
  const baseline = make();
  let total = 0;
  for (const key of ["api", "diff", "download"] as const) {
    const original = baseline.t[key];
    baseline.t[key] = ((...args: never[]) => {
      total++;
      return Reflect.apply(original, baseline.t, args);
    }) as never;
  }
  assert.equal((await admitReview(repo.name, 7, commit(1), baseline.t)).state, "admitted");
  for (let cut = 1; cut <= total; cut++) {
    const f = make();
    let count = 0;
    for (const key of ["api", "diff", "download"] as const) {
      const original = f.t[key];
      f.t[key] = ((...args: never[]) => {
        if (++count === cut) throw error;
        return Reflect.apply(original, f.t, args);
      }) as never;
    }
    const result = await admitReview(repo.name, 7, commit(1), f.t);
    assert.deepEqual(result, { state: "blocked", reason: error.message, failure: error.failure });
    assert.equal(count, cut);
  }
});

test("A4: a later native history page keeps its quota cause and starts no later read", async () => {
  const f = fixture();
  const error = new GitHubReadError(failure());
  let reads = 0;
  let stopped = false;
  f.data.set("repos/example/repo/actions/workflows/claude-review.yml", {
    id: 90,
    path: ".github/workflows/claude-review.yml",
    state: "active",
  });
  const api = f.t.api;
  f.t.api = (path) => {
    assert(!stopped);
    reads++;
    if (path.includes("created=") && path.endsWith("page=2")) {
      stopped = true;
      throw error;
    }
    if (path.includes("created="))
      return { total_count: 101, workflow_runs: Array.from({ length: 100 }, () => f.current.run) };
    return api(path);
  };
  const result = await admitReview(repo.name, 7, commit(1), f.t);
  assert.deepEqual(result.failure, error.failure);
  assert(stopped);
  assert(reads > 2);
});

test("A3: API quota precedes redirect validation and storage cannot masquerade as API quota", async () => {
  for (const status of [403, 429]) {
    let calls = 0;
    const request: typeof fetch = async () => {
      calls++;
      return new Response(secondary, { status, headers: { "retry-after": "60" } });
    };
    await assert.rejects(
      downloadReceipt(repo.name, 1, "a".repeat(64), request, "fixture-secret"),
      (e: unknown) =>
        e instanceof GitHubReadError && ["secondary", "quota"].includes(e.failure.kind),
    );
    assert.equal(calls, 1);
    calls = 0;
    await assert.rejects(
      downloadReceipt(repo.name, 1, "a".repeat(64), async (_url, options) => {
        if (++calls === 1)
          return new Response(null, {
            status: 302,
            headers: { location: "https://storage.example/signed-secret" },
          });
        assert.equal(options?.headers, undefined);
        return new Response("fixture-secret", { status });
      }),
      (e: unknown) =>
        e instanceof GitHubReadError &&
        e.failure.kind === "storage" &&
        !JSON.stringify(e).includes("secret"),
    );
    assert.equal(calls, 2);
  }
});

test("GraphQL quota is structured, sanitized and keeps conservative timing", () => {
  const secondaryError = Buffer.from(
    JSON.stringify({ errors: [{ message: "You have exceeded a secondary rate limit." }] }),
  );
  assert.equal(responseFailure(403, [], secondaryError, "github.com", observed).kind, "secondary");
  assert.equal(responseFailure(401, primary, secondaryError, "github.com", observed).kind, "http");
  for (const [errors, kind] of [
    [[{ type: "RATE_LIMITED", message: "sentinel" }], "primary"],
    [[{ message: "API rate limit exceeded for user" }], "primary"],
    [[{ message: "You have exceeded a secondary rate limit." }], "secondary"],
    [[{ message: "arbitrary rate limit prose" }], "http"],
    [[], "http"],
  ] as const) {
    const body = Buffer.from(JSON.stringify({ data: { message: "sentinel" }, errors }));
    const f = responseFailure(200, primary, body, "github.com", observed);
    assert.equal(f.kind, kind);
    if (kind === "primary" || kind === "secondary") assert.equal(f.retryAt, observed + 60000);
    assert.doesNotMatch(JSON.stringify(new GitHubReadError(f)), /sentinel/);
    assert.deepEqual(Object.keys(f).sort(), Object.keys(failure()).sort());
    if (kind === "primary") {
      for (const headers of [
        [],
        [...primary, "x-ratelimit-reset", "bad"],
        [...primary, "retry-after", "bad"],
      ])
        assert.equal(responseFailure(200, headers, body, "github.com", observed).retryAt, null);
    }
  }
});

// ---- a failed read names its target and how it failed ----------------------
// A `gh` that prints one canned envelope (or nothing) and exits as told, so the
// reader is driven by exactly the bytes and status gh hands it. The stub also
// writes a secret to stderr: nothing of it may reach a message or a failure.
const SECRET = "fixture-secret";
const PULL = "repos/o/r/pulls/7";
function stubGh(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = join(dir, "calls");
  const envelope = join(dir, "envelope");
  writeFileSync(
    join(dir, "gh"),
    `#!/bin/sh\necho call >> "${calls}"\necho "${SECRET}" >&2\ncat "${envelope}"\n[ "$GH_STUB_EXIT" = KILL ] && kill -KILL $$\nexit "$GH_STUB_EXIT"\n`,
  );
  chmodSync(join(dir, "gh"), 0o755);
  return (bytes: string, exit: number | "KILL" = 1, path = `${PULL}?token=${SECRET}`) => {
    rmSync(calls, { force: true });
    writeFileSync(envelope, bytes);
    const env = {
      ...process.env,
      PATH: `${dir}${delimiter}${process.env.PATH}`,
      GH_HOST: "github.com",
      GH_TOKEN: SECRET,
      GH_STUB_EXIT: String(exit),
    };
    let error: unknown;
    try {
      githubRead(path, undefined, env);
    } catch (thrown) {
      error = thrown;
    }
    assert(error instanceof GitHubReadError, String(error));
    assert.doesNotMatch(JSON.stringify([error.message, error.failure]), new RegExp(SECRET));
    const count = existsSync(calls) ? readFileSync(calls, "utf8").split("\n").length - 1 : 0;
    return { message: error.message, failure: error.failure, calls: count };
  };
}
const envelope = (status: string, headers: string[], body: string) =>
  `HTTP/2.0 ${status}\n${headers.map((h) => `${h}\r\n`).join("")}X-Secret: ${SECRET}\r\n\r\n${body}`;
// As GitHub once answered `pulls/<n>`: 503, a 20-byte text body, a
// Retry-After of 2 seconds and quota remaining.
const UNAVAILABLE = envelope(
  "503 Service Unavailable",
  ["Retry-After: 2", "X-Ratelimit-Remaining: 4173"],
  "Service Unavailable\n",
);

test("a 503 is an answer with a status and a target — transient, read once, never quota", (t) => {
  const gh = stubGh(t);
  const result = gh(UNAVAILABLE);
  assert.equal(result.message, "GitHub answered 503 for repos/o/r/pulls/7");
  assert.equal(result.calls, 1);
  const { observedAt, ...facts } = result.failure;
  assert.deepEqual(facts, {
    kind: "http",
    host: "github.com",
    status: 503,
    remaining: 4173,
    resetAt: null,
    retryAt: observedAt + 2000,
    retryAfter: observedAt + 2000,
    target: PULL,
    shape: "answered",
    reason: null,
  });
  assert.equal(transient(result.failure), true);
  // A GraphQL read reports the status too, though a gateway's body is no JSON.
  const page = gh(envelope("502 Bad Gateway", [], "<html></html>"), 1, "graphql");
  assert.equal(page.message, "GitHub answered 502 for graphql");
  assert.equal(transient(page.failure), true);
});

test("quota keeps its classification and wording, and is never transient", (t) => {
  const gh = stubGh(t);
  const reset = String(Math.ceil(Date.now() / 1000) + 60);
  const limited = JSON.stringify({
    message: "You have exceeded a secondary rate limit.",
  });
  for (const [bytes, kind, wording] of [
    [
      envelope("403 Forbidden", ["X-Ratelimit-Remaining: 0", `X-Ratelimit-Reset: ${reset}`], "{}"),
      "primary",
      /^GitHub quota exhausted; retry no earlier than \d{4}-/,
    ],
    [
      envelope("403 Forbidden", ["Retry-After: 2"], limited),
      "secondary",
      /^GitHub quota exhausted; retry no earlier than \d{4}-/,
    ],
    [
      envelope("429 Too Many Requests", [], "{}"),
      "quota",
      /^GitHub quota exhausted; retry timing unknown$/,
    ],
    // The observed 503's own headers on a quota status change nothing either.
    [
      envelope("429 Too Many Requests", ["Retry-After: 2", "X-Ratelimit-Remaining: 4173"], "x"),
      "quota",
      /^GitHub quota exhausted; retry no earlier than \d{4}-/,
    ],
  ] as const) {
    const result = gh(bytes);
    assert.equal(result.failure.kind, kind);
    assert.match(result.message, wording);
    assert.equal(transient(result.failure), false, kind);
    assert.equal(result.calls, 1);
  }
  // The same for a GraphQL read whose body is no JSON.
  const page = gh(envelope("429 Too Many Requests", [], "<html></html>"), 1, "graphql");
  assert.equal(page.failure.kind, "quota");
});

test("a 4xx is named as the answer it is and is never transient", (t) => {
  const gh = stubGh(t);
  for (const status of [
    "404 Not Found",
    "401 Unauthorized",
    "403 Forbidden",
    "422 Unprocessable",
  ]) {
    const result = gh(envelope(status, [], '{"message":"Not Found"}'));
    assert.equal(result.message, `GitHub answered ${status.slice(0, 3)} for ${PULL}`);
    assert.equal(result.failure.kind, "http");
    assert.equal(transient(result.failure), false, status);
  }
});

test("an answer that cannot be read says why, and is not transient", (t) => {
  const gh = stubGh(t);
  for (const [bytes, exit, reason] of [
    [`HTTP/2.0 200 OK\nX-Fill: ${"x".repeat(81921)}\r\n\r\n{}`, 0, "header boundary"],
    [`${SECRET}\r\n\r\n{}`, 0, "status line"],
    [envelope("200 OK", [], "{}"), 1, "gh failed on a 2xx answer"],
    ["", 4, "gh exit 4 without output"],
    // A gh something else stopped (the stub kills itself) is not a silence.
    ["", "KILL", "gh was stopped"],
  ] as const) {
    const result = gh(bytes, exit);
    assert.equal(result.message, `GitHub response unreadable for ${PULL} (${reason})`);
    assert.equal(result.failure.kind, "unreadable");
    assert.equal(result.failure.shape, "unreadable");
    assert.equal(transient(result.failure), false, reason);
  }
  // GraphQL answered 200 with errors that are not quota: an answer nobody can use.
  const errors = gh(envelope("200 OK", [], `{"errors":[{"message":"${SECRET}"}]}`), 0, "graphql");
  assert.equal(errors.message, "GitHub response unreadable for graphql (errors in the answer)");
  assert.equal(transient(errors.failure), false);
  const text = gh(envelope("200 OK", [], "not json"), 0, "graphql");
  assert.equal(text.message, "GitHub response unreadable for graphql (body is not JSON)");
  // A 2xx REST body that is not JSON is refused by the JSON readers, by name.
  const dir = mkdtempSync(join(tmpdir(), "gh-stub-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "gh"), `#!/bin/sh\nprintf 'HTTP/2.0 200 OK\\n\\r\\n\\r\\nnot json'\n`);
  chmodSync(join(dir, "gh"), 0o755);
  const path = process.env.PATH;
  process.env.PATH = `${dir}${delimiter}${path}`;
  try {
    assert.throws(
      () => readJson(`${PULL}?per_page=1`),
      (error: unknown) =>
        error instanceof GitHubReadError &&
        error.message === `GitHub response unreadable for ${PULL} (body is not JSON)` &&
        !transient(error.failure),
    );
  } finally {
    process.env.PATH = path;
  }
});

test("no response at all is its own shape, and transient", (t) => {
  const gh = stubGh(t);
  const result = gh("");
  assert.equal(result.message, `GitHub gave no response for ${PULL} (gh printed nothing)`);
  assert.deepEqual(
    [result.failure.kind, result.failure.shape, result.failure.status, result.calls],
    ["unreadable", "silent", null, 1],
  );
  assert.equal(transient(result.failure), true);
});

test("transient is 500, 502, 503, 504 and GitHub's silence — nothing else", () => {
  const of = (status: number | null, headers: string[] = [], storage = false) =>
    responseFailure(status, headers, Buffer.alloc(0), "github.com", observed, storage, PULL);
  const table: [ReadFailure | null | undefined, boolean][] = [
    [of(500), true],
    [of(502), true],
    [of(503), true],
    [of(503, ["retry-after", "2"]), true],
    [of(504), true],
    [of(501), false],
    [of(505), false],
    [of(400), false],
    [of(401), false],
    [of(403), false],
    [of(404), false],
    [of(200), false],
    [of(429), false],
    [of(403, primary), false],
    [of(429, primary), false],
    [of(403, ["retry-after", "2"]), false],
    [of(null), false],
    [of(503, [], true), false],
    [unreadable(PULL, "timed out", { silent: true }).failure, true],
    [unreadable(PULL, "status line").failure, false],
    [
      unreadable("artifact storage", "timed out", {
        storage: true,
        silent: true,
      }).failure,
      false,
    ],
    [null, false],
    [undefined, false],
  ];
  for (const [failure, expected] of table)
    assert.equal(transient(failure), expected, JSON.stringify(failure));
  // The wording of each shape, artifact storage's included.
  assert.equal(new GitHubReadError(of(503, [], true)).message, "artifact storage answered 503");
  assert.equal(
    unreadable("artifact storage", "timed out", { storage: true, silent: true }).message,
    "artifact storage gave no response (timed out)",
  );
  assert.equal(
    unreadable("artifact storage", "archive", { storage: true }).message,
    "artifact storage response unreadable (archive)",
  );
});

test("a receipt request GitHub never answered, asked twice, names the artifact read and is transient", async () => {
  const dropped = Object.assign(new TypeError(`fetch failed ${SECRET}`), {
    cause: Object.assign(new Error(`other side closed ${SECRET}`), {
      code: "UND_ERR_SOCKET",
    }),
  });
  let calls = 0;
  await assert.rejects(
    downloadReceipt(
      repo.name,
      13951121468,
      "a".repeat(64),
      async () => {
        calls++;
        throw dropped;
      },
      SECRET,
    ),
    (error: unknown) => {
      assert(error instanceof GitHubReadError);
      assert.equal(
        error.message,
        "GitHub gave no response for actions/artifacts/13951121468/zip (connection closed)",
      );
      assert.equal(transient(error.failure), true);
      assert.doesNotMatch(JSON.stringify([error.message, error.failure]), new RegExp(SECRET));
      return true;
    },
  );
  assert.equal(calls, 2);
  // GitHub answering the same request with a 503 is the answered shape, asked once.
  calls = 0;
  await assert.rejects(
    downloadReceipt(
      repo.name,
      1,
      "a".repeat(64),
      async () => {
        calls++;
        return new Response("Service Unavailable\n", { status: 503 });
      },
      SECRET,
    ),
    (error: unknown) =>
      error instanceof GitHubReadError &&
      error.message === "GitHub answered 503 for actions/artifacts/1/zip" &&
      transient(error.failure),
  );
  assert.equal(calls, 1);
  // Storage that never answers (after its one in-place retry) is not transient.
  calls = 0;
  await assert.rejects(
    downloadReceipt(repo.name, 1, "a".repeat(64), async () => {
      if (++calls === 1)
        return new Response(null, {
          status: 302,
          headers: { location: "https://storage.example/signed" },
        });
      throw dropped;
    }),
    (error: unknown) =>
      error instanceof GitHubReadError &&
      error.message === "artifact storage gave no response (connection closed)" &&
      !transient(error.failure),
  );
  assert.equal(calls, 3);
  // Storage answering 200 with nothing to read is unreadable, in those words.
  calls = 0;
  await assert.rejects(
    downloadReceipt(repo.name, 1, "a".repeat(64), async () =>
      ++calls === 1
        ? new Response(null, {
            status: 302,
            headers: { location: "https://storage.example/signed" },
          })
        : new Response(null, { status: 200 }),
    ),
    (error: unknown) =>
      error instanceof GitHubReadError &&
      error.message === "artifact storage response unreadable (no body)" &&
      !transient(error.failure),
  );
});

// ---- A reader with a memory asks conditionally -----------------------------
// The stub answers as gh reports GitHub's conditional reads; each test reads
// off its record which validator, if any, every call carried.
const wireStub = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), "gh-conditional-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return conditionalGh(dir);
};
const tag = (body: string) => `W/"${createHash("sha256").update(body).digest("hex")}"`;
const DIFF = "application/vnd.github.diff";

test("a remembered validator is sent back, and a 304 returns the answer it was stored under", (t) => {
  const gh = wireStub(t);
  const memory = readMemory();
  const read = (path = PULL, accept?: string) =>
    githubRead(path, accept, gh.env, undefined, undefined, memory).toString();
  gh.answer(PULL, '{"state":"open"}');
  gh.answer(`diff ${PULL}`, "diff one\n");
  assert.equal(read(), '{"state":"open"}');
  assert.equal(read(), '{"state":"open"}');
  // The same path under another media type is another question.
  assert.equal(read(PULL, DIFF), "diff one\n");
  assert.equal(read(PULL, DIFF), "diff one\n");
  assert.deepEqual(
    gh.taken().map((call) => call.condition),
    [null, tag('{"state":"open"}'), null, tag("diff one\n")],
  );
  // A changed answer is a 200: the new body is returned and its validator is the next one sent.
  gh.answer(PULL, '{"state":"closed"}');
  assert.equal(read(), '{"state":"closed"}');
  assert.equal(read(), '{"state":"closed"}');
  assert.deepEqual(
    gh.taken().map((call) => call.condition),
    [tag('{"state":"open"}'), tag('{"state":"closed"}')],
  );
  // What the caller is handed is its own copy, from a 304 and from a 200 alike:
  // writing over it changes no later answer.
  githubRead(PULL, undefined, gh.env, undefined, undefined, memory).fill(0);
  assert.equal(read(), '{"state":"closed"}');
  gh.answer(PULL, '{"state":"merged"}');
  githubRead(PULL, undefined, gh.env, undefined, undefined, memory).fill(0);
  assert.equal(read(), '{"state":"merged"}');
  gh.taken();
  // A question is its path with its query, on its host: each page keeps its own validator.
  const pages = [`${PULL}/files?page=1`, `${PULL}/files?page=2`] as const;
  for (const page of pages) gh.answer(page, `"${page}"`);
  for (const page of [...pages, ...pages]) assert.equal(read(page), `"${page}"`);
  githubRead(
    pages[0],
    undefined,
    { ...gh.env, GH_HOST: "ghe.example" },
    undefined,
    undefined,
    memory,
  );
  assert.deepEqual(
    gh.taken().map((call) => call.condition),
    [null, null, tag(`"${pages[0]}"`), tag(`"${pages[1]}"`), null],
  );
});

test("a 304 nobody can match to a remembered answer is unreadable, never an empty success", (t) => {
  const gh = wireStub(t);
  const notModified = (etag: string, body = "") =>
    `HTTP/2.0 304 Not Modified\nEtag: ${etag}\r\n\r\n${body}`;
  const failure = (memory: ReturnType<typeof readMemory> | undefined) => {
    try {
      githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
    } catch (error) {
      assert(error instanceof GitHubReadError);
      return error.message;
    }
    return assert.fail("the read returned");
  };
  // Nothing remembered for this read.
  gh.answer(PULL, { raw: notModified('W/"x"'), exit: 1 });
  assert.equal(
    failure(readMemory()),
    `GitHub response unreadable for ${PULL} (not modified without a remembered answer)`,
  );
  // Remembered, but the 304 names another validator, or carries a body.
  const memory = readMemory();
  gh.answer(PULL, '{"state":"open"}');
  githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
  gh.answer(PULL, { raw: notModified('W/"other"'), exit: 1 });
  assert.equal(
    failure(memory),
    `GitHub response unreadable for ${PULL} (not modified under another validator)`,
  );
  gh.answer(PULL, { raw: notModified(tag('{"state":"open"}'), "{}"), exit: 1 });
  assert.equal(
    failure(memory),
    `GitHub response unreadable for ${PULL} (not modified with a body)`,
  );
  // A reader without a memory never asked conditionally: a 304 is the 3xx it always was.
  assert.equal(failure(undefined), `GitHub answered 304 for ${PULL}`);
});

test("a conditional read that fails keeps its classification and never returns what was remembered", (t) => {
  const gh = wireStub(t);
  const memory = readMemory();
  gh.answer(PULL, '{"state":"open"}');
  githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
  const reset = String(Math.ceil(Date.now() / 1000) + 60);
  for (const [raw, exit, kind, isTransient] of [
    [
      envelope("403 Forbidden", ["X-Ratelimit-Remaining: 0", `X-Ratelimit-Reset: ${reset}`], "{}"),
      1,
      "primary",
      false,
    ],
    [envelope("429 Too Many Requests", [], "{}"), 1, "quota", false],
    [UNAVAILABLE, 1, "http", true],
    [envelope("404 Not Found", [], '{"message":"Not Found"}'), 1, "http", false],
    [envelope("200 OK", [], '{"state":"open"}'), 1, "unreadable", false],
    [`${SECRET}\r\n\r\n{}`, 0, "unreadable", false],
    ["", 1, "unreadable", true],
    ["", 4, "unreadable", false],
  ] as const) {
    gh.answer(PULL, { raw, exit });
    gh.taken();
    let error: unknown;
    try {
      githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
    } catch (thrown) {
      error = thrown;
    }
    assert(error instanceof GitHubReadError, `${kind}: the read returned`);
    assert.equal(error.failure.kind, kind);
    assert.equal(transient(error.failure), isTransient, raw.slice(0, 20));
    assert.equal(quotaExhausted(error.failure), kind === "primary" || kind === "quota");
    // The failed read was itself conditional, and was asked once.
    assert.deepEqual(
      gh.taken().map((call) => call.condition),
      [tag('{"state":"open"}')],
    );
  }
});

test("without a memory no validator is sent; a POST never carries one; memories share nothing", (t) => {
  const gh = wireStub(t);
  gh.answer(PULL, '{"state":"open"}');
  gh.answer("graphql", '{"data":{}}');
  // The merge tools' shape: the same read twice, no memory.
  githubRead(PULL, undefined, gh.env);
  githubRead(PULL, undefined, gh.env);
  const memory = readMemory();
  githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
  // Another process's memory is another memory.
  githubRead(PULL, undefined, gh.env, undefined, undefined, readMemory());
  for (let i = 0; i < 2; i += 1)
    githubRead("graphql", undefined, gh.env, undefined, { query: "query { a }" }, memory);
  assert.deepEqual(
    gh.taken().map((call) => call.condition),
    [null, null, null, null, null, null],
  );
  // An answer without a usable validator is not remembered, and drops the one before it.
  githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
  for (const etag of [null, "plain", `"${"x".repeat(201)}"`]) {
    gh.answer(PULL, { body: '{"state":"open"}', etag });
    githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
    githubRead(PULL, undefined, gh.env, undefined, undefined, memory);
  }
  assert.deepEqual(
    gh.taken().map((call) => call.condition),
    [tag('{"state":"open"}'), tag('{"state":"open"}'), null, null, null, null, null],
  );
});

test("past its bounds a memory drops the oldest answers, which are then asked unconditionally", (t) => {
  const gh = wireStub(t);
  const paths = ["repos/o/r/a", "repos/o/r/b", "repos/o/r/c"] as const;
  for (const path of paths) gh.answer(path, `"${path}"`);
  const conditions = (memory: ReturnType<typeof readMemory>, order: readonly string[]) => {
    for (const path of order) githubRead(path, undefined, gh.env, undefined, undefined, memory);
    return gh.taken().map((call) => (call.condition === null ? "plain" : "conditional"));
  };
  const [a, b, c] = paths;
  // Two entries: reading c drops a (the oldest); b and c are still remembered.
  assert.deepEqual(conditions(readMemory({ maxEntries: 2 }), [a, b, c, b, c, a]), [
    "plain",
    "plain",
    "plain",
    "conditional",
    "conditional",
    "plain",
  ]);
  // A confirmed answer is young again: after a's 304, b is the oldest.
  assert.deepEqual(conditions(readMemory({ maxEntries: 2 }), [a, b, a, c, a, b]), [
    "plain",
    "plain",
    "conditional",
    "plain",
    "conditional",
    "plain",
  ]);
  // Bytes: each body is 13 bytes, so 30 hold two; one larger than the bound is never kept.
  assert.deepEqual(conditions(readMemory({ maxBytes: 30 }), [a, b, c, c, a]), [
    "plain",
    "plain",
    "plain",
    "conditional",
    "plain",
  ]);
  assert.deepEqual(conditions(readMemory({ maxBytes: 5 }), [a, a]), ["plain", "plain"]);
});
