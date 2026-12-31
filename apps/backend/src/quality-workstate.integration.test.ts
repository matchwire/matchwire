import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { actorRelay, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { newDiagnosis } from "./testing/quality-diagnosis";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  actionSchema,
  newQualityRecord,
  operationCoverage,
  recordSchema,
  serializeQualityRecord,
} from "./testing/quality-record";
import {
  recordingSession,
  replayQualityRecord,
  worldBindings,
} from "./testing/quality-record-runtime";
import { refusalSnapshot } from "./testing/quality-refusal-checks";
import { checkWorkstate } from "./testing/quality-workstate-checks";

const sha = "a".repeat(40),
  worlds: PartyWorld[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const world of worlds.splice(0)) {
    await world.close();
    expect(world.owner.diagnostics()).toMatchObject({ closed: true, exited: true });
  }
});
async function open() {
  const world = await createPartyWorld({
    seed: 2346,
    variant: "chat",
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
    purpose: "Synthetic workstate observation",
    untested: world.metadata.untested,
  });
}
function action(world: PartyWorld, patch: Record<string, unknown> = { status: "closed" }) {
  const args = { threadId: world.owner.refs.get("thread"), ...patch };
  return {
    args,
    a: actionSchema.parse({
      actor: "S1",
      tool: "save_thread_workstate",
      ...bindActorArguments(args, worldBindings(world)),
      captures: [],
      expect: "success",
      checks: ["workstate-patch"],
    }),
  };
}

it("records PATCH defaults, omission, clearing, a status change and its reapplication through relay and one fresh replay", async () => {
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
  const client = new Client({ name: "workstate-test", version: "1" });
  try {
    const c = relay.connections.find((c) => c.id === "S1")!;
    await client.connect(
      new StreamableHTTPClientTransport(new URL(c.endpoint), {
        requestInit: { headers: { authorization: `Bearer ${c.token}` } },
      }),
    );
    const patches: Record<string, unknown>[] = [
      { assigneePersonId: world.owner.refs.get("S1") },
      { status: "closed" },
      { assigneePersonId: null },
      { status: "in_progress" },
      { status: "in_progress" },
    ];
    for (const patch of patches) {
      const result = await client.request({
        method: "tools/call",
        params: { name: "save_thread_workstate", arguments: action(world, patch).args },
      });
      expect(result.isError).not.toBe(true);
      const text = result.content.find((c) => c.type === "text");
      expect(text?.type === "text" && JSON.parse(text.text)).toEqual(result.structuredContent);
      expect(qualityRecord.operations.at(-1)?.checks).toEqual([
        { id: "workstate-patch", status: "passed" },
      ]);
    }
    await session.finish();
  } finally {
    await client.close();
    await relay.close();
  }
  expect(operationCoverage(qualityRecord)).toMatchObject({ total: 5, checked: 5, unchecked: 0 });
  expect(saved.some((s) => s.includes('"state":"prepared"'))).toBe(true);
  expect(saved.some((s) => s.includes('"state":"sent"'))).toBe(true);
  for (const safe of saved)
    for (const secret of [
      ...world.owner.refs.values(),
      ...world.owner.secrets(),
      world.owner.database.url,
      "structuredContent",
      "updated_at",
      "notification_deliveries",
    ])
      expect(safe).not.toContain(secret);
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
  expect(diagnosis.contracts).toEqual(["workstate-patch"]);
  const replay = await replayQualityRecord(evidence, { executionSha: sha, createWorld: open });
  expect(replay.cleanup).toBe("passed");
  expect(replay.record.operations.map((op) => op.action)).toEqual(
    evidence.operations.map((op) => op.action),
  );
  expect(summarizeReplay(evidence, replay, sha)).toMatchObject({
    status: "passed",
    completedChecks: 5,
  });
  expect(summarizeReplay(evidence, { ...replay, cleanup: "failed" }, sha).status).toBe(
    "cleanup_pending",
  );
  const changed = structuredClone(replay);
  changed.record.operations[0]!.action.args!.status = "closed";
  expect(() => summarizeReplay(evidence, changed, sha)).toThrow("replay-action-mismatch");
  const full = structuredClone(evidence);
  full.operations = Array.from({ length: 100 }, () => structuredClone(evidence.operations[0]!));
  expect(Buffer.byteLength(serializeQualityRecord(full))).toBeLessThan(256 * 1024);
  expect(
    actionSchema.safeParse({
      ...full.operations[0]!.action,
      checks: Array(7).fill("workstate-patch"),
    }).success,
  ).toBe(false);
  for (const mutate of [
    (a: (typeof full.operations)[0]["action"]) => {
      a.actor = "S2";
    },
    (a: (typeof full.operations)[0]["action"]) => {
      a.bindings = [];
    },
    (a: (typeof full.operations)[0]["action"]) => {
      a.checks.push("workstate-patch");
    },
  ]) {
    const bad = structuredClone(evidence);
    mutate(bad.operations[0]!.action);
    expect(() => readEvidence(bad)).toThrow();
  }
  expect(() =>
    readEvidence({
      ...evidence,
      operations: [{ ...evidence.operations[0], checks: [{ id: "unknown", status: "passed" }] }],
    }),
  ).toThrow();
}, 180000);

