import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { Page } from "quality-playwright";
import { newQualityRecord, recordSchema } from "../../backend/src/testing/quality-record.ts";
import {
  actorCaptures,
  actorChecks,
  bindActorArguments,
} from "../../backend/src/testing/quality-actor-relay.ts";
import { recordingSession } from "../../backend/src/testing/quality-record-runtime.ts";
import { expectedUiBody, newUiRecord } from "../helpers/quality-ui-record.ts";
import { readMixedRecord, type MixedRecord } from "../helpers/quality-mixed-record.ts";
import { uiRecording, observeUiResult, checkUiMessage } from "../helpers/quality-ui-runtime.ts";
import { qualityDatabaseUrl } from "../../backend/src/testing/quality-process.ts";

test("company MCP proposal, candidate UI response and company confirmation replay in one fresh world", {
  timeout: 360000,
}, async () => {
  process.env.DATABASE_URL = qualityDatabaseUrl(process.env.DATABASE_URL ?? "").toString();
  const root = await mkdtemp(join(tmpdir(), "mixed-test-"));
  process.env.MW_TEST_DB_KEY = `mixed${createHash("sha256").update(root).digest("hex").slice(0, 10)}`;
  const { buildTemplateDatabase, dropTestDatabases } = await import("@matchwire/db/testing");
  const { createPartyWorld } = await import("../../backend/src/testing/quality-party-world.ts");
  const { openUiSession } = await import("../helpers/quality-ui-session.ts");
  const { replayMixedTrial, mixedUiBinding } = await import("../helpers/quality-mixed-run.ts");
  let world: Awaited<ReturnType<typeof createPartyWorld>> | undefined;
  let ui: Awaited<ReturnType<typeof openUiSession>> | undefined;
  const store = join(root, "store"),
    temporary = join(root, "private");
  await mkdir(store);
  await mkdir(temporary);
  const options = {
    seed: 7,
    sourceSha: "a".repeat(40),
    executionSha: "a".repeat(40),
    deadline: Date.now() + 210000,
    signal: new AbortController().signal,
    temporary,
  };
  try {
    await buildTemplateDatabase();
    world = await createPartyWorld({ ...options, variant: "chat" });
    const fixture = recordSchema.shape.fixture.parse({
      version: world.metadata.fixtureVersion,
      variant: "chat",
      seed: 7,
      clock: world.metadata.clock,
    });
    const mcp = newQualityRecord({
      sourceSha: options.sourceSha,
      executionSha: options.executionSha,
      fixture,
      run: { id: "local", attempt: 1, job: "mixed" },
      runtime: { name: "test", model: null, usage: { kind: "unknown" } },
      purpose: "Arrange an interview",
      // As the mixed run records it: what this world's seeding left unexamined.
      untested: world.metadata.untested,
    });
    const record = newUiRecord({
      sourceSha: options.sourceSha,
      executionSha: options.executionSha,
      fixture,
      trialId: randomUUID(),
      purpose: "Consider the interview",
    });
    const mixed: MixedRecord = {
      schemaVersion: "mixed-1",
      trialId: record.trialId,
      mcp,
      ui: record,
      order: [],
      termination: "running",
      cleanup: "pending",
    };
    const recorded = recordingSession(world, mcp, async () => {
      if (mixed.order.filter((op) => op.surface === "mcp").length < mcp.operations.length)
        mixed.order.push({ surface: "mcp", index: mcp.operations.length - 1 });
    });
    let page: Page | undefined;
    ui = await openUiSession({
      ...options,
      world,
      beforeCall: (kind) => {
        record.consumption[kind === "actor" ? "actorCalls" : "locatorCalls"]++;
      },
      afterSignin: async (p) => {
        page = p;
      },
    });
    assert.equal(ui.identity.database, world.owner.database.url);
    const perform = async (tool: string, args: Record<string, unknown>) => {
      const bound = bindActorArguments(args, recorded.refs);
      return recorded.perform(
        {
          actor: "S1",
          tool,
          ...bound,
          captures: [],
          expect: "success",
          checks: actorChecks(tool, args),
        },
        (content, refs) => actorCaptures(tool, content, refs),
      );
    };
    // 10:00 in Tokyo on this weekday next week: a replay's later clock never pushes the block
    // across midnight, where the calendar would draw it as one button per day.
    const nextWeek = new Date(Date.now() + 7 * 86400000 + 9 * 3600000);
    const startsAt = new Date(
      Date.UTC(nextWeek.getUTCFullYear(), nextWeek.getUTCMonth(), nextWeek.getUTCDate(), 1),
    );
    const proposed = await perform("propose_conversation_interview_slot", {
      personId: world.owner.refs.get("C1"),
      jobId: world.owner.refs.get("A"),
      startsAt: startsAt.toISOString(),
      endsAt: new Date(startsAt.getTime() + 3600000).toISOString(),
    });
    assert.equal(proposed?.isError, undefined);
    const slot = [...recorded.refs].find(([, value]) => value.kind === "slot");
    assert.ok(slot);
    let binding: Awaited<ReturnType<typeof mixedUiBinding>> = {};
    const recorder = uiRecording(
      record,
      store,
      ui.secrets,
      () => {
        if (mixed.order.filter((op) => op.surface === "ui").length < record.operations.length)
          mixed.order.push({
            surface: "ui",
            index: record.operations.length - 1,
            ...structuredClone(binding),
          });
      },
      async (action) => {
        assert.ok(ui);
        binding = {};
        binding = await mixedUiBinding(ui.boundary, action, recorded.refs);
      },
    );
    assert.ok(page);
    const find = (value: unknown, role: string, name: string): string[] => {
      if (!value || typeof value !== "object") return [];
      const node = value as {
        role?: string;
        name?: string;
        target?: string;
        children?: unknown[];
        screen?: unknown[];
      };
      return [
        ...(node.role === role && node.name === name && node.target ? [node.target] : []),
        ...(node.children ?? node.screen ?? []).flatMap((child) => find(child, role, name)),
      ];
    };
    const initial = await recorder.perform(ui, "browser_snapshot", {});
    const oldTargets = find(initial, "link", "Calendar");
    assert.equal(oldTargets.length, 1);
    await recorder.perform(ui, "browser_navigate", {
      url: `/engagements/${world.owner.refs.get("A")}`,
    });
    const beforeRefusal = record.consumption.actorCalls;
    const currentUrl = page.url();
    const refused = await recorder.perform(ui, "browser_click", { target: oldTargets[0] });
    assert.ok("status" in refused && "executed" in refused);
    assert.equal(refused.status, "refused");
    assert.equal(refused.executed, false);
    assert.equal(page.url(), currentUrl);
    assert.equal(record.consumption.actorCalls, beforeRefusal + 1);
    for (const name of ["Skip to content", "Calendar", "Reports", "Add to your profile"]) {
      if (name === "Skip to content")
        await recorder.perform(ui, "browser_press_key", { key: "Tab" });
      const before = await recorder.perform(ui, "browser_snapshot", {});
      const links = find(before, "link", name);
      assert.equal(links.length, 1);
      await recorder.perform(ui, "browser_click", { target: links[0] });
      await recorder.perform(ui, "browser_snapshot", {});
      await recorder.perform(ui, "browser_navigate", {
        url: `/engagements/${world.owner.refs.get("A")}`,
      });
    }
    const roundTripLocation = async (expected: string) => {
      assert.ok(ui);
      const observed = await recorder.perform(ui, "browser_snapshot", {});
      assert.ok("path" in observed);
      assert.equal(observed.path, expected);
      await recorder.perform(ui, "browser_navigate", { url: observed.path });
    };
    await roundTripLocation("/engagements/{job}");
    const engagement = await recorder.perform(ui, "browser_snapshot", {});
    const decisions = find(engagement, "link", "Answer from your decisions");
    assert.equal(decisions.length, 1);
    await recorder.perform(ui, "browser_click", { target: decisions[0] });
    const clickLink = async (name: string) => {
      assert.ok(ui);
      const screen = await recorder.perform(ui, "browser_snapshot", {});
      const links = find(screen, "link", name);
      assert.equal(links.length, 1, name);
      await recorder.perform(ui, "browser_click", { target: links[0] });
    };
    // The proposed slot sits a week ahead; its calendar block is named by the time a replay moves.
    await recorder.perform(ui, "browser_navigate", { url: "/calendar" });
    const week = await recorder.perform(ui, "browser_snapshot", {});
    const next = find(week, "button", "Next");
    assert.equal(next.length, 1);
    await recorder.perform(ui, "browser_click", { target: next[0] });
    const blockName = await page
      .getByTestId(`availability-block-interview-${slot[1].value}`)
      .getAttribute("aria-label");
    assert.ok(blockName);
    const calendar = await recorder.perform(ui, "browser_snapshot", {});
    const blocks = find(calendar, "button", blockName);
    assert.equal(blocks.length, 1);
    await recorder.perform(ui, "browser_click", { target: blocks[0] });
    const blockEntry = mixed.order.at(-1);
    assert.deepEqual(blockEntry, {
      surface: "ui",
      index: record.operations.length - 1,
      locate: { ref: slot[0] },
    });
    const blockAction = record.operations.at(-1)?.action;
    assert.ok(blockAction);
    // A block whose slot no MCP call captured stays bound by its name, and exploring goes on.
    assert.deepEqual(await mixedUiBinding(ui.boundary, blockAction, new Map()), {});
    await recorder.perform(ui, "browser_navigate", { url: "/" });
    await clickLink("Change");
    await recorder.perform(ui, "browser_navigate", { url: "/" });
    await clickLink("See all (1)");
    await recorder.perform(ui, "browser_navigate", { url: "/decisions?tab=slot" });
    await clickLink("See details");
    await clickLink("Expand");
    await roundTripLocation("/decisions/slot/{candidacy}");
    await clickLink("View the posting");
    await roundTripLocation("/search/{job}?from=decide&d=slot/{candidacy}");
    await recorder.perform(ui, "browser_navigate_back", {});
    const label = await page.getByTestId(`decision-slot-choose-${slot[1].value}`).innerText();
    const view = await recorder.perform(ui, "browser_snapshot", {});
    const targets = find(view, "button", label);
    assert.equal(targets.length, 1);
    await recorder.perform(ui, "browser_click", { target: targets[0] });
    await page.getByTestId(`decision-slot-choose-${slot[1].value}`).waitFor({ state: "hidden" });
    const response = (
      await world.owner.database.pool.query(
        "SELECT candidate_response FROM interview_slots WHERE id=$1",
        [slot[1].value],
      )
    ).rows;
    assert.deepEqual(response, [{ candidate_response: "accepted" }]);
    const choice = mixed.order.at(-1);
    assert.ok(choice?.slot);
    choice.slot.status = "passed";
    await recorder.perform(ui, "browser_navigate", {
      url: `/conversations/${world.owner.refs.get("thread")}#main-content`,
    });
    await roundTripLocation("/conversations/{thread}#main-content");
    const replyView = await recorder.perform(ui, "browser_snapshot", {});
    const reply = find(replyView, "textbox", "Reply");
    assert.equal(reply.length, 1);
    const beforeType = record.consumption.actorCalls;
    const beforeTypeOperations = record.operations.length;
    const sendView = await observeUiResult(
      recorder,
      ui,
      await recorder.perform(ui, "browser_type", {
        target: reply[0],
        text: "Two office days suit my synthetic schedule.",
      }),
    );
    assert.equal(record.consumption.actorCalls, beforeType + 2);
    assert.equal(record.operations.length, beforeTypeOperations + 2);
    assert.ok("screen" in sendView);
    const send = find(sendView, "button", "Send reply");
    assert.equal(send.length, 1);
    const sentView = await observeUiResult(
      recorder,
      ui,
      await recorder.perform(ui, "browser_click", { target: send[0] }),
    );
    assert.ok("screen" in sentView);
    await recorder.perform(ui, "browser_wait_for", { time: 1 });
    await recorder.perform(ui, "browser_snapshot", {});
    const sent = expectedUiBody(record);
    assert.ok(sent);
    assert.equal(await checkUiMessage(ui, record, sent), "passed");
    recorder.checkpoint();
    const messageEntry = mixed.order.at(-1);
    assert.ok(messageEntry && record.capture);
    messageEntry.message = { body: record.capture.body, status: "passed" };
    const { captureUiEvidence } = await import("../helpers/quality-ui-evidence.ts");
    const image = await captureUiEvidence(ui, record, store);
    assert.equal(image.images.length, 1);
    const limitStore = join(root, "image-limit");
    await mkdir(limitStore);
    await captureUiEvidence(ui, record, limitStore);
    await captureUiEvidence(ui, record, limitStore);
    const limited = await captureUiEvidence(ui, record, limitStore);
    assert.equal(limited.images.length, 2);
    assert.equal(limited.missing, true);
    assert.equal(image.missing, false);
    // Keep the observed UI unchanged while a controlled owned-row fault falsifies SQL readback.
    const body = messageEntry.message.body;
    const changed = await world.owner.database.pool.query<{ id: string }>(
      "UPDATE messages SET body=$1 WHERE thread_id=$2 AND sender_person_id=$3 AND body=$4 RETURNING id",
      [
        "Synthetic changed persistence",
        world.owner.refs.get("thread"),
        world.owner.refs.get("C1"),
        body,
      ],
    );
    assert.equal(changed.rows.length, 1);
    try {
      assert.equal(await checkUiMessage(ui, record, body), "violation");
    } finally {
      await world.owner.database.pool.query("UPDATE messages SET body=$1 WHERE id=$2", [
        body,
        changed.rows[0]?.id,
      ]);
    }
    assert.equal(await checkUiMessage(ui, record, body), "passed");
    await perform("get_employer_thread", { threadId: world.owner.refs.get("thread") });
    const candidacy = [...recorded.refs].find(([, ref]) => ref.kind === "candidacy");
    assert.ok(candidacy);
    const ownCandidacy = await world.owner.database.pool.query(
      "SELECT id FROM candidacies WHERE id=$1 AND person_id=$2",
      [candidacy[1].value, world.owner.refs.get("C1")],
    );
    assert.equal(ownCandidacy.rows.length, 1);
    await perform("confirm_interview_slot", {
      slotId: slot[1].value,
      candidacyId: candidacy[1].value,
    });
    assert.equal(mcp.operations.at(-1)?.action.args?.candidacyId, null);
    assert.ok(
      mcp.operations
        .at(-1)
        ?.action.bindings.some(
          (binding) => binding.ref.kind === "candidacy" && binding.ref.name === candidacy[0],
        ),
    );
    assert.ok(
      mcp.operations.flatMap((op) => op.checks).every((check) => check.status === "passed"),
    );
    await recorded.finish();
    assert.equal(await ui.close(), true);
    ui = undefined;
    assert.equal(world.owner.diagnostics().closed, false);
    await world.close();
    world = undefined;
    mixed.termination = "completed";
    mixed.cleanup = "passed";
    record.cleanup = "passed";
    readMixedRecord(mixed);
    {
      // The reading of this record is the reconciliation's row for the mixed purpose.
      const { readEvidence } = await import("../../backend/src/testing/quality-admission.ts");
      const { sceneCoverage } = await import("../../backend/src/testing/quality-scene-coverage.ts");
      const { reconciledReading } = await import(
        "../../backend/src/testing/quality-scene-reconciliation.ts"
      );
      const reading = sceneCoverage(readEvidence(JSON.parse(JSON.stringify(mixed))));
      assert.deepEqual(reading, reconciledReading("chat", "interview"));
    }
    const replayDir = join(root, "replay");
    await mkdir(replayDir);
    const refusalReplay = structuredClone(mixed);
    refusalReplay.mcp.operations.unshift({
      action: {
        actor: "S1",
        tool: "get_job_brief",
        args: { jobId: null },
        bindings: [{ path: ["jobId"], ref: { name: "A", kind: "job" } }],
        captures: [],
        expect: "refusal",
        checks: [],
      },
      state: "observed",
      replayable: true,
      missing: "none",
      observation: "refusal",
      checks: [],
    });
    for (const entry of refusalReplay.order) if (entry.surface === "mcp") entry.index++;
    refusalReplay.order.unshift({ surface: "mcp", index: 0 });
    // An earlier clock moves every proposed time minutes later, past what a block's name says.
    const anchor = new Date(Date.parse(mixed.mcp.fixture.clock.anchor) - 5 * 60000).toISOString();
    refusalReplay.mcp.fixture.clock.anchor = anchor;
    refusalReplay.ui.fixture.clock.anchor = anchor;
    const replay = await replayMixedTrial(refusalReplay, {
      ...options,
      store,
      temporary: replayDir,
    });
    assert.equal(replay.termination, "completed");
    assert.equal(replay.cleanup, "passed");
    assert.deepEqual(replay.order, refusalReplay.order);
    // The block carries no response check: only the decision's button is read back.
    assert.deepEqual(
      replay.order.flatMap((entry) => (entry.slot ? ["slot"] : entry.locate ? ["locate"] : [])),
      ["locate", "slot"],
    );
    assert.equal(replay.mcp.operations[0]?.observation, "refusal");
    assert.deepEqual(
      replay.mcp.operations.map((op) => op.action),
      refusalReplay.mcp.operations.map((op) => op.action),
    );
    assert.ok(
      replay.mcp.operations.flatMap((op) => op.checks).every((check) => check.status === "passed"),
    );
    const { runQualityReplay } = await import("../../backend/src/testing/quality-record-owner.ts");
    const { roundtripWriterOriginal } = await import(
      "../../../packages/evals/src/quality-writer-roundtrip-fixture.ts"
    );
    const { finding } = await import("../../../packages/evals/src/quality-github-fixture.ts");
    const original = Buffer.from(JSON.stringify(mixed));
    console.log(
      JSON.stringify({
        proof: "controlled-mixed-capacity",
        recordBytes: original.length,
        imageArtifactBytes: (await readFile(join(store, "ui-images.json"))).length,
      }),
    );
    // Controlled adapter transport proof; this passing trace is not a discovered bug.
    const downloaded = await roundtripWriterOriginal(original, {
      ...finding(),
      occurrence: mixed.trialId,
      sourceSha: options.sourceSha,
      mainSha: options.executionSha,
      originalDigest: `sha256:${createHash("sha256").update(original).digest("hex")}`,
    });
    const { summarizeReplay, readEvidence } = await import(
      "../../backend/src/testing/quality-admission.ts"
    );
    assert.deepEqual(downloaded, original);
    const restored = readEvidence(JSON.parse(downloaded.toString()));
    const owned = await runQualityReplay(restored, options.executionSha, {
      databaseUrl: process.env.DATABASE_URL ?? "",
      budgetMs: 120000,
    });
    const summary = summarizeReplay(mixed, owned, options.executionSha);
    assert.equal(summary.status, "passed", JSON.stringify(summary));
    assert.ok(summary.completedChecks > 0);
    const interrupted = new AbortController();
    let stoppedBrowser = 0;
    const stopped = await runQualityReplay(mixed, options.executionSha, {
      databaseUrl: process.env.DATABASE_URL ?? "",
      budgetMs: 60000,
      signal: interrupted.signal,
      onBrowserStarting: (workerPid) => {
        assert.ok(workerPid > 1 && workerPid !== process.pid);
        process.kill(workerPid, "SIGSTOP");
        interrupted.abort();
      },
      onBrowser: (pid) => {
        stoppedBrowser = pid;
        process.kill(pid, "SIGSTOP");
      },
    });
    assert.ok(stoppedBrowser > 0);
    assert.equal(stopped.cleanup, "passed");
    assert.equal(summarizeReplay(mixed, stopped, options.executionSha).status, "budget_stop");
    assert.throws(() => process.kill(stoppedBrowser, 0), { code: "ESRCH" });
  } finally {
    try {
      await ui?.close();
      await world?.close();
      await dropTestDatabases();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});
