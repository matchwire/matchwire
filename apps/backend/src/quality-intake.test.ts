import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import specimen from "./testing/quality-cases/private-save.json";
import {
  acceptedCase,
  canonicalTrace,
  fingerprint,
  intake,
  loadCorpus,
  readArtifact,
  runRegression,
} from "./testing/quality-intake";
import { smokeTrace, type QualityStep } from "./testing/quality-trace";
const sha = "a".repeat(40);
const base = smokeTrace(sha);
const trace = { ...base, steps: [base.steps[0]!, base.steps[0]!, base.steps[1]!, base.steps[2]!] };
const finding = {
  actor: "employer" as const,
  tool: "list_job_interests" as const,
  contract: "hidden-save" as const,
};
const source = () => acceptedCase.parse(structuredClone(specimen));
const createWorld = (failure: QualityStep["contract"] | null = "hidden-save") =>
  vi.fn(async () => ({
    driver: {
      refs: new Map([
        ["candidate", "candidate"],
        ["job", "job"],
        ["outsider", "outsider"],
      ]),
      call: vi.fn(async (step: QualityStep) =>
        step.expect === "refusal"
          ? {
              isError: true,
              content: [{ type: "text", text: JSON.stringify({ error: { code: "forbidden" } }) }],
            }
          : { structuredContent: { jobId: "11111111-1111-4111-8111-111111111111" } },
      ),
      check: vi.fn(async (step: QualityStep) => step.contract !== failure),
    },
    close: vi.fn(async () => {}),
  }));
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((p) => rm(p, { recursive: true, force: true })));
});
async function directory() {
  const p = await mkdtemp(join(tmpdir(), "quality-intake-"));
  dirs.push(p);
  return p;
}

