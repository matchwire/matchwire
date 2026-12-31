import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { baseDatabaseUrl, createTestDb, templateDatabaseName } from "@matchwire/db/testing";
import type { Finding } from "@matchwire/evals/quality-writer";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, expect, it, vi } from "vitest";
import { runActorTurn } from "./testing/quality-actor-process";
import { actorTrialComplete, exploreActorWorld } from "./testing/quality-actor-run";
import { ACTOR_SCENES, scenePerson, sceneRow, type SceneId } from "./testing/quality-actor-scenes";
import { admitLocal, summarizeReplay, type Admission } from "./testing/quality-admission";
import {
  finishDiagnosis,
  loadDiagnosis,
  newDiagnosis,
  saveDiagnosis,
  type Diagnosis,
} from "./testing/quality-diagnosis";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  operationCoverage,
  readQualityRecord,
  recordSchema,
  serializeQualityRecord,
  type QualityRecord,
} from "./testing/quality-record";
import { DELIVERY_CHECKS } from "./testing/quality-delivery-checks";
import { runQualityReplay } from "./testing/quality-record-owner";
import { sceneCoverage } from "./testing/quality-scene-coverage";
import { reconciledReading } from "./testing/quality-scene-reconciliation";
import { writeDiagnosed } from "./testing/quality-write";
import { qualityValidator } from "./testing/quality-validator";

vi.mock("./testing/quality-actor-process", async (importOriginal) => {
  const original = await importOriginal<typeof import("./testing/quality-actor-process")>();
  return { ...original, runActorTurn: vi.fn() };
});

const worlds: PartyWorld[] = [];
afterEach(async () => {
  vi.mocked(runActorTurn).mockReset();
  for (const world of worlds.splice(0)) await world.close();
});

