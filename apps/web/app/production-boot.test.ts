import { beforeAll, describe, expect, it } from "vitest";
import {
  ensureServerBundle,
  productionEnv,
  spawnProductionServer,
  waitForExit,
} from "./testing/production-server";

/**
 * The built production server must fail before serving when `DATABASE_URL` is
 * absent, rather than appearing healthy and failing requests later. The helper
 * builds the artifact when necessary so the check never skips silently.
 */

beforeAll(() => {
  ensureServerBundle();
}, 300_000);

describe("production boot without DATABASE_URL", () => {
  it("exits non-zero before serving, with DATABASE_URL named on stderr", async () => {
    const child = spawnProductionServer(productionEnv(undefined));
    const result = await waitForExit(child, 60_000);
    expect(result.timedOut, "the server must fail fast, not keep running").toBe(false);
    expect(result.code, `stderr was:\n${result.stderr}`).not.toBe(0);
    expect(result.code).not.toBeNull();
    expect(result.stderr).toContain("DATABASE_URL");
  }, 120_000);
});
