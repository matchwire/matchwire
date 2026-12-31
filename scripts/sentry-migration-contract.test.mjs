import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => readFileSync(join(REPO_ROOT, p), "utf8");

const WORKFLOW = ".github/workflows/deploy-prod.yml";

test("deploy-prod.yml grants no issues permission and runs no gh issue command", () => {
  const wf = read(WORKFLOW);
  assert.equal(wf.indexOf("issues: write"), -1, "issues: write must be gone from deploy-prod.yml");
  assert.equal(wf.indexOf("gh issue"), -1, "gh issue commands must be gone from deploy-prod.yml");
});

test("llms-full.txt no longer mirrors AGENTS.md — the convention lives in the sources alone", () => {
  // ADR-0042 (revised): the llms corpus is product documentation, and
  // AGENTS.md is not an input, so the marker must NOT be asserted there —
  // and internal ops vocabulary must not leak into the product corpus.
  const full = read("apps/web/public/llms-full.txt");
  assert.equal(
    full.indexOf("sentry:<SENTRY-ID>"),
    -1,
    "the internal Sentry marker convention leaked into the product llms corpus",
  );
});
