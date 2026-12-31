import assert from "node:assert/strict";
import { test } from "node:test";
import { deploymentNoindex } from "../lib/deployment-indexing.ts";

test("deployment indexing contract", () => {
  const cases = [
    [null, null, "production", false],
    ["", "", "production", false],
    [null, null, "development", true],
    ["", "production", "development", true],
    ["production", "production", "development", false],
    ["production", "pr-owned", "production", true],
    [null, "pr-owned", "production", true],
    ["development", "production", "production", true],
    ["unknown", "production", "production", true],
    ["production", null, "production", false],
  ] as const;
  for (const [deployment, railway, node, expected] of cases) {
    assert.equal(
      deploymentNoindex({
        MW_DEPLOYMENT_ENV: deployment ?? undefined,
        RAILWAY_ENVIRONMENT_NAME: railway ?? undefined,
        NODE_ENV: node,
      }),
      expected,
    );
  }
});
