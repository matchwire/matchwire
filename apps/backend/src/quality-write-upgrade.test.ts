import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "vitest";
import { config, nativeFixture, operationScope } from "@matchwire/evals/quality-github-fixture";
import { GitHubQualityWriter, GitHubWriterAdapter } from "@matchwire/evals/quality-github-writer";
import { TrackerQualityWriter } from "@matchwire/evals/quality-writer";
import { retentionFixture, retentionSource } from "./testing/quality-retention-fixture";
import { collectCheckpointFiles } from "./testing/quality-write-checkpoint";
import { inventoryDigest, remainingDiagnosis } from "./testing/quality-diagnosis-checkpoint";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

// The line of a run an exception ended, by the case that ends it: its reason, where it was
// and what stopped it there, in the order the line prints them.
const UNREAD_LINE: Record<string, object> = {
  "settled-unread": {
    state: "pending",
    reason: "restore-unread",
    stage: "restore",
    cause: "read",
    read: { operation: "artifact-api", kind: "transport", status: "unknown" },
    failedReads: 1,
    lastFailedRead: { operation: "artifact-api", kind: "transport", status: "unknown" },
  },
  "settled-unwritten": {
    state: "pending",
    reason: "restore-unread",
    stage: "restore",
    cause: "refusal",
    refusal: "restore-writer-source",
    failedReads: 0,
  },
};
const STOPPED_LINE: Record<string, object> = {
  "settled-refused": {
    state: "pending",
    reason: "writer-input-or-connection-unavailable",
    stage: "diagnoses",
    cause: "refusal",
    refusal: "diagnosis-producer-binding",
    failedReads: 0,
  },
  "settled-differs": {
    state: "pending",
    reason: "writer-input-or-connection-unavailable",
    stage: "restore",
    cause: "refusal",
    refusal: "restore-existing-progress-differs",
    failedReads: 0,
  },
};