it("replays the complete accepted original and rejects a recurring violation", async () => {
  const factory = createWorld();
  expect(await intake(source(), { executionSha: sha, createWorld: factory })).toMatchObject({
    decision: "recurred",
    completedChecks: 3,
    worlds: 1,
  });
  for (const entry of factory.mock.results)
    expect((await entry.value).close).toHaveBeenCalledOnce();
  await expect(
    runRegression(source(), { executionSha: sha, createWorld: createWorld() }),
  ).rejects.toThrow("regression");
  expect(
    await runRegression(source(), { executionSha: "b".repeat(40), createWorld: createWorld(null) }),
  ).toMatchObject({ decision: "passed", completedChecks: 3 });
});
it("rejects a different violation while preserving the accepted finding and original trace", async () => {
  const saved = source();
  const factory = createWorld("private-save");
  const result = await intake(saved, { executionSha: sha, createWorld: factory });
  expect(result).toMatchObject({ decision: "different_failure", worlds: 1, completedChecks: 1 });
  expect(result.finding).toEqual(saved.finding);
  expect(result.originalTrace).toEqual(saved.originalTrace);
  expect(result.trace).toEqual(saved.originalTrace);
  expect(factory).toHaveBeenCalledOnce();
  expect((await factory.mock.results[0]!.value).close).toHaveBeenCalledOnce();
  await expect(
    runRegression(source(), { executionSha: sha, createWorld: createWorld("private-save") }),
  ).rejects.toThrow("quality regression: different_failure");
});
it.each([
  { secret: "private" },
  { schemaVersion: 2 },
  { sourceSha: "b".repeat(40) },
  { decision: "passed" },
  { fingerprint: "f".repeat(64) },
])("rejects a forged accepted envelope before MCP: %j", async (change) => {
  const factory = createWorld();
  expect(
    (await intake({ ...source(), ...change }, { executionSha: sha, createWorld: factory }))
      .decision,
  ).toBe("invalid_input");
  expect(factory).not.toHaveBeenCalled();
});
it("rejects every forged canonical field and missing/duplicate state prerequisites", () => {
  for (const changed of [
    { actor: "candidate" },
    { tool: "get_job_posting" },
    { args: { jobId: { $ref: "draft" } } },
    { expect: "refusal" },
    { capture: { name: "draft", path: ["jobId"] } },
  ])
    expect(
      canonicalTrace.safeParse({
        ...base,
        steps: [base.steps[0], { ...base.steps[2], ...changed }],
      }).success,
    ).toBe(false);
  for (const steps of [
    [base.steps[1]],
    [base.steps[2]],
    [base.steps[4]],
    [base.steps[3], base.steps[3]],
  ])
    expect(canonicalTrace.safeParse({ ...base, steps }).success).toBe(false);
});
it("world and namespace cleanup failure prevent admission; initialization consumes budget", async () => {
  const factory = createWorld();
  const result = await intake(source(), {
    executionSha: sha,
    createWorld: async () => ({
      ...(await factory()),
      close: async () => {
        throw new Error("cleanup");
      },
    }),
  });
  expect(result).toMatchObject({ decision: "environment_error", cleanupFailed: true });
  expect(
    await intake(source(), {
      executionSha: sha,
      createWorld: factory,
      cleanup: async () => {
        throw new Error("cleanup");
      },
    }),
  ).toMatchObject({ decision: "environment_error", cleanupFailed: true });
  let clock = 0;
  factory.mockClear();
  expect(
    await intake(source(), {
      executionSha: sha,
      createWorld: factory,
      now: () => clock,
      initialize: async () => {
        clock = 180_001;
      },
    }),
  ).toMatchObject({ decision: "budget_exhausted", worlds: 0 });
  expect(factory).not.toHaveBeenCalled();
});
it("occurrence key ignores revisions and keeps logical operations and failure identity", () => {
  const reordered = JSON.parse(
    JSON.stringify(trace, (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.entries(value).reverse())
        : value,
    ),
  );
  expect(fingerprint(reordered, finding)).toBe(fingerprint(trace, finding));
  expect(fingerprint(trace, finding)).toBe(
    fingerprint({ ...trace, sourceSha: "b".repeat(40) }, finding),
  );
  expect(fingerprint(trace, finding)).not.toBe(
    fingerprint({ ...trace, steps: trace.steps.slice(1) }, finding),
  );
  expect(fingerprint(trace, finding)).not.toBe(
    fingerprint(trace, { ...finding, contract: "own-saves" }),
  );
});
it("reads bounded files and refuses malformed, relative or oversized inputs", async () => {
  const file = join(await directory(), "case.json");
  await expect(readArtifact(file)).rejects.toThrow();
  await writeFile(file, JSON.stringify(source()));
  expect(await readArtifact(file)).toEqual(source());
  await writeFile(file, " ".repeat(1_048_577));
  await expect(readArtifact(file)).rejects.toThrow("too large");
  await writeFile(file, "{");
  await expect(readArtifact(file)).rejects.toThrow();
  await expect(readArtifact("relative.json")).rejects.toThrow("absolute");
});
it("corpus enumeration validates every entry and refuses empty or widened inventories", async () => {
  const dir = await directory();
  await expect(loadCorpus(dir)).rejects.toThrow("invalid corpus");
  const result = source();
  await writeFile(join(dir, "case.json"), JSON.stringify(result));
  expect(await loadCorpus(dir)).toEqual([result]);
  await writeFile(join(dir, "extra.json"), JSON.stringify({ ...result, payload: "private" }));
  await expect(loadCorpus(dir)).rejects.toThrow();
  await rm(join(dir, "extra.json"));
  await writeFile(join(dir, "ignored.txt"), "");
  await expect(loadCorpus(dir)).rejects.toThrow("invalid corpus");
});

it("rejects forged terminal actor, tool or contract before starting a replay world", async () => {
  const saved = source();
  for (const changed of [
    { actor: "candidate" as const },
    { tool: "get_job_posting" as const },
    { contract: "own-saves" as const },
  ]) {
    const altered = { ...saved.finding!, ...changed };
    const forged = { ...saved, finding: altered, fingerprint: fingerprint(saved.trace!, altered) };
    expect(acceptedCase.safeParse(forged).success).toBe(false);
    const factory = createWorld();
    expect(await intake(forged, { executionSha: sha, createWorld: factory })).toMatchObject({
      decision: "invalid_input",
      worlds: 0,
    });
    expect(factory).not.toHaveBeenCalled();
  }
});
