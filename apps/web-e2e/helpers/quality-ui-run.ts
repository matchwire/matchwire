import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { actorConfig, runActorTurn } from "../../backend/src/testing/quality-actor-process.ts";
import { actorTransport } from "../../backend/src/testing/quality-actor-relay.ts";
import { actorMayCall, saveActorDocument } from "../../backend/src/testing/quality-actor-run.ts";
import { readUiRecord, newUiRecord, type UiRecord } from "./quality-ui-record.ts";
import { QualityCleanupFailure } from "../../backend/src/testing/quality-resources.ts";
import { openUiSession } from "./quality-ui-session.ts";
import {
  replayUiOperations,
  uiRecording,
  observeUiResult,
  judgeUiMessage,
  UiContractViolation,
  type UiCaptureOutcome,
} from "./quality-ui-runtime.ts";
import type { UiPhase } from "./quality-ui-boundary.ts";
import { captureUiEvidence } from "./quality-ui-evidence.ts";

import { uiPurpose as UI_PURPOSE } from "@matchwire/evals/quality-ui-golden";

type Options = {
  sourceSha: string;
  executionSha: string;
  trialId: string;
  seed: number;
  temporary: string;
  store: string;
  deadline: number;
  signal: AbortSignal;
  parentOwnsProcessGroup?: boolean;
  browserEndpoint?: (launch: {
    proxy: { server: string; bypass: string };
    timeout: number;
  }) => Promise<string>;
  run?: { id: string; attempt: 1; job: string; sha: string };
};
export async function replayUiTrial(source: unknown, options: Options) {
  const record = readUiRecord(source);
  assert.equal(record.termination, "completed");
  const replayRecord = structuredClone(record);
  replayRecord.executionSha = options.executionSha;
  replayRecord.operations = [];
  replayRecord.capture = null;
  replayRecord.termination = "incomplete";
  replayRecord.cleanup = "pending";
  replayRecord.consumption = {
    responses: 0,
    actorCalls: 0,
    locatorCalls: 0,
    remainingMs: 0,
    usage: 0,
  };
  let check: "passed" | "violation" | "untested" = "untested";
  let session: Awaited<ReturnType<typeof openUiSession>> | undefined;
  let replayedOperations = 0,
    calls = 0,
    status = "incomplete",
    cleanup = false,
    // A rejected open has already closed what it acquired; only a cleanup
    // failure says a close under it was not clean.
    released = false;
  try {
    session = await openUiSession({
      ...options,
      seed: record.fixture.seed,
      sourceSha: record.sourceSha,
      beforeCall: () => {
        calls++;
        assert.ok(calls <= record.operations.length);
      },
    }).catch((error: unknown) => {
      released = !(error instanceof QualityCleanupFailure);
      throw error;
    });
    const result = await replayUiOperations(record, session, (observation) => {
      const original = record.operations[replayedOperations];
      assert.ok(original);
      replayRecord.operations.push({ ...structuredClone(original), observation });
      replayedOperations++;
    });
    replayedOperations = result.replayedOperations;
    status = "passed";
    check = "passed";
    replayRecord.capture = result.capture;
  } catch (error) {
    check = error instanceof UiContractViolation ? "violation" : "untested";
    status = check === "violation" ? "violation" : "incomplete";
  } finally {
    cleanup = session ? await session.close() : released;
  }
  replayRecord.cleanup = cleanup ? "passed" : "failed";
  replayRecord.termination = status === "passed" && cleanup ? "completed" : "incomplete";
  replayRecord.consumption.actorCalls = calls;
  const result = {
    record: readUiRecord(replayRecord),
    completeOperations: replayedOperations === record.operations.length,
    // The check names the last operation; a session that never opened holds
    // no operation to name, and the summary refuses a check on an absent one.
    checks: session
      ? [
          {
            operation: record.operations.length - 1,
            contract: "ui-message" as const,
            status: check,
          },
        ]
      : [],
    status: cleanup ? status : "cleanup_failed",
    sourceSha: record.sourceSha,
    executionSha: options.executionSha,
    discoveryOperations: record.operations.length,
    replayedOperations,
    calls,
    run: options.run ?? null,
    trusted: session?.measurements ?? null,
    oracle: status === "passed" ? "passed" : "unmeasured",
    cleanup: cleanup ? "passed" : "failed",
  };
  saveActorDocument(options.store, "ui-replay.json", result);
  return result;
}

