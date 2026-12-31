import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { artifactName, hash } from "@matchwire/evals/quality-artifacts";
import { githubOperationFor, type GitHubProgress } from "@matchwire/evals/quality-github-writer";
import { config as githubConfig } from "@matchwire/evals/quality-github-fixture";
import { prOperation } from "./testing/quality-pr-evidence";
import { newDiagnosis } from "./testing/quality-diagnosis";
import { newQualityRecord } from "./testing/quality-record";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

test.each(["trusted", "missing-token", "missing-config", "config", "repo"])(
  "actual CLI writes only to the operator's own destination: %s",
  (mode) => {
    const root = mkdtempSync(join(tmpdir(), "quality-backend-"));
    try {
      const record = newQualityRecord({
        sourceSha: "a".repeat(40),
        executionSha: "a".repeat(40),
        fixture: {
          version: "party-world-1",
          variant: "new",
          seed: 1,
          clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
        },
        run: { id: "test", job: "test", attempt: 1 },
        runtime: { name: "test", model: null, usage: { kind: "unknown" } },
        purpose: "synthetic",
        untested: [],
      });
      writeFileSync(join(root, "record.json"), JSON.stringify(record));
      writeFileSync(
        join(root, "config.json"),
        JSON.stringify(mode === "config" ? {} : githubConfig),
      );
      writeFileSync(
        join(root, "cause.json"),
        JSON.stringify({
          cause: {
            identity: hash(Buffer.from("cause")),
            contract: "job-owned",
            path: "contract.ts",
            rationale: "confirmed",
          },
          expected: "persisted",
          actual: "changed",
        }),
      );
      writeFileSync(
        join(root, "fetch.mjs"),
        'import {appendFileSync} from "node:fs"; globalThis.fetch = async (url, init) => { appendFileSync(process.env.CALLS, `${init?.method ?? "GET"} ${url}\n`); return new Response("{}", {status:403}); };',
      );
      const result = spawnSync(
        process.execPath,
        [
          "--import",
          fileURLToPath(import.meta.resolve("tsx")),
          "--import",
          join(root, "fetch.mjs"),
          fileURLToPath(new URL("./testing/quality-write-cli.ts", import.meta.url)),
          "--record",
          join(root, "record.json"),
          "--cause",
          join(root, "cause.json"),
          "--store",
          join(root, "store"),
          "--repo",
          mode === "repo" ? "other/repo" : "test/repo",
          ...(mode === "missing-config" ? [] : ["--github-config", join(root, "config.json")]),
        ],
        {
          encoding: "utf8",
          timeout: CLI_CHILD_TIMEOUT_MS,
          env: {
            PATH: process.env.PATH,
            CALLS: join(root, "calls"),
            ...(mode === "missing-token" ? {} : { GH_TOKEN: "synthetic-token" }),
          },
        },
      );
      expect(result.status, result.stderr).toBe(1);
      if (mode === "trusted")
        expect(readFileSync(join(root, "calls"), "utf8")).toBe(
          "GET https://api.github.com/repos/test/repo\n",
        );
      else {
        expect(existsSync(join(root, "calls"))).toBe(false);
        expect(JSON.parse(result.stdout)).toMatchObject(
          {
            "missing-token": { stage: "connect", cause: "github-writer", code: "credential" },
            "missing-config": { stage: "invocation", refusal: "writer-config-required" },
            config: { stage: "invocation", cause: "shape" },
            repo: { stage: "invocation", refusal: "config-repository-mismatch" },
          }[mode]!,
        );
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);

test.each([
  "capacity",
  "fresh",
  "new-publisher",
  "same",
  "stale-writer",
  "stale-pr",
  "stale-diagnosis",
  "bound-diagnosis",
  "foreign-diagnosis",
  "scope",
  "local-run",
  "unexecuted",
  "acknowledged",
])(
  "actual CLI preserves intent through %s restoration before authentication",
  (mode) => {
    const root = mkdtempSync(join(tmpdir(), "quality-cli-"));
    try {
      const bin = join(root, "bin"),
        store = join(root, "store");
      mkdirSync(bin);
      mkdirSync(store);
      const repo = "test/repo",
        sha = "a".repeat(40),
        source = {
          repo,
          branch: "main",
          sha,
          workflow: "harness-tests.yml",
          runId: 8,
          attempt: 1,
          jobId: 13,
        };
      const occurrence = randomUUID(),
        digest = hash(Buffer.from('{"complete":"original"}'));
      const finding = {
        version: 1 as const,
        occurrence,
        repository: repo,
        originalDigest: digest,
        sourceSha: sha,
        mainSha: sha,
        expected: "persisted",
        actual: "changed",
        cause: {
          identity: hash(Buffer.from("cause")),
          contract: "job-owned",
          path: "contract.ts",
          rationale: "confirmed",
        },
        frequency: { attempts: 1, violations: 1 },
      };
      const operation = githubOperationFor(githubConfig, finding);
      const progress: GitHubProgress = {
        version: 1,
        backend: "github",
        operation,
        finding,
        scope: githubConfig,
        owner: null,
        observed: null,
        create: "unknown",
        comment: "unexecuted",
        commentId: null,
        prepare: "unexecuted",
        preparedReference: null,
        publish: "unexecuted",
        originalReference: null,
        originalDigest: digest,
        bytes: 23,
        final: false,
        pending: "unknown",
      };
      const evidence = {
        id: 50,
        digest,
        kind: "quality-evidence",
        source: { ...source, workflow: "eval.yml", runId: 7, jobId: 11 },
      };
      const { jobId: _job, ...origin } = evidence.source;
      const inventory = {
        version: 1,
        source: origin,
        jobs: [11],
        evidence: [evidence],
        trials: [{ occurrence, digest, artifactId: 50, jobId: 11 }],
      };
      const writerName = `writer-${operation.slice(7)}.json`;
      const owner = `https://github.com/${repo}/pull/12`,
        pr = {
          version: 1,
          repository: repo,
          owner,
          occurrence,
          originalDigest: digest,
          operation: prOperation(repo, owner, occurrence, digest),
          body: "confirmed evidence",
          sent: "unknown",
          id: null,
        },
        prName = `pr-${pr.operation.slice(7)}.json`;
      if (mode === "unexecuted" || mode === "acknowledged") progress.create = mode;
      const files = { [writerName]: JSON.stringify(progress), [prName]: JSON.stringify(pr) };
      const diagnosisName = `diagnosis-${occurrence}-${sha}.json`;
      if (mode.endsWith("-diagnosis")) {
        const record = newQualityRecord({
          sourceSha: sha,
          executionSha: sha,
          fixture: {
            version: "party-world-1",
            variant: "new",
            seed: 1,
            clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
          },
          run: { id: "trial", job: "mcp", attempt: 1 },
          runtime: { name: "test", model: null, usage: { kind: "unknown" } },
          purpose: "synthetic",
          untested: [],
        });
        const saved = mode !== "foreign-diagnosis" ? digest : hash(Buffer.from("other original"));
        files[diagnosisName] = JSON.stringify(
          newDiagnosis(
            {
              record: { ...record, artifactId: occurrence },
              occurrence,
              origin: { kind: "github", artifactId: 50, source: evidence.source, digest: saved },
              evidence: { path: "original.json", digest: saved },
            },
            "original.json",
            false,
          ),
        );
      }
      if (mode === "stale-diagnosis")
        writeFileSync(join(store, diagnosisName), files[diagnosisName] ?? "");
      if (mode !== "fresh" && mode !== "capacity") {
        writeFileSync(join(store, writerName), files[writerName] ?? "");
        writeFileSync(join(store, prName), files[prName] ?? "");
      }
      if (mode === "stale-writer")
        files[writerName] = JSON.stringify({ ...progress, create: "unexecuted" });
      if (mode === "stale-pr") files[prName] = JSON.stringify({ ...pr, sent: "unexecuted" });
      if (mode === "stale-diagnosis")
        files[diagnosisName] = JSON.stringify({
          ...JSON.parse(files[diagnosisName]!),
          mainSha: sha,
        });
      const checkpoint = {
        version: 1,
        kind: "quality-checkpoint",
        source,
        payload: { qualityWrite: { inventory, files } },
      };
      const bytes = Buffer.from(JSON.stringify(checkpoint));
      if (mode === "capacity")
        writeFileSync(
          join(store, "unknown-padding"),
          Buffer.alloc(64 * 1024 * 1024 - bytes.length - Buffer.byteLength(files[writerName]!) - 1),
        );
      writeFileSync(join(root, "checkpoint.json"), bytes);
      writeFileSync(
        join(root, "restore.json"),
        JSON.stringify({ id: 60, digest: hash(bytes), source, kind: "quality-checkpoint" }),
      );
      writeFileSync(join(root, "inventory.json"), JSON.stringify(inventory));
      writeFileSync(join(root, "diagnoses.json"), "[]");
      writeFileSync(
        join(root, "github.json"),
        JSON.stringify(mode === "scope" ? { ...githubConfig, releaseId: 99 } : githubConfig),
      );
      const publisher =
        mode === "new-publisher" ? { ...source, sha: "b".repeat(40), runId: 9 } : source;
      const run = {
        id: publisher.runId,
        run_attempt: 1,
        path: ".github/workflows/harness-tests.yml",
        event: "workflow_dispatch",
        head_branch: "main",
        head_sha: publisher.sha,
        status: "in_progress",
        conclusion: null,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      writeFileSync(join(root, "run.json"), JSON.stringify(run));
      writeFileSync(join(root, "old-run.json"), JSON.stringify({ ...run, id: 8, head_sha: sha }));
      writeFileSync(
        join(root, "jobs.json"),
        JSON.stringify({
          total_count: 1,
          jobs: [
            {
              id: 13,
              run_id: 8,
              run_attempt: 1,
              name: "Quality writer",
              status: "in_progress",
              conclusion: null,
              steps: [],
            },
          ],
        }),
      );
      writeFileSync(
        join(root, "artifacts.json"),
        JSON.stringify({
          total_count: 1,
          artifacts: [
            {
              id: 60,
              name: artifactName("quality-checkpoint", source),
              size_in_bytes: bytes.length,
              digest: hash(bytes),
              expired: false,
              expires_at: new Date(Date.now() + 86400_000).toISOString(),
              workflow_run: {
                id: 8,
                head_sha: sha,
                head_branch: "main",
                repository_id: 1,
                head_repository_id: 1,
              },
            },
          ],
        }),
      );
      writeFileSync(
        join(bin, "gh"),
        '#!/bin/sh\ncase "$*" in\n *artifacts/60/zip*) cat "$FIXTURE_ROOT/checkpoint.json";;\n *artifacts?*) cat "$FIXTURE_ROOT/artifacts.json";;\n *jobs?*) cat "$FIXTURE_ROOT/jobs.json";;\n *actions/runs/8/*) cat "$FIXTURE_ROOT/old-run.json";;\n *actions/runs/*) cat "$FIXTURE_ROOT/run.json";;\n *) printf \'{"id":1,"default_branch":"main"}\\n\';;\nesac\n',
        { mode: 0o700 },
      );
      const runQualityWriteCli = () =>
        spawnSync(
          process.execPath,
          [
            "--import",
            fileURLToPath(import.meta.resolve("tsx")),
            fileURLToPath(new URL("./testing/quality-write-cli.ts", import.meta.url)),
            "--inventory",
            join(root, "inventory.json"),
            "--diagnoses",
            join(root, "diagnoses.json"),
            "--restore",
            join(root, "restore.json"),
            "--store",
            store,
            "--repo",
            repo,
            "--github-config",
            join(root, "github.json"),
          ],
          {
            encoding: "utf8",
            timeout: CLI_CHILD_TIMEOUT_MS,
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              FIXTURE_ROOT: root,
              GITHUB_ACTIONS: mode === "local-run" ? "false" : "true",
              GITHUB_REPOSITORY: repo,
              GITHUB_RUN_ID: String(publisher.runId),
              GITHUB_RUN_ATTEMPT: "1",
              GITHUB_OUTPUT: join(root, "outputs"),
            },
          },
        );
      let result = runQualityWriteCli();
      if (mode === "capacity") {
        expect(result.status).toBe(1);
        expect(
          JSON.parse(readFileSync(join(store, "60.json"), "utf8")).payload.qualityWrite.files,
        ).toEqual(files);
        expect(readFileSync(join(store, writerName), "utf8")).toBe(files[writerName]);
        expect(existsSync(join(store, prName))).toBe(false);
        expect(existsSync(join(root, "outputs"))).toBe(false);
        rmSync(join(store, "unknown-padding"));
        result = runQualityWriteCli();
      }
      expect(result.status, result.stderr).toBe(1);
      expect(result.stdout).toContain('"state":"pending"');
      expect(JSON.parse(readFileSync(join(store, writerName), "utf8"))).toEqual(progress);
      expect(JSON.parse(readFileSync(join(store, prName), "utf8"))).toEqual(pr);
      if (mode === "foreign-diagnosis") expect(existsSync(join(store, diagnosisName))).toBe(false);
      if (mode === "local-run" || mode === "scope") {
        expect(existsSync(join(root, "outputs"))).toBe(false);
        return;
      }
      const emitted = JSON.parse(
        readFileSync(join(store, artifactName("quality-checkpoint", publisher)), "utf8"),
      );
      expect(emitted.source).toEqual(publisher);
      expect(emitted.payload.qualityWrite.inventory).toEqual(inventory);
      expect(JSON.parse(emitted.payload.qualityWrite.files[writerName])).toEqual(progress);
      expect(JSON.parse(emitted.payload.qualityWrite.files[prName])).toEqual(pr);
      if (mode.startsWith("stale-") || mode === "foreign-diagnosis") {
        const retained = emitted.payload.qualityWrite.unmaterialized;
        for (const [name, content] of Object.entries(files))
          expect(
            emitted.payload.qualityWrite.files[name] === content ||
              retained.some(([n, c]: [string, string]) => n === name && c === content),
          ).toBe(true);
      }
      if (mode === "bound-diagnosis") {
        expect(readFileSync(join(store, diagnosisName), "utf8")).toBe(files[diagnosisName]);
        expect(emitted.payload.qualityWrite.files[diagnosisName]).toBe(files[diagnosisName]);
      }
      expect(emitted.payload).not.toHaveProperty("outcomeManifest");
      expect(readdirSync(store).some((n) => n.startsWith(`${occurrence}-`))).toBe(false);
      expect(readFileSync(join(root, "outputs"), "utf8")).toContain("complete=false");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);