test.each([
  "causes",
  "missing",
  "stale",
  "legacy-missing",
  "settled",
  "settled-foreign",
  "settled-refused",
  "settled-differs",
  "settled-unread",
  "settled-unwritten",
])(
  "actual CLI recovers saved intent before %s diagnosis exits after a source change",
  async (mode) => {
    const settled = mode.startsWith("settled");
    const root = mkdtempSync(join(tmpdir(), "writer-upgrade-"));
    try {
      const bin = join(root, "bin"),
        seed = join(root, "seed"),
        repo = join(root, "repo"),
        store = join(root, "store");
      for (const path of [bin, seed, repo]) mkdirSync(path);
      const gitPath = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const git = (...args: string[]) =>
        execFileSync(gitPath, ["-C", repo, ...args], { encoding: "utf8" }).trim();
      git("init", "-b", "main");
      git("config", "user.name", "Quality");
      git("config", "user.email", "quality@example.invalid");
      writeFileSync(join(repo, "implementation.ts"), "export const version = 1;\n");
      git("add", ".");
      git("-c", "core.hooksPath=/dev/null", "commit", "-m", "initial");
      const oldSha = git("rev-parse", "HEAD"),
        native = nativeFixture(),
        f = retentionFixture(root, native, oldSha);
      f.run(1);
      f.run(2);
      f.run(3);
      f.run(4);
      // The publication that "settled-unwritten" names came from a job that writes nothing.
      f.state.jobs["1/attempts/1"]!.name = "Quality diagnosis start";
      const trial = f.trial(1),
        writer =
          mode === "legacy-missing"
            ? new TrackerQualityWriter(
                Object.assign(new GitHubWriterAdapter(native.transport(), config), {
                  scope: async () => operationScope,
                }),
                seed,
              )
            : new GitHubQualityWriter(native.transport(), config, seed);
      const seeded = settled ? await f.seed(trial, seed) : undefined;
      if (!seeded) {
        native.lose.add("create");
        expect((await writer.run(trial.input, trial.original)).state).toBe("pending");
      }
      const outcomes = (seeded?.manifest.outcomes ?? []).map((outcome) =>
        mode === "settled-foreign" ? { ...outcome, digest: `sha256:${"0".repeat(64)}` } : outcome,
      );
      f.diagnose(trial, seed);
      const files = collectCheckpointFiles(seed, trial.inventory, config);
      const progressName = Object.keys(files).find((p) => p.startsWith("writer-"))!;
      const diagnosisName = Object.keys(files).find((p) => p.startsWith("diagnosis-"))!;
      const before = JSON.parse(files[progressName]!);
      const local = JSON.stringify(before, null, 1);
      if (mode === "settled-differs") {
        mkdirSync(store);
        writeFileSync(join(store, progressName), local);
      }
      const unwritten =
        mode === "settled-unwritten"
          ? f.publish(90, {
              version: 1,
              kind: "quality-checkpoint",
              source: { ...retentionSource(1), sha: oldSha },
              payload: {
                qualityWrite: {
                  inventory: trial.inventory,
                  files,
                  result: { state: "pending", inventory: trial.inventory, outcomes, pending: [] },
                },
              },
            })
          : undefined;
      const restore = f.publish(91, {
        version: 1,
        kind: "quality-checkpoint",
        source: { ...retentionSource(2), sha: oldSha },
        payload: {
          qualityWrite: {
            inventory: trial.inventory,
            files,
            ...(unwritten ? { predecessor: unwritten } : {}),
            ...(settled
              ? {
                  result: {
                    state: "pending",
                    inventory: trial.inventory,
                    outcomes,
                    pending: [],
                  },
                }
              : {}),
          },
        },
      });
      const startedAt = new Date(Date.now() - 1800001).toISOString();
      const checkpoint = f.diagnosed(trial, JSON.parse(files[diagnosisName]!), startedAt, 1800000);
      const start = checkpoint.starts[0]!;
      f.state.jobs["3/attempts/1"]!.name =
        mode === "settled-refused" ? "Quality diagnosis start" : "Quality diagnosis";
      const diagnosis = f.publish(92, {
        version: 1,
        kind: "quality-checkpoint",
        source: { ...retentionSource(3), sha: oldSha },
        payload: checkpoint,
      });
      writeFileSync(join(repo, "implementation.ts"), "export const version = 2;\n");
      git("add", ".");
      git("-c", "core.hooksPath=/dev/null", "commit", "-m", "upgrade");
      const newSha = git("rev-parse", "HEAD");
      git("update-ref", "refs/remotes/origin/main", newSha);
      const save = (name: string, value: unknown) =>
        writeFileSync(join(root, name), JSON.stringify(value));
      save("state.json", { ...f.state, unread: mode === "settled-unread" ? [91] : [] });
      save("config.json", config);
      save("inventory.json", trial.inventory);
      save("restore.json", restore);
      save("diagnoses.json", mode.endsWith("missing") ? [] : [diagnosis]);
      save("causes.json", {
        [trial.input.occurrence]: {
          cause: trial.input.cause,
          expected: trial.input.expected,
          actual: trial.input.actual,
        },
      });
      save("native.json", {
        legacy: mode === "legacy-missing",
        issues: native.issues,
        comments: native.comments,
        assets: native.assets,
        contents: [...native.contents].map(([id, bytes]) => [id, bytes.toString("base64")]),
      });
      writeFileSync(
        join(bin, "gh"),
        `#!${process.execPath}
const fs=require('fs'),s=JSON.parse(fs.readFileSync(process.env.STATE)),p=process.argv.slice(2).find(x=>x.startsWith('repos/')),n=Number(p.split('/runs/')[1]?.split('/')[0]);let v;
if(p.endsWith('/zip')){if(s.unread?.includes(Number(p.split('/').at(-2))))process.exit(1);process.stdout.write(fs.readFileSync(s.downloads[p.split('/').at(-2)]));process.exit(0);}if(p.includes('/pulls?'))v=[];else if(p.includes('/jobs?'))v={total_count:1,jobs:[s.jobs[n+'/attempts/1']]};else if(p.includes('/artifacts?'))v={total_count:(s.artifacts[n]??[]).length,artifacts:s.artifacts[n]??[]};else if(p.includes('/runs/'))v=[...s.runs,...s.others].find(r=>r.id===n);else v={id:11,default_branch:'main'};console.log(JSON.stringify(v));`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(bin, "git"),
        `#!${process.execPath}
const fs=require('fs'),cp=require('child_process'),a=process.argv.slice(2);fs.appendFileSync(${JSON.stringify(join(root, "stages"))},a.join(' ')+'\\n');if(a.includes('remote'))console.log('https://github.com/test/repo.git');else if(!a.includes('fetch')){const r=cp.spawnSync(${JSON.stringify(gitPath)},['-C',${JSON.stringify(repo)},...a],{stdio:'inherit'});process.exit(r.status??1);}`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(bin, "pnpm"),
        `#!${process.execPath}
require('fs').appendFileSync(${JSON.stringify(join(root, "stages"))},'replay setup requested\\n');process.exit(1);`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(root, "fetch.mjs"),
        `import fs from 'node:fs'; import {nativeFixture} from '${fileURLToPath(import.meta.resolve("@matchwire/evals/quality-github-fixture"))}';
const s=JSON.parse(fs.readFileSync(process.env.NATIVE)),f=nativeFixture();f.issues.push(...s.issues);f.comments.push(...s.comments);f.assets.push(...s.assets);for(const [id,b] of s.contents)f.contents.set(id,Buffer.from(b,'base64'));if(s.legacy)f.labels.length=0;
globalThis.fetch=async(url,init)=>{const u=new URL(url),m=init.method??'GET';fs.appendFileSync(process.env.CALLS,m+' '+u.pathname+'\\n');if(m!=='GET'&&u.pathname!=='/graphql')throw Error('mutation denied');if(init.headers?.Accept==='application/octet-stream')return new Response(await f.transport().download(u.pathname));const r=await f.transport().json(m,u.pathname+u.search,init.body?JSON.parse(init.body):undefined);return Response.json(r.data,{status:r.status});};`,
      );
      writeFileSync(join(root, "stages"), "");
      writeFileSync(join(root, "calls"), "");
      const writerJob = (run: number, directory: string) =>
        spawnSync(
          process.execPath,
          [
            "--import",
            fileURLToPath(import.meta.resolve("tsx")),
            "--import",
            join(root, "fetch.mjs"),
            fileURLToPath(new URL("./testing/quality-write-cli.ts", import.meta.url)),
            "--github-config",
            join(root, "config.json"),
            "--inventory",
            join(root, "inventory.json"),
            "--restore",
            join(root, "restore.json"),
            mode === "causes" ? "--causes" : "--diagnoses",
            join(root, mode === "causes" ? "causes.json" : "diagnoses.json"),
            "--store",
            directory,
            "--repo",
            config.repository,
          ],
          {
            encoding: "utf8",
            timeout: CLI_CHILD_TIMEOUT_MS,
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              GH_TOKEN: "synthetic",
              STATE: join(root, "state.json"),
              NATIVE: join(root, "native.json"),
              CALLS: join(root, "calls"),
              STAGES: join(root, "stages"),
              REPOSITORY: repo,
              ...(settled
                ? {
                    GITHUB_ACTIONS: "true",
                    GITHUB_RUN_ID: String(run),
                    GITHUB_RUN_ATTEMPT: "1",
                    GITHUB_REPOSITORY: config.repository,
                    GITHUB_OUTPUT: join(root, `output-${run}`),
                  }
                : {}),
            },
          },
        );
      /** What the job's last publication step would upload. */
      const published = (run: number) => {
        const emitted = readFileSync(join(root, `output-${run}`), "utf8")
          .trim()
          .split("\n");
        const file = emitted
          .filter((line) => line.startsWith("file="))
          .at(-1)!
          .slice(5);
        return { emitted, envelope: JSON.parse(readFileSync(file, "utf8")) };
      };
      let result = writerJob(4, store);
      if (mode === "settled-unread" || mode === "settled-unwritten") {
        // The restore was asked for and not read: the publication names what is still unread.
        expect(result.status, result.stderr + result.stdout).toBe(1);
        expect(result.stdout.trim()).toBe(JSON.stringify(UNREAD_LINE[mode]));
        const { envelope } = published(4);
        expect(envelope.payload.qualityWrite.predecessor).toEqual(unwritten ?? restore);
        expect(envelope.payload.qualityWrite.result).toEqual({
          state: "pending",
          inventory: trial.inventory,
          outcomes: [],
          pending: [{ occurrence: trial.input.occurrence, reason: "restore-unread" }],
        });
        expect(readdirSync(store).filter((p) => p.startsWith("writer-"))).toEqual([]);
        if (unwritten) return;
        // The next writer job is handed that publication and reads the settled outcome through it.
        f.run(5);
        save("restore.json", f.publish(93, envelope));
        save("state.json", f.state);
        result = writerJob(5, join(root, "store-5"));
        expect(result.status, result.stderr + result.stdout).toBe(0);
        expect(result.stdout.trim()).toBe(JSON.stringify({ state: "complete", retentionDays: 30 }));
        const next = published(5).envelope.payload;
        expect(next.outcomeManifest).toEqual(seeded!.manifest);
        expect(next.qualityWrite).not.toHaveProperty("predecessor");
        return;
      }
      if (settled) {
        // AC5/AC2: the publishing job reports its state, and its pending counts when it has
        // any; the checkpoint carries the rest.
        const carried = mode === "settled";
        expect(result.status, result.stderr + result.stdout).toBe(carried ? 0 : 1);
        expect(result.stdout.trim()).toBe(
          JSON.stringify(
            mode === "settled-refused" || mode === "settled-differs"
              ? STOPPED_LINE[mode]
              : carried
                ? { state: "complete", retentionDays: 30 }
                : { state: "pending", retentionDays: 30, pending: { "diagnosis-stale": 1 } },
          ),
        );
        // The line carries a listed word and a count, never the trial it counted.
        expect(result.stdout).not.toContain(trial.input.occurrence);
        expect(result.stdout).not.toContain(trial.receipt.digest);
        expect(result.stdout).not.toContain(inventoryDigest(trial.inventory));
        const { emitted, envelope } = published(4);
        expect(emitted.at(-1)).toBe(`complete=${carried}`);
        const payload = envelope.payload;
        if (mode === "settled-refused") {
          // A run that stops early still publishes what the restored publication settled.
          expect(payload).not.toHaveProperty("outcomeManifest");
          expect(payload.qualityWrite.result).toEqual({
            state: "pending",
            inventory: trial.inventory,
            outcomes: seeded!.manifest.outcomes,
            pending: [{ occurrence: trial.input.occurrence, reason: "operation-in-progress" }],
          });
          return;
        }
        if (mode === "settled-differs") {
          // What the restored publication carried is held from the moment it is read: the local
          // bytes stay, the restored ones ride unmaterialized, and the settled outcome is kept.
          expect(payload.qualityWrite.result.outcomes).toEqual(seeded!.manifest.outcomes);
          expect(payload.qualityWrite.files[progressName]).toBe(local);
          expect(payload.qualityWrite.unmaterialized).toContainEqual([
            progressName,
            files[progressName],
          ]);
          expect(readFileSync(join(store, progressName), "utf8")).toBe(local);
          return;
        }
        if (carried) {
          expect(payload.outcomeManifest).toEqual(seeded!.manifest);
          expect(payload.qualityWrite.result).toEqual({
            state: "complete",
            manifest: seeded!.manifest,
          });
        } else {
          expect(payload).not.toHaveProperty("outcomeManifest");
          expect(payload.qualityWrite.result).toMatchObject({
            state: "pending",
            outcomes: [],
            pending: [{ occurrence: trial.input.occurrence, reason: "diagnosis-stale" }],
          });
        }
        const trackerCalls = readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean);
        expect(trackerCalls.filter((c) => !c.startsWith("GET ") && c !== "POST /graphql")).toEqual(
          [],
        );
        // A carried outcome asks git for no comparison with main; a dropped one still does.
        const compared = readFileSync(join(root, "stages"), "utf8");
        expect(compared.includes(`diff-tree --quiet -r ${oldSha} ${newSha}`)).toBe(!carried);
        expect(compared).not.toContain("replay setup requested");
        return;
      }
      expect(result.status, result.stderr + result.stdout).toBe(1);
      const output = JSON.parse(result.stdout.trim());
      expect(output).toMatchObject({ state: "pending", outcomes: [] });
      expect(output.pending[0].reason).toBe(
        mode === "causes"
          ? "diagnosis-incomplete"
          : mode.endsWith("missing")
            ? "diagnosis-missing"
            : "diagnosis-stale",
      );
      const recovered = JSON.parse(readFileSync(join(store, progressName), "utf8"));
      expect(recovered).toMatchObject({
        scope: before.scope,
        finding: before.finding,
        operation: before.operation,
        originalDigest: before.originalDigest,
        create: "acknowledged",
        owner: "github:11:101:1",
        comment: "unexecuted",
        publish: "unexecuted",
        final: false,
      });
      const calls = readFileSync(join(root, "calls"), "utf8").split("\n").filter(Boolean);
      expect(calls.filter((c) => !c.startsWith("GET ") && c !== "POST /graphql")).toEqual([]);
      const stages = readFileSync(join(root, "stages"), "utf8");
      if (mode.endsWith("missing")) expect(stages).toBe("");
      else {
        expect(stages).toContain(`diff-tree --quiet -r ${oldSha} ${newSha}`);
        expect(stages.includes("replay setup requested")).toBe(mode === "causes");
      }
      expect(remainingDiagnosis(start, Date.now())).toBe(0);
      expect(JSON.parse(f.bytes.get(diagnosis.id)!.toString()).payload).toEqual(checkpoint);
      expect(
        readFileSync(
          join(store, `${trial.input.occurrence}-${trial.receipt.digest.slice(7, 23)}.json`),
        ),
      ).toEqual(trial.original);
      expect(readdirSync(store).filter((p) => p.startsWith("writer-"))).toEqual([progressName]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);
