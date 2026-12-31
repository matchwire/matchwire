import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { actorRelay, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { finishDiagnosis, newDiagnosis } from "./testing/quality-diagnosis";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  newQualityRecord,
  operationCoverage,
  recordSchema,
  type RecordedAction,
} from "./testing/quality-record";
import {
  recordingSession,
  replayQualityRecord,
  worldBindings,
} from "./testing/quality-record-runtime";
import { refusalSnapshot } from "./testing/quality-refusal-checks";

const sha = "a".repeat(40),
  worlds: PartyWorld[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const world of worlds.splice(0)) await world.close();
});
async function open() {
  const world = await createPartyWorld({
    seed: 2335,
    variant: "proposal",
    sourceSha: sha,
    executionSha: sha,
  });
  worlds.push(world);
  return world;
}
function record(world: PartyWorld) {
  return newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: recordSchema.shape.fixture.parse({
      version: world.metadata.fixtureVersion,
      variant: world.metadata.variant,
      seed: world.metadata.seed,
      clock: world.metadata.clock,
    }),
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic refusal observation",
    untested: world.metadata.untested,
  });
}
function action(world: PartyWorld, tool = "save_thread_workstate"): RecordedAction {
  const actor =
    tool === "reply_to_conversation" ? "C2" : tool === "reply_to_candidate" ? "S2" : "S1";
  const args = {
    threadId: world.owner.refs.get("thread"),
    ...(tool === "save_thread_workstate"
      ? { assigneePersonId: world.owner.refs.get("C2") }
      : {
          [actor === "C2" ? "personId" : "senderPersonId"]: world.owner.refs.get(actor),
          body: "Synthetic refused reply",
        }),
  };
  return {
    actor,
    tool,
    ...bindActorArguments(args, worldBindings(world)),
    captures: [],
    expect: "refusal",
    checks: ["refusal-no-effects"],
  } as RecordedAction;
}

it("records a real relay refusal and carries the same check through source/main replay and diagnosis", async () => {
  const world = await open(),
    qualityRecord = record(world),
    saved: string[] = [];
  const session = recordingSession(world, qualityRecord, async (s) => {
    saved.push(s);
  });
  const relay = await actorRelay(world, session, {
    beforeCall: () => {},
    failed: () => {
      throw new Error("relay failed");
    },
  });
  const client = new Client({ name: "refusal-test", version: "1" });
  try {
    const c = relay.connections.find((c) => c.id === "S1")!;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(c.endpoint), {
        requestInit: { headers: { authorization: `Bearer ${c.token}` } },
      }),
    );
    const result = await client.request({
      method: "tools/call",
      params: {
        name: "save_thread_workstate",
        arguments: {
          threadId: world.owner.refs.get("thread"),
          assigneePersonId: world.owner.refs.get("C2"),
        },
      },
    });
    expect(result.isError).toBe(true);
    await session.finish();
  } finally {
    await client.close();
    await relay.close();
  }
  expect(qualityRecord.operations[0]).toMatchObject({
    action: { expect: "refusal", checks: ["refusal-no-effects"] },
    checks: [{ id: "refusal-no-effects", status: "passed" }],
  });
  expect(operationCoverage(qualityRecord)).toMatchObject({ total: 1, checked: 1, unchecked: 0 });
  expect(saved.map((s) => JSON.parse(s).operations[0]?.state)).toContain("sent");
  for (const safe of saved) {
    expect(safe).not.toContain("structuredContent");
    for (const value of world.owner.refs.values()) expect(safe).not.toContain(value);
  }
  const evidence = readEvidence(qualityRecord),
    diagnosis = newDiagnosis(
      {
        record: evidence,
        occurrence: evidence.artifactId,
        origin: { kind: "local" },
        evidence: { path: "record.json", digest: `sha256:${"a".repeat(64)}` },
      },
      "record.json",
      false,
    );
  expect(diagnosis.contracts).toEqual(["refusal-no-effects"]);
  for (const revision of ["source", "main"] as const) {
    const executionSha = revision === "source" ? sha : "b".repeat(40);
    const replay = await replayQualityRecord(evidence, { executionSha, createWorld: open });
    expect(replay.cleanup).toBe("passed");
    expect(replay.record.operations[0]?.action).toEqual(evidence.operations[0]?.action);
    const result = summarizeReplay(evidence, replay, executionSha);
    expect(result).toMatchObject({ status: "expected_refusal", completedChecks: 1 });
    diagnosis.attempts.push({ revision, result });
  }
  expect(finishDiagnosis(diagnosis).classification).toBe("expected_refusal");
  const faulty = await replayQualityRecord(evidence, {
    executionSha: "b".repeat(40),
    createWorld: async () => {
      const fresh = await open();
      return {
        ...fresh,
        call: async (...args) => {
          const result = await fresh.call(...args);
          await fresh.owner.database.pool.query(
            "UPDATE threads SET updated_at=updated_at+interval '1 microsecond'",
          );
          return result;
        },
      };
    },
  });
  expect(faulty.cleanup).toBe("passed");
  const violation = summarizeReplay(evidence, faulty, "b".repeat(40));
  expect(violation).toMatchObject({
    status: "violation",
    violations: [{ operation: 0, contract: "refusal-no-effects" }],
  });
  diagnosis.attempts.push({ revision: "main", result: violation });
  expect(finishDiagnosis(diagnosis).classification).toBe("bug");
  const start = performance.now();
  const snapshot = await refusalSnapshot(world);
  const maximum = {
    ...qualityRecord,
    operations: Array.from({ length: 100 }, () => qualityRecord.operations[0]!),
  };
  const withoutCheck = {
    ...qualityRecord,
    operations: qualityRecord.operations.map((op) => ({
      ...op,
      action: { ...op.action, checks: [] },
      checks: [],
    })),
  };
  process.stdout.write(
    `${JSON.stringify({
      recordBytes: Buffer.byteLength(saved.at(-1)!),
      checkBytes:
        Buffer.byteLength(JSON.stringify(qualityRecord)) -
        Buffer.byteLength(JSON.stringify(withoutCheck)),
      hundredOperationBytes: Buffer.byteLength(JSON.stringify(recordSchema.parse(maximum))),
      snapshotBytes: Buffer.byteLength(JSON.stringify(snapshot)),
      snapshotMs: performance.now() - start,
    })}\n`,
  );
}, 120000);

