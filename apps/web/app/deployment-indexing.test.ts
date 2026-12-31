import { describe, expect, it } from "vitest";
import { deploymentNoindex } from "./deployment-indexing";

describe("deployment indexing independently of request identity and auth", () => {
  it.each([
    [undefined, undefined, "production", false],
    ["", "", "production", false],
    [undefined, undefined, "development", true],
    ["", "production", "development", true],
    ["production", "production", "development", false],
    ["production", "pr-owned", "production", true],
    [undefined, "pr-owned", "production", true],
    ["development", "production", "production", true],
    ["unknown", "production", "production", true],
    ["production", undefined, "production", false],
  ])("%s / %s / %s => %s", (deployment, railway, node, expected) => {
    expect(
      deploymentNoindex({
        MW_DEPLOYMENT_ENV: deployment,
        RAILWAY_ENVIRONMENT_NAME: railway,
        NODE_ENV: node,
      }),
    ).toBe(expected);
  });
});
