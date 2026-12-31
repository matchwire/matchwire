// Acceptance tests for check-app-edition.mjs against this test's own HTTP
// servers on port 0 (never a fixed port — checkouts run side by side): a match
// is 0, another edition is 1, an unreadable endpoint is 2, and a `--backend`
// mismatch alone is 1.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("./check-app-edition.mjs", import.meta.url));

/** A server answering `routes[path]` as JSON (a string body is sent as-is); resolves to its origin. */
async function serve(t, routes) {
  const server = createServer((req, res) => {
    const answer = routes[req.url];
    if (answer === undefined) {
      res.writeHead(404).end("no");
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(typeof answer === "string" ? answer : JSON.stringify(answer));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

/** Runs the script asynchronously — the servers above live in THIS process and must stay able to answer. */
function invoke(args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [SCRIPT, ...args], { encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ status: error ? error.code : 0, stdout, stderr }),
    );
  });
}

test("(a) the expected edition answers 0 and prints the health line", async (t) => {
  const web = await serve(t, { "/api/health": { status: "ok", commit: null, edition: "ee" } });
  const result = await invoke([web, "--expect", "ee"]);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'web: {"status":"ok","commit":null,"edition":"ee"}\n');
});

test("(b) another edition answers 1 and names both, with the two remedies", async (t) => {
  const web = await serve(t, {
    "/api/health": { status: "ok", commit: null, edition: "community" },
  });
  const result = await invoke([`${web}/`, "--expect", "ee"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /web: expected edition ee, actual community/);
  assert.match(result.stderr, /just ee-dev <private checkout>/);
  assert.match(result.stderr, /just ee-off/);
});

test("(c) an endpoint that cannot be read answers 2", async (t) => {
  const noRoute = await serve(t, {});
  assert.equal((await invoke([noRoute, "--expect", "ee"])).status, 2, "a 404 without JSON");
  const html = await serve(t, { "/api/health": "<html>vite error</html>" });
  assert.equal((await invoke([html, "--expect", "ee"])).status, 2, "a non-JSON body");
  const noEdition = await serve(t, { "/api/health": { status: "ok" } });
  assert.equal((await invoke([noEdition, "--expect", "ee"])).status, 2, "a body without edition");
  assert.equal(
    (await invoke(["http://127.0.0.1:1", "--expect", "ee"])).status,
    2,
    "a refused connection",
  );
});

test("(d) --backend: a backend mismatch alone is 1, both matching is 0", async (t) => {
  const web = await serve(t, { "/api/health": { status: "ok", commit: null, edition: "ee" } });
  const community = await serve(t, {
    "/health": { status: "ok", commit: null, edition: "community" },
  });
  const ee = await serve(t, { "/health": { status: "ok", commit: null, edition: "ee" } });
  const mismatch = await invoke([web, "--expect", "ee", "--backend", community]);
  assert.equal(mismatch.status, 1);
  assert.match(mismatch.stderr, /backend: expected edition ee, actual community/);
  const both = await invoke([web, "--expect", "ee", "--backend", ee]);
  assert.equal(both.status, 0, both.stderr);
  assert.match(both.stdout, /^web: .*\nbackend: .*\n$/);
});

test("a missing or unknown --expect is a usage error", async () => {
  assert.equal((await invoke(["http://127.0.0.1:1"])).status, 2);
  assert.equal((await invoke(["http://127.0.0.1:1", "--expect", "pro"])).status, 2);
  assert.equal((await invoke([])).status, 2);
});
