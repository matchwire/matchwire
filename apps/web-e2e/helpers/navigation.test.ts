import { strict as assert } from "node:assert";
import { test } from "node:test";
import { gotoToleratingAbort, reloadToleratingAbort, retryUntilLanded } from "./navigation.ts";

/** How Playwright reports a navigation the Vite dev server shot down mid-flight. */
function abortError(): Error {
  return new Error("page.goto: net::ERR_ABORTED; maybe frame was detached?");
}

/** Fake goto/reload driven by a queue of outcomes (an Error to throw, or null to succeed). */
function fakeNavigator(outcomes: (Error | null)[]) {
  const calls: string[] = [];
  const next = (label: string): Promise<unknown> => {
    calls.push(label);
    const outcome = outcomes.shift();
    return outcome instanceof Error ? Promise.reject(outcome) : Promise.resolve(null);
  };
  return {
    calls,
    page: {
      goto: (url: string) => next(`goto ${url}`),
      reload: () => next("reload"),
    },
  };
}

test("gotoToleratingAbort retries aborted navigations and resolves once one succeeds", async () => {
  const { calls, page } = fakeNavigator([abortError(), abortError(), null]);
  await gotoToleratingAbort(page, "/org/ready");
  assert.deepEqual(calls, ["goto /org/ready", "goto /org/ready", "goto /org/ready"]);
});

test("gotoToleratingAbort rethrows a non-abort failure without retrying", async () => {
  const timeout = new Error("page.goto: Timeout 10000ms exceeded.");
  const { calls, page } = fakeNavigator([timeout, null]);
  await assert.rejects(gotoToleratingAbort(page, "/signin"), timeout);
  assert.deepEqual(calls, ["goto /signin"]);
});

test("gotoToleratingAbort throws the last abort once attempts are exhausted", async () => {
  const last = abortError();
  const { calls, page } = fakeNavigator([abortError(), abortError(), last, null]);
  await assert.rejects(gotoToleratingAbort(page, "/org/signin"), last);
  // The bounded default (3) held: the queued fourth (successful) call never ran.
  assert.deepEqual(calls, ["goto /org/signin", "goto /org/signin", "goto /org/signin"]);
});

test("reloadToleratingAbort retries an aborted reload the same way", async () => {
  const { calls, page } = fakeNavigator([abortError(), null]);
  await reloadToleratingAbort(page);
  assert.deepEqual(calls, ["reload", "reload"]);
});

/** Fake landing page: waitForURL outcomes queue (false = miss, true = landed). */
function fakeLandingPage(landings: boolean[]) {
  const waits: RegExp[] = [];
  return {
    waits,
    page: {
      waitForURL: (url: RegExp, _options?: { timeout?: number }) => {
        waits.push(url);
        return landings.shift() === true
          ? Promise.resolve()
          : Promise.reject(new Error("page.waitForURL: Timeout 5000ms exceeded."));
      },
    },
  };
}

test("retryUntilLanded lands on the first pass with a single walk and wait", async () => {
  const { waits, page } = fakeLandingPage([true]);
  let walkCount = 0;
  let asserted = 0;
  await retryUntilLanded(
    page,
    async () => {
      walkCount += 1;
    },
    /\/profile$/,
    {
      assertLanded: async () => {
        asserted += 1;
      },
    },
  );
  assert.equal(walkCount, 1);
  assert.equal(waits.length, 1);
  assert.equal(asserted, 0);
});

test("retryUntilLanded reruns the walk after a missed landing, then stops on success", async () => {
  const { waits, page } = fakeLandingPage([false, true]);
  let walkCount = 0;
  let asserted = 0;
  await retryUntilLanded(
    page,
    async () => {
      walkCount += 1;
    },
    /\/profile$/,
    {
      assertLanded: async () => {
        asserted += 1;
      },
    },
  );
  assert.equal(walkCount, 2);
  assert.equal(waits.length, 2);
  assert.equal(asserted, 0);
});

test("retryUntilLanded reruns the complete walk after a cold locator failure", async () => {
  const { waits, page } = fakeLandingPage([true]);
  let walkCount = 0;
  await retryUntilLanded(
    page,
    async () => {
      walkCount += 1;
      if (walkCount === 1) throw new Error("locator.fill: document was replaced");
    },
    /\/profile$/,
  );
  assert.equal(walkCount, 2);
  assert.equal(waits.length, 1);
});

test("retryUntilLanded rethrows the final walk failure after the bounded attempts", async () => {
  const { waits, page } = fakeLandingPage([]);
  const final = new Error("locator.fill: final cold document failure");
  let walkCount = 0;
  await assert.rejects(
    retryUntilLanded(
      page,
      async () => {
        walkCount += 1;
        if (walkCount === 3) throw final;
        throw new Error(`locator.fill: cold document failure ${walkCount}`);
      },
      /\/profile$/,
    ),
    final,
  );
  assert.equal(walkCount, 3);
  assert.equal(waits.length, 0);
});

test("retryUntilLanded falls through to the final assertion when attempts run out", async () => {
  const { waits, page } = fakeLandingPage([false, false, false, false]);
  let walkCount = 0;
  let asserted = 0;
  await retryUntilLanded(
    page,
    async () => {
      walkCount += 1;
    },
    /\/profile$/,
    {
      assertLanded: async () => {
        asserted += 1;
      },
    },
  );
  // The bounded default (3) held, and the final confirmation ran exactly once.
  assert.equal(walkCount, 3);
  assert.equal(waits.length, 3);
  assert.equal(asserted, 1);
});
