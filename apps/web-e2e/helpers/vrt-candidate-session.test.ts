import { strict as assert } from "node:assert";
import { test } from "node:test";
import type { Browser } from "@playwright/test";
import { captureCandidateSession } from "../global-setup.vrt.ts";

interface Step {
  // The destination when the form is submitted and when /signin is reopened can differ.
  afterSubmit?: string;
  onEntry?: string;
}

function candidate(steps: Step[]) {
  const calls: string[] = [];
  const browser = {
    async newContext({ baseURL }: { baseURL: string }) {
      let url = "";
      let step: Step = {};
      let primed = false;
      const page = {
        async goto(path: string) {
          if (primed) step = steps.shift() ?? step;
          url = new URL(step.onEntry ?? path, baseURL).href;
        },
        async reload() {
          primed = true;
        },
        url: () => url,
        getByTestId: (id: string) => ({
          async fill() {
            if (url !== `${baseURL}/signin`) throw new Error(`Missing ${id}`);
          },
          async evaluate(submit: (button: { form: { submit(): void } }) => void) {
            submit({
              form: {
                submit() {
                  calls.push("submit");
                  url = new URL(step.afterSubmit ?? "/signin", baseURL).href;
                },
              },
            });
          },
        }),
        async waitForURL(landing: RegExp) {
          calls.push("wait");
          if (!landing.test(url)) throw new Error("Landing wait expired");
        },
      };
      return {
        newPage: async () => page,
        async storageState() {
          calls.push("save");
        },
        async close() {},
      };
    },
  } as unknown as Browser;
  // The final Playwright matcher needs a real page. Record its fallback instead.
  const run = () =>
    captureCandidateSession(browser, "candidate@example.test", "unused", async () => {
      throw new Error("Final URL check failed");
    });
  return { calls, run };
}

for (const destination of ["/", "/profile"]) {
  test(`a late redirect to ${destination} confirms the first submission`, async () => {
    const { calls, run } = candidate([{}, { onEntry: destination }]);
    await run();
    assert.deepEqual(calls, ["submit", "wait", "wait", "save"]);
  });
}

test("a lost submission leaves the form available for a second submission", async () => {
  const { calls, run } = candidate([{}, { afterSubmit: "/" }]);
  await run();
  assert.deepEqual(calls, ["submit", "wait", "submit", "wait", "save"]);
});

test("a persistent sign-in form exhausts the attempts without saving", async () => {
  const { calls, run } = candidate([]);
  await assert.rejects(run(), /Final URL check failed/);
  assert.deepEqual(calls, ["submit", "wait", "submit", "wait", "submit", "wait"]);
});

test("a redirect before the first submission cannot establish the fixture session", async () => {
  const { calls, run } = candidate([{ onEntry: "/" }]);
  await assert.rejects(run(), /Unexpected destination/);
  assert.deepEqual(calls, []);
});

for (const destination of [
  "/org/profile",
  "https://other.example.test/",
  "/signin?returnTo=/profile",
]) {
  test(`a candidate cannot land on ${destination} after submitting or on retry`, async () => {
    const { calls, run } = candidate([{ afterSubmit: destination }, { onEntry: destination }]);
    await assert.rejects(run(), /Unexpected destination/);
    assert.deepEqual(calls, ["submit", "wait"]);
  });
}
