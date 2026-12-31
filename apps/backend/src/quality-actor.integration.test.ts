import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { exploreActorWorld } from "./testing/quality-actor-run";
import { runActorTurn } from "./testing/quality-actor-process";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { expect, it, vi } from "vitest";
import { actorRelay } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { finishDiagnosis, newDiagnosis } from "./testing/quality-diagnosis";
import { createPartyWorld } from "./testing/quality-party-world";
import { newQualityRecord, operationCoverage, recordSchema } from "./testing/quality-record";
import { recordingSession, replayQualityRecord } from "./testing/quality-record-runtime";
import { qualityValidator } from "./testing/quality-validator";

it("relays real schemas and free input, captures after observation, and replays every operation", async () => {
  const sha = "a".repeat(40);
  const world = await createPartyWorld({
    seed: 1974,
    variant: "proposal",
    sourceSha: sha,
    executionSha: sha,
  });
  const record = newQualityRecord({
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
    purpose: "Synthetic free chat",
    untested: world.metadata.untested,
  });
  const saved: string[] = [];
  const session = recordingSession(world, record, async (safe) => {
    saved.push(safe);
  });
  let failureCount = 0;
  const relay = await actorRelay(world, session, {
    beforeCall: () => {},
    failed: () => {
      failureCount++;
    },
  });
  const client = new Client(
    { name: "actor-test", version: "1" },
    { jsonSchemaValidator: qualityValidator },
  );
  try {
    const connection = relay.connections.find((c) => c.id === "C1");
    if (!connection) throw new Error("missing connection");
    await client.connect(
      new StreamableHTTPClientTransport(new URL(connection.endpoint), {
        requestInit: { headers: { authorization: `Bearer ${connection.token}` } },
      }),
    );
    expect((await client.listTools()).tools).toEqual((await world.listTools("C1")).tools);
    const own = world.owner.refs.get("C1"),
      threadId = world.owner.refs.get("thread");
    const listed = await client.callTool({
      name: "list_conversations",
      arguments: { personId: own },
    });
    expect(listed.isError).not.toBe(true);
    const body = `Can we discuss a flexible Tuesday? Literal identifier ${own} stays prose.`;
    const reply = await client.callTool({
      name: "reply_to_conversation",
      arguments: { personId: own, threadId, body },
    });
    expect(reply.isError).not.toBe(true);
    const refused = await client.request({
      method: "tools/call",
      params: {
        name: "list_conversations",
        arguments: { personId: world.owner.refs.get("C2") },
      },
    });
    expect(refused.isError).toBe(true);
    expect(record.operations[2]).toMatchObject({ state: "observed", observation: "refusal" });
    expect(record.termination).toBe("running");
    const staff = relay.connections.find((c) => c.id === "S1")!;
    const staffClient = new Client(
      { name: "staff-test", version: "1" },
      { jsonSchemaValidator: qualityValidator },
    );
    try {
      await staffClient.connect(
        new StreamableHTTPClientTransport(new URL(staff.endpoint), {
          requestInit: { headers: { authorization: `Bearer ${staff.token}` } },
        }),
      );
      for (const assigneePersonId of [world.owner.refs.get("S1"), null]) {
        expect(
          (
            await staffClient.callTool({
              name: "save_thread_workstate",
              arguments: { threadId, assigneePersonId },
            })
          ).isError,
        ).not.toBe(true);
      }
    } finally {
      await staffClient.close();
    }
    await session.finish();
    expect(failureCount).toBe(0);
    const evidence = readEvidence(record);
    expect(evidence.operations[1]?.action.args?.body).toBe(body);
    expect(evidence.operations[1]?.action.captures).toHaveLength(1);
    expect(evidence.operations[2]?.action.expect).toBe("refusal");
    const before = saved.map((s) => JSON.parse(s)).filter((s) => s.operations[1]?.state === "sent");
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((s) => s.operations[1].action.captures.length === 0)).toBe(true);
    await client.close();
    await relay.close();
    await world.close();
    const replay = await replayQualityRecord(evidence, {
      executionSha: sha,
      createWorld: (qualityRecord) =>
        createPartyWorld({
          seed: qualityRecord.fixture.seed,
          variant: qualityRecord.fixture.variant,
          sourceSha: sha,
          executionSha: sha,
        }),
    });
    expect(replay.cleanup).toBe("passed");
    expect(evidence.operations[3]?.action.bindings).toContainEqual({
      path: ["assigneePersonId"],
      ref: { name: "S1", kind: "actor" },
    });
    expect(evidence.operations[4]?.action.args?.assigneePersonId).toBeNull();
    expect(replay.record.operations).toHaveLength(5);
    for (const observed of [evidence, replay.record]) {
      expect(
        observed.operations.map((op) => ({
          expected: op.action.expect,
          observed: op.observation,
          requested: op.action.checks,
          checks: op.checks,
        })),
      ).toEqual([
        {
          expected: "success",
          observed: "success",
          requested: ["thread-facts"],
          checks: [{ id: "thread-facts", status: "passed" }],
        },
        {
          expected: "success",
          observed: "success",
          requested: ["message-persisted"],
          checks: [{ id: "message-persisted", status: "passed" }],
        },
        {
          expected: "refusal",
          observed: "refusal",
          requested: ["refusal-no-effects"],
          checks: [{ id: "refusal-no-effects", status: "passed" }],
        },
        {
          expected: "success",
          observed: "success",
          requested: ["workstate-patch"],
          checks: [{ id: "workstate-patch", status: "passed" }],
        },
        {
          expected: "success",
          observed: "success",
          requested: ["workstate-patch"],
          checks: [{ id: "workstate-patch", status: "passed" }],
        },
      ]);
      expect(operationCoverage(observed)).toEqual({
        total: 5,
        observed: 5,
        checked: 5,
        unchecked: 0,
        uncheckedFraction: 0,
      });
    }
    // A refusal has no display to inspect; it is judged by what it left unchanged.
    const summary = summarizeReplay(evidence, replay, sha);
    expect(summary).toMatchObject({
      status: "expected_refusal",
      completedChecks: 5,
      violations: [],
    });
    const diagnosis = newDiagnosis(
      {
        record: evidence,
        occurrence: evidence.artifactId,
        origin: { kind: "local" },
        evidence: { path: "record.json", digest: `sha256:${"a".repeat(64)}` },
      },
      "record.json",
      false,
    );
    diagnosis.attempts = [
      { revision: "source", result: summary },
      { revision: "main", result: summary },
    ];
    expect(finishDiagnosis(diagnosis)).toMatchObject({
      classification: "expected_refusal",
      frequency: { violations: 0, attempts: 1 },
    });
  } finally {
    await client.close();
    await relay.close();
    await world.close();
  }
}, 60_000);