export async function exploreUiTrial(
  options: Options & { command: string; oauth: string; model: string },
) {
  const start = performance.now(),
    abort = new AbortController();
  const signal = AbortSignal.any([options.signal, abort.signal, AbortSignal.timeout(1800000)]);
  const consumption: UiRecord["consumption"] = {
    responses: 0,
    actorCalls: 0,
    locatorCalls: 0,
    remainingMs: 1800000,
    usage: "unknown",
  };
  let session: Awaited<ReturnType<typeof openUiSession>> | undefined,
    relay: Awaited<ReturnType<typeof actorTransport>> | undefined,
    recording: ReturnType<typeof uiRecording> | undefined,
    record: UiRecord | undefined;
  let status = "incomplete",
    cleanup = false,
    failedCalls = 0,
    initialized = false;
  let lastBoundaryPhase: UiPhase | null = null,
    capture: UiCaptureOutcome | null = null;
  const token = randomUUID(),
    actorRoot = join(options.temporary, "actor");
  const refresh = () => {
    consumption.remainingMs = Math.min(
      consumption.remainingMs,
      Math.max(0, Math.floor(1800000 - (performance.now() - start))),
    );
  };
  const ready = () => {
    refresh();
    if (
      !actorMayCall(
        { ...consumption, toolCalls: consumption.actorCalls + consumption.locatorCalls },
        signal.aborted,
      )
    ) {
      if (record) record.termination = "budget_stop";
      throw new Error("budget_stop");
    }
  };
  try {
    session = await openUiSession({
      ...options,
      signal,
      secrets: [options.oauth, token],
      beforeCall: (kind) => {
        ready();
        consumption[kind === "actor" ? "actorCalls" : "locatorCalls"]++;
        recording?.checkpoint();
      },
    });
    record = newUiRecord({
      trialId: options.trialId,
      sourceSha: options.sourceSha,
      executionSha: options.executionSha,
      fixture: {
        version: session.metadata.fixtureVersion,
        variant: "chat",
        seed: session.metadata.seed,
        clock: session.metadata.clock,
      },
      purpose: UI_PURPOSE,
    });
    // Zod copies the initial counters; the recorder and budget must own the same mutable counters.
    record.consumption = consumption;
    recording = uiRecording(record, options.store, session.secrets);
    const owned = session,
      recorder = recording;
    relay = await actorTransport(
      [{ id: "self", token }],
      async () => ({ tools: owned.boundary.tools }),
      async (_id, name, args) => {
        try {
          ready();
          const model = await observeUiResult(
            recorder,
            owned,
            await recorder.perform(owned, name, args),
          );
          return {
            ...("status" in model && model.status === "refused" ? { isError: true } : {}),
            content: [{ type: "text", text: JSON.stringify(model) }],
          };
        } catch {
          failedCalls++;
          lastBoundaryPhase = owned.boundary.phase();
          if (record && record.termination === "running") record.termination = "incomplete";
          abort.abort();
          return { isError: true, content: [{ type: "text", text: "UI exploration stopped." }] };
        }
      },
    );
    await mkdir(actorRoot, { mode: 0o700 });
    const connection = relay.connections[0];
    assert.ok(connection);
    const actor = actorConfig(actorRoot, "self", connection.endpoint, token);
    ready();
    const result = await runActorTurn({
      actor,
      model: options.model,
      resume: false,
      prompt: UI_PURPOSE,
      command: options.command,
      oauth: options.oauth,
      tools: session.boundary.tools.map((tool) => tool.name),
      remaining: 30,
      timeoutMs: consumption.remainingMs,
      signal,
      onResponse: () => {
        consumption.responses++;
        refresh();
        recorder.checkpoint();
      },
    });
    initialized = result.initialized;
    consumption.usage = result.usage;
    status = failedCalls ? "incomplete" : result.status;
    if (status === "success" && record.termination === "running") {
      // A failed check on an observed send completes with the violation; anything else is incomplete.
      capture = await judgeUiMessage(session, record, recording.checkpoint);
      if (
        capture !== "passed" &&
        capture !== "message-not-visible" &&
        capture !== "message-not-saved"
      )
        throw new Error("ui-message-unjudged");
      await captureUiEvidence(session, record, options.store);
      status = "completed";
    }
  } catch {
    if (status === "success") status = "incomplete";
  } finally {
    try {
      await relay?.close();
    } catch {
      status = "cleanup_failed";
    }
    cleanup = session ? await session.close() : false;
    cleanup &&= status !== "cleanup_failed";
    try {
      await rm(actorRoot, { recursive: true, force: true });
    } catch {
      cleanup = false;
    }
    refresh();
    if (record) {
      record.cleanup = cleanup && status !== "cleanup_failed" ? "passed" : "failed";
      record.termination =
        record.termination === "budget_stop"
          ? "budget_stop"
          : status === "completed" && record.cleanup === "passed"
            ? "completed"
            : "incomplete";
      recording?.checkpoint();
    }
  }
  const report = {
    status: record?.termination ?? "environment_error",
    sourceSha: options.sourceSha,
    executionSha: options.executionSha,
    trialId: options.trialId,
    discoveryOperations: record?.operations.length ?? 0,
    consumption,
    initialized,
    failedCalls,
    lastBoundaryPhase,
    capture,
    run: options.run ?? null,
    trusted: session?.measurements ?? null,
    cleanup: cleanup ? "passed" : "failed",
    providerStatus: status,
  };
  saveActorDocument(options.store, "ui-report.json", report);
  return { report, record };
}
