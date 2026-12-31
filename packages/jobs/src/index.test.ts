import { describe, expect, it } from "vitest";
import * as barrel from "./index";
import * as runner from "./runner";

describe("what a worker host reads from the package", () => {
  it("does not publish the core-only tables: a host that read them would miss a module's rows", () => {
    const published = Object.keys(barrel);
    // Not vacuous: the barrel is the real one, and the tables do exist beside it.
    expect(published).toContain("runWorker");
    expect(Object.keys(runner)).toEqual(
      expect.arrayContaining(["WORKER_CRONTAB", "WORKER_CRON_MONITORS"]),
    );
    expect(published).not.toContain("WORKER_CRONTAB");
    expect(published).not.toContain("WORKER_CRON_MONITORS");
  });
});
