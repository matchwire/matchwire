import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, expect } from "vitest";
import { artifactName, type Envelope } from "@matchwire/evals/quality-artifacts";
import { config, nativeAsset, nativeFixture } from "@matchwire/evals/quality-github-fixture";
import { GitHubWriterAdapter } from "@matchwire/evals/quality-github-writer";
import { STORE_BYTES } from "@matchwire/evals/quality-storage";
import { emptyScope, collectScope, observeScope } from "./testing/quality-write-scope";
import {
  retentionFixture,
  retentionSource,
  retentionCaller,
  retentionSha,
} from "./testing/quality-retention-fixture";

// Budgets for a test that spawns the tsx CLI (docs/decisions/0178): the child
// is killed first, so a stalled CLI fails its assertion with stderr attached,
// and the test budget sits above it so vitest's bare timeout never fires first.
const CLI_TEST_TIMEOUT_MS = 300_000;
const CLI_CHILD_TIMEOUT_MS = 150_000;

test.each([
  "complete",
  "lost",
  "present",
  "listed404",
  "intent-save",
  "confirm-save",
  "unpublished",
  "confirmation-unpublished",
  "concurrent",
])(
  "actual CLI publication, full-container reclamation and fresh fault recovery: %s",
  async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "cleanup-cli-"));
    try {
      const nativeService = nativeFixture();
      const f = { ...retentionFixture(root, nativeService), native: nativeService },
        bin = join(root, "bin"),
        seed = join(root, "seed");
      mkdirSync(bin);
      f.run(1);
      f.run(2);
      const p = f.trial(1),
        r = f.trial(2),
        pd = await f.seed(p, seed),
        rd = await f.seed(r, seed),
        scope = emptyScope(config);
      collectScope(scope, seed, p.inventory, config);
      collectScope(scope, seed, r.inventory, config);
      await observeScope(scope, new GitHubWriterAdapter(f.native.transport(), config));
      f.publish(91, {
        version: 1,
        kind: "quality-checkpoint",
        source: retentionSource(1),
        payload: { qualityWrite: { scope }, outcomeManifest: pd.manifest },
      });
      f.publish(92, {
        version: 1,
        kind: "quality-checkpoint",
        source: retentionSource(2),
        payload: { qualityWrite: { scope }, outcomeManifest: rd.manifest },
      });
      const nativeFile = join(root, "native.json");
      writeFileSync(
        nativeFile,
        JSON.stringify({
          issues: f.native.issues,
          comments: f.native.comments,
          assets: f.native.assets,
          contents: [...f.native.contents].map(([id, b]) => [id, b.toString("base64")]),
        }),
      );
      writeFileSync(join(root, "config.json"), JSON.stringify(config));
      writeFileSync(join(root, "caller.json"), JSON.stringify(retentionCaller));
      writeFileSync(
        join(root, "fetch.mjs"),
        `import fs from 'node:fs'; import {syncBuiltinESMExports} from 'node:module'; import {nativeFixture} from '${fileURLToPath(import.meta.resolve("@matchwire/evals/quality-github-fixture"))}';
      const rename=fs.renameSync;fs.renameSync=(a,b)=>{const s=JSON.parse(fs.readFileSync(process.env.NATIVE));if(String(b).includes('quality-checkpoint')&&(s.fault==='intent-save'||s.fault==='confirm-save')){const d=JSON.parse(fs.readFileSync(a)).payload.qualityWrite.scope.deletes;if(d.some(d=>s.fault==='intent-save'?!d.confirmed:d.confirmed))throw new Error('checkpoint fault');}return rename(a,b);};syncBuiltinESMExports();
      globalThis.fetch=async (url,init)=>{const s=JSON.parse(fs.readFileSync(process.env.NATIVE)), f=nativeFixture(); f.issues.push(...s.issues);f.comments.push(...s.comments);f.assets.push(...s.assets);for(const [id,b] of s.contents)f.contents.set(id,Buffer.from(b,'base64'));const t=f.transport(),u=new URL(url);fs.appendFileSync(process.env.CALLS,init.method+' '+u.pathname+'\\n');
      try {if(init.method==='DELETE'){const c=JSON.parse(fs.readFileSync(process.env.CHECKPOINT));fs.appendFileSync(process.env.CALLS,'intent '+JSON.stringify(c.payload.qualityWrite.scope.deletes)+'\\n');s.deleted=true;if(s.fault==='present'||s.fault==='listed404')throw new Error('delete unknown');if(s.fault==='lost')f.lose.add('delete');}
      if(init.method==='GET'&&u.pathname.endsWith('/assets/302')){if(s.fault==='concurrent'){const history=JSON.parse(fs.readFileSync(process.env.STATE));history.jobs['3/attempts/1'].status='in_progress';fs.writeFileSync(process.env.STATE,JSON.stringify(history));}if(s.deleted&&s.fault==='lost')throw new Error('read unavailable');if(s.deleted&&s.fault==='listed404')return Response.json({}, {status:404});}
      if(u.host==='uploads.github.com')return Response.json(await t.upload(u.href,Buffer.from(init.body)),{status:201});if(init.headers.Accept==='application/octet-stream')return new Response(await t.download(u.pathname));const reply=await t.json(init.method,u.pathname+u.search,init.body?JSON.parse(init.body):undefined);return reply.status===204?new Response(null,{status:204}):Response.json(reply.data,{status:reply.status});}
      finally {fs.writeFileSync(process.env.NATIVE,JSON.stringify({...s,issues:f.issues,comments:f.comments,assets:f.assets,contents:[...f.contents].map(([id,b])=>[id,b.toString('base64')])}));}};`,
      );
      writeFileSync(
        join(bin, "gh"),
        `#!${process.execPath}\nconst fs=require('fs'),s=JSON.parse(fs.readFileSync(process.env.STATE)),p=process.argv.slice(2).find(x=>x.startsWith('repos/')),n=Number(p.split('/runs/')[1]?.split('/')[0]);let v;
      if(p.endsWith('/zip')){process.stdout.write(fs.readFileSync(s.downloads[p.split('/').at(-2)]));process.exit(0);}if(p.includes('/pulls?'))v=[];else if(p.endsWith('/workflows/90'))v={id:90,path:'.github/workflows/harness-tests.yml'};else if(p.includes('/workflows/90/runs'))v={total_count:s.runs.length,workflow_runs:s.runs};else if(p.includes('/jobs?'))v={total_count:1,jobs:[s.jobs[n+'/attempts/1']]};else if(p.includes('/artifacts?'))v={total_count:(s.artifacts[n]??[]).length,artifacts:s.artifacts[n]??[]};else if(p.includes('/runs/'))v=[...s.runs,...s.others].find(r=>r.id===n);else v={id:11,default_branch:'main'};console.log(JSON.stringify(v));`,
        { mode: 0o700 },
      );
      writeFileSync(
        join(bin, "git"),
        `#!${process.execPath}\nconst a=process.argv;if(a.includes('remote'))console.log('https://github.com/test/repo.git');else if(a.includes('rev-parse'))console.log('${retentionSha}');else if(a.includes('ls-tree'))process.stdout.write('100644 blob ${retentionSha}\\t'+a.at(-1)+'\\0');`,
        { mode: 0o700 },
      );
      const runQualityWriteCli = (
        runId: number,
        t: typeof p,
        store: string,
        success = false,
        expected = success ? 0 : 1,
      ) => {
        f.run(runId);
        f.state.jobs[`${runId}/attempts/1`]!.status = "in_progress";
        f.state.jobs[`${runId}/attempts/1`]!.completed_at = null;
        writeFileSync(join(root, "inventory.json"), JSON.stringify(t.inventory));
        const diagnoses = success ? [f.publishDiagnosis(t, runId, join(root, `d-${runId}`))] : [];
        writeFileSync(join(root, "state.json"), JSON.stringify(f.state));
        writeFileSync(join(root, "diagnoses.json"), JSON.stringify(diagnoses));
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
            config.repository,
          ],
          {
            encoding: "utf8",
            timeout: CLI_CHILD_TIMEOUT_MS,
            env: {
              PATH: `${bin}:${process.env.PATH}`,
              STATE: join(root, "state.json"),
              NATIVE: nativeFile,
              CALLS: join(root, "calls"),
              CHECKPOINT: join(store, artifactName("quality-checkpoint", retentionSource(runId))),
              GH_TOKEN: "synthetic",
              GITHUB_ACTIONS: "true",
              GITHUB_REPOSITORY: config.repository,
              GITHUB_RUN_ID: String(runId),
              GITHUB_RUN_ATTEMPT: "1",
              GITHUB_OUTPUT: join(root, "output"),
            },
          },
        );
        expect(result.status, result.stderr + result.stdout).toBe(expected);
        return JSON.parse(
          readFileSync(
            join(store, artifactName("quality-checkpoint", retentionSource(runId))),
            "utf8",
          ),
        ) as Envelope;
      };
      const successor = runQualityWriteCli(3, p, join(root, "successor"));
      const saved = (successor.payload as { qualityWrite: { scope: typeof scope } }).qualityWrite
        .scope;
      expect(saved.retired).toHaveLength(1);
      expect(saved.retired[0]!.assets[0]!.id).toBe(302);
      if (mode !== "unpublished") f.publish(93, successor);
      Object.assign(f.state.jobs["3/attempts/1"]!, {
        status: "completed",
        completed_at: new Date(Date.now() - 960000).toISOString(),
      });
      const t = f.trial(4),
        fresh = join(root, "fresh");
      const native = JSON.parse(readFileSync(nativeFile, "utf8"));
      native.assets.push(
        nativeAsset(
          999,
          "foreign",
          STORE_BYTES - native.assets.reduce((sum: number, a: { size: number }) => sum + a.size, 0),
        ),
      );
      native.fault = mode;
      writeFileSync(nativeFile, JSON.stringify(native));
      writeFileSync(join(root, "calls"), "");
      const result = runQualityWriteCli(
          4,
          t,
          fresh,
          true,
          ["complete", "confirmation-unpublished"].includes(mode) ? 0 : 1,
        ),
        after = JSON.parse(readFileSync(nativeFile, "utf8"));
      const lifecycle = (result.payload as { qualityWrite: { scope: typeof scope } }).qualityWrite
        .scope;
      const calls = readFileSync(join(root, "calls"), "utf8"),
        deletions = calls.split("\n").filter((c) => c.startsWith("DELETE"));
      const sends = [
        "complete",
        "lost",
        "present",
        "listed404",
        "confirm-save",
        "confirmation-unpublished",
      ].includes(mode);
      expect(deletions).toHaveLength(sends ? 1 : 0);
      if (sends) expect(calls).toContain('intent [{"asset":');
      expect(after.assets.find((a: { id: number }) => a.id === 301)).toEqual(native.assets[0]);
      expect(after.contents.find(([id]: [number, string]) => id === 301)).toEqual(
        native.contents[0],
      );
      if (mode === "complete") {
        expect(calls.indexOf("POST /repos/test/repo/releases/22/assets")).toBeGreaterThan(
          calls.indexOf("DELETE"),
        );
        expect(after.assets.reduce((sum: number, a: { size: number }) => sum + a.size, 0)).toBe(
          STORE_BYTES - r.original.length + t.original.length,
        );
        expect(lifecycle.deletes[0]!.confirmed).toBe(true);
      }
      if (
        ["lost", "present", "listed404", "confirm-save", "confirmation-unpublished"].includes(mode)
      ) {
        expect(lifecycle.deletes[0]!.confirmed).toBe(mode === "confirmation-unpublished");
        if (mode !== "confirmation-unpublished") f.publish(94, result);
        Object.assign(f.state.jobs["4/attempts/1"]!, {
          status: "completed",
          completed_at: new Date(Date.now() - 950000).toISOString(),
        });
        const u = f.trial(5),
          recovery = join(root, "recovery");
        after.fault = mode === "listed404" ? "present" : undefined;
        writeFileSync(nativeFile, JSON.stringify(after));
        const recovered = runQualityWriteCli(
          5,
          u,
          recovery,
          true,
          ["lost", "confirm-save"].includes(mode) ? 0 : 1,
        );
        const restored = (recovered.payload as { qualityWrite: { scope: typeof scope } })
          .qualityWrite.scope;
        if (mode === "confirmation-unpublished") expect(restored.history?.complete).toBe(false);
        else expect(restored.deletes[0]!.confirmed).toBe(["lost", "confirm-save"].includes(mode));
        // The unknown deletion is never sent again. Run 4 published that the other original is
        // released too, so run 5 may delete that one.
        expect(
          readFileSync(join(root, "calls"), "utf8")
            .split("\n")
            .filter((c) => c.startsWith("DELETE") && c.endsWith("/assets/302")),
        ).toHaveLength(1);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  CLI_TEST_TIMEOUT_MS,
);
