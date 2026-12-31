import { afterEach, expect, it } from "vitest";
import { createTestDb } from "@matchwire/db/testing";
import { smokeTrace, serializeTrace } from "./testing/quality-trace";
import { createQualityWorld } from "./testing/quality-world";

const sha = "a".repeat(40);
let world: Awaited<ReturnType<typeof createQualityWorld>> | undefined;
afterEach(async () => {
  await world?.close();
  world = undefined;
});

it("replays private saves and organization drafts through real HTTP in two fresh databases", async () => {
  const trace = smokeTrace(sha),
    ids = [];
  for (let i = 0; i < 2; i++) {
    world = await createQualityWorld();
    const result = await world.replay(trace, { executionSha: "b".repeat(40) });
    expect(result).toMatchObject({
      status: "passed",
      completedChecks: 6,
      sourceSha: sha,
      executionSha: "b".repeat(40),
    });
    ids.push([...world.driver.refs.values()]);
    expect(world.diagnostics()).toEqual({ closed: false, outboundAttempts: 0, connectedActors: 2 });
    const serialized = serializeTrace(trace) + JSON.stringify(result);
    for (const id of world.driver.refs.values()) expect(serialized).not.toContain(id);
    await world.close();
    expect(world.diagnostics()).toEqual({ closed: true, outboundAttempts: 0, connectedActors: 0 });
  }
  for (const id of ids[0] ?? []) expect(ids[1]).not.toContain(id);
});

it("classifies real refusal, an oracle violation, and a disconnected transport without claiming success", async () => {
  world = await createQualityWorld();
  const trace = smokeTrace(sha);
  trace.steps[0]!.expect = "refusal";
  expect((await world.replay(trace, { executionSha: sha })).status).toBe("contract_violation");
  const incorrect = smokeTrace(sha);
  incorrect.steps = [incorrect.steps[1]!]; // Own list schema passes, but no saved row exists in a fresh world.
  await world.close();
  world = await createQualityWorld();
  expect((await world.replay(incorrect, { executionSha: sha })).status).toBe("contract_violation");
  await world.disconnect("candidate");
  expect((await world.replay(smokeTrace(sha), { executionSha: sha })).status).toBe(
    "environment_error",
  );
});

it("cleans a partial initialization, rejects concurrency, restores environment, and blocks external sends", async () => {
  const observer = await createTestDb();
  let ownedName = "";
  const original = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "quality-parent-key";
  try {
    await expect(
      createQualityWorld({
        afterSeed: async () => {
          ownedName = new URL(process.env.DATABASE_URL ?? "").pathname.slice(1);
          throw new Error("fixture failure");
        },
      }),
    ).rejects.toThrow("initialization failed");
    expect(ownedName).not.toBe("");
    expect(
      (await observer.pool.query("select datname from pg_database where datname = $1", [ownedName]))
        .rows,
    ).toHaveLength(0);
    expect(process.env.OPENAI_API_KEY).toBe("quality-parent-key");
    world = await createQualityWorld();
    await expect(createQualityWorld()).rejects.toThrow("already active");
    expect(process.env.OPENAI_API_KEY).toBeUndefined();
    await expect(fetch("https://example.invalid/embeddings")).rejects.toThrow(
      "external request blocked",
    );
    expect(world.diagnostics().outboundAttempts).toBe(1);
    expect((await world.replay(smokeTrace(sha), { executionSha: sha })).status).toBe(
      "contract_violation",
    );
    await world.close();
    expect(process.env.OPENAI_API_KEY).toBe("quality-parent-key");
    world = await createQualityWorld();
    expect((await world.replay(smokeTrace(sha), { executionSha: sha })).status).toBe("passed");
  } finally {
    await world?.close();
    await observer.drop();
    if (original === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = original;
  }
});

it("detects leaked private saves on either MCP surface and rejects checking an unrelated job", async () => {
  for (const surface of ["structured", "text", "unrelated"] as const) {
    world = await createQualityWorld();
    const trace = smokeTrace(sha);
    if (surface === "unrelated") {
      trace.steps = [
        trace.steps[0]!,
        trace.steps[3]!,
        { ...trace.steps[2]!, args: { jobId: { $ref: "draft" } } },
      ];
    } else {
      const call = world.driver.call;
      world.driver.call = async (...args) => {
        const output = await call(...args);
        if (args[0].tool !== "list_job_interests") return output;
        const leaked = {
          ...output.structuredContent,
          metadata: { savedBy: world?.driver.refs.get("candidate") },
        };
        return surface === "structured"
          ? { ...output, structuredContent: leaked }
          : { ...output, content: [{ type: "text", text: JSON.stringify(leaked) }] };
      };
    }
    expect((await world.replay(trace, { executionSha: sha })).status).toBe("contract_violation");
    await world.close();
  }
});
