// The retry rule of the merge tools' reads (docs/decisions/0007):
// which failures are read again, how often, and on what budget. The clock is
// the policy the test hands in; the ledger test shows the budget is one number
// across processes.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { GitHubReadError, responseFailure, unreadable } from "./github-read.ts";
import { PagedReadError } from "./paged-read.mjs";
import {
  LEDGER_ENV,
  RETRY_BUDGET_MS,
  RETRY_DELAYS_MS,
  noteUnread,
  retryPolicy,
  retrying,
  transientRead,
  unreadNotes,
  type RetryPolicy,
} from "./read-retry.ts";

const answered = (status: number) =>
  new GitHubReadError(
    responseFailure(status, [], Buffer.alloc(0), "github.com", Date.now(), false, "repos/a/b"),
  );
const silent = () => unreadable("repos/a/b", "timed out", { silent: true });

function clock(spent = 0): RetryPolicy & { waits: number[] } {
  const waits: number[] = [];
  return {
    delays: RETRY_DELAYS_MS,
    budget: RETRY_BUDGET_MS,
    spent: () => spent + waits.reduce((sum, ms) => sum + ms, 0),
    wait: (ms) => waits.push(ms),
    waits,
  };
}
function failing(errors: unknown[]) {
  let calls = 0;
  return {
    read: () => {
      const error = errors[calls];
      calls += 1;
      if (error !== undefined) throw error;
      return "answer";
    },
    calls: () => calls,
  };
}

test("only what `transient` names is read again: a 5xx or a silence, through the paging wrapper too", () => {
  for (const status of [500, 502, 503, 504]) assert.equal(transientRead(answered(status)), true);
  assert.equal(transientRead(silent()), true);
  assert.equal(
    transientRead(new PagedReadError("query", { key: "check_runs", cause: answered(503) })),
    true,
  );
  for (const status of [400, 403, 404, 422, 429])
    assert.equal(transientRead(answered(status)), false);
  assert.equal(transientRead(unreadable("repos/a/b", "body is not JSON")), false);
  assert.equal(transientRead(new PagedReadError("partial", { key: "check_runs" })), false);
  assert.equal(transientRead(new SyntaxError("bad json")), false);
});

test("a transient failure is read again at most twice, with the two pauses, and the last failure is thrown", () => {
  const once = failing([answered(503)]);
  const policy = clock();
  assert.equal(retrying(once.read, policy), "answer");
  assert.deepEqual([once.calls(), policy.waits], [2, [RETRY_DELAYS_MS[0]]]);

  const always = failing([answered(503), silent(), answered(502), answered(500)]);
  const spentPolicy = clock();
  assert.throws(
    () => retrying(always.read, spentPolicy),
    (error) => error instanceof GitHubReadError && error.failure.status === 502,
  );
  assert.deepEqual([always.calls(), spentPolicy.waits], [3, [...RETRY_DELAYS_MS]]);

  const refused = failing([answered(404), answered(503)]);
  const untouched = clock();
  assert.throws(() => retrying(refused.read, untouched), /answered 404/);
  assert.deepEqual([refused.calls(), untouched.waits], [1, []]);
});

test("the budget bounds every pause of a run: a pause that would pass it is not taken", () => {
  const [first] = RETRY_DELAYS_MS as [number, number];
  const nearlySpent = clock(RETRY_BUDGET_MS - first);
  const read = failing([answered(503), answered(503)]);
  assert.throws(() => retrying(read.read, nearlySpent), /answered 503/);
  assert.deepEqual([read.calls(), nearlySpent.waits], [2, [first]]);

  const spent = clock(RETRY_BUDGET_MS);
  const second = failing([answered(503)]);
  assert.throws(() => retrying(second.read, spent), /answered 503/);
  assert.deepEqual([second.calls(), spent.waits], [1, []]);
});

test("the ledger is one budget and one list of unread sentences across processes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "read-retry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { [LEDGER_ENV]: join(dir, "ledger"), MW_READ_RETRY_DELAYS_MS: "0,0" };
  // What another process of the same run already waited.
  writeFileSync(env[LEDGER_ENV], `wait ${RETRY_BUDGET_MS - 1}\nwait 1\n`);
  const policy = retryPolicy(env);
  assert.deepEqual(policy.delays, [0, 0]);
  assert.equal(policy.spent(), RETRY_BUDGET_MS);
  policy.wait(0);
  assert.equal(policy.spent(), RETRY_BUDGET_MS);

  assert.equal(noteUnread(answered(503), env), "GitHub answered 503 for repos/a/b");
  assert.equal(
    noteUnread({ reason: "GitHub gave no response for repos/a/b" }, env).includes("no response"),
    true,
  );
  assert.deepEqual(unreadNotes(env), [
    "GitHub answered 503 for repos/a/b",
    "GitHub gave no response for repos/a/b",
  ]);
  assert.deepEqual(unreadNotes({}), [], "no ledger, nothing recorded");
});
