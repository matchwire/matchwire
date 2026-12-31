import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import {
  CONSECUTIVE_PASSES,
  compareUntilSettled,
  DEADLINE_MS,
  gitIsAncestor,
  InputError,
  judge,
  main,
  POLL_INTERVAL_MS,
  READ_TIMEOUT_MS,
  readCommit,
  UNREADABLE,
} from "./smoke-deployed-commit.mjs";

const RELEASE = "a".repeat(40);
const OLDER = "b".repeat(40);
const OTHER = "c".repeat(40);
const ABSENT = "d".repeat(40);

/** Ancestry as a table, so the verdict tests never call git. */
const tableAncestry = (observed) =>
  ({ [OLDER]: "ancestor", [OTHER]: "not-ancestor" })[observed] ?? "unknown-commit";
const verdict = (status, observed) =>
  judge({ status, release: RELEASE, observed, isAncestor: tableAncestry });

describe("judge (A1, A2)", () => {
  const TABLE = [
    ["SUCCESS", RELEASE, { ok: true, reason: "equal" }],
    ["SKIPPED", RELEASE, { ok: true, reason: "equal" }],
    ["SUCCESS", OLDER, { ok: false, reason: "stale" }],
    ["SKIPPED", OLDER, { ok: true, reason: "ancestor" }],
    ["SUCCESS", OTHER, { ok: false, reason: "stale" }],
    ["SKIPPED", OTHER, { ok: false, reason: "not-ancestor" }],
    ["SUCCESS", ABSENT, { ok: false, reason: "stale" }],
    ["SKIPPED", ABSENT, { ok: false, reason: "unknown-commit" }],
    ["SUCCESS", null, { ok: false, reason: "null" }],
    ["SKIPPED", null, { ok: false, reason: "null" }],
    ["SUCCESS", UNREADABLE, { ok: false, reason: "unreadable" }],
    ["SKIPPED", UNREADABLE, { ok: false, reason: "unreadable" }],
  ];
  for (const [status, observed, expected] of TABLE) {
    test(`${status} + ${String(observed === RELEASE ? "release" : observed)} → ${expected.reason}`, () => {
      assert.deepEqual(verdict(status, observed), expected);
    });
  }

  test("a redeployed service never asks about ancestry", () => {
    const isAncestor = mock.fn(() => "ancestor");
    judge({ status: "SUCCESS", release: RELEASE, observed: OLDER, isAncestor });
    assert.equal(isAncestor.mock.callCount(), 0);
  });

  for (const status of ["FAILED", "", "success", undefined]) {
    test(`status '${status}' is an input error, not a verdict`, () => {
      assert.throws(() => verdict(status, RELEASE), InputError);
    });
  }
  for (const release of ["", "abc1234", RELEASE.toUpperCase(), `${RELEASE} `, undefined]) {
    test(`release '${release}' is an input error`, () => {
      assert.throws(
        () => judge({ status: "SUCCESS", release, observed: RELEASE, isAncestor: tableAncestry }),
        InputError,
      );
    });
  }
});

describe("readCommit (A3)", () => {
  test("a full lowercase SHA is the commit", () => {
    assert.equal(readCommit(JSON.stringify({ status: "ok", commit: RELEASE })), RELEASE);
  });
  test("status is not this reader's business", () => {
    assert.equal(readCommit(JSON.stringify({ status: "error", commit: RELEASE })), RELEASE);
  });
  test("null stays null", () => {
    assert.equal(readCommit('{"status":"ok","commit":null}'), null);
  });
  const UNREADABLE_BODIES = {
    "no commit key": '{"status":"ok"}',
    uppercase: JSON.stringify({ commit: RELEASE.toUpperCase() }),
    abbreviated: JSON.stringify({ commit: RELEASE.slice(0, 7) }),
    "leading space": JSON.stringify({ commit: ` ${RELEASE}` }),
    "trailing newline": JSON.stringify({ commit: `${RELEASE}\n` }),
    number: '{"commit":1234567890}',
    "not JSON": "<html>ok</html>",
    "empty body": "",
    "JSON null": "null",
    "JSON array": `["${RELEASE}"]`,
    "bare string": `"${RELEASE}"`,
  };
  for (const [name, body] of Object.entries(UNREADABLE_BODIES)) {
    test(`${name} is unreadable`, () => {
      assert.equal(readCommit(body), UNREADABLE);
    });
  }
});

