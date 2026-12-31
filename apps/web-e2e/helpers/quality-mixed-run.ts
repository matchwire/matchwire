import assert from "node:assert/strict";
import {
  createPartyWorld,
  type PartyWorld,
} from "../../backend/src/testing/quality-party-world.ts";
import {
  exploreActorWorld,
  saveActorDocument,
} from "../../backend/src/testing/quality-actor-run.ts";
import { recordingSession } from "../../backend/src/testing/quality-record-runtime.ts";
import { newUiRecord, observationSchema, expectedUiBody } from "./quality-ui-record.ts";
import { QualityCleanupFailure } from "../../backend/src/testing/quality-resources.ts";
import { openUiSession } from "./quality-ui-session.ts";
import { UI_TRIAL_WORLDS } from "./quality-ui-world.ts";
import {
  uiRecording,
  observeUiResult,
  checkUiMessage,
  type UiRecordingPhase,
} from "./quality-ui-runtime.ts";
import type { SlotTarget, UiAction, UiPhase, UiTool } from "./quality-ui-boundary.ts";
import { readMixedRecord, type MixedRecord } from "./quality-mixed-record.ts";
import { captureUiEvidence, finalizeUiEvidence } from "./quality-ui-evidence.ts";

async function slotResponse(
  world: PartyWorld,
  slot: string | undefined,
): Promise<"passed" | "violation"> {
  assert.ok(slot);
  const deadline = Date.now() + 5000;
  do {
    const rows = (
      await world.owner.database.pool.query(
        "SELECT s.candidate_response FROM interview_slots s JOIN candidacies c ON c.id=s.candidacy_id WHERE s.id=$1 AND c.person_id=$2 AND s.organization_id=$3",
        [slot, world.owner.refs.get("C1"), world.owner.refs.get("E1")],
      )
    ).rows;
    if (rows.length === 1 && rows[0].candidate_response === "accepted") return "passed";
    await new Promise((resolve) => setTimeout(resolve, 20));
  } while (Date.now() < deadline && !world.owner.diagnostics().expired);
  return "violation";
}

/**
 * The order entry's binding for a UI action: a decision's slot button is checked
 * after the press, while a calendar block is only found again by its slot.
 */
export async function mixedUiBinding(
  boundary: { slotTarget: (action: UiAction) => Promise<SlotTarget | undefined> },
  action: UiAction,
  refs: ReadonlyMap<string, { kind: string; value: string }>,
): Promise<Pick<MixedRecord["order"][number], "slot" | "locate">> {
  const slot = await boundary.slotTarget(action);
  if (!slot) return {};
  const ref = [...refs].find(([, value]) => value.kind === "slot" && value.value === slot.id)?.[0];
  if (slot.kind === "block") return ref ? { locate: { ref } } : {};
  assert.ok(ref, "missing slot capture");
  return { slot: { ref, status: "untested" } };
}

