import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { templateDatabaseName } from "@matchwire/db/testing";
import { runCampaign } from "./testing/quality-stateful";
import { campaignRecord, serializeCampaign } from "./testing/quality-stateful-record";
import { createQualityWorld } from "./testing/quality-world";
import { serializeTrace, smokeTrace } from "./testing/quality-trace";

const sha = "a".repeat(40);
it("AC1/2/5: real HTTP leak discovery shrinks to save/read, replays by seed/path and saved CLI trace", async () => {
  const ids: unknown[] = [];
  async function leakingWorld() {
    const world = await createQualityWorld();
    ids.push(...world.driver.refs.values());
    const call = world.driver.call;
    world.driver.call = async (...args) => {
      const response = await call(...args);
      return args[0].contract === "hidden-save"
        ? {
            ...response,
            structuredContent: {
              ...response.structuredContent,
              privateSavedBy: world.driver.refs.get("candidate"),
            },
          }
        : response;
    };
    return world;
  }
  const result = await runCampaign(
    { seed: 1849 },
    { executionSha: sha, createWorld: leakingWorld },
  );
  expect(result).toMatchObject({
    termination: "contract_violation",
    shrink: "complete",
    finalReplay: "reproduced",
  });
  expect(result.trace?.steps.map((s) => s.contract)).toEqual(["private-save", "hidden-save"]);
  expect(result.counts.originalSteps).toBeGreaterThan(2);
  for (const id of ids) expect(serializeCampaign(result)).not.toContain(id);
  const repeat = await runCampaign(
    { ...result.config, path: result.path, commandPath: result.commandPath },
    { executionSha: sha, createWorld: leakingWorld },
  );
  expect(repeat.trace).toEqual(result.trace);
  const clean = await runCampaign(
    {},
    { executionSha: "b".repeat(40), createWorld: createQualityWorld, replay: result.trace },
  );
  expect(clean).toMatchObject({
    termination: "passed",
    sourceSha: sha,
    executionSha: "b".repeat(40),
  });
  const dir = mkdtempSync(join(tmpdir(), "quality-stateful-real-"));
  try {
    const trace = join(dir, "trace.json"),
      output = join(dir, "output.json");
    writeFileSync(trace, serializeTrace(result.trace));
    const child = await promisify(execFile)(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/testing/quality-stateful-cli.ts",
        "--replay",
        trace,
        "--output",
        output,
        "--timeout-ms",
        "20000",
      ],
      {
        timeout: 55_000,
        maxBuffer: 2000,
        env: { ...process.env, MW_TEST_DB_TEMPLATE: templateDatabaseName() },
      },
    );
    expect(child.stderr).toBe("");
    expect(campaignRecord.parse(JSON.parse(readFileSync(output, "utf8")))).toMatchObject({
      termination: "passed",
      sourceSha: sha,
      counts: { sentSteps: 2, completedChecks: 2 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);
it("AC3: real transport disconnection is an environment result, not a contract finding", async () => {
  const result = await runCampaign(
    {},
    {
      executionSha: sha,
      replay: smokeTrace(sha),
      createWorld: async () => {
        const world = await createQualityWorld();
        await world.disconnect("candidate");
        return world;
      },
    },
  );
  expect(result).toMatchObject({
    termination: "environment_error",
    finding: null,
    counts: { completedChecks: 0 },
  });
});
