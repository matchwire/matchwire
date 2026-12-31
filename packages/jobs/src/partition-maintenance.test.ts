import type { AnyDb } from "@matchwire/db";
import { describe, expect, it } from "vitest";
import { maintainCapturePartitions } from "./partition-maintenance";

/**
 * The retention window is refused before any statement: the database double
 * has no method, so a refusal that reached it would fail with a different
 * error. The partition walk is the integration lane's.
 */
const untouchable = {} as AnyDb;

describe("maintainCapturePartitions — the retention window", () => {
  it("refuses a non-positive retentionMonths before touching anything", async () => {
    for (const invalid of [0, -1, 1.5]) {
      await expect(
        maintainCapturePartitions(untouchable, {
          now: new Date(),
          registry: {
            impressions: {
              tier: "partitioned",
              partitionKey: "occurred_at",
              retentionMonths: invalid,
            },
          },
        }),
      ).rejects.toThrow(/positive integer or null/);
    }
  });
});
