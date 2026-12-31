import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium, type Page } from "quality-playwright";
import { QualityBrowserOwner } from "../helpers/quality-browser-owner.ts";
import { openUiBoundary } from "../helpers/quality-ui-boundary.ts";
import { uiRecording, observeUiResult } from "../helpers/quality-ui-runtime.ts";
import { newUiRecord, readUiRecord, type UiRecord } from "../helpers/quality-ui-record.ts";

function target(value: unknown): string {
  const node = value as {
    role?: string;
    target?: string;
    children?: unknown[];
    screen?: unknown[];
  };
  if (node.role === "checkbox" && node.target) return node.target;
  return (node.children ?? node.screen ?? []).map(target).find(Boolean) ?? "";
}

test("one UI response includes the separately counted and recorded post-action observation", async () => {
  const root = await mkdtemp(join(tmpdir(), "ui-response-"));
  const server = createServer((_request, response) =>
    response
      .setHeader("Content-Type", "text/html")
      .end('<main><input type="checkbox" aria-label="Choose"></main>'),
  );
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  let source: UiRecord | undefined;
  try {
    for (const mode of ["normal", "budget", "record", "secret", "mutation", "replay"]) {
      const output = join(root, mode),
        store = join(root, `${mode}-store`);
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
      let budget = 100,
        fault = false;
      try {
        const lane = await owner.startBrowserWith<Page>(origin, (options) =>
          chromium.launch(options),
        );
        const page = await lane.page();
        await page.goto(origin);
        boundary = await openUiBoundary(page, {
          origin,
          thread: mode,
          output,
          secrets: ["synthetic-secret"],
          beforeCall: (kind) => {
            assert.ok(budget-- > 0, "budget_stop");
            record.consumption[kind === "actor" ? "actorCalls" : "locatorCalls"]++;
          },
        });
        const session = { boundary };
        const recorder = uiRecording(record, store, []);
        const respond = async (name: string, args: Record<string, unknown>) => {
          const result = await recorder.perform(session, name, args);
          if (fault && "status" in result && result.status === "acknowledged") {
            if (mode === "record") await writeFile(join(store, "ui-record.json"), "corrupted");
            if (mode === "secret")
              await page.getByRole("main").evaluate((node) => node.append("synthetic-secret"));
          }
          return observeUiResult(recorder, session, result);
        };
        if (mode === "replay") {
          assert.ok(source);
          for (const operation of source.operations) {
            const result = await boundary.execute(operation.action);
            assert.deepEqual(result.observation, operation.observation);
          }
          assert.equal(await page.getByRole("checkbox").isChecked(), false);
          continue;
        }
        const initial = await respond("browser_snapshot", {});
        assert.equal(record.operations.length, 1);
        const token = target(initial);
        assert.ok(token);
        fault = true;
        if (mode === "mutation") {
          await assert.rejects(respond("browser_click", { target: "unknown" }));
          assert.equal(record.operations.length, 1);
          assert.equal(record.consumption.actorCalls, 1);
          assert.equal(await page.getByRole("checkbox").isChecked(), false);
          continue;
        }
        if (mode === "budget") budget = 2; // target locator and mutation; no snapshot allowance
        if (mode !== "normal") {
          await assert.rejects(respond("browser_click", { target: token }));
          assert.equal(await page.getByRole("checkbox").isChecked(), true);
          const calls = record.consumption.actorCalls;
          await assert.rejects(respond("browser_snapshot", {}), /already stopped/);
          assert.equal(record.consumption.actorCalls, calls);
          assert.equal(
            record.operations.filter((op) => op.action.tool === "browser_click").length,
            1,
          );
          continue;
        }
        const fresh = await respond("browser_click", { target: token });
        assert.ok("screen" in fresh);
        assert.equal(record.operations.length, 3);
        assert.equal(record.consumption.actorCalls, 3);
        assert.equal(await page.getByRole("checkbox").isChecked(), true);
        const next = target(fresh);
        assert.ok(next && next !== token);
        await respond("browser_click", { target: next });
        assert.equal(await page.getByRole("checkbox").isChecked(), false);
        const count = record.operations.length;
        const refused = await respond("browser_click", { target: token });
        assert.ok("status" in refused && refused.status === "refused");
        assert.equal(record.operations.length, count + 1);
        assert.equal(record.consumption.actorCalls, record.operations.length);
        source = structuredClone(readUiRecord(record));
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
