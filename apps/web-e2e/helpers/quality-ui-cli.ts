import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actorJobBudget, saveActorDocument } from "../../backend/src/testing/quality-actor-run.ts";
import { summarizeReplay } from "../../backend/src/testing/quality-admission.ts";
import { qualityDatabaseUrl } from "../../backend/src/testing/quality-process.ts";
import { loadJson } from "@matchwire/evals/quality-storage";
import { z } from "zod";
import { readUiRecord } from "./quality-ui-record.ts";
import { uiTrialMode } from "./quality-ui-world.ts";
import { readMixedRecord } from "./quality-mixed-record.ts";

let mode = process.argv[2];
const daily = mode === "daily";
const input = process.argv[3];
let status = "environment_error",
  exit = 1;
const root = mkdtempSync(join(tmpdir(), "quality-ui-")),
  store = join(root, "store"),
  temporary = join(root, "private"),
  checkpoints = join(temporary, "checkpoints");
mkdirSync(store, { mode: 0o700 });
mkdirSync(temporary, { mode: 0o700 });
mkdirSync(checkpoints, { mode: 0o700 });
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `root=${root}\n`);
const abort = new AbortController(),
  interrupt = () => abort.abort();
process.once("SIGTERM", interrupt);
process.once("SIGINT", interrupt);
let timer: ReturnType<typeof setTimeout> | undefined;
let drop: (() => Promise<void>) | undefined;
let documents: { name: string; value: Record<string, unknown> }[] = [];
let artifactPhase: "read" | "store" | "publication" | "summary" | undefined;
let mixedInput = mode === "mixed";
// Which stage settled the status: a daily red then says whether the replay lost a discovery.
let phase: "explore" | "replay" = mode === "replay" ? "replay" : "explore";
try {
  if (mode === "explore") {
    const purpose = z.enum(["chat", "interview"]).parse(process.env.MW_UI_PURPOSE || "chat");
    mode = uiTrialMode(purpose);
    mixedInput = mode === "mixed";
  }
  if (
    !(
      (["explore", "mixed", "daily"].includes(mode ?? "") && !input) ||
      (mode === "replay" && input)
    )
  )
    throw new Error("invalid mode");
  if (
    process.env.GITHUB_ACTIONS === "true" &&
    ((process.env.GITHUB_EVENT_NAME !== "workflow_dispatch" &&
      !(daily && process.env.GITHUB_EVENT_NAME === "schedule")) ||
      process.env.GITHUB_RUN_ATTEMPT !== "1")
  ) {
    status = "consumed_or_unsupported_run";
    throw new Error(status);
  }
  const oauth = process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "";
  let command = "";
  if (mode === "explore" || mode === "mixed" || daily) {
    if (!oauth) {
      status = "unconfigured";
      throw new Error(status);
    }
    command =
      process.env.MW_ACTOR_CLAUDE ??
      execFileSync("which", ["claude"], { encoding: "utf8", timeout: 5000 }).trim();
    if (
      execFileSync(command, ["--version"], { encoding: "utf8", timeout: 10000 })
        .trim()
        .split(" ")[0] !== "2.1.236"
    ) {
      status = "actor_version_mismatch";
      throw new Error(status);
    }
  }
  const budget = actorJobBudget(process.env.MW_ACTOR_JOB_MS),
    deadline = Date.now() + budget;
  timer = setTimeout(interrupt, budget);
  process.env.DATABASE_URL = qualityDatabaseUrl(process.env.DATABASE_URL ?? "").toString();
  process.env.MW_TEST_DB_KEY = `ui${createHash("sha256").update(root).digest("hex").slice(0, 12)}`;
  const { buildTemplateDatabase, dropTestDatabases } = await import("@matchwire/db/testing");
  const { exploreUiTrial, replayUiTrial } = await import("./quality-ui-run.ts");
  const sha = execFileSync("git", ["rev-parse", "HEAD"], {
    encoding: "utf8",
    timeout: 5000,
  }).trim();
  const selection = daily
    ? (await import("./quality-ui-daily.ts")).uiDailySelection(process.env, sha)
    : undefined;
  // The catalog row's world decides the trial: with S1 beside C1 it is the mixed one.
  if (selection) mode = uiTrialMode(selection.purpose);
  mixedInput = mode === "mixed";
  const options = {
    sourceSha: sha,
    executionSha: sha,
    seed: 2778,
    trialId: selection?.trialId ?? randomUUID(),
    store: checkpoints,
    temporary,
    deadline,
    signal: abort.signal,
    ...(process.env.GITHUB_ACTIONS === "true"
      ? {
          run: z
            .strictObject({
              id: z.string().regex(/^[1-9][0-9]*$/),
              attempt: z.literal(1),
              job: z.enum(["quality-ui", "quality-daily-ui"]),
              sha: z.literal(sha),
            })
            .parse({
              id: process.env.GITHUB_RUN_ID,
              attempt: 1,
              job: process.env.GITHUB_JOB,
              sha: process.env.GITHUB_SHA,
            }),
        }
      : {}),
  };
  const raw = input ? loadJson(input) : undefined;
  const source =
    raw && typeof raw === "object" && "schemaVersion" in raw && raw.schemaVersion === "mixed-1"
      ? readMixedRecord(raw)
      : raw
        ? readUiRecord(raw)
        : undefined;
  mixedInput ||= source?.schemaVersion === "mixed-1";
  drop = dropTestDatabases;
  await buildTemplateDatabase();
  if (mode === "replay") {
    if (source?.schemaVersion === "mixed-1") {
      const { replayMixedTrial } = await import("./quality-mixed-run.ts");
      const replay = await replayMixedTrial(source, options);
      status = summarizeReplay(
        source,
        { record: replay, cleanup: replay.cleanup, termination: replay.termination },
        sha,
      ).status;
    } else {
      const replay = await replayUiTrial(source, options);
      status = replay.status;
    }
  } else if (mode === "mixed") {
    const { exploreMixedTrial, replayMixedTrial } = await import("./quality-mixed-run.ts");
    const discovery = await exploreMixedTrial({
      ...options,
      command,
      oauth,
      model: process.env.MW_ACTOR_MODEL ?? "opus",
      runId: options.run ? `run-${options.run.id}` : "local",
      attempt: 1,
      job: options.run?.job ?? "quality-ui",
      onPid: () => {},
    });
    status = discovery.record?.termination ?? "environment_error";
    saveActorDocument(checkpoints, "mixed-report.json", {
      status,
      consumption: discovery.result.consumption,
      turns: discovery.result.turns,
      diagnostics: discovery.diagnostics,
      cleanup: discovery.record?.cleanup,
    });
    if (discovery.record?.termination === "completed") {
      phase = "replay";
      const replayTemporary = join(temporary, "replay");
      mkdirSync(replayTemporary, { mode: 0o700 });
      const replay = await replayMixedTrial(discovery.record, {
        ...options,
        temporary: replayTemporary,
      });
      status = summarizeReplay(
        discovery.record,
        { record: replay, cleanup: replay.cleanup, termination: replay.termination },
        sha,
      ).status;
    }
  } else {
    const discovery = await exploreUiTrial({
      ...options,
      command,
      oauth,
      model: process.env.MW_ACTOR_MODEL ?? "opus",
    });
    status = discovery.report.status;
    if (discovery.record?.termination === "completed") {
      phase = "replay";
      const replayTemporary = join(temporary, "replay");
      mkdirSync(replayTemporary, { mode: 0o700 });
      const replay = await replayUiTrial(discovery.record, {
        ...options,
        temporary: replayTemporary,
      });
      status = replay.status;
    }
  }
  exit = status === "passed" ? 0 : 1;
} catch {
  /* Only the finite status is public; failures can contain private runtime state. */
} finally {
  clearTimeout(timer);
  process.removeListener("SIGTERM", interrupt);
  process.removeListener("SIGINT", interrupt);
  try {
    for (const name of mixedInput
      ? ["mixed-record.json", "mixed-report.json", "mixed-replay.json", "ui-images.json"]
      : ["ui-record.json", "ui-report.json", "ui-replay.json", "ui-images.json"]) {
      const path = join(checkpoints, name);
      if (existsSync(path))
        documents.push({ name, value: z.record(z.string(), z.unknown()).parse(loadJson(path)) });
    }
  } catch {
    documents = [];
    artifactPhase = "read";
    status = "artifact_error";
    exit = 1;
  }
  try {
    try {
      await drop?.();
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  } catch {
    status = "cleanup_failed";
    exit = 1;
    for (const document of documents) {
      if (document.name === "ui-images.json") continue;
      document.value.cleanup = "failed";
      if (["ui-record.json", "mixed-record.json", "mixed-replay.json"].includes(document.name))
        document.value.termination = "incomplete";
      else document.value.status = "cleanup_failed";
    }
  }
}
// Only finalized documents enter the public store after all owned runtime cleanup settles.
try {
  for (const { name, value } of documents)
    saveActorDocument(
      store,
      name,
      name === "ui-record.json"
        ? readUiRecord(value)
        : name === "mixed-record.json" || name === "mixed-replay.json"
          ? readMixedRecord(value)
          : value,
    );
  if (documents.length && process.env.GITHUB_OUTPUT)
    appendFileSync(process.env.GITHUB_OUTPUT, `store=${store}\n`);
} catch {
  artifactPhase ??= "store";
  status = "artifact_error";
  exit = 1;
}
if (daily) {
  try {
    if (!artifactPhase) {
      const record = documents.find(
        (document) => document.name === (mixedInput ? "mixed-record.json" : "ui-record.json"),
      )?.value;
      (await import("./quality-ui-daily.ts")).publishUiDaily(store, record, status);
    }
  } catch {
    artifactPhase = "publication";
    status = "artifact_error";
    exit = 1;
  }
  try {
    saveActorDocument(store, "daily-summary.json", {
      status,
      ...(artifactPhase ? { artifactPhase } : {}),
      family: mixedInput ? "mixed-1" : "ui-1",
      report:
        documents.find(
          (document) => document.name === (mixedInput ? "mixed-report.json" : "ui-report.json"),
        )?.value ?? null,
    });
    if (process.env.GITHUB_OUTPUT)
      appendFileSync(process.env.GITHUB_OUTPUT, `summary=${join(store, "daily-summary.json")}\n`);
  } catch {
    artifactPhase ??= "summary";
    status = "artifact_error";
    exit = 1;
  }
}
console.log(JSON.stringify({ status, phase, store, ...(artifactPhase ? { artifactPhase } : {}) }));
process.exitCode = exit;
