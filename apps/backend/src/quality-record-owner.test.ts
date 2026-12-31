import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { summarizeReplay } from "./testing/quality-admission";
import {
  mcpBase,
  mcpOriginal,
  mixedOriginal,
  uiOriginal,
} from "./testing/quality-replayability-fixture";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { expect, it } from "vitest";
import { newQualityRecord } from "./testing/quality-record";
import { runQualityReplay } from "./testing/quality-record-owner";
it("never replaces a reported world cleanup failure with a successful namespace sweep", async () => {
  const root = await mkdtemp(join(tmpdir(), "quality-owner-"));
  try {
    const worker = join(root, "apps/backend/src/testing"),
      modules = join(root, "apps/backend/node_modules");
    await mkdir(worker, { recursive: true });
    await mkdir(modules, { recursive: true });
    const require = createRequire(import.meta.url);
    await symlink(
      require.resolve("tsx/package.json").replace(/\/package.json$/, ""),
      join(modules, "tsx"),
    );
    await writeFile(
      join(worker, "quality-record-worker.ts"),
      'if (process.argv[2] === "cleanup") process.exit(0); process.once("message", input => process.send({ result: { record: input.record, cleanup: "failed" } }, () => process.exit(0)));',
    );
    const sha = "a".repeat(40);
    const record = newQualityRecord({
      sourceSha: sha,
      executionSha: sha,
      fixture: {
        version: "party-world-1",
        variant: "new",
        seed: 17,
        clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
      },
      run: { id: "trial", job: "mcp", attempt: 1 },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Synthetic cleanup",
      untested: [],
    });
    const result = await runQualityReplay(record, sha, {
      databaseUrl: "postgres://test:test@127.0.0.1/test",
      checkout: root,
      budgetMs: 10000,
    });
    expect(result.cleanup).toBe("failed");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("owns and removes UI replay temporary state after the worker exits", async () => {
  const root = await mkdtemp(join(tmpdir(), "quality-ui-owner-"));
  try {
    const worker = join(root, "apps/backend/src/testing"),
      modules = join(root, "apps/backend/node_modules");
    await mkdir(worker, { recursive: true });
    await mkdir(modules, { recursive: true });
    const require = createRequire(import.meta.url);
    await symlink(
      require.resolve("tsx/package.json").replace(/\/package.json$/, ""),
      join(modules, "tsx"),
    );
    await writeFile(
      join(worker, "quality-record-worker.ts"),
      'import {writeFileSync} from "node:fs"; if (process.argv[2] === "cleanup") process.exit(0); process.send({ready:"parent-browser-v1"}); process.once("message", input => { writeFileSync("owned-path", process.env.MW_QUALITY_REPLAY_TEMP); writeFileSync(process.env.MW_QUALITY_REPLAY_TEMP + "/state", "private"); process.send({result:{record:input.record,cleanup:"passed"}},()=>process.exit(0)); });',
    );
    const sha = "a".repeat(40);
    // A completed original: the owner starts a worker only for one a replay can run.
    const record = uiOriginal(sha, "completed");
    const result = await runQualityReplay(record, sha, {
      databaseUrl: "postgres://test:test@127.0.0.1/test",
      checkout: root,
      budgetMs: 10000,
    });
    expect(result.cleanup).toBe("passed");
    expect(result.verdict).toBe("incomplete");
    const owned = readFileSync(join(root, "owned-path"), "utf8");
    expect(owned).toContain("quality-surface-replay-");
    expect(existsSync(owned)).toBe(false);
    // A legacy worker waits for its original record message; it must never receive it.
    await writeFile(
      join(worker, "quality-record-worker.ts"),
      'import {writeFileSync} from "node:fs"; if (process.argv[2] === "cleanup") process.exit(0); process.once("message", input => { writeFileSync("legacy-started", "world/browser acquired"); process.send({result:{record:input.record,cleanup:"passed"}},()=>process.exit(0)); });',
    );
    const legacy = await runQualityReplay(record, sha, {
      databaseUrl: "postgres://test:test@127.0.0.1/test",
      checkout: root,
      budgetMs: 1500,
    });
    expect(legacy.verdict).toBe("incomplete");
    expect(legacy.cleanup).toBe("passed");
    expect(existsSync(join(root, "legacy-started"))).toBe(false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("starts no worker, namespace or cleanup for an original that cannot replay, and calls it unmeasured", async () => {
  const root = await mkdtemp(join(tmpdir(), "quality-entrance-"));
  try {
    const worker = join(root, "apps/backend/src/testing"),
      modules = join(root, "apps/backend/node_modules");
    await mkdir(worker, { recursive: true });
    await mkdir(modules, { recursive: true });
    const require = createRequire(import.meta.url);
    await symlink(
      require.resolve("tsx/package.json").replace(/\/package.json$/, ""),
      join(modules, "tsx"),
    );
    // Either worker mode leaves its mark before anything else; the replay then
    // answers the way a surface worker and an MCP worker both understand.
    await writeFile(
      join(worker, "quality-record-worker.ts"),
      'import {appendFileSync} from "node:fs"; appendFileSync("started", process.argv[2] + "\\n"); if (process.argv[2] === "cleanup") process.exit(0); process.send({ready:"parent-browser-v1"}); process.once("message", input => process.send({result:{record:input.record,cleanup:"passed"}},()=>process.exit(0)));',
    );
    const sha = "a".repeat(40);
    const started = () =>
      existsSync(join(root, "started")) ? readFileSync(join(root, "started"), "utf8") : "";
    const replay = (record: unknown, onNamespace: () => void) =>
      runQualityReplay(record, sha, {
        databaseUrl: "postgres://test:test@127.0.0.1/test",
        checkout: root,
        budgetMs: 10000,
        onNamespace,
      });
    for (const record of [
      mixedOriginal(sha, "incomplete"),
      uiOriginal(sha, "budget_stop"),
      mcpOriginal(mcpBase(sha), "sent", "budget_stop"),
    ]) {
      let namespaces = 0;
      const result = await replay(record, () => namespaces++);
      expect(result).toEqual({
        verdict: "incomplete",
        termination: "unmeasured",
        cleanup: "passed",
      });
      expect(summarizeReplay(record, result, sha).status).toBe("untested");
      expect(namespaces).toBe(0);
      expect(started()).toBe("");
    }
    // The same worker does start for an original a replay can run.
    let namespaces = 0;
    await replay(mcpOriginal(mcpBase(sha), "observed", "budget_stop"), () => namespaces++);
    expect(namespaces).toBe(1);
    expect(started()).toBe("replay\ncleanup\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