it("detects changes in every selected domain, including another thread and queue replacement", async () => {
  const world = await open(),
    db = world.owner.database.pool;
  for (const tool of ["reply_to_conversation", "reply_to_candidate", "save_thread_workstate"]) {
    const qualityRecord = record(world),
      s = recordingSession(world, qualityRecord, async () => {});
    await s.perform(action(world, tool));
    expect(qualityRecord.operations[0]?.checks).toEqual([
      { id: "refusal-no-effects", status: "passed" },
    ]);
  }
  const other = (
    await db.query("INSERT INTO threads (organization_id) VALUES ($1) RETURNING id", [
      world.owner.refs.get("E1"),
    ])
  ).rows[0].id;
  const mutations = [
    [
      "thread update",
      "UPDATE threads SET updated_at=updated_at+interval '1 microsecond' WHERE id=$1",
      [other],
    ],
    [
      "participant insert",
      "INSERT INTO thread_participants (organization_id,thread_id,person_id,role) VALUES ($1,$2,$3,'candidate')",
      [world.owner.refs.get("E1"), other, world.owner.refs.get("C1")],
    ],
    [
      "topic insert",
      "INSERT INTO thread_topics (organization_id,thread_id,kind,ref,opened_at) VALUES ($1,$2,'job',$3,now())",
      [world.owner.refs.get("E1"), other, world.owner.refs.get("A")],
    ],
    [
      "message insert",
      "INSERT INTO messages (organization_id,thread_id,sender_person_id,body) VALUES ($1,$2,$3,'private snapshot marker')",
      [world.owner.refs.get("E1"), other, world.owner.refs.get("C1")],
    ],
    [
      "message update",
      "UPDATE messages SET body='altered private snapshot marker' WHERE thread_id=$1",
      [other],
    ],
    ["message delete", "DELETE FROM messages WHERE thread_id=$1", [other]],
    [
      "workstate insert",
      "INSERT INTO thread_workstates (organization_id,thread_id) VALUES ($1,$2)",
      [world.owner.refs.get("E1"), other],
    ],
    [
      "delivery insert",
      "INSERT INTO notification_deliveries (recipient_token,kind,channel,subject_kind,subject_ref,provenance,occurred_at,organization_id) VALUES ($1,'message_received','in_app','thread',$2,'observed',now(),$3)",
      [crypto.randomUUID(), other, world.owner.refs.get("E1")],
    ],
    [
      "dedupe insert",
      "INSERT INTO notification_dedupe (recipient_token,kind,channel,dedupe_key) VALUES ($1,'message_received','in_app','synthetic')",
      [crypto.randomUUID()],
    ],
    [
      "queue insert",
      "SELECT graphile_worker.add_job('synthetic', '{\"body\":\"first\"}'::json, job_key:='refusal-test')",
      [],
    ],
    [
      "queue replacement",
      "SELECT graphile_worker.add_job('synthetic', '{\"body\":\"second\"}'::json, job_key:='refusal-test')",
      [],
    ],
  ] as const;
  for (const [name, sql, params] of mutations) {
    const qualityRecord = record(world);
    const session = recordingSession(
      {
        ...world,
        call: async (...args) => {
          const response = await world.call(...args);
          await db.query(sql, [...params]);
          return response;
        },
      },
      qualityRecord,
      async (safe) => {
        expect(safe).not.toContain("private snapshot marker");
      },
    );
    await session.perform(action(world));
    await session.finish();
    expect(qualityRecord.operations[0]?.checks, name).toEqual([
      { id: "refusal-no-effects", status: "violation" },
    ]);
    expect(
      summarizeReplay(qualityRecord, { record: qualityRecord, cleanup: "passed" }, sha).status,
    ).toBe("violation");
  }
}, 120000);

