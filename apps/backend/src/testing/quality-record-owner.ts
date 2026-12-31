import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import {
  readEvidence,
  summarizeReplay,
  unreplayableReason,
  type EvidenceRecord,
} from "./quality-admission";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { z } from "zod";
import { URL_MAX_LENGTH } from "@matchwire/schema";
import { fileURLToPath } from "node:url";
import { qualityDatabaseUrl, stopQualityProcess, stopQualityProcessGroup } from "./quality-process";
import { resultOf } from "./quality-record";

/** A finite standalone replay, including template initialization and owned-namespace cleanup. */
export async function runQualityReplay(
  input: unknown,
  executionSha: string,
  options: {
    databaseUrl: string;
    /** Trusted owned revision checkout; never taken from artifact content. */
    checkout?: string;
    /**
     * A template of this tree that is already built (`templateDatabaseName()`): the worker
     * clones it and replays no migration. Never beside `checkout`, whose migrations are its own.
     */
    template?: string;
    budgetMs?: number;
    checkpoint?: (record: EvidenceRecord) => Promise<void>;
    /** Privileged diagnostics for the caller's own namespace; never persisted. */
    onNamespace?: (prefix: string) => void;
    onBackend?: (pid: number) => void;
    onBrowser?: (pid: number, workerPid: number) => void;
    onBrowserStarting?: (workerPid: number) => void;
    /**
     * Bounds the replay stage the same way the budget timer does (`budget_stop`,
     * the last checkpoint's record kept, cleanup still run); the cleanup stage
     * never reads it.
     */
    signal?: AbortSignal;
  },
) {
  const record = readEvidence(input);
  const budgetMs = options.budgetMs ?? 180000;
  if (!Number.isInteger(budgetMs) || budgetMs < 1 || budgetMs > 1800000)
    throw new Error("invalid replay budget");
  if (options.checkout && options.template) throw new Error("a checkout builds its own template");
  // The original already says the replay cannot run: no worker, namespace or browser starts.
  if (unreplayableReason(record))
    return { verdict: "incomplete", termination: "unmeasured", cleanup: "passed" };
  const base = qualityDatabaseUrl(options.databaseUrl);
  base.searchParams.set("connectionTimeoutMillis", "5000");
  base.searchParams.set("statement_timeout", "30000");
  const env = {
    PATH: process.env.PATH ?? "",
    NODE_ENV: "test",
    DATABASE_URL: base.toString(),
    MW_TEST_DB_KEY: `qr${randomBytes(6).toString("hex")}`,
    ...(options.template ? { MW_TEST_DB_TEMPLATE: options.template } : {}),
  };
  options.onNamespace?.(`mw_test_${env.MW_TEST_DB_KEY}_`);
  const worker = options.checkout
    ? join(options.checkout, "apps/backend/src/testing/quality-record-worker.ts")
    : fileURLToPath(new URL("./quality-record-worker.ts", import.meta.url));
  const require = createRequire(worker);
  const temporary =
    record.schemaVersion === 2 ? undefined : mkdtempSync(join(tmpdir(), "quality-surface-replay-"));
  let latest: EvidenceRecord | undefined;
  let result: Record<string, unknown> | undefined;
  let expired = false;
  let worldClean = true;
  const browserGroups = new Set<number>();
  const browserLaunches: Promise<{ kill(): Promise<void> }>[] = [];
  const runWorker = async (mode: "replay" | "cleanup", limit: number) => {
    const child = spawn(process.execPath, ["--import", require.resolve("tsx"), worker, mode], {
      env: {
        ...env,
        ...(temporary
          ? {
              MW_QUALITY_REPLAY_TEMP: temporary,
              ...(options.checkout
                ? { PLAYWRIGHT_BROWSERS_PATH: join(options.checkout, ".quality-browsers") }
                : {}),
            }
          : {}),
      },
      cwd: options.checkout,
      detached: true,
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const childSettled = new Promise<boolean>((resolve) => {
      child.once("error", () => resolve(false));
      child.once("exit", (code) => resolve(code === 0));
    });
    let closing = false;
    let ready = false;
    let readyTimer: ReturnType<typeof setTimeout> | undefined;
    if (mode === "replay") {
      child.on("message", async (message: unknown) => {
        try {
          if (!message || typeof message !== "object") return;
          if (temporary && "ready" in message) {
            if (closing || ready || message.ready !== "parent-browser-v1")
              throw new Error("unsupported-browser-owner");
            ready = true;
            clearTimeout(readyTimer);
            child.send({ record, executionSha, budgetMs: limit }, () => {});
          }
          if ("launchBrowser" in message) {
            if (!ready || closing || browserLaunches.length !== 0 || !child.pid)
              throw new Error("browser-owner-closed");
            const launch = z
              .strictObject({
                proxy: z.strictObject({
                  server: z.url().max(URL_MAX_LENGTH),
                  bypass: z.literal("<-loopback>"),
                }),
                timeout: z.number().positive(),
              })
              .parse(message.launchBrowser);
            const proxy = new URL(launch.proxy.server);
            if (proxy.protocol !== "http:" || proxy.hostname !== "127.0.0.1")
              throw new Error("invalid-browser-proxy");
            const webRequire = createRequire(
              join(
                options.checkout ?? fileURLToPath(new URL("../../../..", import.meta.url)),
                "apps/web-e2e/package.json",
              ),
            );
            const workerPid = child.pid;
            const acquiring = (async () => {
              // The pinned public SDK reads its directory during synchronous initialization.
              const chromium = (() => {
                const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
                try {
                  if (options.checkout)
                    process.env.PLAYWRIGHT_BROWSERS_PATH = join(
                      options.checkout,
                      ".quality-browsers",
                    );
                  return webRequire("quality-playwright").chromium;
                } finally {
                  if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
                  else process.env.PLAYWRIGHT_BROWSERS_PATH = previous;
                }
              })();
              const server = await chromium.launchServer({
                ...launch,
                timeout: Math.min(30000, launch.timeout),
                host: "127.0.0.1",
              });
              const pid = server.process().pid;
              if (!pid) {
                await server.kill();
                throw new Error("missing-browser-pid");
              }
              browserGroups.add(pid);
              try {
                options.onBrowser?.(pid, workerPid);
                if (!closing) child.send({ browserEndpoint: server.wsEndpoint() }, () => {});
                return server;
              } catch (error) {
                await server.kill();
                throw error;
              }
            })();
            browserLaunches.push(acquiring);
            options.onBrowserStarting?.(workerPid);
            await acquiring;
          }
          if (
            "backendPid" in message &&
            typeof message.backendPid === "number" &&
            Number.isSafeInteger(message.backendPid) &&
            message.backendPid > 0
          )
            options.onBackend?.(message.backendPid);
          if ("checkpoint" in message && typeof message.checkpoint === "string") {
            latest = readEvidence(JSON.parse(message.checkpoint));
            await options.checkpoint?.(latest);
            child.send({ saved: true }, () => {});
          }
          if (
            "result" in message &&
            message.result &&
            typeof message.result === "object" &&
            "record" in message.result
          ) {
            if (temporary && (!ready || browserGroups.size !== 1))
              throw new Error("unowned-browser-result");
            if ("cleanup" in message.result && message.result.cleanup === "failed")
              worldClean = false;
            latest = readEvidence(message.result.record);
            const summary = summarizeReplay(record, message.result, executionSha);
            result = {
              ...message.result,
              ...(latest.schemaVersion === 2
                ? resultOf(latest)
                : {
                    termination: latest.termination,
                    verdict:
                      summary.status === "passed"
                        ? "passed"
                        : summary.status === "violation"
                          ? "contract_violation"
                          : "incomplete",
                  }),
            };
          }
        } catch {
          result = { verdict: "incomplete", termination: "recording_error" };
          child.send({ saved: false, browserError: true }, () => {});
        }
      });
      if (!temporary) child.send({ record, executionSha, budgetMs: limit }, () => {});
    }
    let stopping: Promise<void> | undefined;
    let stopped!: (value: boolean) => void;
    const stopSettled = new Promise<boolean>((resolve) => {
      stopped = resolve;
    });
    const stop = () => {
      if (stopping) return;
      if (mode === "replay") expired = true;
      stopping = stopQualityProcess(child);
      void stopping.then(
        () => stopped(false),
        () => stopped(false),
      );
    };
    const timer = setTimeout(stop, limit);
    if (mode === "replay" && temporary) readyTimer = setTimeout(stop, Math.min(5000, limit));
    const signal = mode === "replay" ? options.signal : undefined;
    if (signal?.aborted) stop();
    else signal?.addEventListener("abort", stop, { once: true });
    try {
      return await Promise.race([childSettled, stopSettled]);
    } finally {
      closing = true;
      clearTimeout(timer);
      clearTimeout(readyTimer);
      signal?.removeEventListener("abort", stop);
      await (stopping ?? stopQualityProcess(child));
      if (mode === "replay") {
        for (const acquiring of browserLaunches) {
          const server = await acquiring.catch(() => undefined);
          if (server) await server.kill();
        }
        for (const pid of browserGroups) await stopQualityProcessGroup(pid);
        browserGroups.clear();
      }
    }
  };
  let completed = false;
  let processClean = true;
  try {
    completed = await runWorker("replay", budgetMs);
  } catch {
    processClean = false;
  }
  if (!completed || expired || !result) {
    const termination = expired
      ? "budget_stop"
      : result?.termination === "recording_error"
        ? "recording_error"
        : "environment_error";
    if (latest) {
      if (latest.schemaVersion === 2) latest.termination = termination;
      result = {
        ...(latest.schemaVersion === 2 ? resultOf(latest) : { verdict: "incomplete" }),
        termination,
        record: latest,
      };
    } else result = { verdict: "incomplete", termination };
  }
  const namespaceClean = await runWorker("cleanup", 30000).catch(() => false);
  try {
    if (temporary) rmSync(temporary, { recursive: true, force: true });
  } catch {
    processClean = false;
  }
  const clean = processClean && namespaceClean && worldClean && result.cleanup !== "failed";
  result.cleanup = clean ? "passed" : "failed";
  if (!clean && result.verdict === "passed") result.verdict = "incomplete";
  return result;
}
