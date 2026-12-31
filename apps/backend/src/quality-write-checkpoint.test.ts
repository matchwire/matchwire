import { mkdtempSync, readFileSync, writeFileSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { GitHubQualityWriter } from "@matchwire/evals/quality-github-writer";
import type { Inventory } from "@matchwire/evals/quality-outcomes";
import { config, finding, nativeFixture, original } from "@matchwire/evals/quality-github-fixture";
import { collectCheckpointFiles, restoreCheckpointFiles } from "./testing/quality-write-checkpoint";

test.each([
  "unexecuted",
  "unknown",
  "acknowledged",
  "scope",
  "digest",
  "filename",
  "local",
  "later-invalid",
])("selected codec checkpoint restoration preserves intent: %s", async (mode) => {
  const root = mkdtempSync(join(tmpdir(), "github-checkpoint-"));
  try {
    const service = nativeFixture(),
      input = finding();
    const result = await new GitHubQualityWriter(service.transport(), config, root).run(
      input,
      original,
    );
    if (result.state !== "complete") throw new Error("fixture");
    const name = `writer-${result.operation.slice(7)}.json`,
      target = join(root, "restored");
    mkdirSync(target);
    const progress = JSON.parse(readFileSync(join(root, name), "utf8"));
    if (["unexecuted", "unknown", "acknowledged"].includes(mode)) progress.comment = mode;
    const content = JSON.stringify(progress),
      files = { [name]: content };
    const source = {
      repo: config.repository,
      branch: "main",
      workflow: "eval.yml",
      runId: 1,
      attempt: 1,
      sha: input.sourceSha,
    };
    const inventory: Inventory = {
      version: 1,
      source,
      jobs: [1],
      evidence: [
        {
          id: 1,
          source: { ...source, jobId: 1 },
          kind: "quality-evidence",
          digest: input.originalDigest,
        },
      ],
      trials: [
        { occurrence: input.occurrence, digest: input.originalDigest, artifactId: 1, jobId: 1 },
      ],
    };
    const selected = structuredClone(config);
    if (mode === "scope") selected.releaseId++;
    if (mode === "digest") inventory.trials[0]!.digest = `sha256:${"c".repeat(64)}`;
    if (mode === "filename") {
      delete files[name];
      files["writer-other.json"] = content;
    }
    if (mode === "later-invalid") files["pr-other.json"] = "{}";
    if (mode === "local") writeFileSync(join(target, name), "local-newer");
    if (["unexecuted", "unknown", "acknowledged"].includes(mode)) {
      restoreCheckpointFiles(files, inventory, selected, target);
      expect(collectCheckpointFiles(target, inventory, selected)).toEqual(files);
      expect(JSON.parse(readFileSync(join(target, name), "utf8"))).toMatchObject({
        operation: result.operation,
        owner: result.owner,
        originalReference: result.originalReference,
        comment: mode,
      });
    } else {
      expect(() => restoreCheckpointFiles(files, inventory, selected, target)).toThrow();
      if (mode === "local") expect(readFileSync(join(target, name), "utf8")).toBe("local-newer");
      else expect(() => readFileSync(join(target, name))).toThrow();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