type Line = readonly [
  tool: string,
  /** `answered` holds each tool's last response in this scene, for an id only a response gives. */
  args: (
    ref: (name: string) => string | undefined,
    answered: Record<string, unknown>,
  ) => Record<string, unknown>,
  refused?: true,
];
/** Each scene's script: what every party's turn does through its own relay connection. */
const SCRIPTS: Record<SceneId, Record<string, Line[]>> = {
  proposal: {
    "C1:start": [
      ["list_conversations", (ref) => ({ personId: ref("C1") })],
      [
        "reply_to_conversation",
        (ref) => ({
          personId: ref("C1"),
          threadId: ref("thread"),
          body: "Synthetic: how many office days does the team expect?",
        }),
      ],
    ],
    "S1:start": [
      ["get_employer_thread", (ref) => ({ threadId: ref("thread") })],
      [
        "reply_to_candidate",
        (ref) => ({
          senderPersonId: ref("S1"),
          threadId: ref("thread"),
          body: "Synthetic: one or two office days each week.",
        }),
      ],
    ],
    "C1:resume": [
      ["get_conversation", (ref) => ({ personId: ref("C1"), threadId: ref("thread") })],
      [
        "reply_to_conversation",
        (ref) => ({
          personId: ref("C1"),
          threadId: ref("thread"),
          body: "Synthetic: two office days works for me.",
        }),
      ],
    ],
  },
  "disclosure-authority": {
    "C1:start": [
      ["get_disclosure_policies", (ref) => ({ personId: ref("C1") })],
      [
        "set_disclosure_policy",
        (ref) => ({ personId: ref("C1"), subject: "phone", policy: "private" }),
      ],
      [
        "reply_to_conversation",
        (ref) => ({
          personId: ref("C1"),
          threadId: ref("thread"),
          body: "Synthetic: I keep my phone number to myself for now.",
        }),
      ],
    ],
    "S1:start": [
      ["get_employer_thread", (ref) => ({ threadId: ref("thread") })],
      [
        "reply_to_candidate",
        (ref) => ({
          senderPersonId: ref("S1"),
          threadId: ref("thread"),
          body: "Synthetic: understood, we will use this conversation.",
        }),
      ],
    ],
    "reader:start": [
      ["list_person_interests", (ref) => ({ personId: ref("C1") })],
      [
        "express_interest",
        (ref) => ({
          actorPersonId: ref("C1"),
          jobId: ref("B"),
          direction: "person_to_job",
          kind: "interested",
        }),
        true,
      ],
    ],
    "revocable:start": [
      ["list_person_interests", (ref) => ({ personId: ref("C1") }), true],
      ["get_disclosure_policies", (ref) => ({ personId: ref("C1") }), true],
    ],
    "C1:resume": [["list_conversations", (ref) => ({ personId: ref("C1") })]],
  },
  "post-interview": {
    "C1:start": [
      ["get_selection", (ref) => ({ personId: ref("C1"), candidacyId: ref("candidacy") })],
      [
        "record_interview_intent",
        (ref) => ({
          personId: ref("C1"),
          candidacyId: ref("candidacy"),
          slotId: ref("slot"),
          verdict: "continue",
        }),
      ],
      [
        "reply_to_conversation",
        (ref) => ({
          personId: ref("C1"),
          threadId: ref("thread"),
          body: "Synthetic: I would like to continue.",
        }),
      ],
    ],
    "S1:start": [
      ["get_pipeline_candidacy", (ref) => ({ candidacyId: ref("candidacy") })],
      ["get_employer_thread", (ref) => ({ threadId: ref("thread") })],
    ],
    "S2:start": [
      ["list_employer_threads", () => ({})],
      ["get_employer_thread", (ref) => ({ threadId: ref("thread") }), true],
      [
        "reply_to_candidate",
        (ref) => ({
          senderPersonId: ref("S2"),
          threadId: ref("thread"),
          body: "Synthetic unassigned reply",
        }),
        true,
      ],
      ["get_pipeline_candidacy", (ref) => ({ candidacyId: ref("candidacy") }), true],
    ],
    "C2:start": [
      ["list_person_interests", (ref) => ({ personId: ref("C2") })],
      ["list_conversations", (ref) => ({ personId: ref("C2") })],
      ["get_conversation", (ref) => ({ personId: ref("C2"), threadId: ref("thread") }), true],
      ["get_selection", (ref) => ({ personId: ref("C2"), candidacyId: ref("candidacy") }), true],
    ],
    "C1:resume": [["list_conversations", (ref) => ({ personId: ref("C1") })]],
  },
  "material-withdrawal": {
    "S1:start": [
      ["list_employer_threads", () => ({})],
      // Read while the document is still shared: nothing is withdrawn to ask about yet.
      ["get_employer_thread", (ref) => ({ threadId: ref("thread") })],
      [
        "reply_to_candidate",
        (ref) => ({
          senderPersonId: ref("S1"),
          threadId: ref("thread"),
          body: "Synthetic: thank you for the notes on your work.",
        }),
      ],
    ],
    "C1:start": [
      ["list_materials", (ref) => ({ personId: ref("C1") })],
      [
        "register_material",
        (ref) => ({ personId: ref("C1"), pastedText: "Synthetic second document\nMade-up notes." }),
      ],
      // The document just registered is known only from that response.
      [
        "grant_material_share",
        (ref, answered) => ({
          personId: ref("C1"),
          materialId: (answered.register_material as { material: { id: string } }).material.id,
          conversationId: ref("thread"),
        }),
      ],
      [
        "withdraw_material_share",
        (ref) => ({
          personId: ref("C1"),
          materialId: ref("material"),
          organizationId: ref("E1"),
        }),
      ],
      [
        "reply_to_conversation",
        (ref) => ({
          personId: ref("C1"),
          threadId: ref("thread"),
          body: "Synthetic: I have replaced the document I gave you.",
        }),
      ],
    ],
    "S1:resume": [["get_employer_thread", (ref) => ({ threadId: ref("thread") })]],
  },
  "interview-notices": {
    "C1:start": [
      ["get_conversation", (ref) => ({ personId: ref("C1"), threadId: ref("thread") })],
      [
        "respond_interview_slot",
        (ref) => ({ personId: ref("C1"), slotId: ref("slot"), response: "accepted" }),
      ],
      [
        "reply_to_conversation",
        (ref) => ({
          personId: ref("C1"),
          threadId: ref("thread"),
          body: "Synthetic: the time you offered works for me.",
        }),
      ],
    ],
    "S1:start": [
      ["get_employer_thread", (ref) => ({ threadId: ref("thread") })],
      ["confirm_interview_slot", (ref) => ({ slotId: ref("slot") })],
    ],
    "C1:resume": [["list_conversations", (ref) => ({ personId: ref("C1") })]],
  },
};

