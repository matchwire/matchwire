import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

test("mixed failures retain finite recording stages and missing images without exposing the error", () => {
  const root = mkdtempSync(join(tmpdir(), "mixed-diagnostics-"));
  const runUrl = new URL("../helpers/quality-mixed-run.ts", import.meta.url).href;
  const recordUrl = new URL("../../backend/src/testing/quality-record.ts", import.meta.url).href;
  try {
    const hook = join(root, "hook.mts"),
      entry = join(root, "entry.mts");
    writeFileSync(
      hook,
      `
      import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/testing/quality-party-world.ts")) return {
          format: "module", shortCircuit: true, source: \`
            export const createPartyWorld = async () => ({
              metadata: { fixtureVersion: "party-world-1", clock: { kind:"relative", anchor:new Date().toISOString(), offsetMs:0 } },
              close: async () => {}
            });
          \`
        };
        if (url.endsWith("/testing/quality-actor-run.ts")) return {
          format: "module", shortCircuit: true, source: \`
            import { saveActorDocument as save } from "\${url}?actual";
            let failed = false;
            export function saveActorDocument(directory,name,value) {
              if(process.env.FAULT === "checkpoint" && name === "mixed-record.json" && value.ui.operations.length && !failed) {
                failed=true; throw new Error("private-synthetic-exception");
              }
              return save(directory,name,value);
            }
            import { newQualityRecord } from "${recordUrl}";
            export async function exploreActorWorld(world, options) {
              const record = newQualityRecord({
                sourceSha: options.sourceSha, executionSha: options.sourceSha,
                fixture: {version:"party-world-1",variant:"chat",seed:1,clock:world.metadata.clock},
                run:{id:"controlled",attempt:1,job:"mixed"},
                runtime:{name:"controlled",model:null,usage:{kind:"unknown"}},purpose:"Consider an interview",untested:[]
              });
              const consumption = { starts:1,responses:1,toolCalls:1,internalTools:0,remainingMs:1000 };
              record.operations.push({action:{actor:"S1",tool:"list_employer_threads",args:{},bindings:[],captures:[],expect:"success",checks:[]},state:"observed",replayable:true,missing:"none",observation:"success",checks:[]});
              const ui = await options.candidateUi(() => {},new Map());
              ui.checkpoint(record,consumption,[]);
              let status="completed";
              try { await ui.call("browser_snapshot", {}); } catch { status="recording_error"; }
              await ui.close();
              return {status, consumption, turns:[]};
            }
          \`
        };
        if (url.endsWith("/helpers/quality-ui-session.ts")) return {
          format:"module", shortCircuit:true, source: \`
            export class UiPersistenceViolation extends Error {}
            export async function openUiSession() {
              let phase="input";
              const fail=() => {throw new Error("private-synthetic-exception")};
              return {secrets:["private-synthetic-exception"],close:async()=>true,boundary:{
                tools:[{name:"browser_snapshot"}],phase:()=>phase,slotTarget:async()=>undefined,
                prepare:async()=>{
                  phase="target";
                  if(process.env.FAULT==="prepare") fail();
                  return {tool:"browser_snapshot",args:{}};
                },
                execute:async()=>{
                  phase="dispatch";
                  if(process.env.FAULT==="execute") fail();
                  phase="observation";
                  return {model:{},observation:process.env.FAULT==="observation"?{private:"private-synthetic-exception"}:{path:"/decisions",screen:[]}};
                }
              }};
            }
          \`
        };
        return next(url,context);
      }});
    `,
    );
    writeFileSync(
      entry,
      `
      import { mkdirSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      import { randomUUID } from "node:crypto";
      import { exploreMixedTrial } from "${runUrl}";
      (async()=>{
        const store=join(process.env.ROOT,process.env.FAULT); mkdirSync(store);
        const result=await exploreMixedTrial({sourceSha:"a".repeat(40),seed:1,trialId:randomUUID(),
          runId:"controlled",attempt:1,job:"mixed",model:"controlled",command:"unused",oauth:"private-oauth",
          store,temporary:store,deadline:Date.now()+60000,signal:new AbortController().signal,onPid:()=>{}});
        writeFileSync(join(store,"report.json"),JSON.stringify({status:result.record.termination,diagnostics:result.diagnostics}));
      })();
    `,
    );
    for (const fault of ["prepare", "execute", "observation", "checkpoint", "none"]) {
      const child = spawnSync(
        process.execPath,
        ["--import", createRequire(import.meta.url).resolve("tsx"), "--import", hook, entry],
        {
          encoding: "utf8",
          timeout: 15000,
          env: { ...process.env, ROOT: root, FAULT: fault },
        },
      );
      assert.equal(child.status, 0, child.stderr);
      const report = readFileSync(join(root, fault, "report.json"), "utf8");
      assert.doesNotMatch(report, /private-synthetic-exception|private-oauth/);
      const parsed = JSON.parse(report);
      assert.equal(parsed.status, fault === "none" ? "completed" : "incomplete");
      assert.equal(parsed.diagnostics.failedCalls, fault === "none" ? 0 : 1);
      assert.equal(parsed.diagnostics.lastRecordingPhase, fault === "none" ? null : fault);
      assert.equal(parsed.diagnostics.lastTool, fault === "none" ? null : "browser_snapshot");
      assert.equal(
        parsed.diagnostics.lastBoundaryPhase,
        fault === "none"
          ? null
          : fault === "prepare" || fault === "checkpoint"
            ? "target"
            : fault === "execute"
              ? "dispatch"
              : "observation",
      );
      assert.deepEqual(JSON.parse(readFileSync(join(root, fault, "ui-images.json"), "utf8")), {
        version: 1,
        images: [],
        missing: true,
      });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
