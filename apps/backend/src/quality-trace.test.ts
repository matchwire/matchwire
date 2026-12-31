import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { expect, it, vi } from "vitest";
import {
  type QualityDriver,
  replayTrace,
  serializeTrace,
  smokeTrace,
} from "./testing/quality-trace";

const sha = "a".repeat(40);
const limits = { executionSha: sha };
function driver(): QualityDriver {
  return {
    refs: new Map([
      ["candidate", "person"],
      ["job", "job"],
    ]),
    call: vi.fn(async () => ({ structuredContent: {} })),
    check: vi.fn(async () => true),
  };
}
it("rejects empty or unknown contracts, versions, refs and credential-bearing synthetic arguments", async () => {
  const trace = smokeTrace(sha);
  expect(JSON.parse(serializeTrace(trace))).toEqual(trace);
  for (const changed of [
    { ...trace, steps: [] },
    { ...trace, schemaVersion: 2 },
    { ...trace, fixture: "missing" },
    { ...trace, steps: [{ ...trace.steps[0], args: { personId: { $ref: "candidate" } } }] },
    { ...trace, steps: [{ ...trace.steps[0], contract: "missing" }] },
  ]) {
    const qualityDriver = driver();
    expect((await replayTrace(changed, qualityDriver, limits)).status).toBe("invalid_trace");
    expect(qualityDriver.call).not.toHaveBeenCalled();
  }
  for (const secret of [
    "Bearer fixture-token",
    "postgres://fixture:credential@localhost/db",
    "8ba7ee34-d13f-467e-baf4-aeb8d312d677",
  ]) {
    expect(() =>
      serializeTrace({
        ...trace,
        steps: [
          {
            ...trace.steps[3],
            args: {
              posting: {
                schemaVersion: JOB_POSTING_VERSION,
                title: secret,
                description: "Quality draft",
                hiringOrganization: { name: "Quality company" },
              },
            },
          },
        ],
      }),
    ).toThrow();
    expect(() =>
      serializeTrace({
        ...trace,
        steps: [
          { ...trace.steps[0], args: { personId: { $ref: "candidate", innocuous: secret } } },
        ],
      }),
    ).toThrow();
  }
  const missing = smokeTrace(sha);
  missing.steps = [missing.steps[4]!];
  expect((await replayTrace(missing, driver(), limits)).status).toBe("invalid_trace");
});
it("records no false pass when operation or wall-clock budget expires and bounds requests", async () => {
  const qualityDriver = driver(),
    trace = smokeTrace(sha);
  expect((await replayTrace(trace, qualityDriver, { ...limits, maxSteps: 0 })).status).toBe(
    "budget_exhausted",
  );
  expect((await replayTrace(trace, qualityDriver, { ...limits, timeoutMs: 0 })).status).toBe(
    "budget_exhausted",
  );
  expect(qualityDriver.call).not.toHaveBeenCalled();
  expect(await replayTrace(trace, qualityDriver, { ...limits, maxSteps: 1 })).toMatchObject({
    status: "budget_exhausted",
    completedChecks: 1,
  });
  expect(qualityDriver.call).toHaveBeenCalledWith(
    expect.anything(),
    expect.anything(),
    expect.any(Number),
  );
});
it("requires a structured refusal, a successful oracle, and valid capture; sanitizes exceptions", async () => {
  const trace = smokeTrace(sha);
  trace.steps = [trace.steps[0]!];
  const qualityDriver = driver();
  qualityDriver.check = async () => false;
  expect((await replayTrace(trace, qualityDriver, limits)).status).toBe("contract_violation");
  trace.steps[0]!.expect = "refusal";
  qualityDriver.check = async () => true;
  qualityDriver.call = async () => ({ isError: true });
  expect((await replayTrace(trace, qualityDriver, limits)).status).toBe("contract_violation");
  qualityDriver.call = async () => {
    throw new Error("private credential");
  };
  const failed = await replayTrace(trace, qualityDriver, limits);
  expect(failed.status).toBe("environment_error");
  expect(JSON.stringify(failed)).not.toContain("private credential");
  const capture = smokeTrace(sha);
  capture.steps = [capture.steps[3]!];
  qualityDriver.call = async () => ({ structuredContent: { jobId: "not-id" } });
  expect((await replayTrace(capture, qualityDriver, limits)).status).toBe("invalid_trace");
});
