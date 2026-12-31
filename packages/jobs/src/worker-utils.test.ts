import type { WorkerUtils } from "graphile-worker";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * One WorkerUtils exists per process. `makeWorkerUtils` is
 * mocked, so no database is touched; the module registry resets per test to
 * exercise the lazy singleton from scratch.
 */

const makeWorkerUtils = vi.hoisted(() => vi.fn());
vi.mock("graphile-worker", () => ({ makeWorkerUtils }));

// The FIRST import of "./worker-utils" loads the whole @matchwire/db graph
// (~700ms cold; ~5s under full-parallel `pnpm check` CPU contention). Pay it
// here at collection time — which has no per-test deadline — so the per-test
// re-imports after vi.resetModules() only re-execute already-transformed
// modules (~20ms) instead of blowing the 5s testTimeout in the first test.
await import("./worker-utils");

function fakeUtils(): WorkerUtils {
  return {
    migrate: vi.fn(async () => {}),
    release: vi.fn(async () => {}),
  } as unknown as WorkerUtils;
}

beforeEach(() => {
  vi.resetModules();
  makeWorkerUtils.mockReset();
  vi.stubEnv("DATABASE_URL", "postgres://example.invalid/mw");
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("getWorkerUtils", () => {
  it("returns the same instance across calls; makeWorkerUtils runs at most once per process", async () => {
    const utils = fakeUtils();
    makeWorkerUtils.mockResolvedValue(utils);
    const { getWorkerUtils } = await import("./worker-utils");

    const [a, b] = await Promise.all([getWorkerUtils(), getWorkerUtils()]);
    const c = await getWorkerUtils();
    expect(a).toBe(utils);
    expect(b).toBe(utils);
    expect(c).toBe(utils);
    expect(makeWorkerUtils).toHaveBeenCalledTimes(1);
  });

  it("throws without DATABASE_URL, before any pool is created", async () => {
    vi.stubEnv("DATABASE_URL", "");
    const { getWorkerUtils } = await import("./worker-utils");
    await expect(getWorkerUtils()).rejects.toThrow("DATABASE_URL is not set");
    expect(makeWorkerUtils).not.toHaveBeenCalled();
  });

  it("does not poison later calls when construction fails once", async () => {
    const utils = fakeUtils();
    makeWorkerUtils
      .mockRejectedValueOnce(new Error("connect ECONNREFUSED"))
      .mockResolvedValueOnce(utils);
    const { getWorkerUtils } = await import("./worker-utils");

    await expect(getWorkerUtils()).rejects.toThrow("ECONNREFUSED");
    await expect(getWorkerUtils()).resolves.toBe(utils);
    expect(makeWorkerUtils).toHaveBeenCalledTimes(2);
  });
});

describe("releaseWorkerUtils", () => {
  it("releases the instance and lets the next get re-create it", async () => {
    const firstUtils = fakeUtils();
    const secondUtils = fakeUtils();
    makeWorkerUtils.mockResolvedValueOnce(firstUtils).mockResolvedValueOnce(secondUtils);
    const { getWorkerUtils, releaseWorkerUtils } = await import("./worker-utils");

    await expect(getWorkerUtils()).resolves.toBe(firstUtils);
    await releaseWorkerUtils();
    expect(firstUtils.release).toHaveBeenCalledTimes(1);

    await expect(getWorkerUtils()).resolves.toBe(secondUtils);
    expect(makeWorkerUtils).toHaveBeenCalledTimes(2);
  });

  it("is a no-op when nothing was created", async () => {
    const { releaseWorkerUtils } = await import("./worker-utils");
    await expect(releaseWorkerUtils()).resolves.toBeUndefined();
    expect(makeWorkerUtils).not.toHaveBeenCalled();
  });
});

describe("ensureWorkerSchema", () => {
  it("runs the graphile-worker migrations through the singleton (idempotent bootstrap)", async () => {
    const utils = fakeUtils();
    makeWorkerUtils.mockResolvedValue(utils);
    const { ensureWorkerSchema } = await import("./worker-utils");

    await ensureWorkerSchema();
    await ensureWorkerSchema();
    expect(makeWorkerUtils).toHaveBeenCalledTimes(1);
    expect(utils.migrate).toHaveBeenCalledTimes(2);
  });
});
