import type { Transaction } from "@matchwire/db";
import { afterEach, describe, expect, it } from "vitest";
import {
  enableIterativeScan,
  hasIterativeScanCapability,
  isIterativeScanVersion,
  probeIterativeScanCapability,
  resetIterativeScanCapabilityCache,
} from "./pgvector-capability";

/**
 * The pgvector iterative-scan probe answers ≥ 0.8 =
 * true / below or absent = false off `pg_extension.extversion`, memoizes at
 * process level with the bm25-capability-shaped reset hook, and gates the
 * transaction-local set_config. DB-free — the tx is faked at the `execute`
 * boundary; real-database coverage (extversion 0.8.2 on the shared image,
 * the actual scan behavior) lives in `dense-retrieval.integration.test.ts`.
 */

/** A fake tx that answers the catalog probe and records set_config calls. */
function fakeTx(extversion: string | undefined, executed: string[] = []) {
  return {
    execute: async (query: { queryChunks?: unknown } | unknown) => {
      const text = JSON.stringify(query);
      executed.push(text);
      if (text.includes("set_config")) return { rows: [] };
      return { rows: extversion === undefined ? [] : [{ extversion }] };
    },
  } as unknown as Transaction;
}

afterEach(() => {
  resetIterativeScanCapabilityCache();
});

describe("isIterativeScanVersion", () => {
  it("accepts 0.8 and above", () => {
    expect(isIterativeScanVersion("0.8.0")).toBe(true);
    expect(isIterativeScanVersion("0.8.2")).toBe(true);
    expect(isIterativeScanVersion("0.9.1")).toBe(true);
    expect(isIterativeScanVersion("1.0.0")).toBe(true);
  });

  it("rejects below 0.8, and unparsable strings", () => {
    expect(isIterativeScanVersion("0.7.4")).toBe(false);
    expect(isIterativeScanVersion("0.5.1")).toBe(false);
    expect(isIterativeScanVersion("devel")).toBe(false);
    expect(isIterativeScanVersion("")).toBe(false);
  });
});

describe("probeIterativeScanCapability", () => {
  it("true on extversion ≥ 0.8", async () => {
    expect(await probeIterativeScanCapability(fakeTx("0.8.2"))).toBe(true);
  });

  it("false below 0.8", async () => {
    expect(await probeIterativeScanCapability(fakeTx("0.7.4"))).toBe(false);
  });

  it("false when the vector extension is absent (no catalog row)", async () => {
    expect(await probeIterativeScanCapability(fakeTx(undefined))).toBe(false);
  });
});

describe("hasIterativeScanCapability — process-level memo", () => {
  it("probes once, then answers from the memo", async () => {
    let probeCallCount = 0;
    const probe = async () => {
      probeCallCount += 1;
      return true;
    };
    const tx = fakeTx("0.8.2");
    expect(await hasIterativeScanCapability(tx, probe)).toBe(true);
    expect(await hasIterativeScanCapability(tx, probe)).toBe(true);
    expect(probeCallCount).toBe(1);
  });

  it("a thrown probe caches nothing — the next call probes again", async () => {
    const tx = fakeTx("0.8.2");
    await expect(
      hasIterativeScanCapability(tx, async () => {
        throw new Error("catalog unavailable");
      }),
    ).rejects.toThrow("catalog unavailable");
    expect(await hasIterativeScanCapability(tx, async () => true)).toBe(true);
  });

  it("the reset hook clears the memo (the bm25-capability twin)", async () => {
    const tx = fakeTx("0.8.2");
    expect(await hasIterativeScanCapability(tx, async () => false)).toBe(false);
    resetIterativeScanCapabilityCache();
    expect(await hasIterativeScanCapability(tx, async () => true)).toBe(true);
  });
});

describe("enableIterativeScan", () => {
  it("sets hnsw.iterative_scan = 'strict_order' transaction-locally when capable", async () => {
    const executed: string[] = [];
    await enableIterativeScan(fakeTx("0.8.2", executed), async () => true);
    const setConfig = executed.filter((text) => text.includes("set_config"));
    expect(setConfig).toHaveLength(1);
    expect(setConfig[0]).toContain("hnsw.iterative_scan");
    expect(setConfig[0]).toContain("strict_order");
    expect(setConfig[0]).toContain("true"); // is_local — transaction-scoped, never session SET
  });

  it("issues set_config once per transaction (idempotent — match.ts queries per source chunk)", async () => {
    const executed: string[] = [];
    const tx = fakeTx("0.8.2", executed);
    await enableIterativeScan(tx, async () => true);
    await enableIterativeScan(tx, async () => true);
    expect(executed.filter((text) => text.includes("set_config"))).toHaveLength(1);
  });

  it("is a no-op below 0.8 (current behavior preserved)", async () => {
    const executed: string[] = [];
    await enableIterativeScan(fakeTx("0.7.4", executed), async () => false);
    expect(executed.filter((text) => text.includes("set_config"))).toHaveLength(0);
  });
});
