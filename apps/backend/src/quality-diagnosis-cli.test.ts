import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";

// What `testing/quality-diagnosis-cli` imports, loaded here in the collect
// phase so no test body pays the first load of that graph (ADR-0178). The CLI
// itself is not loaded here (evaluating it runs it), nor is
// `./testing/quality-revisions`, which the test replaces whole.
await Promise.all([
  import("@matchwire/evals/quality-storage"),
  import("@matchwire/evals/quality-artifacts"),
  import("./testing/quality-admission"),
  import("./testing/quality-diagnosis"),
]);

test.each([
  ["none", 0],
  ["revision", 1],
] as const)(
  "D2 diagnose CLI: a --record input is admitted locally, replayed with the owned store, and pending %s exits %i",
  async (pending, exitCode) => {
    const root = mkdtempSync(join(tmpdir(), "quality-diagnosis-cli-"));
    const record = join(root, "record.json"),
      store = join(root, "store");
    const admission = { record: { artifactId: "admitted" } };
    const result = { diagnosis: { pending }, reused: false };
    const admitLocal = vi.fn(() => admission);
    const admitCollected = vi.fn();
    const replay = vi.fn(async () => result);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const previousArgv = process.argv,
      previousExitCode = process.exitCode;
    vi.doMock("./testing/quality-admission", async () => ({
      ...(await vi.importActual("./testing/quality-admission")),
      admitLocal,
      admitCollected,
    }));
    vi.doMock("./testing/quality-revisions", () => ({ diagnoseRevisions: replay }));
    try {
      process.argv = ["node", "diagnose", "--record", record, "--store", store];
      process.exitCode = undefined;
      vi.resetModules();
      await import("./testing/quality-diagnosis-cli");
      expect(admitLocal).toHaveBeenCalledExactlyOnceWith(record);
      expect(admitCollected).not.toHaveBeenCalled();
      expect(replay).toHaveBeenCalledExactlyOnceWith(
        admission,
        expect.objectContaining({ directory: store, budgetMs: 1800000, existing: undefined }),
      );
      expect(log).toHaveBeenCalledWith(JSON.stringify(result));
      expect(process.exitCode).toBe(exitCode);
    } finally {
      process.argv = previousArgv;
      process.exitCode = previousExitCode;
      vi.restoreAllMocks();
      vi.resetModules();
      vi.doUnmock("./testing/quality-admission");
      vi.doUnmock("./testing/quality-revisions");
      rmSync(root, { recursive: true, force: true });
    }
  },
);