it("detects independent expected-value, response shape, immutable-column and cross-domain violations", async () => {
  const world = await open(),
    { a, args } = action(world, {
      status: "in_progress",
      assigneePersonId: world.owner.refs.get("S1"),
    });
  let before = await refusalSnapshot(world);
  const first = await world.call("S1", a.tool, args);
  expect(await checkWorkstate(world, a, args, first.structuredContent!, before)).toBe("passed");
  const next = action(world, { status: "closed" });
  before = await refusalSnapshot(world);
  const result = await world.call("S1", a.tool, next.args),
    content = result.structuredContent!;
  expect(await checkWorkstate(world, next.a, next.args, content, before)).toBe("passed");
  const actual = content.workstate as Record<string, unknown>;
  for (const workstate of [
    {},
    { ...actual, extra: true },
    { ...actual, threadId: "wrong" },
    { ...actual, status: "open" },
    { ...actual, assigneePersonId: null },
    { ...actual, updatedAt: "wrong" },
  ])
    expect(await checkWorkstate(world, next.a, next.args, { workstate }, before)).toBe("violation");
  for (const key of Object.keys(actual)) {
    const workstate = { ...actual };
    delete workstate[key];
    expect(await checkWorkstate(world, next.a, next.args, { workstate }, before)).toBe("violation");
  }
  const changes = [
    "UPDATE thread_workstates SET assignee_person_id=NULL",
    "UPDATE thread_workstates SET status='in_progress'",
    "UPDATE thread_workstates SET created_at=created_at+interval '1 microsecond'",
    "UPDATE thread_workstates SET id=gen_random_uuid()",
    "DELETE FROM thread_workstates",
    "UPDATE threads SET updated_at=updated_at+interval '1 microsecond'",
    "INSERT INTO thread_workstates (organization_id,thread_id,status) SELECT organization_id,id,'open' FROM threads WHERE id<>$1",
    "INSERT INTO notification_dedupe (recipient_token,kind,channel,dedupe_key) VALUES (gen_random_uuid(),'message_received','email','workstate-probe')",
    "SELECT graphile_worker.add_job('synthetic', '{}'::json)",
  ];
  await world.owner.database.pool.query(`INSERT INTO threads (organization_id) VALUES ($1)`, [
    world.owner.refs.get("E2"),
  ]);
  // Re-snapshot so the deliberately created unrelated thread belongs to the baseline.
  before = await refusalSnapshot(world);
  for (const change of changes) {
    const client = await world.owner.database.pool.connect();
    try {
      await client.query("BEGIN");
      const changed = await client.query(change, change.includes("$1") ? [args.threadId] : []);
      expect(changed.rowCount).toBeGreaterThan(0);
      const scoped = {
        ...world,
        owner: { ...world.owner, database: { ...world.owner.database, pool: client } },
      } as unknown as PartyWorld;
      expect(await checkWorkstate(scoped, next.a, next.args, content, before)).toBe("violation");
      const row = (
        await client.query("SELECT * FROM thread_workstates WHERE thread_id=$1", [args.threadId])
      ).rows[0];
      const isWrongWorkstateRow =
        row && (row.status !== "closed" || row.assignee_person_id === null);
      if (isWrongWorkstateRow) {
        const sameWrong = {
          workstate: { ...actual, status: row.status, assigneePersonId: row.assignee_person_id },
        };
        expect(await checkWorkstate(scoped, next.a, next.args, sameWrong, before)).toBe(
          "violation",
        );
      }
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  // Timestamps may change on an identical write, including valid backwards movement.
  await world.owner.database.pool.query(
    "UPDATE thread_workstates SET updated_at=updated_at-interval '1 second'",
  );
  const time = (
    await world.owner.database.pool.query(
      "SELECT updated_at FROM thread_workstates WHERE thread_id=$1",
      [args.threadId],
    )
  ).rows[0].updated_at;
  expect(
    await checkWorkstate(
      world,
      next.a,
      next.args,
      { workstate: { ...actual, updatedAt: time.toISOString() } },
      before,
    ),
  ).toBe("passed");
  expect(await checkWorkstate(world, { ...next.a, actor: "S2" }, next.args, content, before)).toBe(
    "untested",
  );
  expect(await checkWorkstate(world, next.a, next.args, content)).toBe("untested");
}, 60000);

it("replays injected violations as violations and leaves errors and mismatches incomplete", async () => {
  const world = await open(),
    qualityRecord = record(world),
    { a } = action(world);
  const faulty = (freshWorld: PartyWorld): PartyWorld => ({
    ...freshWorld,
    call: async (...args) => {
      const response = await freshWorld.call(...args);
      if (response.structuredContent)
        (response.structuredContent.workstate as Record<string, unknown>).status = "open";
      return response;
    },
  });
  const session = recordingSession(faulty(world), qualityRecord, async () => {});
  await session.perform(a);
  await session.finish();
  expect(qualityRecord.operations[0]?.checks).toEqual([
    { id: "workstate-patch", status: "violation" },
  ]);
  const evidence = readEvidence(qualityRecord);
  const replay = await replayQualityRecord(evidence, {
    executionSha: sha,
    createWorld: async () => faulty(await open()),
  });
  expect(summarizeReplay(evidence, replay, sha).status).toBe("violation");
  for (const code of ["refused", "internal", "unavailable"]) {
    const failed = record(world);
    await recordingSession(
      {
        ...world,
        call: async () => ({
          isError: true,
          content: [
            { type: "text", text: JSON.stringify({ error: { code, message: "synthetic" } }) },
          ],
        }),
      },
      failed,
      async () => {},
    ).perform(a);
    expect(failed.operations[0]?.checks).toEqual([{ id: "workstate-patch", status: "untested" }]);
  }
  const mismatch = record(world);
  await recordingSession(world, mismatch, async () => {}).perform({ ...a, expect: "refusal" });
  expect(mismatch.operations[0]?.checks).toEqual([{ id: "workstate-patch", status: "untested" }]);
  const fresh = await open(),
    first = record(fresh);
  await recordingSession(fresh, first, async () => {}).perform(action(fresh).a);
  expect(first.operations[0]?.checks).toEqual([{ id: "workstate-patch", status: "passed" }]);
}, 180000);
