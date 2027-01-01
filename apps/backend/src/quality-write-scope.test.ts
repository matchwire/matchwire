import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "vitest";
import { artifactName, hash, type Source } from "@matchwire/evals/quality-artifacts";
import { TrackerQualityWriter } from "@matchwire/evals/quality-writer";
import { GitHubQualityWriter, githubOperationFor } from "@matchwire/evals/quality-github-writer";
import {
  config,
  operationScope,
  finding,
  nativeFixture,
  nativeAsset,
  original,
} from "@matchwire/evals/quality-github-fixture";
import { boundedBytes, STORE_BYTES } from "@matchwire/evals/quality-storage";
import {
  emptyScope,
  collectScope,
  restoreScope,
  observeScope,
} from "./testing/quality-write-scope";
import { GitHubWriterAdapter } from "@matchwire/evals/quality-github-writer";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

const repo = config.repository,
  sha = "a".repeat(40),
  jobName = "Quality writer";
const caller = {
  workflowId: 90,
  workflow: "harness-tests.yml",
  branch: "main",
  jobs: [jobName],
  producerShas: [sha],
};
const source = (runId: number, attempt = 1): Source => ({
  repo,
  sha,
  branch: "main",
  workflow: "harness-tests.yml",
  runId,
  attempt,
  jobId: runId * 100 + attempt,
});
const inventory = (input: ReturnType<typeof finding>, runId: number) => {
  const { jobId, ...run } = source(runId);
  return {
    version: 1 as const,
    source: run,
    jobs: [jobId],
    evidence: [
      {
        id: runId,
        kind: "quality-evidence" as const,
        digest: input.originalDigest,
        source: source(runId),
      },
    ],
    trials: [
      { occurrence: input.occurrence, digest: input.originalDigest, artifactId: runId, jobId },
    ],
  };
};

