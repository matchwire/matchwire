import { execFileSync, fork } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import {
  campaignConfig,
  campaignRecord,
  checkpoint,
  initialRecord,
  type CampaignConfig,
} from "./quality-stateful-record";

interface Request {
  config: CampaignConfig;
  executionSha: string;
  output: string;
  replay?: unknown;
}
/**
 * The supervisor's clock: the run deadline and the SIGTERM→SIGKILL grace are
 * both armed through it. Production arms wall-clock timers; a test that needs
 * the child to have reached a state BEFORE the deadline arms that one on the
 * state instead of betting on the child's start-up time.
 */
export type SuperviseTimer = (
  fire: () => void,
  ms: number,
  purpose: "deadline" | "kill",
) => { cancel: () => void };

const wallClockTimer: SuperviseTimer = (fire, ms) => {
  const handle = setTimeout(fire, ms);
  return { cancel: () => clearTimeout(handle) };
};

/** Forks are silent: raw DB/HTTP/fast-check diagnostics never become artifacts or CI logs. */
export async function supervise(
  request: Request,
  options: {
    worker?: string;
    cleanupWorker?: string;
    signal?: AbortSignal;
    timer?: SuperviseTimer;
  } = {},
) {
  const timer = options.timer ?? wallClockTimer;
  const started = performance.now(),
    key = `qs${randomBytes(6).toString("hex")}`;
  let record = initialRecord(request.config, request.executionSha, fc.__version);
  checkpoint(request.output, record);
  if (process.platform === "win32") {
    record.termination = "environment_error";
    checkpoint(request.output, record);
    return record;
  }
  const worker =
    options.worker ?? fileURLToPath(new URL("./quality-stateful-worker.ts", import.meta.url));
  const env = { ...process.env, MW_TEST_DB_KEY: key };
  let forced: "interrupted" | "budget_exhausted" | undefined;
  const runWorker = (module: string, cleanup: boolean, budgetMs: number) =>
    new Promise<number>((done) => {
      const child = fork(module, [], {
        env,
        detached: true,
        execArgv: ["--import", "tsx"],
        stdio: ["ignore", "ignore", "ignore", "ipc"],
      });
      const signalGroup = (signal: NodeJS.Signals) => {
        if (!child.pid) return;
        try {
          process.kill(-child.pid, signal);
        } catch {
          /* group already exited */
        }
      };
      let settled = false;
      let kill: ReturnType<SuperviseTimer> | undefined;
      const stop = () => {
        signalGroup("SIGTERM");
        kill ??= timer(
          () => signalGroup("SIGKILL"),
          cleanup ? 0 : request.config.cleanupMs / 2,
          "kill",
        );
      };
      const finish = (code: number) => {
        if (settled) return;
        settled = true;
        signalGroup("SIGKILL");
        deadline.cancel();
        kill?.cancel();
        options.signal?.removeEventListener("abort", abort);
        done(code);
      };
      const abort = () => {
        if (!cleanup) forced = "interrupted";
        stop();
      };
      const deadline = timer(
        () => {
          if (!cleanup) forced ??= "budget_exhausted";
          stop();
        },
        budgetMs,
        "deadline",
      );
      // Half the cleanup grace is reserved for this process to stop, half for namespace cleanup.

      child.once("error", () => finish(1));
      child.once("exit", (code) => finish(code ?? 1));
      child.send({ request, cleanup });
      if (cleanup) return;
      options.signal?.addEventListener("abort", abort, { once: true });
      if (options.signal?.aborted) abort();
    });
  const workerCode = await runWorker(
    worker,
    false,
    Math.max(1, request.config.timeoutMs - (performance.now() - started)),
  );
  try {
    record = campaignRecord.parse(JSON.parse(readFileSync(request.output, "utf8")));
  } catch {
    record.termination = "environment_error";
  }
  if (record.cleanupStartedAtMs !== null) {
    record.cleanupElapsedMs += Math.max(0, Date.now() - record.cleanupStartedAtMs);
    record.cleanupStartedAtMs = null;
  }
  const cleanupStarted = performance.now();
  const cleanupCode = await runWorker(
    options.cleanupWorker ?? worker,
    true,
    request.config.cleanupMs / 2,
  );
  record.cleanupElapsedMs += performance.now() - cleanupStarted;
  record.elapsedMs = performance.now() - started;
  if (forced) record.termination = forced;
  else if (workerCode !== 0 || cleanupCode !== 0 || record.termination === "running")
    record.termination = "environment_error";
  if (record.finding && record.shrink === "pending") record.shrink = "interrupted";
  checkpoint(request.output, record);
  return record;
}
export function parseCli(args: string[]) {
  const config: Record<string, unknown> = {};
  let output = "quality-stateful-results.json",
    replay: unknown;
  const numeric: Record<string, string> = {
    "--seed": "seed",
    "--trials": "trials",
    "--max-steps": "maxSteps",
    "--max-worlds": "maxWorlds",
    "--max-discards": "maxDiscards",
    "--timeout-ms": "timeoutMs",
    "--cleanup-ms": "cleanupMs",
  };
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i],
      value = args[i + 1];
    if (flag === undefined || value === undefined) throw new Error("invalid_input");
    if (flag === "--output") output = value;
    else if (flag === "--replay") {
      const input: unknown = JSON.parse(readFileSync(value, "utf8"));
      const envelope = campaignRecord.safeParse(input);
      replay = envelope.success ? (envelope.data.trace ?? input) : input;
    } else if (flag === "--path") config.path = value;
    else if (flag === "--command-path") config.commandPath = value;
    else if (numeric[flag]) config[numeric[flag]] = Number(value);
    else throw new Error("invalid_input");
  }
  return { config: campaignConfig.parse(config), output: resolve(output), replay };
}

async function main() {
  try {
    const parsed = parseCli(process.argv.slice(2));
    const executionSha = execFileSync("git", ["rev-parse", "HEAD"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const controller = new AbortController();
    process.once("SIGTERM", () => controller.abort());
    process.once("SIGINT", () => controller.abort());
    const record = await supervise({ ...parsed, executionSha }, { signal: controller.signal });
    process.stdout.write(
      `${JSON.stringify({ termination: record.termination, finding: record.finding, counts: record.counts })}\n`,
    );
    process.exitCode = record.termination === "passed" ? 0 : 1;
  } catch {
    process.stderr.write("quality-stateful: invalid input or unavailable runner\n");
    process.exitCode = 2;
  }
}
if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
)
  await main();