type Contract = QualityRecord["operations"][number]["action"]["checks"][number];
/**
 * Scripted parties play one scene through the relay, exactly as the MCP worker runs
 * it; what comes back is the record as the worker would save it, already admitted.
 */
/** The checks of a person's own operations that each scene's script asks for. */
const OWN_CHECKS: Record<SceneId, readonly Contract[]> = {
  proposal: ["message-persisted"],
  "disclosure-authority": ["own-decision-persisted", "disclosure-not-retroactive"],
  "post-interview": ["own-decision-persisted"],
  "material-withdrawal": ["withdrawn-material-absent"],
  "interview-notices": ["own-decision-persisted", ...DELIVERY_CHECKS],
};
async function play(id: SceneId, sourceSha: string, parent: string) {
  const row = sceneRow(id);
  const world = await createPartyWorld({
    seed: 3151,
    variant: row.variant,
    sourceSha,
    executionSha: sourceSha,
  });
  worlds.push(world);
  const ref = (name: string) => world.owner.refs.get(name);
  const temporary = join(parent, `${id}-actors`),
    store = join(parent, `${id}-store`);
  mkdirSync(temporary);
  mkdirSync(store);
  let failure: unknown;
  const answered: Record<string, unknown> = {};
  vi.mocked(runActorTurn).mockImplementation(async (options) => {
    const actor = basename(options.actor.cwd);
    const party = JSON.parse(readFileSync(options.actor.mcp, "utf8")).mcpServers.party;
    const client = new Client(
      { name: "scripted-party", version: "1" },
      { jsonSchemaValidator: qualityValidator },
    );
    try {
      // Each party is told its own turn of the scene, made with the id of the person it acts for.
      const told = ACTOR_SCENES[id].turns.find(
        (turn) => turn.actor === actor && turn.resume === options.resume,
      );
      expect(options.prompt).toBe(told?.prompt(ref(scenePerson(actor as never))));
      await client.connect(
        new StreamableHTTPClientTransport(new URL(party.url), {
          requestInit: { headers: party.headers },
        }),
      );
      const lines = SCRIPTS[id][`${actor}:${options.resume ? "resume" : "start"}`];
      if (!lines) throw new Error(`no script for ${actor}`);
      for (const [tool, args, refused] of lines) {
        const result = await client.request({
          method: "tools/call",
          params: { name: tool, arguments: args(ref, answered) },
        });
        answered[tool] = result.structuredContent;
        expect([actor, tool, result.isError === true]).toEqual([actor, tool, refused === true]);
      }
      writeFileSync(join(options.actor.config, `${options.actor.sessionId}.jsonl`), "{}\n");
      options.onResponse();
      return {
        status: "success",
        outputBytes: 0,
        responseEvents: 1,
        responses: 1,
        internalTools: 0,
        usage: "unknown",
        initialized: true,
      };
    } catch (error) {
      failure ??= error;
      throw error;
    } finally {
      await client.close();
    }
  });
  const explored = await exploreActorWorld(world, {
    sourceSha,
    trialId: crypto.randomUUID(),
    runId: "scripted",
    job: "actor-mcp",
    attempt: 1,
    model: "scripted",
    command: "unused",
    oauth: "scripted-oauth",
    purpose: id,
    temporary,
    store,
    signal: new AbortController().signal,
    onPid: () => {},
  });
  if (failure) throw failure;
  expect(explored.status).toBe("completed");
  const seeded = world.metadata.untested.filter((name) => !name.startsWith("unprocessed-job:"));
  await world.close();
  rmSync(temporary, { recursive: true, force: true });
  const evidence = readQualityRecord(
    JSON.parse(serializeQualityRecord(explored.record, explored.secrets)),
  );
  // Every party of the row acted in the scene's order, and the record names its scene.
  const lines = ACTOR_SCENES[id].turns.flatMap((turn) =>
    (SCRIPTS[id][`${turn.actor}:${turn.resume ? "resume" : "start"}`] ?? []).map(
      (line) => [turn.actor, ...line] as const,
    ),
  );
  expect(
    evidence.operations.map((op) => [op.action.actor, op.action.tool, op.observation]),
  ).toEqual(
    lines.map(([actor, tool, , refused]) => [actor, tool, refused ? "refusal" : "success"]),
  );
  expect(evidence.purposeId).toBe(id);
  expect(evidence.purpose).toBe(ACTOR_SCENES[id].purpose);
  // Every check asked for was answered, and none failed.
  expect(
    evidence.operations
      .flatMap((op) => op.checks.map((c) => c.status))
      .filter((s) => s !== "passed"),
  ).toEqual([]);
  const bounded = evidence.operations.filter((op) => !["C1", "S1"].includes(op.action.actor));
  // A scene of the two parties alone holds no bounded connection and judges no authority.
  const holdsBounded = row.parties.some((party) => !["C1", "S1"].includes(party));
  expect(bounded.length > 0).toBe(holdsBounded);
  for (const op of bounded)
    expect(op.action.checks.at(-1)).toBe(
      op.observation === "refusal" ? "refusal-no-effects" : "authority-bounds",
    );
  // B5: the same reading for every purpose and state.
  const coverage = sceneCoverage(evidence);
  expect(coverage).toMatchObject({
    purpose: id,
    variant: row.variant,
    unreached: [],
    ledgered: [],
    unlisted: [],
  });
  expect(coverage.reached).toEqual(expect.arrayContaining([...row.reaches]));
  expect(coverage.judged.includes("connection-authority")).toBe(holdsBounded);
  expect(coverage.seeded).toEqual(seeded);
  // T2: what this scripted record read is the reconciliation's row for its state and purpose.
  expect(coverage).toEqual(reconciledReading(row.variant, id));
  // Admission: the file, its bytes and the claims in it.
  const input = join(parent, `${id}-record.json`);
  writeFileSync(input, JSON.stringify(evidence));
  const admission = admitLocal(input);
  expect(admission.record).toEqual(evidence);
  return { row, explored, evidence, coverage, admission, input, own: OWN_CHECKS[id] };
}

