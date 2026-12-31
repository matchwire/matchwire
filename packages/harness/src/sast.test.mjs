// sast.mjs: the set of files read, the arguments Opengrep receives, the
// fetch-and-verify of the pinned binary against a server on 127.0.0.1, and
// the verdict on a result — errors, files not read and suppressions.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  cacheDir,
  changedFiles,
  ensureBinary,
  isScanned,
  isSuppressed,
  judgeResult,
  opengrepArgs,
  parseArgs,
  RULES_DIR,
  SastError,
} from "./sast.mjs";

test("the set read: implementation files only — no test, fixture, story, mock, build output, generated tree or the schema declarations", () => {
  for (const path of [
    "apps/web/app/routes/home.tsx",
    "packages/jobs/src/deliver.ts",
    "scripts/dev.mjs",
    "packages/harness/src/sast.mjs",
    "commitlint.config.mjs",
    "packages/db/src/schema-helpers.ts",
  ]) {
    assert.ok(isScanned(path), path);
  }
  for (const path of [
    "packages/db/src/schema.ts",
    "apps/web/app/routes/home.test.tsx",
    "apps/web/app/x.spec.ts",
    "packages/harness/src/bin-shims-fixture.mjs",
    "packages/harness/src/review-fixtures.ts",
    "apps/web/app/a.fixture.ts",
    "apps/web/app/a.stories.tsx",
    "apps/web-e2e/helpers/clock.ts",
    "packages/db/test/setup.ts",
    "packages/x/__tests__/a.ts",
    "packages/x/src/mocks/a.ts",
    "packages/x/src/fixtures/a.ts",
    "packages/x/testing/a.ts",
    "packages/x/dist/index.js",
    "apps/docs/.next/server.js",
    "apps/web/next-env.d.ts",
    "docs/design/mock.tsx",
    "packages/db/drizzle/meta/0001_snapshot.ts",
    "packages/db/data/seed.ts",
    "packages/schema/contracts/a.ts",
    "packages/mcp/contracts/tools/a.ts",
    "packages/schema/src/vendor/a.js",
    ".claude/hooks/harness/stop-gate.mjs",
    "packages/harness/sast-rules/x.js",
    "README.md",
    "packages/harness/sast-rules/javascript/eval/rule-eval-with-expression.yml",
  ]) {
    assert.ok(!isScanned(path), path);
  }
});

test("Opengrep receives the in-package rules as its only config, JSON out, its own suppression off, every time-out red, and the targets after `--`", () => {
  assert.ok(statSync(RULES_DIR).isDirectory(), RULES_DIR);
  const args = opengrepArgs(["a.ts", "b.ts"]);
  assert.deepEqual(args, [
    "scan",
    "--config",
    RULES_DIR,
    "--json",
    "--disable-nosem",
    "--timeout",
    "120",
    "--timeout-threshold",
    "0",
    "--quiet",
    "--",
    "a.ts",
    "b.ts",
  ]);
});

test("the cache sits outside the checkout, under XDG_CACHE_HOME and the version", () => {
  assert.equal(cacheDir({ XDG_CACHE_HOME: "/c" }, "9.9.9"), "/c/matchwire/opengrep/9.9.9");
});

test("parseArgs: --all, or --changed with an optional --base; anything else is usage", () => {
  assert.deepEqual(parseArgs(["--all"]), { mode: "all" });
  assert.deepEqual(parseArgs(["--changed"]), { mode: "changed", base: "origin/main" });
  assert.deepEqual(parseArgs(["--changed", "--base", "main"]), { mode: "changed", base: "main" });
  for (const argv of [[], ["--all", "x"], ["--changed", "--base"], ["scan"]]) {
    assert.equal(parseArgs(argv), null, JSON.stringify(argv));
  }
});

