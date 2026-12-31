import assert from "node:assert/strict";
import { test } from "node:test";
import {
  MISSING_DB_INT,
  NINE_RULES,
  PR5867_RUNS,
  payload,
  check,
  jobRow,
  runWatch,
  terminalLines,
} from "./watch-pr-fixtures.mjs";

const stack = { number: 7, size: 2, position: 1 };
const green = () =>
  payload({ mss: "CLEAN", labels: ["claude-approved"], checks: [check("check")] });
const quota = (graphql = false) =>
  `HTTP/2.0 ${graphql ? "200 OK" : "429 Too Many Requests"}\nRetry-After: 60\r\nX-RateLimit-Remaining: 0\r\nX-RateLimit-Reset: ${Math.ceil(Date.now() / 1000) + 90}\r\n\r\n${JSON.stringify({ secret: "raw-secret-sentinel", errors: [{ type: "RATE_LIMITED" }] })}`;

function noLaterRead(result: { sequence: string[] }) {
  assert.equal(result.sequence.filter((event) => event === "injected-response").length, 1);
  assert.equal(result.sequence.indexOf("injected-response"), result.sequence.length - 1);
}

// The last wire call proves the poll did not continue after the injected failure.
const SITES = [
  "poll",
  "runs",
  "stack",
  "member",
  "follower",
  "follower-member",
  "rules",
  "layers",
  "rollups",
];
for (const site of SITES) {
  const follower = site.startsWith("follower");
  test(`first quota at ${site} stops the actual watcher even with acknowledged standing state`, (t) => {
    const result = runWatch(
      t,
      [site === "runs" ? payload({ checks: [jobRow("check", "CANCELLED", 123)] }) : green()],
      {
        stack,
        args: ["--ack-standing", "--budget-polls", "2", ...(follower ? ["--layer-only"] : [])],
        wirePages: {
          [`${site === "follower" ? "stack" : site === "follower-member" ? "member" : site}-page-1`]:
            quota(site === "poll" || site === "rollups"),
        },
      },
    );
    assert.equal(result.status, 4, result.stdout + result.stderr);
    noLaterRead(result);
    const lines = terminalLines(result.stdout);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /terminal error quota /);
    assert.doesNotMatch(result.stdout + result.stderr, /raw-secret-sentinel/);
    const facts = JSON.parse((lines[0] ?? "").split("terminal error quota ")[1] ?? "null");
    assert.deepEqual(
      Object.keys(facts).sort(),
      [
        "kind",
        "host",
        "status",
        "observedAt",
        "remaining",
        "resetAt",
        "retryAt",
        "retryAfter",
      ].sort(),
    );
    assert.equal(facts.retryAt, Math.max(facts.resetAt, facts.retryAfter));
    const last = result.ghCalls.at(-1) ?? "";
    const expected =
      site === "poll"
        ? "WatchSnapshot"
        : site === "rollups"
          ? "WatchSiblings"
          : site === "layers"
            ? "pulls?state=open"
            : site === "runs"
              ? "actions/runs"
              : site === "rules"
                ? "rules/branches"
                : site.endsWith("member")
                  ? "pulls?state=open&head="
                  : "/pulls/12";
    assert.ok(last.includes(expected), last);
    if (!["layers", "rollups"].includes(site)) assert.equal(result.nativeReads.length, 0);
  });
}

// The reads the missing-required event added: the run set read
// for a head with no fossil on it, and the required contexts of a `--layer-only`
// follower (the stacked representative's is the `rules` site above, and a pull
// request in no stack reads through that same call and catch).
for (const [site, page, options, expected] of [
  ["missing-required run set", "runs", {}, "actions/runs"],
  ["follower rules", "rules", { stack, args: ["--layer-only"] }, "rules/branches/main"],
] as const) {
  test(`first quota at the ${site} read stops the actual watcher`, (t) => {
    const result = runWatch(t, [payload({ checks: MISSING_DB_INT })], {
      rules: NINE_RULES,
      runs: PR5867_RUNS,
      ...("stack" in options ? { stack: options.stack } : {}),
      args: ["--ack-standing", "--budget-polls", "2", ...("args" in options ? options.args : [])],
      wirePages: { [`${page}-page-1`]: quota() },
    });
    assert.equal(result.status, 4, result.stdout + result.stderr);
    noLaterRead(result);
    const lines = terminalLines(result.stdout);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /terminal error quota /);
    assert.doesNotMatch(result.stdout + result.stderr, /raw-secret-sentinel/);
    assert.ok((result.ghCalls.at(-1) ?? "").includes(expected), result.ghCalls.at(-1));
  });
}

for (const site of ["poll", "runs", "layers"]) {
  test(`quota on a later ${site} page stops before any following read`, (t) => {
    const result = runWatch(
      t,
      [
        site === "runs"
          ? payload({ checks: [jobRow("check", "CANCELLED", 123)] })
          : payload({
              mss: "CLEAN",
              labels: [...Array.from({ length: 100 }, (_, i) => `label-${i}`), "claude-approved"],
              checks: [check("check")],
            }),
      ],
      {
        stack,
        args: ["--ack-standing", "--budget-polls", "2"],
        runs: Array.from({ length: 101 }, (_, i) => ({
          id: i,
          workflow_id: 1,
          status: "completed",
          conclusion: "cancelled",
        })),
        layers: Array.from({ length: 101 }, (_, i) => ({ number: i + 1 })),
        wirePages: { [`${site}-page-2`]: quota(site === "poll") },
      },
    );
    assert.equal(result.status, 4, result.stdout + result.stderr);
    noLaterRead(result);
    assert.match(result.ghCalls.at(-1) ?? "", site === "poll" ? /labelsCursor=100/ : /page=2/);
    assert.equal(terminalLines(result.stdout).length, 1);
  });
}

// The admission is read only where a line would vouch for the approval: here
// the stall, on the ninth ready poll of a stack of two.
for (const pr of [12, 101]) {
  test(`quota at ${pr === 12 ? "own" : "sibling"} admission stops at its first read`, (t) => {
    const result = runWatch(t, [green()], {
      stack,
      args: ["--ack-standing", "--budget-polls", "9"],
      env: { REVIEW_TEST_OPTIONS: JSON.stringify({ pr, state: "quota" }) },
    });
    assert.equal(result.status, 4, result.stdout + result.stderr);
    noLaterRead(result);
    assert.match(result.stdout, /terminal error quota /);
    assert.equal(result.nativeReads.filter((r: { pr: number }) => r.pr === pr).length, 1);
    assert.equal(result.nativeReads.at(-1)?.pr, pr);
    // The own receipt is read before any sibling's.
    if (pr === 12)
      assert.equal(result.nativeReads.filter((r: { pr: number }) => r.pr !== 12).length, 0);
    assert.equal(terminalLines(result.stdout).length, 1);
  });
}