/** What a finished diagnosis of a played scene holds, whichever way its replays were run. */
function expectDiagnosed(
  played: Awaited<ReturnType<typeof play>>,
  diagnosis: Diagnosis,
  replayed: QualityRecord,
) {
  const { evidence, coverage, row, explored } = played;
  const checks = evidence.operations.flatMap((op) => op.checks).length;
  // A scene in which nothing was refused replays as passed, and its diagnosis finds no violation.
  const refusals = evidence.operations.some((op) => op.observation === "refusal");
  expect(diagnosis).toMatchObject({
    classification: refusals ? "expected_refusal" : "no_violation",
    pending: "none",
    cleanupParent: null,
    frequency: { violations: 0 },
  });
  expect(diagnosis.attempts.map((attempt) => attempt.revision).slice(0, 2)).toEqual([
    "source",
    "main",
  ]);
  for (const attempt of diagnosis.attempts)
    expect(attempt.result).toMatchObject({
      status: refusals ? "expected_refusal" : "passed",
      completedChecks: checks,
      violations: [],
    });
  expect(diagnosis.contracts).toEqual(
    [...new Set(evidence.operations.flatMap((op) => op.action.checks))].sort(),
  );
  expect(diagnosis.contracts).toEqual(
    expect.arrayContaining([
      ...(refusals ? ["authority-bounds", "refusal-no-effects"] : []),
      ...played.own,
    ]),
  );
  // The replay is the same scene, read the same way, in a world of its own.
  expect(replayed.purposeId).toBe(evidence.purposeId);
  expect(replayed.operations.map((op) => [op.action, op.observation, op.checks])).toEqual(
    evidence.operations.map((op) => [op.action, op.observation, op.checks]),
  );
  expect({ ...sceneCoverage(replayed), seeded: coverage.seeded }).toEqual(coverage);
  expect(operationCoverage(replayed)).toEqual(operationCoverage(evidence));
  // The worker's own completion rule, over this scene's parties and turns.
  expect(
    actorTrialComplete({
      purpose: evidence.purposeId,
      status: explored.status,
      turns: explored.turns,
      replay: diagnosis.attempts[1]?.result,
      discoveryOperations: evidence.operations.length,
      replayedOperations: replayed.operations.filter((op) => op.state === "observed").length,
      actorCalls: Object.fromEntries(
        row.parties.map((party) => [
          party,
          evidence.operations.filter((op) => op.action.actor === party).length,
        ]),
      ),
      freeFormBodies: evidence.operations.filter((op) => typeof op.action.args?.body === "string")
        .length,
    }),
  ).toBe(true);
}

