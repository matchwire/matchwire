import { strict as assert } from "node:assert";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import type { Page, Request } from "@playwright/test";
import {
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  type TabMoveCounts,
} from "./tab-moves.ts";

function driver() {
  const events = new EventEmitter();
  const counts: TabMoveCounts = {
    scrims: 0,
    pending: 0,
    busy: 0,
    disabledWhileBusy: 0,
    underlineFirst: 0,
    pendingBoxes: [],
    slowestLensReadMs: 0,
  };
  // Browser counters are supplied separately from the real helper's driver events.
  const page = {
    url: () => "http://test.invalid/decisions",
    on: events.on.bind(events),
    evaluate: async (_callback: unknown, argument?: unknown) => {
      if (argument !== undefined) counts.pending = 0;
      return { ...counts };
    },
  } as unknown as Page;
  const request = (
    responseEnd: number,
    path = "/decisions.data?tab=slot",
    errorText: string | null = null,
    responseStart = 0,
  ) => {
    const read = {
      url: () => `http://test.invalid${path}`,
      timing: () => ({ responseEnd, responseStart }),
      failure: () => (errorText === null ? null : { errorText }),
    } as Request;
    events.emit("request", read);
    return read;
  };
  return { page, counts, request, events };
}

test("waits for the third slow read instead of declaring the completed fast subset under budget", async () => {
  const { page, counts, request, events } = driver();
  await installTabMoveObservers(page);
  for (const duration of [120.356, 135.876]) events.emit("requestfinished", request(duration));
  const slow = request(385.191);
  counts.pending = 1;
  let returned = false;
  const result = readTabMoveCounts(page).then((value) => {
    returned = true;
    return value;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(returned, false);
  events.emit("requestfinished", slow);
  const measured = await result;
  assert.equal(measured?.slowestLensReadMs, 385.191);
  assert.equal(measured?.pending, 1);
  expectNoPendingUnderBudget(measured);
});

test("a fully measured fast control still rejects a pending face, including after reset", async () => {
  const { page, counts, request, events } = driver();
  await installTabMoveObservers(page);
  events.emit("requestfinished", request(385.191));
  await readTabMoveCounts(page);
  await resetTabMoveCounts(page);
  for (const duration of [120.356, 135.876, 140]) events.emit("requestfinished", request(duration));
  counts.pending = 1;
  const measured = await readTabMoveCounts(page);
  assert.equal(measured?.slowestLensReadMs, 140);
  assert.throws(() => expectNoPendingUnderBudget(measured));
  counts.pending = 0;
  expectNoPendingUnderBudget(await readTabMoveCounts(page));
});

for (const outcome of ["failed", "missing", "nonfinite"] as const) {
  test(`an ${outcome} read never becomes a zero-duration successful sample`, async () => {
    const { page, request, events } = driver();
    await installTabMoveObservers(page);
    events.emit("requestfinished", request(120));
    const read = request(outcome === "nonfinite" ? Number.NaN : -1);
    events.emit(outcome === "failed" ? "requestfailed" : "requestfinished", read);
    await assert.rejects(readTabMoveCounts(page), /measured terminal timing/);
  });
}

test("no observer or no measured lens read is not a zero-duration round", async () => {
  const { page, request, events } = driver();
  await assert.rejects(readTabMoveCounts(page), /not installed/);
  await installTabMoveObservers(page);
  events.emit("requestfinished", request(10, "/unrelated.data"));
  await assert.rejects(readTabMoveCounts(page), /No completed lens read/);
});

test("reset waits for the previous round's read before discarding its timing", async () => {
  const { page, request, events } = driver();
  await installTabMoveObservers(page);
  const previous = request(385.191);
  let reset = false;
  const resetting = resetTabMoveCounts(page).then(() => {
    reset = true;
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(reset, false);
  events.emit("requestfinished", previous);
  await resetting;
  events.emit("requestfinished", request(100));
  assert.equal((await readTabMoveCounts(page))?.slowestLensReadMs, 100);
});

for (const duration of [18.73, 385.191]) {
  test(`a landed HTTP 200 stream canceled at ${duration}ms retains its measured duration`, async () => {
    const { page, counts, request, events } = driver();
    await installTabMoveObservers(page);
    const canceled = request(duration, "/decisions.data?tab=slot", "net::ERR_ABORTED", 17.588);
    events.emit("response", { request: () => canceled, status: () => 200 });
    events.emit("requestfailed", canceled);
    const measured = await readTabMoveCounts(page);
    assert.equal(measured?.slowestLensReadMs, duration);
    assert.ok(measured);
    counts.pending = 1;
    if (duration < 150)
      assert.throws(() => expectNoPendingUnderBudget({ ...measured, pending: 1 }));
    else expectNoPendingUnderBudget({ ...measured, pending: 1 });
  });
}

for (const rejected of [
  "no-response",
  "http-error",
  "network-error",
  "unknown-time",
  "inverted-time",
]) {
  test(`a ${rejected} terminal read is not treated as a measured cancellation`, async () => {
    const { page, request, events } = driver();
    await installTabMoveObservers(page);
    const failed = request(
      rejected === "unknown-time" ? -1 : 18.73,
      "/decisions.data?tab=slot",
      rejected === "network-error" ? "net::ERR_CONNECTION_RESET" : "net::ERR_ABORTED",
      rejected === "inverted-time" ? 20 : 17.588,
    );
    if (rejected !== "no-response")
      events.emit("response", {
        request: () => failed,
        status: () => (rejected === "http-error" ? 500 : 200),
      });
    events.emit("requestfailed", failed);
    await assert.rejects(readTabMoveCounts(page), /measured terminal timing/);
  });
}
