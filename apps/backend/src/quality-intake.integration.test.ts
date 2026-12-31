import { expect, it } from "vitest";
import specimen from "./testing/quality-cases/private-save.json";
import { acceptedCase, loadCorpus, runRegression } from "./testing/quality-intake";
import { createQualityWorld } from "./testing/quality-world";
const sha = "a".repeat(40);
async function leakingWorld() {
  const world = await createQualityWorld();
  const call = world.driver.call.bind(world.driver);
  world.driver.call = async (...args) => {
    const observation = await call(...args);
    return args[0].contract === "hidden-save"
      ? {
          ...observation,
          structuredContent: {
            ...observation.structuredContent,
            secret: "synthetic-private-marker",
          },
        }
      : observation;
  };
  return world;
}
it("real HTTP accepted original detects the synthetic leak and passes against the correct world", async () => {
  const result = acceptedCase.parse(specimen);
  await expect(
    runRegression(result, { executionSha: sha, createWorld: leakingWorld }),
  ).rejects.toThrow("quality regression: recurred");
  expect(
    await runRegression(result, { executionSha: "b".repeat(40), createWorld: createQualityWorld }),
  ).toMatchObject({ decision: "passed", completedChecks: 3, worlds: 1 });
});
it("every tracked regression case asserts all original checks against real MCP", async () => {
  const cases = await loadCorpus(new URL("./testing/quality-cases/", import.meta.url).pathname);
  expect(cases.length).toBeGreaterThan(0);
  for (const entry of cases)
    await runRegression(entry, { executionSha: sha, createWorld: createQualityWorld });
});