/**
 * The writer's entrance: this diagnosis is no bug, and one whose main replay violated a
 * check reaches the writer as a finding that names that check.
 */
async function expectWriterEntrance(
  admission: Admission,
  diagnosis: Diagnosis,
  contract: Contract = "authority-bounds",
) {
  const findings: Finding[] = [];
  const writer = {
    inspect: async () => ({ state: "complete" as const, owners: [] }),
    recover: async () => ({ state: "complete" as const, owners: [] }),
    run: async (finding: Finding) => {
      findings.push(finding);
      return { state: "pending" as const, reason: "scripted-writer" };
    },
  };
  const entrance = {
    repo: "matchwire/matchwire",
    repository: { isolatedProof: true as const },
    writer: writer as never,
    existingPrs: async () => [],
    attribute: async () => ({
      identity: `sha256:${"c".repeat(64)}`,
      contract,
      path: "packages/mcp/src/auth.ts",
      rationale: "Synthetic: a bounded connection's call went through",
      expected: "refused",
      actual: "succeeded",
    }),
  };
  expect(await writeDiagnosed(admission, diagnosis, entrance)).toMatchObject({ state: "nonbug" });
  expect(findings).toEqual([]);
  const record = recordSchema.parse(admission.record);
  const operation = record.operations.findIndex((op) => op.action.checks.includes(contract));
  expect(operation).toBeGreaterThanOrEqual(0);
  const violated = structuredClone(diagnosis);
  for (const attempt of violated.attempts)
    if (attempt.revision === "main") {
      attempt.result.status = "violation";
      attempt.result.violations = [{ operation, contract }];
    }
  const bug = finishDiagnosis(violated);
  expect(bug.classification).toBe("bug");
  expect(await writeDiagnosed(admission, bug, entrance)).toMatchObject({
    state: "pending",
    reason: "scripted-writer",
  });
  expect(findings).toHaveLength(1);
  expect(findings[0]).toMatchObject({
    occurrence: admission.occurrence,
    sourceSha: diagnosis.sourceSha,
    mainSha: diagnosis.mainSha,
    cause: { contract },
  });
}

it("B4/B5: the disclosure scene's record passes admission, diagnosis, the writer's entrance and replay through the tracked replay worker on this tree", async () => {
  // Building each revision in its own checkout is the same for every record and is proved
  // by quality-revisions.integration.test.ts; what this scene adds is here: the person's own
  // disclosure decision, and two bounded connections whose refused calls replay as refused.
  const observer = await createTestDb();
  const parent = mkdtempSync(join(tmpdir(), "quality-scene-pipeline-"));
  const source = "a".repeat(40),
    main = "b".repeat(40);
  try {
    const played = await play("disclosure-authority", source, parent);
    const diagnosis = newDiagnosis(played.admission, basename(played.input), false);
    diagnosis.mainSha = main;
    diagnosis.resolvedMainSha = main;
    const namespaces: string[] = [],
      backends: number[] = [];
    let replayed: QualityRecord | undefined;
    for (const [revision, executionSha] of [
      ["source", source],
      ["main", main],
    ] as const) {
      const result = await runQualityReplay(played.evidence, executionSha, {
        databaseUrl: baseDatabaseUrl(),
        template: templateDatabaseName(),
        onNamespace: (prefix) => namespaces.push(prefix),
        onBackend: (pid) => backends.push(pid),
      });
      expect(result).toMatchObject({ termination: "completed", cleanup: "passed" });
      replayed = recordSchema.parse(result.record);
      diagnosis.attempts.push({
        revision,
        result: summarizeReplay(played.evidence, result, executionSha),
      });
    }
    const finished = finishDiagnosis(diagnosis);
    const path = saveDiagnosis(join(parent, "evidence"), played.input, finished);
    expect(loadDiagnosis(path)).toEqual(finished);
    expectDiagnosed(played, finished, replayed!);
    await expectWriterEntrance(played.admission, finished);
    for (const contract of played.own)
      await expectWriterEntrance(played.admission, finished, contract);
    // Nothing of either replay is left: no clone, no connection, no backend.
    expect(namespaces).toHaveLength(2);
    for (const prefix of namespaces) {
      const pattern = `${prefix.replaceAll("_", "\\_")}%`;
      for (const sql of [
        "SELECT datname FROM pg_database WHERE datname LIKE $1",
        "SELECT pid FROM pg_stat_activity WHERE datname LIKE $1",
      ])
        expect((await observer.pool.query(sql, [pattern])).rows).toEqual([]);
    }
    expect(backends).toHaveLength(2);
    for (const pid of backends) expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    await observer.drop();
    rmSync(parent, { recursive: true, force: true });
  }
}, 600_000);

