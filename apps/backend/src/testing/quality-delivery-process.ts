import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { QUALITY_WEBHOOK_ORIGIN, type QualityDelivery } from "./quality-delivery-tasks";
import { childEnding, qualityProductArgs, qualityProductEnv } from "./quality-process";
import { failureReason } from "./quality-resources";

const DRAIN_TIMEOUT_MS = 30_000;

/**
 * The delivery world's worker: one child on the same clone, behind the same preload, that
 * drains named tasks of `DELIVERY_TASKS` when asked. `sms` holds the destination of every
 * line the product's log driver wrote; nothing else of the child's output is kept.
 */
export function startQualityDeliveryWorker(
  databaseUrl: string,
  delivery: QualityDelivery,
  signal: AbortSignal,
  detached = true,
) {
  const child = spawn(process.execPath, qualityProductArgs("./quality-delivery-worker.ts"), {
    env: {
      ...qualityProductEnv(databaseUrl, delivery),
      QUALITY_MAIL_SINK_PORT: String(delivery.mailPort),
      QUALITY_WEBHOOK_SINK_PORT: String(delivery.webhookPort),
      QUALITY_WEBHOOK_ORIGIN,
    },
    stdio: ["ignore", "pipe", "ignore", "ipc"],
    detached,
  });
  const sms: string[] = [];
  const waiting = new Map<number, (error?: Error) => void>();
  if (!child.stdout) throw new Error("quality delivery worker has no output");
  createInterface({ input: child.stdout }).on("line", (line) => {
    const to = /^sms:log to=("(?:[^"\\]|\\.)*") /.exec(line)?.[1];
    if (to !== undefined) sms.push(JSON.parse(to) as string);
    // A drain's answer follows its tasks' lines on this one stream.
    const answer = /^quality:drain (\d+) (ok|refused)$/.exec(line);
    if (answer)
      waiting.get(Number(answer[1]))?.(
        answer[2] === "ok" ? undefined : new Error("quality delivery drain refused"),
      );
  });
  // Set once the child has ended, so every later refusal says how.
  let ending: string | undefined;
  const unavailable = () =>
    new Error(
      "quality delivery worker unavailable",
      ending === undefined ? undefined : { cause: new Error(ending) },
    );
  let gone = false;
  let requests = 0;
  const ready = new Promise<void>((resolve, reject) => {
    const abort = () => reject(new Error("quality delivery worker deadline"));
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", (error) => {
      ending ??= `spawn error: ${failureReason(error)}`;
      reject(unavailable());
    });
    child.once("exit", (code, by) => {
      gone = true;
      ending ??= childEnding(code, by);
      reject(unavailable());
      for (const settle of waiting.values()) settle(unavailable());
    });
    child.on("message", (message) => {
      if ((message as { ready?: unknown }).ready !== true) return;
      signal.removeEventListener("abort", abort);
      if (signal.aborted) abort();
      else resolve();
    });
    if (signal.aborted) abort();
  });
  /** One pass over the queued jobs of the named tasks; rejects when the child does not answer. */
  const drain = (tasks: readonly string[]) =>
    new Promise<void>((resolve, reject) => {
      if (gone || !child.connected) return reject(unavailable());
      const id = requests++;
      // A drain that outlives its bound may still be running: the child is ended with it, so
      // no later reading races a delivery nobody is waiting for.
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        waiting.get(id)?.(unavailable());
      }, DRAIN_TIMEOUT_MS);
      const interrupted = () => waiting.get(id)?.(new Error("quality delivery worker deadline"));
      signal.addEventListener("abort", interrupted, { once: true });
      waiting.set(id, (error) => {
        waiting.delete(id);
        clearTimeout(timer);
        signal.removeEventListener("abort", interrupted);
        if (error) reject(error);
        else resolve();
      });
      child.send({ id, tasks }, (error) => {
        if (error) waiting.get(id)?.(unavailable());
      });
      if (signal.aborted) interrupted();
    });
  return { child, ready, drain, sms };
}