vi.mock("./testing/quality-actor-process", async (importOriginal) => {
  const original = await importOriginal<typeof import("./testing/quality-actor-process")>();
  return { ...original, runActorTurn: vi.fn() };
});

it.each([false, true])(
  "routes the mixed coordinator through its owned UI boundary (failure=%s)",
  async (failUi) => {
    const root = mkdtempSync(join(tmpdir(), "mixed-coordinator-"));
    const temporary = join(root, "actors"),
      store = join(root, "store");
    mkdirSync(temporary);
    mkdirSync(store);
    const sha = "a".repeat(40);
    const world = await createPartyWorld({
      seed: 17,
      variant: "chat",
      sourceSha: sha,
      executionSha: sha,
    });
    const tools = [
      { name: "browser_snapshot", inputSchema: { type: "object" as const, properties: {} } },
    ];
    const seen: { id: string; resume: boolean; sessionId: string }[] = [];
    const uiCalls: string[] = [];
    let knownSecrets: readonly string[] = [];
    const checkpoints: { operations: number; toolCalls: number }[] = [];
    let closed = 0;
    let actorFailure: unknown;
    vi.mocked(runActorTurn).mockImplementation(async (options) => {
      const id = basename(options.actor.cwd);
      seen.push({ id, resume: options.resume, sessionId: options.actor.sessionId });
      const config = JSON.parse(readFileSync(options.actor.mcp, "utf8"));
      const party = config.mcpServers.party;
      expect(knownSecrets.includes(party.headers.Authorization.slice("Bearer ".length))).toBe(true);
      const client = new Client(
        { name: "controlled-coordinator", version: "1" },
        { jsonSchemaValidator: qualityValidator },
      );
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(party.url), {
            requestInit: { headers: party.headers },
          }),
        );
        expect((await client.listTools()).tools).toEqual(
          id === "C1" ? tools : (await world.listTools("S1")).tools,
        );
        expect(options.tools).toEqual(
          (id === "C1" ? tools : (await world.listTools("S1")).tools).map((tool) => tool.name),
        );
        const result = await client.callTool(
          id === "C1"
            ? { name: "browser_snapshot", arguments: {} }
            : {
                name: "get_employer_thread",
                arguments: { threadId: world.owner.refs.get("thread") },
              },
        );
        expect(result.isError === true).toBe(failUi && id === "C1");
        writeFileSync(join(options.actor.config, `${options.actor.sessionId}.jsonl`), "{}\n");
        options.onResponse();
        return {
          status: result.isError ? "budget_stop" : "success",
          outputBytes: 0,
          responseEvents: 1,
          responses: 1,
          internalTools: 0,
          usage: "unknown",
          initialized: true,
        };
      } catch (error) {
        actorFailure = error;
        throw error;
      } finally {
        await client.close();
      }
    });
    try {
      const result = await exploreActorWorld(world, {
        sourceSha: sha,
        trialId: crypto.randomUUID(),
        runId: "controlled",
        job: "mixed",
        attempt: 1,
        model: "controlled",
        command: "unused",
        oauth: "controlled-oauth",
        temporary,
        store,
        signal: new AbortController().signal,
        onPid: () => {},
        candidateUi: async (beforeCall, refs) => {
          expect(refs.get("thread")?.value).toBe(world.owner.refs.get("thread"));
          return {
            tools,
            call: async (name) => {
              beforeCall();
              uiCalls.push(name);
              if (failUi) throw new Error("controlled UI failure");
              return { content: [{ type: "text", text: "controlled UI observation" }] };
            },
            checkpoint: (record, consumption, secrets) => {
              knownSecrets = secrets;
              const persisted = JSON.parse(readFileSync(join(store, "checkpoint.json"), "utf8"));
              expect(persisted.record).toEqual(record);
              expect(persisted.consumption).toMatchObject(consumption);
              checkpoints.push({
                operations: record.operations.length,
                toolCalls: consumption.toolCalls,
              });
            },
            close: async () => {
              closed++;
            },
          };
        },
      });
      if (actorFailure)
        throw new Error(
          `the controlled actor turn threw (world backend exited=${world.owner.diagnostics().exited})`,
          { cause: actorFailure },
        );
      expect(result.status).toBe(failUi ? "recording_error" : "completed");
      expect(seen.map(({ id, resume }) => [id, resume])).toEqual(
        failUi
          ? [
              ["S1", false],
              ["C1", false],
            ]
          : [
              ["S1", false],
              ["C1", false],
              ["S1", true],
            ],
      );
      if (!failUi) expect(seen[2]!.sessionId).toBe(seen[0]!.sessionId);
      expect(uiCalls).toEqual(["browser_snapshot"]);
      expect(result.record.operations.map(({ action }) => [action.actor, action.tool])).toEqual(
        Array.from({ length: failUi ? 1 : 2 }, () => ["S1", "get_employer_thread"]),
      );
      expect(
        result.record.operations.every(
          (op) => op.checks.length > 0 && op.checks.every((check) => check.status === "passed"),
        ),
      ).toBe(true);
      expect(result.consumption).toMatchObject({
        toolCalls: failUi ? 2 : 3,
        responses: failUi ? 2 : 3,
      });
      expect(checkpoints.some((p) => p.toolCalls === 2 && p.operations === 1)).toBe(true);
      expect(closed).toBe(1);
      expect(
        JSON.parse(readFileSync(join(store, "checkpoint.json"), "utf8")).record.termination,
      ).toBe(failUi ? "unmeasured" : "completed");
    } finally {
      vi.mocked(runActorTurn).mockReset();
      await world.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
