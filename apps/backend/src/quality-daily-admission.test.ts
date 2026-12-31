import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { hash } from "@matchwire/evals/quality-artifacts";

// The CLI, serialization, filesystem and process boundary are real; only transports are fixtures.
test.each(["roundtrip", "capacity"])(
  "B4/B5/B7/B8: isolated CLI scenario %s",
  (scenario) => {
    const root = mkdtempSync(join(tmpdir(), "admission-process-"));
    const executable = join(root, "gh"),
      stateFile = join(root, "state.json"),
      trace = join(root, "trace");
    const now = Date.now(),
      sha = "a".repeat(40),
      stamp = new Date(now - 10000).toISOString();
    const runs = Array.from({ length: 300 }, (_, i) => ({
      id: i + 1,
      run_attempt: 1,
      path: ".github/workflows/harness-tests.yml",
      event: "workflow_dispatch",
      head_branch: "main",
      head_sha: sha,
      status: "completed",
      conclusion: "success",
      created_at: new Date(now - 10000 - i * 86400000).toISOString(),
      updated_at: stamp,
      repository: { full_name: "matchwire/matchwire" },
    }));
    const state: {
      runs: typeof runs;
      snapshot?: unknown;
      artifact?: Record<string, unknown>;
      receipt?: Record<string, unknown>;
      fault?: string;
    } = { runs };
    const fixture = join(root, "fixture.cjs");
    writeFileSync(
      fixture,
      `const fs=require('node:fs');const s=JSON.parse(fs.readFileSync(process.env.FIXTURE_STATE));
exports.get=(path)=>{fs.appendFileSync(process.env.FIXTURE_TRACE,JSON.stringify({path})+String.fromCharCode(10));
 if(path==='repos/matchwire/matchwire')return {id:1};
 if(path.includes('/workflows/')){const q=new URL('https://example.test/'+path).searchParams;const page=Number(q.get('page'));const rows=q.get('event')==='schedule'?[]:s.runs;return{total_count:rows.length,workflow_runs:rows.slice((page-1)*100,page*100)}}
 if(path.includes('/artifacts?'))return {total_count:s.artifact?1:0,artifacts:s.artifact?[s.artifact]:[]};
 const id=Number(path.split('/runs/')[1]?.split('/')[0]);
 if(path.includes('/jobs?'))return {total_count:1,jobs:[{id:id*1000,run_id:id,run_attempt:1,name:'Quality daily MCP',status:'completed',conclusion:'success',steps:s.receipt&&id===1?[{number:1,name:'Record daily admission receipt',status:'completed',conclusion:'success'}]:[]}]};
 return s.runs.find(r=>r.id===id);
};exports.state=s;`,
    );
    writeFileSync(
      executable,
      `#!/usr/bin/env node\nprocess.stdout.write((process.argv.at(-1).endsWith("/zip") ? JSON.stringify(require(${JSON.stringify(fixture)}).state.snapshot) : JSON.stringify(require(${JSON.stringify(fixture)}).get(process.argv.at(-1)))));\n`,
      { mode: 0o700 },
    );
    const http = join(root, "http.mjs");
    writeFileSync(
      http,
      `import {createRequire,syncBuiltinESMExports} from 'node:module';import {appendFileSync} from 'node:fs';const req=createRequire(import.meta.url);const {state:s}=req(${JSON.stringify(fixture)});
if(s.fault==='capacity'){const fs=req('node:fs'),create=fs.mkdtempSync;fs.mkdtempSync=(prefix,...args)=>{const dir=create(prefix,...args);if(prefix.includes('quality-daily-')){fs.writeFileSync(dir+'/prior.json','sentinel');const fd=fs.openSync(dir+'/unknown','w');fs.ftruncateSync(fd,67108864);fs.closeSync(fd);}return dir;};syncBuiltinESMExports();}
globalThis.fetch=async(url,options)=>{appendFileSync(process.env.FIXTURE_TRACE,JSON.stringify({path:String(url),auth:!!options.headers?.Authorization,redirect:options.redirect})+String.fromCharCode(10));
 if(String(url).startsWith('https://api.github.com/'))return new Response(null,{status:302,headers:{location:String(url).replace('https://api.github.com/','https://download.example.test/')}});
 const body=String(url).endsWith('/logs')?JSON.stringify({dailyAdmissionReceipt:1,receipt:s.receipt}):JSON.stringify(s.snapshot);
 return new Response(body,{status:200});};`,
    );
    let index = 0;
    const invoke = (mode: string, receipt?: Record<string, unknown>) => {
      const directory = join(root, `process-${++index}`);
      mkdirSync(directory);
      const output = join(directory, "output");
      writeFileSync(stateFile, JSON.stringify(state));
      writeFileSync(trace, "");
      const result = spawnSync(
        process.execPath,
        ["--import", http, "--import", "tsx", "src/testing/quality-daily-cli.ts", mode],
        {
          cwd: resolve("."),
          encoding: "utf8",
          timeout: 120000,
          maxBuffer: 8388608,
          env: {
            ...process.env,
            PATH: `${root}:${process.env.PATH}`,
            TMPDIR: directory,
            FIXTURE_STATE: stateFile,
            FIXTURE_TRACE: trace,
            GITHUB_REPOSITORY: "matchwire/matchwire",
            GITHUB_RUN_ID: "1",
            GITHUB_RUN_ATTEMPT: "1",
            GITHUB_SHA: sha,
            GITHUB_REF_NAME: "main",
            GITHUB_EVENT_NAME: "workflow_dispatch",
            GITHUB_JOB: "quality-daily",
            GITHUB_OUTPUT: output,
            ARTIFACT_ID: "42",
            ARTIFACT_DIGEST:
              typeof state.receipt?.digest === "string" ? state.receipt.digest.slice(7) : "",
            SOURCE_RECEIPT: receipt ? JSON.stringify(receipt) : "",
          },
        },
      );
      const values = Object.fromEntries(
        (existsSync(output) ? readFileSync(output, "utf8") : "")
          .trim()
          .split("\n")
          .map((line) => {
            const p = line.indexOf("=");
            return [line.slice(0, p), line.slice(p + 1)];
          }),
      );
      const paths = readFileSync(trace, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { path: string; auth?: boolean });
      return { result, values, paths, directory };
    };
    const publish = (file: string) => {
      const bytes = readFileSync(file),
        snapshot = JSON.parse(bytes.toString());
      state.snapshot = snapshot;
      state.receipt = { id: 42, digest: hash(bytes), kind: snapshot.kind, source: snapshot.source };
      state.artifact = {
        id: 42,
        name: file.split("/").pop(),
        size_in_bytes: bytes.length,
        expired: false,
        expires_at: new Date(now + 86400000).toISOString(),
        digest: hash(bytes),
        workflow_run: {
          id: 1,
          head_sha: sha,
          head_branch: "main",
          repository_id: 1,
          head_repository_id: 1,
        },
      };
      return snapshot;
    };
    try {
      if (scenario === "capacity") {
        state.runs = runs.slice(0, 1);
        state.fault = "capacity";
        const capacity = invoke("start");
        expect(capacity.result.status).toBe(1);
        expect(capacity.values.file).toBeUndefined();
        expect(capacity.values.start).toBeUndefined();
        const owned = readdirSync(capacity.directory).find((name) =>
          name.startsWith("quality-daily-"),
        )!;
        expect(readFileSync(join(capacity.directory, owned, "prior.json"), "utf8")).toBe(
          "sentinel",
        );
        return;
      }
      const cold = invoke("start");
      expect(cold.result.status, cold.result.stderr).toBe(1);
      expect(cold.values.start, cold.result.stderr + cold.result.stdout).toBe("false");
      expect(cold.paths).toHaveLength(200);
      const partial = publish(cold.values.file!);
      expect(partial.payload.start).toBeUndefined();
      // An incomplete start reserves nothing, and still carries the (empty) map.
      expect(partial.payload.explored).toEqual({});
      expect(
        partial.payload.dailyAdmission.entries.filter((e: { jobs?: unknown }) => e.jobs).length,
      ).toBeGreaterThan(100);
      const partialVerify = invoke("verify-start");
      expect(partialVerify.result.status, partialVerify.result.stderr).toBe(0);
      expect(partialVerify.values["start-file"]).toBeUndefined();
      const receipt = invoke(
        "admission-receipt",
        JSON.parse(partialVerify.values["admission-receipt"]!),
      );
      expect(receipt.result.status).toBe(0);
      expect(receipt.result.stdout).toContain('"dailyAdmissionReceipt":1');
      const resume = invoke("start");
      expect(resume.directory).not.toBe(cold.directory);
      expect(resume.result.status, resume.result.stderr).toBe(0);
      expect(resume.values.start).toBe("true");
      expect(resume.paths.length).toBeLessThan(200);
      const full = publish(resume.values.file!);
      expect(full.payload.dailyAdmission.entries).toHaveLength(300);
      const stamped = { sha, day: full.payload.start.day, runId: 1 };
      expect(full.payload.explored).toEqual({ proposal: stamped });
      // The published artifact also holds a purpose this run does not reserve.
      const earlier = { sha: "b".repeat(40), day: "2000-01-01", runId: 9 };
      const carriedFile = join(root, resume.values.file!.split("/").pop()!);
      writeFileSync(
        carriedFile,
        JSON.stringify({
          ...full,
          payload: { ...full.payload, explored: { ...full.payload.explored, chat: earlier } },
        }),
      );
      publish(carriedFile);
      const warm = invoke("start");
      expect(warm.result.status, warm.result.stderr).toBe(0);
      expect(warm.values.start).toBe("true");
      expect(warm.paths.filter((p) => p.path.includes("/workflows/"))).toHaveLength(4);
      expect(
        warm.paths.filter((p) => p.path.includes("/jobs?") && !p.path.includes("/runs/1/")),
      ).toEqual([]);
      expect(
        warm.paths
          .filter((p) => p.path.startsWith("https://download"))
          .every((p) => p.auth === false),
      ).toBe(true);
      // The next start restores the carried map from the authenticated artifact.
      expect(JSON.parse(readFileSync(warm.values.file!, "utf8")).payload.explored).toEqual({
        proposal: stamped,
        chat: earlier,
      });
      const verified = invoke("verify-start");
      expect(verified.result.status, verified.result.stderr).toBe(0);
      expect(verified.values["start-file"]).toBeTruthy();
      console.log(
        JSON.stringify({
          n: 300,
          cold: cold.paths.length,
          resume: resume.paths.length,
          warm: warm.paths.length,
          bytes: readFileSync(resume.values.file!).length,
        }),
      );
      expect(readdirSync(cold.directory).length).toBeGreaterThan(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
  120000,
);
