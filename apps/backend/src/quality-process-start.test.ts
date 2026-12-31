import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, expect, it, vi } from "vitest";

const children: EventEmitter[] = [];
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof import("node:child_process")>()),
  spawn: () => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() });
    children.push(child);
    return child;
  },
}));
const { startQualityBackend } = await import("./testing/quality-process");
const { startQualityDeliveryWorker } = await import("./testing/quality-delivery-process");

const CLONE = "postgresql://synthetic:synthetic-secret@127.0.0.1:1/mw_test_start_clone";
afterEach(() => {
  children.length = 0;
});

/** The rejection's own words and its cause's, as a failed test would print them. */
const refusal = (ready: Promise<unknown>) =>
  ready.then(
    () => undefined,
    (error: Error) => [error.message, (error.cause as Error | undefined)?.message],
  );

it.each([
  ["an exit code", [7, null], "exited with code 7 and signal null"],
  ["a signal", [null, "SIGKILL"], "exited with code null and signal SIGKILL"],
] as const)(
  "a backend that ends with %s before it is ready is unavailable, and the cause says how it ended",
  async (_name, ending, cause) => {
    const backend = startQualityBackend(CLONE, new AbortController().signal);
    children[0]?.emit("exit", ...ending);
    expect(await refusal(backend.ready)).toEqual(["quality backend unavailable", cause]);
  },
);

it("a backend that cannot be spawned, or answers out of shape, says which — never the clone's URL", async () => {
  const unspawned = startQualityBackend(CLONE, new AbortController().signal);
  children[0]?.emit("error", new Error(`spawn failed for ${CLONE}`));
  expect(await refusal(unspawned.ready)).toEqual([
    "quality backend unavailable",
    "spawn error: spawn failed for [url]",
  ]);
  const misshapen = startQualityBackend(CLONE, new AbortController().signal);
  children[1]?.emit("message", { port: "none" });
  expect(await refusal(misshapen.ready)).toEqual([
    "quality backend unavailable",
    "ready message out of shape",
  ]);
});

it("a delivery worker that ends before it is ready says how it ended, to its start and to a later drain", async () => {
  const worker = startQualityDeliveryWorker(
    CLONE,
    { mailPort: 1, webhookPort: 1 },
    new AbortController().signal,
  );
  children[0]?.emit("exit", 1, null);
  const said = ["quality delivery worker unavailable", "exited with code 1 and signal null"];
  expect(await refusal(worker.ready)).toEqual(said);
  expect(await refusal(worker.drain(["mail"]))).toEqual(said);
});
