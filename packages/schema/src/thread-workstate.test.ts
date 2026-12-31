import { describe, expect, it } from "vitest";
import { type ThreadWorkStatus, threadWorkStatusSchema } from "./thread-workstate";

/**
 * `THREAD_WORK_STATUSES` round-trips its Zod
 * mirror, and the label-map pattern (`Record<ThreadWorkStatus, string>`)
 * stays compile-time exhaustive.
 */

describe("threadWorkStatusSchema", () => {
  it("round-trips every declared status", () => {
    expect(threadWorkStatusSchema.options).toEqual(["open", "in_progress", "closed"]);
  });

  it("rejects anything outside the vocabulary", () => {
    for (const garbage of ["", "OPEN", "done", "pending", 0, null, undefined]) {
      expect(threadWorkStatusSchema.safeParse(garbage).success).toBe(false);
    }
  });

  it("a Record<ThreadWorkStatus, string> label map is compile-time exhaustive", () => {
    // Removing any key below is a type error — the web tier's label map
    // relies on exactly this exhaustiveness.
    const labels: Record<ThreadWorkStatus, string> = {
      open: "Open",
      in_progress: "In progress",
      closed: "Closed",
    };
    void labels;
  });
});