export async function exploreMixedTrial(
  options: Parameters<typeof exploreActorWorld>[1] & {
    seed: number;
    deadline: number;
  },
) {
  const world = await createPartyWorld({
    ...options,
    executionSha: options.sourceSha,
    variant: UI_TRIAL_WORLDS.mixed.variant,
    budgetMs: Math.max(1, Math.min(1800000, options.deadline - Date.now())),
  });
  let mixed: MixedRecord | undefined;
  let ui: Awaited<ReturnType<typeof openUiSession>> | undefined;
  let cleanup = false;
  const diagnostics: {
    failedCalls: number;
    lastBoundaryPhase: UiPhase | null;
    lastRecordingPhase: UiRecordingPhase | null;
    lastTool: UiTool | null;
  } = { failedCalls: 0, lastBoundaryPhase: null, lastRecordingPhase: null, lastTool: null };
  const checkpoint = () => {
    try {
      if (mixed)
        saveActorDocument(options.store, "mixed-record.json", readMixedRecord(mixed, ui?.secrets));
    } catch (error) {
      diagnostics.lastRecordingPhase = "checkpoint";
      throw error;
    }
  };
  try {
    const result = await exploreActorWorld(world, {
      ...options,
      candidateUi: async (beforeCall, refs) => {
        ui = await openUiSession({
          ...options,
          executionSha: options.sourceSha,
          world,
          secrets: [options.oauth],
          beforeCall: (kind) => {
            beforeCall();
            if (mixed) mixed.ui.consumption[kind === "actor" ? "actorCalls" : "locatorCalls"]++;
          },
        });
        const session = ui;
        const record = newUiRecord({
          trialId: options.trialId,
          sourceSha: options.sourceSha,
          executionSha: options.sourceSha,
          purpose:
            "Use my own UI to consider an interview and tell the company what matters to me.",
          fixture: {
            version: world.metadata.fixtureVersion,
            variant: "chat",
            seed: options.seed,
            clock: world.metadata.clock,
          },
        });
        let binding: Awaited<ReturnType<typeof mixedUiBinding>> = {};
        const recorder = uiRecording(
          record,
          options.store,
          session.secrets,
          () => {
            if (mixed) {
              if (mixed.order.filter((op) => op.surface === "ui").length < record.operations.length)
                mixed.order.push({
                  surface: "ui",
                  index: record.operations.length - 1,
                  ...structuredClone(binding),
                });
              checkpoint();
            }
          },
          async (action) => {
            binding = {};
            binding = await mixedUiBinding(session.boundary, action, refs);
          },
          (phase) => {
            diagnostics.lastRecordingPhase = phase;
          },
        );
        return {
          tools: session.boundary.tools,
          call: async (name, args) => {
            try {
              let result = await recorder.perform(session, name, args);
              const entry = mixed?.order.at(-1);
              if (entry?.slot) {
                entry.slot.status = await slotResponse(world, refs.get(entry.slot.ref)?.value);
                await captureUiEvidence(session, record, options.store);
                checkpoint();
              }
              result = await observeUiResult(recorder, session, result);
              return {
                ...("status" in result && result.status === "refused" ? { isError: true } : {}),
                content: [
                  {
                    type: "text" as const,
                    text: JSON.stringify(result),
                  },
                ],
              };
            } catch (error) {
              diagnostics.failedCalls++;
              diagnostics.lastBoundaryPhase = session.boundary.phase();
              diagnostics.lastTool = session.boundary.tools.some((tool) => tool.name === name)
                ? (name as UiTool)
                : null;
              throw error;
            }
          },
          checkpoint: (mcp, consumption, secrets) => {
            session.secrets.push(...secrets.filter((secret) => !session.secrets.includes(secret)));
            record.consumption.responses = consumption.responses;
            record.consumption.remainingMs = consumption.remainingMs;
            if (!mixed)
              mixed = {
                schemaVersion: "mixed-1",
                trialId: options.trialId,
                mcp,
                ui: record,
                order: [],
                termination: "running",
                cleanup: "pending",
              };
            mixed.mcp = mcp;
            if (mixed.order.filter((op) => op.surface === "mcp").length < mcp.operations.length)
              mixed.order.push({ surface: "mcp", index: mcp.operations.length - 1 });
            checkpoint();
          },
          close: async () => {
            try {
              const body = expectedUiBody(record);
              const entry = mixed?.order.filter((op) => op.surface === "ui").at(-1);
              if (body && entry) {
                entry.message = { body, status: "untested" };
                entry.message.status = await checkUiMessage(session, record, body);
                await captureUiEvidence(session, record, options.store);
                checkpoint();
              }
            } finally {
              cleanup = await session.close();
            }
            assert.ok(cleanup);
          },
        };
      },
    });
    if (mixed) {
      mixed.termination =
        result.status === "completed"
          ? "completed"
          : result.status === "budget_stop"
            ? "budget_stop"
            : "incomplete";
      mixed.ui.consumption.usage = "unknown";
    }
    return { result, record: mixed, diagnostics };
  } finally {
    try {
      if (ui) cleanup = await ui.close();
      await world.close();
    } catch {
      cleanup = false;
    }
    if (mixed) {
      mixed.cleanup = cleanup ? "passed" : "failed";
      mixed.ui.cleanup = mixed.cleanup;
      if (!cleanup || mixed.termination === "running") mixed.termination = "incomplete";
      finalizeUiEvidence(options.store);
      checkpoint();
    }
  }
}