describe("gitIsAncestor against a real repository (A4)", () => {
  let repo;
  let parent;
  let child;
  const git = (...args) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    }).trim();

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "mw-smoke-commit-"));
    git("init", "--quiet");
    git("commit", "--quiet", "--allow-empty", "-m", "parent");
    parent = git("rev-parse", "HEAD");
    git("commit", "--quiet", "--allow-empty", "-m", "child");
    child = git("rev-parse", "HEAD");
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  test("parent → child is an ancestor", () => {
    assert.equal(gitIsAncestor(parent, child, { cwd: repo }), "ancestor");
  });
  test("child → parent is not", () => {
    assert.equal(gitIsAncestor(child, parent, { cwd: repo }), "not-ancestor");
  });
  test("a commit is its own ancestor", () => {
    assert.equal(gitIsAncestor(child, child, { cwd: repo }), "ancestor");
  });
  test("a commit the history lacks is unknown", () => {
    assert.equal(gitIsAncestor(ABSENT, child, { cwd: repo }), "unknown-commit");
  });
});

// ── the loop and the CLI: fake fetch, fake clock ─────────────────────────────

const MARKER = "BODY-MARKER-7f3a";
const answer = (commit) => ({
  status: 200,
  text: async () => JSON.stringify({ status: "ok", commit, note: MARKER }),
});
// A non-200 answer whose body would be a pass on a 200: only the status makes
// it unreadable.
const http = (status) => ({
  status,
  text: async () => JSON.stringify({ status: "ok", commit: RELEASE, note: MARKER }),
});
/** Never answers; rejects only when the caller's timeout aborts it. */
const hang = (_url, { signal }) =>
  new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(new Error(`aborted ${MARKER}`)));
  });

/** A fetch that plays `script[url]` in order, repeating its last entry. */
function scriptedFetch(script) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const steps = script[url];
    assert.ok(steps, `unexpected fetch of ${url}`);
    const n = calls.filter((call) => call.url === url).length;
    const step = steps[Math.min(n, steps.length) - 1];
    if (typeof step === "function") return step(url, init);
    if (step instanceof Error) throw step;
    return step;
  };
  return { fetchImpl, calls };
}

/** Run `promise` to completion on the mocked clock, one second per turn. */
async function onFakeClock(promise) {
  let settled = false;
  const done = promise.finally(() => {
    settled = true;
  });
  done.catch(() => {});
  while (!settled) {
    await new Promise((resolve) => setImmediate(resolve));
    mock.timers.tick(1_000);
  }
  return done;
}

const URLS = {
  backend: "https://backend.example.invalid/health",
  web: "https://web.example.invalid/api/health",
  docs: "https://docs.example.invalid/api/health",
};
const allAnswering = (commit) =>
  Object.fromEntries(Object.values(URLS).map((url) => [url, [answer(commit)]]));

function runMain({ statuses, script, release = RELEASE, endpoints }) {
  const { fetchImpl, calls } = scriptedFetch(script);
  const out = [];
  const err = [];
  const startedAt = Date.now();
  // The clock is read when main resolves, before the driver's next tick.
  return onFakeClock(
    main({
      env: {
        RELEASE_SHA: release,
        DEPLOY_STATUSES: statuses,
        DEPLOYED_COMMIT_ENDPOINTS:
          endpoints ?? `backend=${URLS.backend} web=${URLS.web} docs=${URLS.docs}`,
      },
      fetch: fetchImpl,
      isAncestor: tableAncestry,
      log: (line) => out.push(line),
      error: (line) => err.push(line),
    }).then((code) => ({ code, out, err, calls, elapsed: Date.now() - startedAt })),
  );
}