test.each([
  "complete",
  "full-container",
  "rerun-complete",
  "gap",
  "receiptless",
  "expired",
  "wrong-scope",
  "wrong-producer",
  "other-inflight",
  "rerun",
  "missing-page",
  "invalid-status",
  "invalid-time",
  "oversized-name",
  "stale",
  "partial",
  "local",
])(
  "actual CLI scope root, predecessor and fresh restore: %s",
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "scope-cli-"));
    try {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const service = nativeFixture(),
        first = finding(),
        second = finding();
      const inv1 = inventory(first, 21),
        inv2 = inventory(second, 22);
      const seed = join(root, "seed");
      mkdirSync(seed);
      const done = await new GitHubQualityWriter(service.transport(), config, seed).run(
        first,
        original,
      );
      expect(done.state).toBe("complete");
      if (done.state !== "complete") throw new Error("fixture");
      if (mode === "full-container") service.assets.push(nativeAsset(999, "foreign", STORE_BYTES));
      const name = `writer-${done.operation.slice(7)}.json`,
        content = readFileSync(join(seed, name), "utf8");
      writeFileSync(join(root, "config.json"), JSON.stringify(config));
      writeFileSync(join(root, "caller.json"), JSON.stringify(caller));
      writeFileSync(join(root, "diagnoses.json"), "[]");
      writeFileSync(
        join(root, "fetch.mjs"),
        `import {readFileSync,appendFileSync} from 'node:fs'; globalThis.fetch=async (url,init)=>{appendFileSync(process.env.CALLS,init.method+' '+url+'\\n'); const s=JSON.parse(readFileSync(process.env.STATE)); const path=new URL(url).pathname; if(s.responses[path])return Response.json(s.responses[path]); if(path.includes('/releases/')&&path.endsWith('/assets'))return Response.json(s.assets); const id=Number(path.split('/').at(-1)); if(init.headers.Accept==='application/octet-stream')return new Response(Buffer.from(s.original,'base64')); return Response.json(s.assets.find(a=>a.id===id)??{}, {status:s.assets.some(a=>a.id===id)?200:404});};`,
      );
      writeFileSync(
        join(bin, "gh"),
        `#!${process.execPath}\nconst fs=require('fs'),s=JSON.parse(fs.readFileSync(process.env.STATE)); const path=process.argv.slice(2).find(a=>a.startsWith('repos/')); fs.appendFileSync(process.env.CALLS,'gh '+path+'\\n'); let v; if(path.includes('/artifacts/')&&path.endsWith('/zip')){process.stdout.write(fs.readFileSync(s.downloads[path.split('/').at(-2)]));process.exit(0);} if(path.includes('/workflows/90/runs'))v={total_count:s.total??s.runs.length,workflow_runs:path.endsWith('page=1')?s.runs:[]}; else if(path.endsWith('/workflows/90'))v={id:90,path:'.github/workflows/harness-tests.yml'}; else if(path.includes('/jobs?'))v={total_count:1,jobs:[s.jobs[path.split('/runs/')[1].split('/jobs')[0]]]}; else if(path.includes('/attempts/'))v=s.attempts[path.split('/runs/')[1]]; else if(path.includes('/artifacts?'))v={total_count:(s.artifacts[path.split('/runs/')[1].split('/')[0]]??[]).length,artifacts:s.artifacts[path.split('/runs/')[1].split('/')[0]]??[]}; else v={id:${config.repositoryId},default_branch:'main'}; console.log(JSON.stringify(v));`,
        { mode: 0o700 },
      );
      const state: {
        runs: Record<string, unknown>[];
        jobs: Record<string, Record<string, unknown>>;
        attempts: Record<string, Record<string, unknown>>;
        artifacts: Record<number, import("@matchwire/evals/quality-artifacts").Artifact[]>;
        downloads: Record<number, string>;
        assets: unknown[];
        responses: Record<string, unknown>;
        original: string;
        total?: number;
      } = {
        runs: [],
        jobs: {},
        attempts: {},
        artifacts: {},
        downloads: {},
        assets: service.assets,
        responses: {},
        original: original.toString("base64"),
      };
      for (const path of [
        `/repos/${repo}`,
        `/repos/${repo}/releases/${config.releaseId}`,
        `/repos/${repo}/labels/${config.selection.kind === "label" ? config.selection.name : "unused"}`,
      ])
        state.responses[path] = (await service.transport().json("GET", path)).data;
      const addRun = (runId: number, attempt = 1) => {
        const src = source(runId, attempt),
          time = new Date(Date.now() - (10 - runId) * 100000).toISOString();
        const run = {
          id: runId,
          run_number: runId,
          run_attempt: attempt,
          workflow_id: 90,
          path: ".github/workflows/harness-tests.yml",
          head_sha: sha,
          head_branch: "main",
          event: "workflow_dispatch",
          status: "in_progress",
          conclusion: null,
          created_at: time,
          updated_at: time,
        };
        state.runs = state.runs.filter((r) => r.id !== runId);
        state.runs.push(run);
        state.attempts[`${runId}/attempts/${attempt}`] = run;
        state.jobs[`${runId}/attempts/${attempt}`] = {
          id: src.jobId,
          run_id: runId,
          run_attempt: attempt,
          name: jobName,
          status: "in_progress",
          conclusion: null,
          started_at: time,
          completed_at: null,
          steps: [],
        };
        return src;
      };
      const runQualityWriteCli = (
        runId: number,
        inv: typeof inv1,
        store: string,
        local = false,
        attempt = 1,
      ) => {
        writeFileSync(join(root, "state.json"), JSON.stringify(state));
        writeFileSync(join(root, "inventory.json"), JSON.stringify(inv));
        const result = spawnSync(
          process.execPath,
          [
            "--import",
            fileURLToPath(import.meta.resolve("tsx")),
            "--import",
            join(root, "fetch.mjs"),
            fileURLToPath(new URL("./testing/quality-write-cli.ts", import.meta.url)),
            "--github-config",
            join(root, "config.json"),
            "--scope-caller",
            join(root, "caller.json"),
            "--inventory",
            join(root, "inventory.json"),
            "--diagnoses",
            join(root, "diagnoses.json"),
            "--store",
            store,
            "--repo",
            repo,
          ],
          {
            encoding: "utf8",
            timeout: CLI_CHILD_TIMEOUT_MS,
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              STATE: join(root, "state.json"),
              CALLS: join(root, "calls"),
              GH_TOKEN: "synthetic",
              GITHUB_ACTIONS: local ? "false" : "true",
              GITHUB_REPOSITORY: repo,
              GITHUB_RUN_ID: String(runId),
              GITHUB_RUN_ATTEMPT: String(attempt),
              GITHUB_OUTPUT: join(root, "output"),
            },
          },
        );
        expect(result.status, result.stderr).toBe(1);
        return local ||
          !existsSync(join(store, artifactName("quality-checkpoint", source(runId, attempt))))
          ? undefined
          : JSON.parse(
              readFileSync(
                join(store, artifactName("quality-checkpoint", source(runId, attempt))),
                "utf8",
              ),
            );
      };
      const publish = (runId: number, envelope: unknown, attempt = 1) => {
        const bytes = Buffer.from(JSON.stringify(envelope)),
          src = source(runId, attempt),
          id = 1000 + runId * 10 + attempt,
          path = join(root, `${id}.json`);
        writeFileSync(path, bytes);
        state.downloads[id] = path;
        state.artifacts[runId] = [
          ...(state.artifacts[runId] ?? []),
          {
            id,
            name: artifactName("quality-checkpoint", src),
            size_in_bytes: bytes.length,
            digest: hash(bytes),
            expired: false,
            expires_at: new Date(Date.now() + 86400000).toISOString(),
            workflow_run: {
              id: runId,
              head_sha: sha,
              head_branch: "main",
              repository_id: config.repositoryId,
              head_repository_id: config.repositoryId,
            },
          },
        ];
        Object.assign(state.jobs[`${runId}/attempts/${attempt}`]!, {
          status: "completed",
          conclusion: "success",
          completed_at: new Date(Date.now() - (10 - runId) * 100000 + 1000).toISOString(),
        });
      };
      addRun(1);
      const initial = runQualityWriteCli(1, inv1, seed);
      expect(initial.payload.qualityWrite.scope.history.complete).toBe(true);
      expect(initial.payload.qualityWrite.scope.owned).toHaveLength(
        mode === "full-container" ? 0 : 1,
      );
      publish(1, initial);
      addRun(2);
      const secondStore = join(root, "second");
      mkdirSync(secondStore);
      const pending = {
        ...JSON.parse(content),
        operation: githubOperationFor(done.scope, second),
        finding: second,
        prepare: "unknown",
        publish: "unexecuted",
        originalReference: null,
        final: false,
        pending: "upload-unknown",
      };
      const pendingName = `writer-${pending.operation.slice(7)}.json`;
      writeFileSync(join(secondStore, pendingName), JSON.stringify(pending));
      const next = runQualityWriteCli(2, inv2, secondStore);
      expect(next.payload.qualityWrite.scope.history.complete).toBe(true);
      expect(next.payload.qualityWrite.scope.inventories).toHaveLength(2);
      expect(readFileSync(join(secondStore, name), "utf8")).toBe(content);
      publish(2, next);
      // Only the current authenticated predecessor is needed after older summaries expire.
      state.artifacts[1]![0]!.expired = true;
      state.artifacts[1]![0]!.expires_at = new Date(Date.now() - 31 * 86400000).toISOString();
      if (mode === "rerun-complete") {
        addRun(1, 2);
        state.jobs["1/attempts/2"]!.started_at = new Date(Date.now() - 750000).toISOString();
        const rerunStore = join(root, "rerun");
        mkdirSync(rerunStore);
        const rerun = runQualityWriteCli(1, inv2, rerunStore, false, 2);
        expect(rerun.payload.qualityWrite.scope.history.complete).toBe(true);
        publish(1, rerun, 2);
        state.jobs["1/attempts/2"]!.completed_at = new Date(Date.now() - 740000).toISOString();
      }
      addRun(3);
      const fresh = join(root, "fresh");
      mkdirSync(fresh);
      if (mode === "gap") state.runs = state.runs.filter((r) => r.id !== 1);
      if (mode === "receiptless") state.artifacts[2] = [];
      if (mode === "expired") state.artifacts[2]![0]!.expired = true;
      if (mode === "wrong-scope") {
        const changed = structuredClone(next);
        changed.payload.qualityWrite.scope.config.releaseId++;
        publish(2, changed);
      }
      if (mode === "wrong-producer") state.attempts["2/attempts/1"]!.head_sha = "b".repeat(40);
      if (mode === "other-inflight") state.jobs["2/attempts/1"]!.status = "in_progress";
      if (mode === "rerun") addRun(1, 2);
      if (mode === "missing-page") state.total = 4;
      if (mode === "invalid-status") state.jobs["2/attempts/1"]!.status = "unrecognized";
      if (mode === "invalid-time") state.jobs["2/attempts/1"]!.completed_at = "January 1, 2020";
      if (mode === "oversized-name") state.jobs["2/attempts/1"]!.name = "x".repeat(100000);
      if (mode === "stale")
        writeFileSync(
          join(fresh, name),
          JSON.stringify({ ...JSON.parse(content), pending: "newer-local" }),
        );
      if (mode === "partial")
        writeFileSync(join(fresh, "unknown-padding"), Buffer.alloc(STORE_BYTES - 1));
      const last = runQualityWriteCli(3, inv1, fresh, mode === "local");
      if (mode === "local") expect(last).toBeUndefined();
      else if (mode !== "partial") {
        expect(last.payload.qualityWrite.scope.history.complete).toBe(
          ["complete", "rerun-complete", "full-container"].includes(mode),
        );
        if (mode === "complete" || mode === "stale")
          expect(last.payload.qualityWrite.scope.inventories).toHaveLength(2);
        if (mode === "complete")
          expect(JSON.parse(readFileSync(join(fresh, pendingName), "utf8"))).toEqual(pending);
        if (mode === "stale") {
          expect(JSON.parse(readFileSync(join(fresh, name), "utf8")).pending).toBe("newer-local");
          expect(last.payload.qualityWrite.scope.inventories[0].unmaterialized).toContainEqual([
            name,
            content,
          ]);
        }
      }
      expect(readFileSync(join(root, "calls"), "utf8")).not.toContain("DELETE");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test("partial restoration and unknown capacity preserve every entry", async () => {
  const root = mkdtempSync(join(tmpdir(), "scope-bytes-"));
  try {
    const service = nativeFixture(),
      selected = config,
      scope = emptyScope(config),
      sizes = [boundedBytes(scope).length];
    const input = findings();
    function findings() {
      return [finding(), finding(), finding()].map((f) => ({
        ...f,
        expected: '"\\€'.repeat(500),
      }));
    }
    for (const [i, f] of input.entries()) {
      const writer =
        i === 0
          ? new TrackerQualityWriter(
              Object.assign(new GitHubWriterAdapter(service.transport(), config), {
                scope: async () => operationScope,
              }),
              root,
            )
          : new GitHubQualityWriter(service.transport(), config, root);
      const result = await writer.run(f, original);
      expect(result.state).toBe("complete");
      collectScope(scope, root, inventory(f, 21 + i), selected);
      await observeScope(scope, new GitHubWriterAdapter(service.transport(), config));
      sizes.push(boundedBytes(scope).length);
    }
    expect(
      scope.inventories.map((e) => JSON.parse(Object.values(e.files)[0]!).scope.todo !== undefined),
    ).toEqual([true, false, false]);
    expect(new Set(scope.owned.map((o) => o.asset.id)).size).toBe(1);
    const embedded = scope.inventories.flatMap((e) => Object.values(e.files));
    const target = join(root, "restore");
    mkdirSync(target);
    const first = Object.entries(scope.inventories[0]!.files)[0]!;
    writeFileSync(join(target, "unknown"), Buffer.alloc(STORE_BYTES - Buffer.byteLength(first[1])));
    expect(() => restoreScope(scope, target, selected)).toThrow();
    expect(readFileSync(join(target, first[0]), "utf8")).toBe(first[1]);
    expect(scope.inventories.flatMap((e) => Object.keys(e.files))).toHaveLength(3);
    rmSync(join(target, "unknown"));
    restoreScope(scope, target, selected);
    const before = readFileSync(join(target, first[0]));
    const changed = structuredClone(scope);
    changed.inventories[1]!.files["writer-invalid.json"] = "{}";
    expect(() => restoreScope(changed, target, selected)).toThrow();
    expect(readFileSync(join(target, first[0]))).toEqual(before);
    process.stdout.write(
      `${JSON.stringify({
        scopeBytes: sizes,
        oneEntryDelta: sizes[1]! - sizes[0]!,
        manyEntryDelta: sizes[3]! - sizes[0]!,
        embeddedBytes: embedded.reduce((n, s) => n + Buffer.byteLength(s), 0),
      })}\n`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
