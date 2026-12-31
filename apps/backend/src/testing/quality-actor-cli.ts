import { execFileSync, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { withAdmin } from "@matchwire/db/testing";
import { artifactName, envelopeSchema, sourceSchema } from "@matchwire/evals/quality-artifacts";
import {
  boundedBytes,
  loadJson,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import { producerSchema, readEvidence } from "./quality-admission";
import {
  actorJobBudget,
  actorTrialComplete,
  directorySample,
  recoverActorCheckpoint,
  saveActorDocument,
} from "./quality-actor-run";
import { qualityDatabaseUrl, stopQualityProcess } from "./quality-process";
import { startSchema } from "./quality-daily";
const daily = process.argv[2] === "daily";
const startEnvelope = daily
  ? envelopeSchema.parse(loadJson(process.env.MW_DAILY_START ?? ""))
  : undefined;
const start = startEnvelope
  ? startSchema.parse((startEnvelope.payload as { start: unknown }).start)
  : undefined;
if (
  startEnvelope &&
  (!start?.start ||
    startEnvelope.source.runId !== Number(process.env.GITHUB_RUN_ID) ||
    startEnvelope.source.attempt !== Number(process.env.GITHUB_RUN_ATTEMPT) ||
    startEnvelope.source.sha !== process.env.GITHUB_SHA ||
    startEnvelope.source.repo !== "matchwire/matchwire" ||
    startEnvelope.kind !== "quality-checkpoint")
)
  throw new Error("daily-start-mismatch");

// Cross-job continuation has no surviving actor sessions/world yet. It must never mint a fresh budget.
if (
  (!daily && process.argv[2] !== "manual") ||
  !(
    process.env.GITHUB_EVENT_NAME === "workflow_dispatch" ||
    (daily && process.env.GITHUB_EVENT_NAME === "schedule")
  ) ||
  process.env.GITHUB_RUN_ATTEMPT !== "1" ||
  !process.env.CLAUDE_CODE_OAUTH_TOKEN
) {
  const unconfiguredSummary = {
    status: !process.env.CLAUDE_CODE_OAUTH_TOKEN
      ? "unconfigured"
      : "checkpoint_or_schedule_unconfigured",
    executed: false,
    selection: start ?? null,
  };
  if (daily) {
    const root = mkdtempSync(join(tmpdir(), "quality-actor-"));
    const path = join(root, "summary.json");
    saveJson(path, unconfiguredSummary);
    if (process.env.GITHUB_OUTPUT) {
      appendFileSync(process.env.GITHUB_OUTPUT, `root=${root}\nsummary=${path}\n`);
      if (startEnvelope) {
        const source = startEnvelope.source,
          file = join(root, artifactName("quality-evidence", source));
        saveJson(
          file,
          envelopeSchema.parse({
            version: 1,
            kind: "quality-evidence",
            source,
            payload: unconfiguredSummary,
          }),
        );
        appendFileSync(
          process.env.GITHUB_OUTPUT,
          `file=${file}\nsource=${JSON.stringify(source)}\n`,
        );
      }
    }
  }
  console.log(JSON.stringify(unconfiguredSummary));
  process.exit(1);
}
qualityDatabaseUrl(process.env.DATABASE_URL ?? "");
const jobMs = actorJobBudget(process.env.MW_ACTOR_JOB_MS);
const output = (name: string, value: string) => {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
};
const root = mkdtempSync(join(tmpdir(), "quality-actor-")),
  store = join(root, "store");
output("root", root);
mkdirSync(store, { mode: 0o700 });
const trialId = start?.trialId ?? randomUUID(),
  key = `qr${randomBytes(6).toString("hex")}`;
const sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim();
const require = createRequire(import.meta.url);
const command =
  process.env.MW_ACTOR_CLAUDE ??
  execFileSync("which", ["claude"], { encoding: "utf8", timeout: 5000 }).trim();
if (
  execFileSync(command, ["--version"], { encoding: "utf8", timeout: 10_000 })
    .trim()
    .split(" ")[0] !== "2.1.236"
)
  throw new Error("actor version mismatch");
const env = {
  PATH: process.env.PATH,
  NODE_ENV: "test",
  DATABASE_URL: process.env.DATABASE_URL,
  MW_TEST_DB_KEY: key,
  // Set by the lane's test alone, whose run has built the template: the worker clones it.
  MW_TEST_DB_TEMPLATE: process.env.MW_TEST_DB_TEMPLATE,
  MW_ACTOR_ROOT: root,
  MW_ACTOR_SHA: sha,
  MW_ACTOR_TRIAL: trialId,
  MW_ACTOR_MODEL: process.env.MW_ACTOR_MODEL ?? "opus",
  MW_ACTOR_CLAUDE: command,
  CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  GITHUB_RUN_ID: process.env.GITHUB_RUN_ID,
  GITHUB_RUN_ATTEMPT: process.env.GITHUB_RUN_ATTEMPT,
  MW_DAILY_SELECTION: start?.selection,
  MW_DAILY_PURPOSE: start?.purpose,
};
const worker = spawn(
  process.execPath,
  [
    "--import",
    require.resolve("tsx"),
    fileURLToPath(new URL("./quality-actor-worker.ts", import.meta.url)),
  ],
  {
    env,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  },
);
const groups = new Set<number>();
worker.on("message", (message: unknown) => {
  if (
    message &&
    typeof message === "object" &&
    "pid" in message &&
    typeof message.pid === "number" &&
    Number.isSafeInteger(message.pid) &&
    message.pid > 1
  )
    groups.add(message.pid);
});
let stopReason: string | undefined;
const killActors = () => {
  for (const pid of groups) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") stopReason ??= "cleanup_pending";
    }
  }
};
let stopping: Promise<void> | undefined;
const stop = (reason: string) => {
  stopReason ??= reason;
  killActors();
  stopping ??= stopQualityProcess(worker);
  void stopping.catch(() => {
    stopReason = "cleanup_pending";
  });
};
const abort = () => stop("interrupted");
process.once("SIGINT", abort);
process.once("SIGTERM", abort);
const timer = setTimeout(() => stop("job_timeout"), jobMs);
const workerExit = await new Promise<number | null>((resolve) => {
  worker.once("error", () => resolve(1));
  worker.once("close", resolve);
});
clearTimeout(timer);
process.removeListener("SIGINT", abort);
process.removeListener("SIGTERM", abort);
killActors();
try {
  await (stopping ?? stopQualityProcess(worker));
} catch {
  stopReason = "cleanup_pending";
}
const groupDeadline = Date.now() + 3000;
while (groups.size && Date.now() < groupDeadline) {
  for (const pid of groups) {
    try {
      process.kill(-pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") groups.delete(pid);
    }
  }
  if (groups.size) await new Promise((resolve) => setTimeout(resolve, 20));
}
if (groups.size) stopReason = "cleanup_pending";

// Recovery owns only the unique test prefix, even after a hard-killed worker.
const cleanup = spawn(
  process.execPath,
  [
    "--import",
    require.resolve("tsx"),
    fileURLToPath(new URL("./quality-record-worker.ts", import.meta.url)),
    "cleanup",
  ],
  {
    env,
    detached: true,
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  },
);
let cleanupStop: Promise<void> | undefined;
const cleanupTimer = setTimeout(() => {
  cleanupStop = stopQualityProcess(cleanup);
  void cleanupStop.catch(() => {});
}, 30_000);
const cleanupExit = await new Promise<number | null>((resolve) => {
  cleanup.once("error", () => resolve(1));
  cleanup.once("close", resolve);
});
clearTimeout(cleanupTimer);
try {
  await (cleanupStop ?? stopQualityProcess(cleanup));
} catch {
  stopReason = "cleanup_pending";
}
rmSync(join(root, "actors"), { recursive: true, force: true });
const database = await withAdmin(
  async (pool) =>
    (
      await pool.query(
        "SELECT count(*)::int AS databases, coalesce(sum(pg_database_size(datname)),0)::text AS bytes FROM pg_database WHERE starts_with(datname,$1)",
        [`mw_test_${key}_`],
      )
    ).rows[0],
);
let checkpoint: ReturnType<typeof recoverActorCheckpoint> | undefined;
try {
  if (existsSync(join(store, "checkpoint.json"))) {
    checkpoint = recoverActorCheckpoint(store, trialId);
    if (!existsSync(join(store, "record.json")))
      saveActorDocument(store, "record.json", checkpoint.record);
  }
} catch {
  stopReason = "checkpoint_invalid";
}
const clean = cleanupExit === 0 && database.databases === 0 && !stopReason;
const summaryPath = join(store, "summary.json");
const summary = existsSync(summaryPath) ? loadJson(summaryPath) : { status: "incomplete" };
const report = {
  trialId,
  selection: start ?? null,
  status:
    workerExit === 0 && clean && actorTrialComplete(summary)
      ? "finished"
      : (stopReason ?? "incomplete"),
  summary,
  checkpoint,
  cleanup: {
    actorGroups: groups.size,
    databaseCount: database.databases,
    databaseBytes: Number(database.bytes),
    actors: directorySample(join(root, "actors")),
  },
  retained: { phase: "before-report-and-envelope", ...directorySample(store) },
  checkout: {
    phase: "before-owned-cleanup",
    ...directorySample(fileURLToPath(new URL("../../../../", import.meta.url))),
  },
  sharedCache: "excluded",
  bootstrap: process.env.GITHUB_WORKSPACE
    ? { owner: "runner-post", ...directorySample(process.env.GITHUB_WORKSPACE) }
    : "not-present",
};
saveActorDocument(store, "report.json", report);
output("summary", join(store, "report.json"));
if (existsSync(join(store, "record.json"))) {
  const record = readEvidence(loadJson(join(store, "record.json")));
  if (record.schemaVersion !== 2) throw new Error("actor-record-family");
  const repo = process.env.GITHUB_REPOSITORY ?? "",
    runId = Number(process.env.GITHUB_RUN_ID),
    attempt = Number(process.env.GITHUB_RUN_ATTEMPT);
  const get = (path: string) =>
    JSON.parse(
      execFileSync("gh", ["api", path], {
        encoding: "utf8",
        timeout: 30_000,
        maxBuffer: 8_388_608,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    );
  const base = `repos/${repo}/actions/runs/${runId}/attempts/${attempt}`;
  const run = get(base),
    jobs = get(`${base}/jobs?per_page=100&page=1`);
  const matching = jobs.jobs.filter(
    (job: { name: string }) =>
      job.name === (daily ? "Quality daily MCP" : "Quality actor exploration"),
  );
  if (jobs.total_count !== jobs.jobs.length || matching.length !== 1 || run.head_sha !== sha)
    throw new Error("producer binding mismatch");
  const source = sourceSchema.parse({
    repo,
    branch: run.head_branch,
    workflow: "harness-tests.yml",
    runId,
    attempt,
    jobId: matching[0].id,
    sha,
  });
  const payload = producerSchema.parse({
    version: 1,
    run: { id: runId, name: record.run.id },
    job: { id: source.jobId, name: record.run.job },
    record,
  });
  const envelope = envelopeSchema.parse({ version: 1, kind: "quality-evidence", source, payload });
  const file = join(store, artifactName("quality-evidence", source));
  reserveStore(store, file, boundedBytes(envelope).length, STORE_BYTES);
  saveJson(file, envelope);
  output("file", file);
  output("source", JSON.stringify(source));
}
console.log(JSON.stringify(report));
console.log(JSON.stringify({ phase: "artifacts-written", retained: directorySample(store) }));
process.exitCode = report.status === "finished" ? 0 : 1;