async function withServer(handler, body) {
  const server = createServer(handler);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  try {
    return await body(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((done) => server.close(done));
  }
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("ensureBinary: fetches once, verifies the digest, renames into place and reuses the verified copy", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mw-sast-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bytes = Buffer.from("#!/bin/sh\necho opengrep\n");
  let requests = 0;
  await withServer(
    (_request, response) => {
      requests += 1;
      response.end(bytes);
    },
    async (base) => {
      const options = { dir, url: `${base}/opengrep`, sha256: digest(bytes) };
      const path = await ensureBinary(options);
      assert.equal(path, join(dir, "opengrep"));
      assert.equal(statSync(path).mode & 0o111, 0o111);
      assert.equal(await ensureBinary(options), path);
      assert.equal(requests, 1);
      assert.deepEqual(readdirSync(dir), ["opengrep"]);
    },
  );
});

test("ensureBinary: content that differs from the pin, a source that refuses and a source that is not listening are all errors, leaving no file", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mw-sast-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pin = digest(Buffer.from("the real binary"));
  await withServer(
    (request, response) => {
      if (request.url === "/missing") {
        response.statusCode = 404;
        response.end();
        return;
      }
      response.end("something else");
    },
    async (base) => {
      await assert.rejects(
        ensureBinary({ dir, url: `${base}/other`, sha256: pin }),
        (error) => error instanceof SastError && /not the pinned/.test(error.message),
      );
      await assert.rejects(
        ensureBinary({ dir, url: `${base}/missing`, sha256: pin }),
        (error) => error instanceof SastError && /HTTP 404/.test(error.message),
      );
    },
  );
  const closed = await withServer(
    () => {},
    async (base) => base,
  );
  await assert.rejects(
    ensureBinary({ dir, url: `${closed}/opengrep`, sha256: pin, retryWaitMs: 0 }),
    (error) => error instanceof SastError && /could not fetch/.test(error.message),
  );
  assert.deepEqual(readdirSync(dir), []);
});

test("ensureBinary: an HTTP 5xx or a cut connection is fetched once more; any other refusal and a digest that differs are not", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mw-sast-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from("#!/bin/sh\necho opengrep\n");
  const requests = new Map();
  const firstTime = {
    "/503-then-ok": (response) => {
      response.statusCode = 503;
      response.end();
    },
    "/cut-then-ok": (response) => response.socket.destroy(),
    "/cut-body-then-ok": (response) => {
      response.writeHead(200, { "content-length": bytes.length + 10 });
      response.write(bytes, () => setTimeout(() => response.socket.destroy(), 50));
    },
  };
  await withServer(
    (request, response) => {
      const count = (requests.get(request.url) ?? 0) + 1;
      requests.set(request.url, count);
      if (request.url === "/always-500" || request.url === "/403") {
        response.statusCode = request.url === "/always-500" ? 500 : 403;
        response.end();
      } else if (request.url === "/other") {
        response.end("something else");
      } else if (count === 1) {
        firstTime[request.url](response);
      } else {
        response.end(bytes);
      }
    },
    async (base) => {
      const fetchFrom = (path) =>
        ensureBinary({
          dir: join(root, path.slice(1)),
          url: `${base}${path}`,
          sha256: digest(bytes),
          retryWaitMs: 0,
        });
      for (const path of Object.keys(firstTime)) {
        assert.equal(await fetchFrom(path), join(root, path.slice(1), "opengrep"), path);
        assert.equal(requests.get(path), 2, path);
      }
      await assert.rejects(
        fetchFrom("/always-500"),
        (error) =>
          error instanceof SastError &&
          /^could not fetch \S+: HTTP 500, and again 0s later: HTTP 500$/.test(error.message),
      );
      assert.equal(requests.get("/always-500"), 2);
      assert.deepEqual(readdirSync(join(root, "always-500")), []);
      await assert.rejects(fetchFrom("/403"), /HTTP 403$/);
      await assert.rejects(fetchFrom("/other"), /not the pinned/);
      assert.equal(requests.get("/403"), 1);
      assert.equal(requests.get("/other"), 1);
    },
  );
});

test("ensureBinary: a cached copy whose digest is not the pin is fetched again", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mw-sast-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "opengrep"), "tampered");
  const bytes = Buffer.from("genuine");
  await withServer(
    (_request, response) => response.end(bytes),
    async (base) => {
      const path = await ensureBinary({ dir, url: `${base}/o`, sha256: digest(bytes) });
      assert.equal(
        digest(Buffer.from(await (await import("node:fs/promises")).readFile(path))),
        digest(bytes),
      );
    },
  );
});

const RULE =
  "packages.harness.sast-rules.rules.lgpl.javascript.ssrf.rules_lgpl_javascript_ssrf_rule-node-ssrf";
const BARE = "rules_lgpl_javascript_ssrf_rule-node-ssrf";

