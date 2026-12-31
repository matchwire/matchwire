import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "quality-playwright";
import { QualityBrowserOwner } from "../helpers/quality-browser-owner.ts";
import { openUiBoundary } from "../helpers/quality-ui-boundary.ts";
import { uiRecording } from "../helpers/quality-ui-runtime.ts";
import { newUiRecord, readUiRecord, type UiRecord } from "../helpers/quality-ui-record.ts";

const target = (value: unknown): string => {
  const view = value as {
    role?: string;
    target?: string;
    children?: unknown[];
    screen?: unknown[];
  };
  if (view.role === "checkbox" && view.target) return view.target;
  for (const child of view.children ?? view.screen ?? []) {
    const found = target(child);
    if (found) return found;
  }
  return "";
};

test("owned stale targets are recorded as unexecuted refusals and recover only through a fresh snapshot", async () => {
  const root = await mkdtemp(join(tmpdir(), "ui-stale-"));
  const server = createServer((_request, response) =>
    response
      .setHeader("Content-Type", "text/html")
      .end('<main><input type="checkbox" aria-label="Choose"></main>'),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  let source: UiRecord | undefined,
    oldToken = "";
  try {
    for (const world of ["first", "fresh"]) {
      const output = join(root, world),
        store = join(root, `${world}-store`);
      await mkdir(output);
      await mkdir(store);
      const owner = new QualityBrowserOwner({
        deadline: Date.now() + 60000,
        signal: new AbortController().signal,
        locale: "en-US",
        timezoneId: "Asia/Tokyo",
      });
      let boundary: Awaited<ReturnType<typeof openUiBoundary>> | undefined;
      const record = newUiRecord({
        trialId: randomUUID(),
        sourceSha: "a".repeat(40),
        executionSha: "b".repeat(40),
        purpose: "Consider a choice",
        fixture: {
          version: "party-world-1",
          variant: "chat",
          seed: 1,
          clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
        },
      });
      let budget = 100;
      try {
        const lane = await owner.startBrowserWith<Page>(origin, (options) =>
          chromium.launch(options),
        );
        const page = await lane.page();
        await page.goto(origin);
        boundary = await openUiBoundary(page, {
          origin,
          thread: world,
          output,
          secrets: ["synthetic-secret"],
          beforeCall: (kind) => {
            assert.ok(budget-- > 0, "budget_stop");
            record.consumption[kind === "actor" ? "actorCalls" : "locatorCalls"]++;
          },
        });
        const recorder = uiRecording(record, store, []);
        const snapshot = await recorder.perform({ boundary }, "browser_snapshot", {});
        const token = target(snapshot);
        assert.ok(token);
        await recorder.perform({ boundary }, "browser_navigate", { url: "/decisions" });
        if (world === "fresh") {
          const before = record.consumption.actorCalls;
          await assert.rejects(boundary.prepare("browser_click", { target: oldToken }));
          const forged = structuredClone(source!.operations[2]!.action);
          assert.ok(forged.refusal);
          forged.refusal.index = 999999;
          await assert.rejects(boundary.execute(forged));
          forged.refusal.index = 0;
          forged.refusal.snapshot = 2;
          await assert.rejects(boundary.execute(forged));
          assert.equal(record.consumption.actorCalls, before);
          const replayed = await boundary.execute(source!.operations[2]!.action);
          assert.deepEqual(replayed.observation, source!.operations[2]!.observation);
        } else {
          oldToken = token;
          const before = record.consumption.actorCalls;
          const refused = await recorder.perform({ boundary }, "browser_click", { target: token });
          assert.ok("status" in refused && "executed" in refused);
          assert.equal(refused.status, "refused");
          assert.equal(refused.executed, false);
          assert.equal(record.consumption.actorCalls, before + 1);
          assert.equal(record.operations.length, record.consumption.actorCalls);
          assert.equal(await page.getByRole("checkbox").isChecked(), false);
          source = structuredClone(readUiRecord(record));
          for (const mutate of [
            (r: UiRecord) => {
              r.operations[2]!.action.refusal!.snapshot = 2;
            },
            (r: UiRecord) => {
              r.operations[2]!.observation = { path: "/decisions", status: "acknowledged" };
            },
            (r: UiRecord) => {
              delete r.operations[2]!.action.refusal;
            },
          ]) {
            const forged = structuredClone(source);
            mutate(forged);
            assert.throws(() => readUiRecord(forged));
          }
        }
        const fresh = await boundary.execute({ tool: "browser_snapshot", args: {} });
        const action = await boundary.prepare("browser_click", { target: target(fresh.model) });
        assert.equal(action.refusal, undefined);
        await boundary.execute(action);
        assert.equal(await page.getByRole("checkbox").isChecked(), true);
        if (world === "fresh") {
          budget = 0;
          await assert.rejects(boundary.execute(source!.operations[2]!.action), /budget_stop/);
          assert.equal(await page.getByRole("checkbox").isChecked(), true);
        }
      } finally {
        await boundary?.close();
        assert.equal(await owner.close(), true);
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    await rm(root, { recursive: true, force: true });
  }
});
