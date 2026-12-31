import assert from "node:assert/strict";
import { readBytes } from "@matchwire/evals/quality-storage";
import { hash } from "@matchwire/evals/quality-artifacts";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { saveActorDocument } from "../../backend/src/testing/quality-actor-run.ts";
import {
  expectedUiBody,
  newVisibleMessage,
  observedUiSend,
  observationSchema,
  readUiRecord,
  type UiRecord,
} from "./quality-ui-record.ts";
import { UiPersistenceViolation, type openUiSession } from "./quality-ui-session.ts";

type Session = Awaited<ReturnType<typeof openUiSession>>;
export type UiRecordingPhase = "prepare" | "execute" | "observation" | "checkpoint";
export class UiContractViolation extends Error {}
/**
 * How the message check of an exploration whose actor finished ended; `ui-report.json` names it.
 * `passed` and the two `message-not-*` violations complete the discovery; the rest leave it incomplete.
 */
export type UiCaptureOutcome =
  | "passed"
  | "no-reply-typed"
  | "send-not-observed"
  | "message-not-visible"
  | "message-not-saved"
  | "oracle-error"
  | "record-error";
export async function checkUiMessage(
  session: Pick<Session, "oracle">,
  record: UiRecord,
  body: string,
) {
  if (!observedUiSend(record)) return "untested" as const;
  if (!newVisibleMessage(record, body)) return "violation" as const;
  try {
    record.capture = await session.oracle(body);
    return "passed" as const;
  } catch (error) {
    if (error instanceof UiPersistenceViolation) return "violation" as const;
    throw error;
  }
}
/** Judge the person's sent reply once the actor has finished, with the check the mixed trial uses. */
export async function judgeUiMessage(
  session: Pick<Session, "oracle">,
  record: UiRecord,
  checkpoint: () => void,
): Promise<UiCaptureOutcome> {
  const body = expectedUiBody(record);
  if (!body) return "no-reply-typed";
  if (!observedUiSend(record)) return "send-not-observed";
  const visible = newVisibleMessage(record, body);
  let check: Awaited<ReturnType<typeof checkUiMessage>>;
  try {
    check = await checkUiMessage(session, record, body);
  } catch {
    return "oracle-error";
  }
  if (check !== "passed") return visible ? "message-not-saved" : "message-not-visible";
  try {
    checkpoint();
  } catch {
    // A capture the record cannot hold is no capture; the closing checkpoint must still read.
    record.capture = null;
    return "record-error";
  }
  return "passed";
}
export function uiRecording(
  record: UiRecord,
  store: string,
  secrets: readonly string[],
  onCheckpoint?: (record: UiRecord) => void,
  onPrepared?: (action: UiRecord["operations"][number]["action"]) => Promise<void>,
  onFailure?: (phase: UiRecordingPhase) => void,
) {
  assert.equal(existsSync(join(store, "ui-record.json")), false, "UI checkpoint already consumed");
  let digest: string | undefined;
  let stopped = false;
  const checkpoint = () => {
    if (digest) assert.equal(hash(readBytes(join(store, "ui-record.json"))), digest);
    digest = saveActorDocument(store, "ui-record.json", readUiRecord(record, secrets));
    onCheckpoint?.(record);
  };
  checkpoint();
  return {
    checkpoint,
    perform: async (session: Pick<Session, "boundary">, name: string, input: unknown) => {
      let phase: UiRecordingPhase = "prepare";
      try {
        assert.ok(!stopped, "UI recording already stopped");
        assert.equal(record.termination, "running");
        const action = await session.boundary.prepare(name, input);
        await onPrepared?.(action);
        const operation: UiRecord["operations"][number] = {
          sequence: record.operations.length + 1,
          action,
          state: "prepared",
          replayable: false,
          observation: null,
        };
        record.operations.push(operation);
        phase = "checkpoint";
        checkpoint();
        operation.state = "sent";
        checkpoint();
        phase = "execute";
        const result = await session.boundary.execute(action);
        phase = "observation";
        operation.observation = observationSchema.parse(result.observation);
        operation.state = "observed";
        operation.replayable = true;
        phase = "checkpoint";
        checkpoint();
        return result.model;
      } catch (error) {
        stopped = true;
        onFailure?.(phase);
        throw error;
      }
    },
  };
}

/** Bundle the separately recorded observation without hiding either upstream call. */
export async function observeUiResult(
  recorder: ReturnType<typeof uiRecording>,
  session: Pick<Session, "boundary">,
  result: Awaited<ReturnType<ReturnType<typeof uiRecording>["perform"]>>,
) {
  return "status" in result && result.status === "acknowledged"
    ? recorder.perform(session, "browser_snapshot", {})
    : result;
}

/** A replay consumes every saved action without asking a model to repair the sequence. */
export async function replayUiOperations(
  source: unknown,
  session: Session,
  observed: (observation: UiRecord["operations"][number]["observation"]) => void = () => {},
) {
  const record = readUiRecord(source);
  assert.equal(record.termination, "completed");
  // An original without a capture failed its message check; the replay judges the same body.
  const body = record.capture?.body ?? expectedUiBody(record);
  assert.ok(body);
  const original = JSON.stringify(record.operations.map((op) => op.action));
  const observations = [];
  for (const operation of record.operations) {
    assert.ok(operation.state === "observed" && operation.replayable);
    const result = await session.boundary.execute(operation.action).catch((cause: unknown) => {
      throw new Error(`UI replay operation ${operation.sequence} failed`, { cause });
    });
    const observation = observationSchema.parse(result.observation);
    assert.equal(observation.path, operation.observation?.path);
    observations.push(observation);
    observed(observation);
  }
  if (!newVisibleMessage(record, body, observations)) throw new UiContractViolation("ui-message");
  let capture: NonNullable<UiRecord["capture"]>;
  try {
    capture = await session.oracle(body);
  } catch (error) {
    if (error instanceof UiPersistenceViolation) throw new UiContractViolation("ui-message");
    throw error;
  }
  if (record.capture) assert.deepEqual(capture, record.capture);
  assert.equal(JSON.stringify(record.operations.map((op) => op.action)), original);
  return { replayedOperations: observations.length, oracle: "passed", observations, capture };
}
