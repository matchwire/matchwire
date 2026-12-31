import { execFileSync, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { baseDatabaseUrl, templateDatabaseName } from "@matchwire/db/testing";
import { dailyReservation } from "@matchwire/evals/quality-collection";
import { stopQualityProcess } from "./testing/quality-process";

it("W1: the shortened daily job supervisor plays the reserved scene, joins its actors and preserves interrupted evidence", async () => {
  const root = mkdtempSync(join(tmpdir(), "actor-owner-test-"));
  const output = join(root, "outputs"),
    command = join(root, "claude");
  const require = createRequire(import.meta.url);
  const sdk = require.resolve("@modelcontextprotocol/client");
  // A controlled executable does one real product call, then retains its pipe.
  writeFileSync(
    command,
    `#!${process.execPath}
if(process.argv.includes('--version')) { console.log('2.1.236 (fixture)'); process.exit(0); }
const fs=require('node:fs');
let prompt=''; process.stdin.on('data',c=>prompt+=c); process.stdin.on('end',async()=>{
const {Client,StreamableHTTPClientTransport}=require(${JSON.stringify(sdk)});
const mcp=JSON.parse(fs.readFileSync(process.argv[process.argv.indexOf('--mcp-config')+1])).mcpServers.party;
const client=new Client({name:'controlled',version:'1'});
await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url),{requestInit:{headers:mcp.headers}}));
const manifest=await client.listTools();
console.log(JSON.stringify({type:'system',subtype:'init',session_id:process.argv.at(-1),tools:manifest.tools.map(t=>'mcp__party__'+t.name),mcp_servers:[{name:'party',status:'connected'}]}));
console.log(JSON.stringify({type:'assistant',message:{id:'controlled-response',content:[{type:'tool_use',name:'mcp__party__list_conversations'}]}}));
await client.callTool({name:'list_conversations',arguments:{personId:prompt.match(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/)[0]}});
setInterval(()=>{},1000);
});`,
  );
  chmodSync(command, 0o700);
  writeFileSync(output, "");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const start = dailyReservation(
    {
      id: 1,
      run_attempt: 1,
      path: ".github/workflows/harness-tests.yml",
      event: "workflow_dispatch",
      head_branch: "main",
      head_sha: sha,
      status: "in_progress",
      conclusion: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    },
    [],
    true,
    // An empty restored map makes this start the weekly turn: the daily job must play the
    // weekly row the reservation names.
    { explored: {}, changed: () => new Set() },
  );
  const startFile = join(root, "start.json");
  writeFileSync(
    startFile,
    JSON.stringify({
      version: 1,
      kind: "quality-checkpoint",
      source: {
        repo: "matchwire/matchwire",
        branch: "main",
        workflow: "harness-tests.yml",
        runId: 1,
        attempt: 1,
        jobId: 1,
        sha,
      },
      payload: { start },
    }),
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      require.resolve("tsx"),
      fileURLToPath(new URL("./testing/quality-actor-cli.ts", import.meta.url)),
      "daily",
    ],
    {
      env: {
        PATH: process.env.PATH,
        XDG_STATE_HOME: join(root, "state"),
        DATABASE_URL: baseDatabaseUrl(),
        MW_TEST_DB_TEMPLATE: templateDatabaseName(),
        GITHUB_EVENT_NAME: "schedule",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_RUN_ID: "1",
        GITHUB_OUTPUT: output,
        GITHUB_SHA: sha,
        MW_DAILY_START: startFile,
        MW_ACTOR_CLAUDE: command,
        MW_ACTOR_JOB_MS: "40000",
        CLAUDE_CODE_OAUTH_TOKEN: "synthetic-owner-test",
      },
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
    },
  );
  let trial: string | undefined;
  try {
    // Interrupt once the first operation is checkpointed: the evidence is the
    // window, not a wall clock (template DB and backend boot vary by host).
    const deadline = Date.now() + 35_000;
    while (Date.now() < deadline) {
      trial ??= readFileSync(output, "utf8")
        .split("\n")
        .find((l) => l.startsWith("root="))
        ?.slice(5);
      try {
        const checkpoint = JSON.parse(
          readFileSync(join(trial ?? "", "store/checkpoint.json"), "utf8"),
        );
        if (checkpoint.record.operations.length > 0) break;
      } catch {
        // not written yet, or a partial write
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    child.kill("SIGTERM");
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
    expect(code).not.toBe(0);
    const lines = readFileSync(output, "utf8").split("\n");
    trial = lines.find((l) => l.startsWith("root="))?.slice(5);
    const reportPath = lines.find((l) => l.startsWith("summary="))?.slice(8);
    expect(reportPath).toBeTruthy();
    const report = JSON.parse(readFileSync(reportPath!, "utf8"));
    expect(report).toMatchObject({
      status: "interrupted",
      cleanup: {
        actorGroups: 0,
        databaseCount: 0,
        databaseBytes: 0,
        actors: { bytes: 0, files: 0 },
      },
    });
    expect(report.checkpoint.consumption).toMatchObject({ starts: 1, responses: 1, toolCalls: 1 });
    expect(report.checkpoint.record.operations).toHaveLength(1);
    expect(start.purpose).toBe("disclosure-authority");
    expect([report.checkpoint.record.purposeId, report.checkpoint.record.fixture.variant]).toEqual([
      "disclosure-authority",
      "disclosure-open",
    ]);
    expect(report.trialId).toBe(start.trialId);
    expect(report.checkpoint.trialId).toBe(start.trialId);
    expect(report.selection).toEqual(start);
    expect(JSON.parse(readFileSync(join(trial!, "store/record.json"), "utf8"))).toEqual(
      report.checkpoint.record,
    );
    expect(JSON.stringify(report)).not.toContain("synthetic-owner-test");
  } finally {
    await stopQualityProcess(child);
    if (!trial)
      trial = readFileSync(output, "utf8")
        .split("\n")
        .find((l) => l.startsWith("root="))
        ?.slice(5);
    if (trial) rmSync(trial, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
