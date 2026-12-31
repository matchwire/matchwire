import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { CHAT_REGION_NAME, newUiRecord, readUiRecord } from "../helpers/quality-ui-record.ts";

const fixture = () => {
  const record = newUiRecord({
    trialId: randomUUID(),
    sourceSha: "a".repeat(40),
    executionSha: "b".repeat(40),
    purpose: "Discuss my office days.",
    fixture: {
      version: "party-world-1",
      variant: "chat",
      seed: 1,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
  });
  record.operations = [
    {
      sequence: 1,
      action: {
        tool: "browser_type",
        args: { text: "Two days" },
        target: [{ by: "role", role: "textbox", name: "Reply" }],
      },
      state: "observed",
      replayable: true,
      observation: { path: "/conversations/{thread}", status: "acknowledged" },
    },
    {
      sequence: 2,
      action: { tool: "browser_snapshot", args: {} },
      state: "observed",
      replayable: true,
      observation: {
        path: "/conversations/{thread}",
        screen: [
          {
            role: "region",
            name: CHAT_REGION_NAME,
            text: "",
            children: [
              {
                role: "listitem",
                name: "",
                text: "",
                children: [
                  { role: "text", name: "You", text: "", children: [] },
                  { role: "text", name: "Two days", text: "", children: [] },
                ],
              },
            ],
          },
        ],
      },
    },
  ];
  record.capture = { actor: "self", thread: "conversation", body: "Two days", saved: 1 };
  record.consumption.actorCalls = 2;
  record.cleanup = "passed";
  record.termination = "completed";
  return readUiRecord(record);
};

test("actual CLI publishes results and optional image evidence only after outer cleanup, including release failures", () => {
  const root = mkdtempSync(join(tmpdir(), "ui-finalization-"));
  try {
    const source = join(root, "source.json"),
      hook = join(root, "hook.ts");
    writeFileSync(source, JSON.stringify(fixture()));
    writeFileSync(
      hook,
      `
      import { registerHooks, syncBuiltinESMExports } from "node:module";
      import fs from "node:fs";
      import { join, dirname } from "node:path";
      import assert from "node:assert/strict";
      const remove = fs.rmSync;
      fs.rmSync = (path, options) => {
        if (String(path).endsWith("/private")) {
          assert.deepEqual(fs.readdirSync(join(dirname(String(path)), "store")), []);
          assert.doesNotMatch(fs.readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /store=/);
          if (process.env.FAULT === "directory")
            throw new Error("controlled directory release failure");
        }
        return remove(path, options);
      };
      syncBuiltinESMExports();
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/packages/db/dist/testing/harness.js")) return {
          format: "module", shortCircuit: true, source: \`
            import assert from "node:assert/strict";
            import { readdirSync, readFileSync, writeFileSync } from "node:fs";
            import { join, dirname } from "node:path";
            export const testDatabasePrefix = () => "owned";
            export const withAdmin = async () => {};
            export const buildTemplateDatabase = async () => {};
            export const dropTestDatabases = async () => {
              const root = dirname(dirname(process.env.CHECKPOINTS));
              assert.deepEqual(readdirSync(join(root, "store")), []);
              assert.doesNotMatch(readFileSync(process.env.GITHUB_OUTPUT, "utf8"), /store=/);
              writeFileSync(process.env.OBSERVED, "private until cleanup");
              if (process.env.FAULT === "database") throw new Error("controlled database release failure");
            };
          \`
        };
        if (url.endsWith("/helpers/quality-ui-run.ts")) return {
          format: "module", shortCircuit: true, source: \`
            import { writeFileSync } from "node:fs";
            import { join } from "node:path";
            export const exploreUiTrial = async () => {};
            export async function replayUiTrial(source, options) {
              process.env.CHECKPOINTS = options.store;
              const result = { status: "passed", cleanup: "passed", oracle: "passed" };
              for (const [name, value] of [["ui-record.json", source], ["ui-report.json", result], ["ui-replay.json", result]])
                writeFileSync(join(options.store, name), JSON.stringify(value));
              writeFileSync(join(options.store, "ui-images.json"), JSON.stringify({version:1,images:[],missing:true}));
              return result;
            }
          \`
        };
        return next(url, context);
      }});
    `,
    );
    for (const fault of ["none", "database", "directory"]) {
      const output = join(root, `${fault}.output`),
        observed = join(root, `${fault}.observed`);
      const child = spawnSync(
        process.execPath,
        [
          "--import",
          createRequire(import.meta.url).resolve("tsx"),
          "--import",
          hook,
          fileURLToPath(new URL("../helpers/quality-ui-cli.ts", import.meta.url)),
          "replay",
          source,
        ],
        {
          encoding: "utf8",
          timeout: 15000,
          env: {
            PATH: process.env.PATH,
            TMPDIR: root,
            GITHUB_OUTPUT: output,
            OBSERVED: observed,
            FAULT: fault,
            DATABASE_URL: "postgresql://matchwire:matchwire@127.0.0.1:1/matchwire",
          },
        },
      );
      assert.equal(child.status, fault === "none" ? 0 : 1, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(result.status, fault === "none" ? "passed" : "cleanup_failed");
      assert.equal(readFileSync(observed, "utf8"), "private until cleanup");
      assert.ok(readFileSync(output, "utf8").includes(`store=${result.store}\n`));
      assert.equal(existsSync(join(dirname(result.store), "private")), fault === "directory");
      assert.deepEqual(readdirSync(result.store).sort(), [
        "ui-images.json",
        "ui-record.json",
        "ui-replay.json",
        "ui-report.json",
      ]);
      for (const name of readdirSync(result.store)) {
        const document = JSON.parse(readFileSync(join(result.store, name), "utf8"));
        if (name === "ui-images.json") {
          assert.deepEqual(document, { version: 1, images: [], missing: true });
          continue;
        }
        assert.equal(document.cleanup, fault === "none" ? "passed" : "failed");
        if (name === "ui-record.json") {
          assert.equal(
            readUiRecord(document).termination,
            fault === "none" ? "completed" : "incomplete",
          );
        } else assert.equal(document.status, result.status);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mixed CLI reports oracle verdicts for replay and exploration without treating completion as success", async () => {
  const { newQualityRecord } = await import("../../backend/src/testing/quality-record.ts");
  const { readMixedRecord } = await import("../helpers/quality-mixed-record.ts");
  const root = mkdtempSync(join(tmpdir(), "mixed-cli-verdict-"));
  try {
    const ui = fixture();
    const mcp = newQualityRecord({
      sourceSha: ui.sourceSha,
      executionSha: ui.executionSha,
      fixture: ui.fixture,
      run: { id: "trial", job: "mixed", attempt: 1 },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: ui.purpose,
      untested: [],
    });
    mcp.operations.push({
      state: "observed",
      replayable: true,
      observation: "success",
      missing: "none",
      action: {
        actor: "S1",
        tool: "propose_conversation_interview_slot",
        args: {},
        bindings: [],
        captures: [{ path: ["slot", "slotId"], ref: { kind: "slot", name: "offered" } }],
        expect: "success",
        checks: ["interview-facts"],
      },
      checks: [{ id: "interview-facts", status: "passed" }],
    });
    ui.operations[1]!.action = {
      tool: "browser_click",
      args: {},
      target: [{ by: "role", role: "button", name: "Accept" }],
    };
    const record = readMixedRecord({
      schemaVersion: "mixed-1",
      trialId: ui.trialId,
      mcp,
      ui,
      order: [
        { surface: "mcp", index: 0 },
        { surface: "ui", index: 0 },
        { surface: "ui", index: 1, slot: { ref: "offered", status: "passed" } },
      ],
      termination: "completed",
      cleanup: "passed",
    });
    const source = join(root, "source.json"),
      hook = join(root, "hook.ts"),
      actor = join(root, "actor");
    writeFileSync(source, JSON.stringify(record));
    writeFileSync(actor, '#!/bin/sh\necho "2.1.236"\n', { mode: 0o700 });
    writeFileSync(
      hook,
      `
      import { registerHooks } from "node:module";
      registerHooks({ load(url, context, next) {
        if (url.endsWith("/packages/db/dist/testing/harness.js")) return {
          format: "module", shortCircuit: true,
          source: "export const buildTemplateDatabase=async()=>{}; export const dropTestDatabases=async()=>{}; export const testDatabasePrefix=()=> 'owned'; export const withAdmin=async()=>{};"
        };
        if (url.endsWith("/helpers/quality-ui-run.ts")) return {
          format: "module", shortCircuit: true,
          source: "const family=()=>{if(process.env.UI_FAMILY!=='yes')throw Error('wrong family')}; export const exploreUiTrial=async()=>{family();return {report:{status:'completed'},record:{termination:'completed'}}}; export const replayUiTrial=async()=>{family();return {status:process.env.VERDICT}};"
        };
        if (url.endsWith("/helpers/quality-mixed-run.ts")) return {
          format: "module", shortCircuit: true, source: \`
            import {readFileSync,writeFileSync} from "node:fs";
            import {join} from "node:path";
            export async function exploreMixedTrial(options) {
              const record=JSON.parse(readFileSync(process.env.SOURCE, "utf8"));
              writeFileSync(join(options.store,"mixed-record.json"),JSON.stringify(record));
              return {record,result:{consumption:{},turns:0}};
            }
            export async function replayMixedTrial(source,options) {
              const record=structuredClone(source);
              record.mcp.executionSha=options.executionSha;
              record.ui.executionSha=options.executionSha;
              record.order[2].slot.status=process.env.VERDICT;
              writeFileSync(join(options.store,"mixed-replay.json"),JSON.stringify(record));
              return record;
            }
          \`
        };
        return next(url,context);
      }});
    `,
    );
    for (const mode of ["replay", "mixed", "explore"])
      for (const verdict of ["passed", "violation", "untested"]) {
        const child = spawnSync(
          process.execPath,
          [
            "--import",
            createRequire(import.meta.url).resolve("tsx"),
            "--import",
            hook,
            fileURLToPath(new URL("../helpers/quality-ui-cli.ts", import.meta.url)),
            mode,
            ...(mode === "replay" ? [source] : []),
          ],
          {
            encoding: "utf8",
            timeout: 15000,
            env: {
              PATH: process.env.PATH,
              TMPDIR: root,
              SOURCE: source,
              VERDICT: verdict,
              MW_UI_PURPOSE: "chat",
              UI_FAMILY: mode === "explore" ? "yes" : "no",
              CLAUDE_CODE_OAUTH_TOKEN: "synthetic-not-a-credential",
              MW_ACTOR_CLAUDE: actor,
              DATABASE_URL: "postgresql://matchwire:matchwire@127.0.0.1:1/matchwire",
            },
          },
        );
        assert.equal(child.status, verdict === "passed" ? 0 : 1, child.stderr);
        assert.equal(
          JSON.parse(child.stdout).status,
          verdict,
          `${mode}/${verdict}: ${child.stdout}`,
        );
        // A completed exploration hands the status to its replay, and the last line says so.
        assert.equal(JSON.parse(child.stdout).phase, "replay");
      }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("daily CLI routes each reserved purpose and publishes only after cleanup; schedule is daily-only", async () => {
  const { newQualityRecord } = await import("../../backend/src/testing/quality-record.ts");
  const { execFileSync } = await import("node:child_process");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const root = mkdtempSync(join(tmpdir(), "daily-cli-wiring-"));
  try {
    const hook = join(root, "hook.ts"),
      actor = join(root, "actor"),
      observed = join(root, "observed");
    writeFileSync(
      join(root, "gh"),
      `#!/usr/bin/env node
if(process.env.PUBLICATION_FAULT==="metadata"){process.stderr.write("PRIVATE_MARKER");process.exit(1)}
const job={id:2,run_id:1,run_attempt:1,name:"Quality daily UI",status:"in_progress",conclusion:null,steps:[]};
console.log(JSON.stringify(process.argv[3].includes("/jobs?")?{total_count:1,jobs:[job]}:{head_sha:process.env.GITHUB_SHA,head_branch:"feature/other-branch"}));
`,
      { mode: 0o700 },
    );
    writeFileSync(actor, '#!/bin/sh\necho "2.1.236"\n', { mode: 0o700 });
    writeFileSync(
      hook,
      `
      import {registerHooks} from "node:module";
      registerHooks({load(url,context,next){
        if(url.endsWith("/packages/db/dist/testing/harness.js"))return {format:"module",shortCircuit:true,source:
          'export const buildTemplateDatabase=async()=>{}; export const dropTestDatabases=async()=>{process.env.CLEANED="yes"}; export const testDatabasePrefix=()=>"owned"; export const withAdmin=async()=>{};'};
        if(url.endsWith("/helpers/quality-ui-daily.ts"))return {format:"module",shortCircuit:true,source: \`
          import {publishUiDaily as publish} from ${JSON.stringify(new URL("../helpers/quality-ui-daily.ts?actual", import.meta.url).href)};
          import assert from "node:assert/strict";
          import {appendFileSync,existsSync} from "node:fs";
          import {join,dirname} from "node:path";
          export function uiDailySelection(env,sha){
            assert.equal(sha,env.GITHUB_SHA);
            assert.equal(env.GITHUB_JOB,"quality-daily-ui");
            appendFileSync(env.OBSERVED,"selection"+String.fromCharCode(10));
            return {purpose:env.PURPOSE,trialId:env.TRIAL};
          }
          export function publishUiDaily(store,record,status){
            assert.equal(process.env.CLEANED,"yes");
            assert.equal(existsSync(join(dirname(store),"private")),false);
            assert.equal(record.trialId,process.env.TRIAL);
            assert.equal(record.schemaVersion,process.env.PURPOSE==="interview"?"mixed-1":"ui-1");
            assert.equal(status,"incomplete");
            publish(store,record,status);
            appendFileSync(process.env.OBSERVED,"published"+String.fromCharCode(10));
          }
        \`};
        if(url.endsWith("/helpers/quality-ui-run.ts")||url.endsWith("/helpers/quality-mixed-run.ts"))return {
          format:"module",shortCircuit:true,source: \`
            import assert from "node:assert/strict";
            import {readFileSync,writeFileSync,appendFileSync} from "node:fs";
            import {join} from "node:path";
            import {newQualityRecord} from ${JSON.stringify(new URL("../../backend/src/testing/quality-record.ts", import.meta.url).href)};
            async function explore(options,family){
              assert.equal(family,process.env.PURPOSE==="interview"?"mixed":"ui");
              assert.equal(options.trialId,process.env.TRIAL);
              const record=JSON.parse(readFileSync(process.env.SOURCE,"utf8"));
              if(family==="mixed")newQualityRecord({...record.mcp,
                run:{id:options.runId,attempt:options.attempt,job:options.job}});
              writeFileSync(join(options.store,family+"-record.json"),JSON.stringify(record));
              writeFileSync(join(options.store,family+"-report.json"),JSON.stringify({status:"incomplete",initialized:true}));
              appendFileSync(process.env.OBSERVED,family+String.fromCharCode(10));
              return {record,report:{status:"incomplete"},result:{consumption:{},turns:0}};
            }
            export const exploreUiTrial=(options)=>explore(options,"ui");
            export const exploreMixedTrial=(options)=>explore(options,"mixed");
            export const replayUiTrial=()=>{throw Error("incomplete discovery must not replay")};
            export const replayMixedTrial=replayUiTrial;
          \`
        };
        return next(url,context);
      }});
    `,
    );
    for (const purpose of ["chat", "interview"]) {
      const ui = fixture();
      ui.operations = [];
      ui.capture = null;
      ui.termination = "incomplete";
      const mcp = newQualityRecord({
        sourceSha: ui.sourceSha,
        executionSha: ui.executionSha,
        fixture: ui.fixture,
        run: { id: "trial", job: "mixed", attempt: 1 },
        runtime: { name: "test", model: null, usage: { kind: "unknown" } },
        purpose: ui.purpose,
        untested: [],
      });
      mcp.termination = "environment_error";
      const source = join(root, `${purpose}.json`);
      writeFileSync(
        source,
        JSON.stringify(
          purpose === "chat"
            ? ui
            : {
                schemaVersion: "mixed-1",
                trialId: ui.trialId,
                mcp,
                ui,
                order: [],
                termination: "incomplete",
                cleanup: "passed",
              },
        ),
      );
      for (const [mode, event, attempt, allowed, fault = "none"] of [
        ["daily", "schedule", "1", true],
        ["daily", "workflow_dispatch", "1", true],
        ["daily", "workflow_dispatch", "1", true, "metadata"],
        ["explore", "schedule", "1", false],
        ["daily", "schedule", "2", false],
        ["daily", "push", "1", false],
      ] as const) {
        rmSync(observed, { force: true });
        const output = join(root, "output");
        writeFileSync(output, "");
        const child = spawnSync(
          process.execPath,
          [
            "--import",
            createRequire(import.meta.url).resolve("tsx"),
            "--import",
            hook,
            fileURLToPath(new URL("../helpers/quality-ui-cli.ts", import.meta.url)),
            mode,
          ],
          {
            encoding: "utf8",
            timeout: 15000,
            env: {
              PATH: `${root}:${process.env.PATH}`,
              PUBLICATION_FAULT: fault,
              GITHUB_OUTPUT: output,
              GITHUB_REPOSITORY: "matchwire/matchwire",
              TMPDIR: root,
              SOURCE: source,
              OBSERVED: observed,
              PURPOSE: purpose,
              TRIAL: ui.trialId,
              CLAUDE_CODE_OAUTH_TOKEN: "synthetic-not-a-credential",
              MW_ACTOR_CLAUDE: actor,
              DATABASE_URL: "postgresql://matchwire:matchwire@127.0.0.1:1/matchwire",
              GITHUB_ACTIONS: "true",
              GITHUB_EVENT_NAME: event,
              GITHUB_RUN_ATTEMPT: attempt,
              GITHUB_RUN_ID: "1",
              GITHUB_JOB: "quality-daily-ui",
              GITHUB_SHA: sha,
            },
          },
        );
        assert.equal(child.status, 1, child.stderr);
        const result = JSON.parse(child.stdout);
        // An exploration that never completed settles the status before any replay runs.
        assert.equal(result.phase, "explore");
        if (allowed) {
          assert.equal(
            result.status,
            fault === "metadata" ? "artifact_error" : "incomplete",
            `${purpose}/${event}: ${existsSync(observed) ? readFileSync(observed, "utf8") : "no trace"}; files=${readdirSync(result.store)}`,
          );
          assert.equal(
            readFileSync(observed, "utf8"),
            `selection\n${purpose === "chat" ? "ui" : "mixed"}\n${fault === "metadata" ? "" : "published\n"}`,
          );
          const outputs = readFileSync(output, "utf8");
          assert.ok(outputs.includes(`store=${result.store}\n`));
          assert.ok(outputs.includes(`summary=${join(result.store, "daily-summary.json")}\n`));
          assert.equal(existsSync(join(dirname(result.store), "private")), false);
          assert.doesNotMatch(
            child.stdout +
              child.stderr +
              readFileSync(join(result.store, "daily-summary.json"), "utf8"),
            /PRIVATE_MARKER/,
          );
          if (fault === "metadata") {
            assert.equal(result.artifactPhase, "publication");
            assert.equal(outputs.includes("file="), false);
            assert.equal(
              JSON.parse(readFileSync(join(result.store, "daily-summary.json"), "utf8")).status,
              "artifact_error",
            );
          } else {
            const file = outputs
              .split("\n")
              .find((line) => line.startsWith("file="))
              ?.slice(5);
            assert.ok(file);
            const envelope = JSON.parse(readFileSync(file, "utf8"));
            assert.equal(envelope.payload.run.id, 1);
            assert.match(envelope.payload.run.name, /^[a-zA-Z][a-zA-Z0-9_-]*$/);
            assert.equal(envelope.payload.trialId, ui.trialId);
            assert.equal(envelope.payload.record.termination, "incomplete");
            assert.deepEqual(envelope.payload.record, JSON.parse(readFileSync(source, "utf8")));
          }
          assert.equal(
            JSON.parse(readFileSync(join(result.store, "daily-summary.json"), "utf8")).family,
            purpose === "chat" ? "ui-1" : "mixed-1",
          );
        } else assert.equal(existsSync(observed), false);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("mixed checkpoints reject relay bearer values before either surface is saved", () => {
  const root = mkdtempSync(join(tmpdir(), "mixed-secrets-"));
  try {
    const hook = join(root, "hook.mjs"),
      runner = join(root, "run.mjs");
    const actor = new URL("../../backend/src/testing/quality-actor-run.ts", import.meta.url).href;
    const record = new URL("../../backend/src/testing/quality-record.ts", import.meta.url).href;
    const mixed = new URL("../helpers/quality-mixed-run.ts", import.meta.url).href;
    writeFileSync(
      hook,
      `
      import { registerHooks } from "node:module";
      registerHooks({load(url, context, next) {
        if (url.endsWith("/quality-party-world.ts")) return {format:"module", shortCircuit:true, source:
          'export async function createPartyWorld() { return { metadata: {fixtureVersion:"party-world-1", clock:{kind:"relative",anchor:new Date().toISOString(),offsetMs:0}}, close:async()=>{} }; }'};
        if (url.endsWith("/quality-ui-session.ts")) return {format:"module", shortCircuit:true, source: \`
          export class UiPersistenceViolation extends Error {}
          export async function openUiSession() { return {
            secrets: [], close:async()=>true,
            boundary: { tools:[], slotTarget:async()=>undefined,
              prepare:async(name,args)=>({tool:name,args,target:[{by:"role",role:"textbox",name:"Reply"}]}),
              execute:async()=>({observation:{path:"/conversations/{thread}",status:"acknowledged"},model:{}})
            }
          }; }
        \`};
        if (url.endsWith("/quality-actor-run.ts")) return {format:"module", shortCircuit:true, source: \`
          export { saveActorDocument } from ${JSON.stringify(`${actor}?actual`)};
          import { newQualityRecord } from ${JSON.stringify(record)};
          export async function exploreActorWorld(world, options) {
            const ui = await options.candidateUi(()=>{},new Map());
            const mcp = newQualityRecord({sourceSha:options.sourceSha,executionSha:options.sourceSha,
              fixture:{version:world.metadata.fixtureVersion,variant:"chat",seed:options.seed,clock:world.metadata.clock},
              run:{id:"trial",job:"mixed",attempt:1},runtime:{name:"test",model:null,usage:{kind:"unknown"}},purpose:"Discuss an interview",untested:[]});
            const secrets = [process.env.RELAY_VALUE];
            ui.checkpoint(mcp,{responses:1,toolCalls:0,remainingMs:1000},secrets);
            await ui.call("browser_type",{text:process.env.FAULT === "leak" ? secrets[0] : "Two days"});
            return {status:"budget_stop",secrets};
          }
        \`};
        return next(url, context);
      }});
    `,
    );
    writeFileSync(
      runner,
      `
      import { exploreMixedTrial } from ${JSON.stringify(mixed)};
      let rejected = false;
      try { await exploreMixedTrial({sourceSha:"a".repeat(40),trialId:process.env.TRIAL,
        seed:1,deadline:Date.now()+10000,store:process.env.STORE,temporary:process.env.STORE,
        signal:new AbortController().signal,oauth:"test",command:"unused",onPid:()=>{}}); }
      catch { rejected = true; }
      if (rejected !== (process.env.FAULT === "leak")) process.exitCode = 1;
    `,
    );
    for (const fault of ["safe", "leak"]) {
      const store = mkdtempSync(join(root, `${fault}-`)),
        token = randomUUID();
      const child = spawnSync(
        process.execPath,
        ["--import", createRequire(import.meta.url).resolve("tsx"), "--import", hook, runner],
        {
          encoding: "utf8",
          timeout: 15000,
          env: {
            PATH: process.env.PATH,
            STORE: store,
            RELAY_VALUE: token,
            TRIAL: randomUUID(),
            FAULT: fault,
          },
        },
      );
      assert.equal(child.status, 0, child.stderr);
      assert.equal(readFileSync(join(store, "ui-record.json"), "utf8").includes(token), false);
      assert.equal(readFileSync(join(store, "mixed-record.json"), "utf8").includes(token), false);
      const ui = JSON.parse(readFileSync(join(store, "ui-record.json"), "utf8"));
      assert.equal(ui.operations.length, fault === "leak" ? 0 : 1);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