test("isSuppressed: only a comment that names the finding's rule with a reason and a date, on the line or the line above", () => {
  const good = `// nosemgrep: ${BARE} -- the URL is a constant (2026-12-13)`;
  assert.ok(isSuppressed([`fetch(url); ${good}`], 1, RULE));
  assert.ok(isSuppressed([good, "fetch(url);"], 2, RULE));
  assert.ok(isSuppressed([`{/* nosemgrep: ${BARE} -- reason (#22, 2026-01-02) */}`], 1, RULE));
  for (const comment of [
    "// nosemgrep",
    `// nosemgrep: ${BARE}`,
    "// nosemgrep: rules_lgpl_javascript_ssrf_rule-other -- reason (2026-12-13)",
    `// nosemgrep: ${BARE} -- reason`,
    `// nosemgrep: ${BARE} -- reason (#1)`,
    `// nosemgrep: ${BARE} -- reason (issue 1, 2026-12-13)`,
    `// nosemgrep: ${BARE} -- (2026-12-13)`,
    `// nosemgrep: ${BARE} -- (#1, 2026-12-13)`,
    `// nosemgrep: ${BARE} reason (2026-12-13)`,
    `"nosemgrep: ${BARE} -- not a comment (2026-12-13)"`,
  ]) {
    assert.ok(!isSuppressed([`fetch(url); ${comment}`], 1, RULE), comment);
  }
  assert.ok(!isSuppressed([good, "", "fetch(url);"], 3, RULE), "two lines above is too far");
});

test("judgeResult: every error is red, a target the result does not list as scanned is red, and suppressed findings are counted apart", () => {
  const lines = {
    "a.ts": ["fetch(url);"],
    "b.ts": [`fetch(url); // nosemgrep: ${BARE} -- constant (2026-12-13)`],
  };
  const finding = (path) => ({
    check_id: RULE,
    path,
    start: { line: 1 },
    extra: { message: "User controlled URL\nmore" },
  });
  const result = {
    results: [finding("a.ts"), finding("b.ts")],
    errors: [
      {
        type: "Timeout",
        level: "warn",
        path: "c.ts",
        rule_id: "rule-x",
        message: "Timeout when running rule-x on c.ts\nstack",
      },
    ],
    paths: { scanned: ["a.ts", "b.ts", "c.ts"] },
  };
  const verdict = judgeResult(result, ["a.ts", "b.ts", "c.ts", "d.ts"], (path) => lines[path]);
  assert.deepEqual(verdict, {
    errors: ["c.ts rule-x Timeout: Timeout when running rule-x on c.ts"],
    unread: ["d.ts"],
    findings: [`a.ts:1 ${BARE} User controlled URL`],
    suppressed: 1,
  });
  const clean = judgeResult(
    { results: [], errors: [], paths: { scanned: ["a.ts"] } },
    ["a.ts"],
    () => [],
  );
  assert.deepEqual(clean, { errors: [], unread: [], findings: [], suppressed: 0 });
  const noPaths = judgeResult({ results: [], errors: [] }, ["a.ts"], () => []);
  assert.deepEqual(noPaths.unread, ["a.ts"]);
});

test("changedFiles: the files of the set that differ from the merge base — committed, uncommitted and new — and nothing else", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mw-sast-repo-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => {
    const run = spawnSync("git", args, { cwd: root, encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
  };
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  mkdirSync(join(root, "src"));
  for (const name of ["same.ts", "edited.ts", "staged.ts", "gone.ts"]) {
    writeFileSync(join(root, "src", name), "export {};\n");
  }
  git("add", ".");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "work");
  writeFileSync(join(root, "src", "committed.ts"), "export {};\n");
  writeFileSync(join(root, "src", "committed.test.ts"), "export {};\n");
  git("add", ".");
  git("commit", "-q", "-m", "work");
  writeFileSync(join(root, "src", "edited.ts"), "export const a = 1;\n");
  writeFileSync(join(root, "src", "staged.ts"), "export const b = 1;\n");
  git("add", "src/staged.ts");
  git("rm", "-q", "src/gone.ts");
  writeFileSync(join(root, "src", "new.ts"), "export {};\n");
  writeFileSync(join(root, ".gitignore"), "ignored.ts\n");
  writeFileSync(join(root, "ignored.ts"), "export {};\n");
  assert.deepEqual(changedFiles(root, "main"), [
    "src/committed.ts",
    "src/edited.ts",
    "src/new.ts",
    "src/staged.ts",
  ]);
  assert.ok(!existsSync(join(root, "src", "gone.ts")));
  assert.throws(() => changedFiles(root, "no-such-ref"), SastError);
});
