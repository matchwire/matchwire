import assert from "node:assert/strict";
import { test } from "node:test";
import { deployedCommit, healthAnswer, isHealthRequest } from "../lib/deployed-commit.ts";

const A = "0123456789abcdef0123456789abcdef01234567";
const B = "fedcba9876543210fedcba9876543210fedcba98";
// [MW_DEPLOYED_COMMIT, RAILWAY_GIT_COMMIT_SHA, answer] — one table for the three hosts.
const CASES: [string | undefined, string | undefined, string | null][] = [
  [undefined, undefined, null],
  [A, undefined, A],
  [undefined, B, B],
  [A, B, A],
  [A.toUpperCase(), undefined, null],
  [A.slice(0, 12), undefined, null],
  ["", undefined, null],
  [`${A}\n`, undefined, null],
  [` ${A}`, undefined, null],
  [`${A} `, undefined, null],
  [`${A}0`, undefined, null],
  [undefined, B.toUpperCase(), null],
  [undefined, B.slice(0, 7), null],
  [undefined, "", null],
  // A malformed or empty first variable never falls through to the second.
  ["not-a-commit", B, null],
  ["", B, null],
];

test("deployed commit", () => {
  for (const [own, railway, expected] of CASES)
    assert.equal(
      deployedCommit({ MW_DEPLOYED_COMMIT: own, RAILWAY_GIT_COMMIT_SHA: railway }),
      expected,
      JSON.stringify([own, railway]),
    );
});

test("only the exact health path is answered before Next", () => {
  for (const url of ["/api/health", "/api/health?x=1", "/api/health?"])
    assert.equal(isHealthRequest(url), true, url);
  for (const url of [
    undefined,
    "/",
    "/api/health/",
    "/api/healthz",
    "/api/search",
    "//api/health",
    "/en/api/health",
    "/docs?next=/api/health",
  ])
    assert.equal(isHealthRequest(url), false, String(url));
});

test("health answer is private and unindexed for every method", () => {
  const policy = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex" };
  for (const method of ["GET", "HEAD"])
    for (const commit of [A, null])
      assert.deepEqual(healthAnswer(method, commit), {
        status: 200,
        headers: { ...policy, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ status: "ok", commit }),
      });
  for (const method of ["POST", "PUT", "DELETE", "OPTIONS", undefined])
    assert.deepEqual(healthAnswer(method, A), {
      status: 405,
      headers: { ...policy, Allow: "GET, HEAD" },
      body: "",
    });
});
