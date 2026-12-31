import { describe, expect, it } from "vitest";
import { workerTaskBundleSlot } from "./jobs";

describe("workerTaskBundleSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(workerTaskBundleSlot.id).toBe("worker-tasks");
    expect(workerTaskBundleSlot.key).toBe(Symbol.for("matchwire.edition.slot:worker-tasks"));
  });
});