describe("read until settled (A5–A9)", () => {
  beforeEach(() => mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 }));
  afterEach(() => mock.timers.reset());

  const ALL_SUCCESS = "backend=SUCCESS worker=SUCCESS web=SUCCESS docs=SUCCESS";

  test("two stale reads, then three passes in a row → exit 0", async () => {
    const script = allAnswering(RELEASE);
    script[URLS.backend] = [answer(OLDER), answer(OLDER), answer(RELEASE)];
    const { code, calls, elapsed } = await runMain({ statuses: ALL_SUCCESS, script });
    assert.equal(code, 0);
    assert.equal(calls.filter((call) => call.url === URLS.backend).length, 2 + CONSECUTIVE_PASSES);
    // A settled service is not read again.
    assert.equal(calls.filter((call) => call.url === URLS.web).length, CONSECUTIVE_PASSES);
    assert.equal(elapsed, (2 + CONSECUTIVE_PASSES - 1) * POLL_INTERVAL_MS);
  });

  test("a stale read before the third pass restarts the count", async () => {
    const script = allAnswering(RELEASE);
    script[URLS.web] = [answer(RELEASE), answer(RELEASE), answer(OLDER), answer(RELEASE)];
    const { code, calls } = await runMain({ statuses: ALL_SUCCESS, script });
    assert.equal(code, 0);
    assert.equal(calls.filter((call) => call.url === URLS.web).length, 3 + CONSECUTIVE_PASSES);
  });

  test("old and new answering in turn never settles → exit 1 at the deadline", async () => {
    const script = allAnswering(RELEASE);
    script[URLS.docs] = Array.from({ length: 40 }, (_, i) => answer(i % 2 ? OLDER : RELEASE));
    const { code, err, elapsed } = await runMain({ statuses: ALL_SUCCESS, script });
    assert.equal(code, 1);
    assert.equal(elapsed, DEADLINE_MS);
    assert.equal(err.length, 1);
    assert.match(err[0], /^::error::docs: /);
  });

  test("a service passing at the deadline without three in a row is unsettled, not passed", async () => {
    // Rounds run every 5 s from 0 to 85 s: 18 reads, the last one a pass.
    const script = allAnswering(RELEASE);
    script[URLS.docs] = Array.from({ length: 18 }, (_, i) => answer(i % 2 ? RELEASE : OLDER));
    const { code, out, err } = await runMain({ statuses: ALL_SUCCESS, script });
    assert.equal(code, 1);
    assert.ok(out.at(-1).startsWith("docs: ") && out.at(-1).includes("pass (equal, 1/3)"));
    assert.match(err[0], /^::error::docs: .*— unsettled /);
  });

  test("a redeployed service still naming the old commit → exit 1, stale, named in the output", async () => {
    const script = allAnswering(RELEASE);
    script[URLS.backend] = [answer(OLDER)];
    const { code, out, err, elapsed } = await runMain({ statuses: ALL_SUCCESS, script });
    assert.equal(code, 1, "one failing service fails the run even when the others pass");
    assert.equal(elapsed, DEADLINE_MS);
    assert.equal(err.length, 1);
    for (const part of ["backend", "SUCCESS", OLDER, RELEASE, "stale"]) {
      assert.ok(err[0].includes(part), `the failure line carries ${part}`);
    }
    assert.ok(out.some((line) => line.startsWith("web: SUCCESS") && line.includes("3/3")));
  });

  test("a skipped service passes on an ancestor and fails on a stranger", async () => {
    const skipped = "backend=SKIPPED worker=SKIPPED web=SKIPPED docs=SKIPPED";
    const passing = await runMain({ statuses: skipped, script: allAnswering(OLDER) });
    assert.equal(passing.code, 0);
    assert.ok(passing.out.some((line) => line.includes("pass (ancestor, 3/3)")));

    const script = allAnswering(OLDER);
    script[URLS.docs] = [answer(OTHER)];
    const failing = await runMain({ statuses: skipped, script });
    assert.equal(failing.code, 1);
    assert.match(failing.err[0], /^::error::docs: .*not-ancestor/);
  });

  const UNREADABLE_ANSWERS = {
    503: http(503),
    404: http(404),
    "a redirect (302)": http(302),
    "a failed request": new Error(`ECONNREFUSED ${MARKER}`),
    "no answer within the read timeout": hang,
    "commit: null": answer(null),
  };
  for (const [name, step] of Object.entries(UNREADABLE_ANSWERS)) {
    test(`${name} → exit 1 at the deadline`, async () => {
      const script = allAnswering(RELEASE);
      script[URLS.web] = [step];
      const { code, err, calls, elapsed } = await runMain({ statuses: ALL_SUCCESS, script });
      assert.equal(code, 1);
      assert.equal(elapsed, DEADLINE_MS);
      assert.match(
        err[0],
        name === "commit: null" ? /^::error::web: .*— null / : /^::error::web: .*— unreadable /,
      );
      assert.ok(calls.every((call) => call.init.redirect === "manual"));
    });
  }

  test("one read is cut at the read timeout", async () => {
    const script = allAnswering(RELEASE);
    script[URLS.web] = [hang, answer(RELEASE)];
    const { code, out, elapsed } = await runMain({ statuses: ALL_SUCCESS, script });
    assert.equal(code, 0);
    assert.ok(out.some((line) => line.startsWith("web: ") && line.includes("timed out")));
    assert.equal(elapsed, READ_TIMEOUT_MS + CONSECUTIVE_PASSES * POLL_INTERVAL_MS);
  });

  test("worker is reported from the record and never read", async () => {
    const { code, out, calls } = await runMain({
      statuses: "backend=SUCCESS worker=SKIPPED web=SUCCESS docs=SUCCESS",
      script: allAnswering(RELEASE),
    });
    assert.equal(code, 0);
    assert.equal(out.filter((line) => line.startsWith("worker: SKIPPED — record only")).length, 1);
    assert.deepEqual(
      [...new Set(calls.map((call) => call.url))].sort(),
      Object.values(URLS).sort(),
    );
  });

  const BAD_INPUTS = {
    "an endpoint's service missing from DEPLOY_STATUSES": {
      statuses: "backend=SUCCESS web=SUCCESS",
    },
    "an entry without a value": { statuses: "backend=SUCCESS web= docs=SUCCESS" },
    "an entry without '='": { statuses: "backend=SUCCESS web docs=SUCCESS" },
    "a repeated service": { statuses: `${ALL_SUCCESS} web=SKIPPED` },
    "a status the wait step never passes on": {
      statuses: "backend=FAILED web=SUCCESS docs=SUCCESS",
    },
    "empty DEPLOY_STATUSES": { statuses: "" },
    "an abbreviated RELEASE_SHA": { statuses: ALL_SUCCESS, release: RELEASE.slice(0, 7) },
    "an empty RELEASE_SHA": { statuses: ALL_SUCCESS, release: "" },
    "an endpoint that is not a URL": { statuses: ALL_SUCCESS, endpoints: "backend=not-a-url" },
    "empty DEPLOYED_COMMIT_ENDPOINTS": { statuses: ALL_SUCCESS, endpoints: "" },
  };
  for (const [name, input] of Object.entries(BAD_INPUTS)) {
    test(`${name} → exit 2, nothing read`, async () => {
      const { code, err, calls } = await runMain({ script: {}, ...input });
      assert.equal(code, 2);
      assert.equal(calls.length, 0);
      assert.match(err[0], /^::error::smoke-deployed-commit: /);
    });
  }

  test("no response body reaches the output", async () => {
    const script = {
      [URLS.backend]: [answer(OLDER), http(503), new Error(MARKER), answer(RELEASE)],
      [URLS.web]: [{ status: 200, text: async () => MARKER }],
      [URLS.docs]: [hang],
    };
    const { code, out, err } = await runMain({ statuses: ALL_SUCCESS, script });
    assert.equal(code, 1);
    assert.ok(out.length > 0 && err.length > 0);
    assert.ok(![...out, ...err].join("\n").includes(MARKER));
  });

  test("compareUntilSettled reports every unsettled service", async () => {
    const { fetchImpl } = scriptedFetch({
      [URLS.backend]: [answer(OLDER)],
      [URLS.web]: [http(503)],
    });
    const result = await onFakeClock(
      compareUntilSettled({
        release: RELEASE,
        services: [
          { name: "backend", status: "SUCCESS", url: URLS.backend },
          { name: "web", status: "SKIPPED", url: URLS.web },
        ],
        fetch: fetchImpl,
        isAncestor: tableAncestry,
        log: () => {},
      }),
    );
    assert.equal(result.ok, false);
    assert.deepEqual(
      result.failures.map(({ name, reason }) => [name, reason]),
      [
        ["backend", "stale"],
        ["web", "unreadable"],
      ],
    );
  });
});