/** One owner and one total order; neither surface substitutes for the other. */
export async function replayMixedTrial(
  source: unknown,
  options: {
    executionSha: string;
    temporary: string;
    store: string;
    deadline: number;
    signal: AbortSignal;
    parentOwnsProcessGroup?: boolean;
    browserEndpoint?: (launch: {
      proxy: { server: string; bypass: string };
      timeout: number;
    }) => Promise<string>;
  },
) {
  const original = readMixedRecord(source);
  assert.equal(original.termination, "completed");
  const world = await createPartyWorld({
    variant: "chat",
    seed: original.mcp.fixture.seed,
    sourceSha: original.mcp.sourceSha,
    executionSha: options.executionSha,
    signal: options.signal,
    parentOwnsProcessGroup: options.parentOwnsProcessGroup,
    budgetMs: Math.max(1, Math.min(1800000, options.deadline - Date.now())),
  });
  const replay = structuredClone(original);
  replay.mcp.executionSha = options.executionSha;
  replay.mcp.operations = [];
  replay.mcp.manifests = [];
  replay.mcp.termination = "running";
  replay.ui.executionSha = options.executionSha;
  replay.ui.operations = [];
  replay.ui.capture = null;
  replay.ui.termination = "running";
  replay.order = [];
  replay.termination = "running";
  replay.cleanup = "pending";
  let ui: Awaited<ReturnType<typeof openUiSession>> | undefined;
  let cleanup = false;
  // A rejected open has already closed what it acquired; only a cleanup
  // failure says a close under it was not clean.
  let released = false;
  const checkpoint = () =>
    saveActorDocument(options.store, "mixed-replay.json", readMixedRecord(replay));
  try {
    ui = await openUiSession({
      ...options,
      world,
      sourceSha: original.mcp.sourceSha,
      seed: original.mcp.fixture.seed,
      beforeCall: () => {},
    }).catch((error: unknown) => {
      released = !(error instanceof QualityCleanupFailure);
      throw error;
    });
    const replayWorld: PartyWorld = {
      ...world,
      call: (actor, tool, args, observation) => {
        if (tool !== "propose_conversation_interview_slot")
          return world.call(actor, tool, args, observation);
        const shifted = { ...args };
        const delta =
          Date.parse(world.metadata.clock.anchor) - Date.parse(original.mcp.fixture.clock.anchor);
        for (const key of ["startsAt", "endsAt"]) {
          if (typeof shifted[key] === "string")
            shifted[key] = new Date(Date.parse(shifted[key]) + delta).toISOString();
        }
        return world.call(actor, tool, shifted, observation);
      },
    };
    const mcp = recordingSession(replayWorld, replay.mcp, async () => {
      if (replay.order.filter((op) => op.surface === "mcp").length < replay.mcp.operations.length)
        replay.order.push({ surface: "mcp", index: replay.mcp.operations.length - 1 });
      checkpoint();
    });
    for (const entry of original.order) {
      if (entry.surface === "mcp") {
        const operation = original.mcp.operations[entry.index];
        assert.ok(operation);
        await mcp.perform(operation.action);
        assert.equal(replay.mcp.termination, "running");
      } else {
        const replayEntry = structuredClone(entry);
        if (replayEntry.slot) replayEntry.slot.status = "untested";
        if (replayEntry.message) replayEntry.message.status = "untested";
        replay.order.push(replayEntry);
        const operation = original.ui.operations[entry.index];
        assert.ok(operation);
        const copied = structuredClone(operation);
        copied.state = "sent";
        copied.replayable = false;
        copied.observation = null;
        replay.ui.operations.push(copied);
        checkpoint();
        const bound = entry.slot ?? entry.locate;
        const slot = bound ? mcp.refs.get(bound.ref)?.value : undefined;
        if (bound) assert.ok(slot);
        const result: { observation: unknown } = await ui.boundary.execute(
          operation.action,
          slot ? { kind: entry.slot ? "choose" : "block", id: slot } : undefined,
        );
        const observation = observationSchema.parse(result.observation);
        assert.equal(observation.path, operation.observation?.path);
        copied.observation = observation;
        copied.state = "observed";
        copied.replayable = true;
        if (replayEntry.slot) replayEntry.slot.status = await slotResponse(world, slot);
        if (replayEntry.message)
          replayEntry.message.status = await checkUiMessage(
            ui,
            replay.ui,
            replayEntry.message.body,
          );
        checkpoint();
      }
    }
    await mcp.finish();
    assert.deepEqual(
      replay.mcp.operations.map((op) => op.action),
      original.mcp.operations.map((op) => op.action),
    );
    assert.deepEqual(
      replay.ui.operations.map((op) => op.action),
      original.ui.operations.map((op) => op.action),
    );
    replay.termination = "completed";
  } catch {
    replay.termination = "incomplete";
  } finally {
    try {
      cleanup = ui ? await ui.close() : released;
      await world.close();
    } catch {
      cleanup = false;
    }
    replay.cleanup = cleanup ? "passed" : "failed";
    if (!cleanup) replay.termination = "incomplete";
    checkpoint();
  }
  return replay;
}