it("B4/B5: the post-interview scene, scripted, is played by its four parties and admitted with the reading the reconciliation holds", async () => {
  const parent = mkdtempSync(join(tmpdir(), "quality-scene-pipeline-"));
  try {
    await play("post-interview", "a".repeat(40), parent);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 300_000);

it("T1: the material scene, scripted, names a document learned from a response, reads the withdrawn one as absent and is admitted", async () => {
  const parent = mkdtempSync(join(tmpdir(), "quality-scene-pipeline-"));
  try {
    const played = await play("material-withdrawal", "a".repeat(40), parent);
    // K2: the second document was learned from the registration's response, then named.
    const [registered, shared] = ["register_material", "grant_material_share"].map(
      (tool) => played.evidence.operations.find((op) => op.action.tool === tool)!.action,
    );
    const [capture] = registered!.captures;
    expect(capture).toMatchObject({ path: ["material", "id"], ref: { kind: "material" } });
    expect(shared!.bindings).toEqual([
      { path: ["personId"], ref: { name: "C1", kind: "actor" } },
      { path: ["materialId"], ref: capture!.ref },
      { path: ["conversationId"], ref: { name: "thread", kind: "thread" } },
    ]);
    // The list held only the seeded document, which the record already names.
    expect(
      played.evidence.operations.find((op) => op.action.tool === "list_materials")!.action.captures,
    ).toEqual([]);
    // The company's read after the withdrawal carried the check, and it passed.
    expect(played.evidence.operations.at(-1)).toMatchObject({
      action: { actor: "S1", tool: "get_employer_thread" },
      checks: expect.arrayContaining([{ id: "withdrawn-material-absent", status: "passed" }]),
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 300_000);

it("N4: the interview notices scene, scripted, carries the three delivery checks the relay asked for and is admitted", async () => {
  const parent = mkdtempSync(join(tmpdir(), "quality-scene-pipeline-"));
  try {
    const played = await play("interview-notices", "a".repeat(40), parent);
    // The relay asked the three checks of the answer and of the confirmation, after each
    // operation's own check, and of no read and no message; every one of them passed.
    expect(
      played.evidence.operations.map((op) => [op.action.tool, op.checks.map((c) => c.id)]),
    ).toEqual([
      ["get_conversation", ["thread-facts", "thread-messages"]],
      ["respond_interview_slot", ["own-decision-persisted", ...DELIVERY_CHECKS]],
      ["reply_to_conversation", ["message-persisted"]],
      ["get_employer_thread", ["thread-facts", "thread-messages", "interview-facts"]],
      ["confirm_interview_slot", ["interview-facts", ...DELIVERY_CHECKS]],
      ["list_conversations", ["thread-facts"]],
    ]);
    expect(played.coverage).toMatchObject({
      reached: ["conversation", "slot-response", "slot-confirmation", "notification-delivery"],
      judged: ["conversation", "slot-response", "slot-confirmation", "notification-delivery"],
    });
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 300_000);

it("T2: the daily proposal scene, scripted, opens the conversation and is admitted with the reading the reconciliation holds", async () => {
  const parent = mkdtempSync(join(tmpdir(), "quality-scene-pipeline-"));
  try {
    const played = await play("proposal", "a".repeat(40), parent);
    // The state seeded no message, so the first one is the opening message.
    expect(played.coverage).toMatchObject({
      reached: ["opening-message", "conversation"],
      judged: ["opening-message", "conversation"],
    });
    expect(played.evidence.operations.every((op) => op.observation === "success")).toBe(true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}, 300_000);