it("keeps unknown errors, lost outcomes, snapshot failures and replay success unmeasured", async () => {
  const world = await open();
  for (const response of [
    {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify({ error: { code: "internal" } }) }],
    },
    {
      isError: true,
      content: [
        { type: "text" as const, text: JSON.stringify({ error: { code: "unavailable" } }) },
      ],
    },
    {
      isError: true,
      content: [{ type: "text" as const, text: JSON.stringify({ error: { code: "unknown" } }) }],
    },
    { isError: true, content: [] },
    { isError: false, content: [], structuredContent: { notificationsPublished: false } },
  ]) {
    const qualityRecord = record(world);
    const session = recordingSession(
      { ...world, call: async () => response },
      qualityRecord,
      async () => {},
    );
    await session.perform(action(world));
    await session.finish();
    expect(qualityRecord.operations[0]?.checks).toEqual([
      { id: "refusal-no-effects", status: "untested" },
    ]);
    expect(
      summarizeReplay(qualityRecord, { record: qualityRecord, cleanup: "passed" }, sha).status,
    ).toBe("untested");
  }
  for (const stage of ["before", "after", "lost"] as const) {
    const qualityRecord = record(world),
      call = vi.fn(async (...args: Parameters<PartyWorld["call"]>) => {
        const response = await world.call(...args);
        if (stage === "lost") throw new Error("lost response");
        vi.spyOn(world.owner.database.pool, "query").mockRejectedValueOnce(
          new Error("snapshot unavailable"),
        );
        return response;
      });
    const isSnapshotFailureBeforeCall = stage === "before";
    if (isSnapshotFailureBeforeCall)
      vi.spyOn(world.owner.database.pool, "query").mockRejectedValueOnce(
        new Error("snapshot unavailable"),
      );
    await recordingSession({ ...world, call }, qualityRecord, async () => {}).perform(
      action(world),
    );
    expect(qualityRecord.termination).toBe("environment_error");
    expect(qualityRecord.operations.flatMap((op) => op.checks)).toEqual([]);
    if (isSnapshotFailureBeforeCall) expect(call).not.toHaveBeenCalled();
    if (stage === "lost") expect(qualityRecord.operations[0]?.state).toBe("sent");
    expect(
      summarizeReplay(qualityRecord, { record: qualityRecord, cleanup: "passed" }, sha).status,
    ).toBe("environment_error");
    vi.restoreAllMocks();
  }
}, 120000);
