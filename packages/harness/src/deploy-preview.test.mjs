// Acceptance tests for the shared deploy-preview exclusion rule
// (docs/decisions/0007): which commit-status contexts are dropped
// from the merge decision, and how the match is made. The merge gate and the PR
// watcher both get the answer from HERE: the gate once excluded previews while
// the watcher went on reading a red preview as a failed check. That they still
// agree is held where each one judges, by the near-miss tests in
// `automerge-gate.test.mjs` and `watch-pr.test.mjs`, which a loosened copy of
// the rule on either side turns red.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEPLOY_PREVIEW_PREFIX, isDeployPreview } from "./deploy-preview.mjs";

// The witness set is spelled from fragments whose split points differ from the
// source constant's, so a verbatim replace-all over `deploy-preview.mjs`'s
// literal cannot move the rule and the thing pinning it in one edit.
const DEV_PROJECT = `${"matchwire"}-${"dev"}`;
const previewContext = (service) => `${DEV_PROJECT} - ${service}`;

/** The five contexts measured on merged PR heads (ADR-0007). */
const PREVIEW_CONTEXTS = ["backend", "docs", "web", "web-community", "worker"].map(previewContext);

/**
 * Neighbours that must stay JUDGED. The first two are the obvious ones
 * (another project, no separator); the last two are the shapes a LOOSENED
 * matcher swallows — `deploy (…)` carries the prefix without starting with it,
 * and the capitalised one differs only in case.
 */
const NEAR_MISSES = [
  `${"matchwire"}-${"prod"} - backend`,
  `${DEV_PROJECT}-backend`,
  `deploy (${DEV_PROJECT} - web)`,
  `${"Matchwire"}-${"dev"} - web`,
];

test("the excluded prefix is the dev project's boundary, pinned by identity", () => {
  // The SET, by identity and not by a floor: five services, named.
  assert.equal(PREVIEW_CONTEXTS.length, 5);
  for (const context of PREVIEW_CONTEXTS) {
    assert.ok(context.startsWith(DEPLOY_PREVIEW_PREFIX), context);
    assert.equal(isDeployPreview(context), true, context);
  }
  for (const context of NEAR_MISSES) assert.equal(isDeployPreview(context), false, context);
});

test("a context that is not a string is not a preview — it stays judged", () => {
  // Fail-closed direction: an input this rule cannot read must not be waved
  // through the merge decision by the rule that exists to wave things through.
  for (const value of [undefined, null, 0, {}, [], `${DEPLOY_PREVIEW_PREFIX}`.length]) {
    assert.equal(isDeployPreview(value), false, JSON.stringify(value ?? null));
  }
  // The empty string is the shape a coercing matcher (`${context ?? ""}`) turns
  // every missing context into, and it is not a preview either.
  assert.equal(isDeployPreview(""), false);
});
