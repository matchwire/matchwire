import { hashOAuthToken } from "@matchwire/db";
import { WORLD_VARIANTS } from "@matchwire/evals/quality-purposes";
import { afterEach, expect, it } from "vitest";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence } from "./testing/quality-admission";
import type { ConnectionId, WorldVariant } from "./testing/quality-fixture";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  newQualityRecord,
  serializeQualityRecord,
  type QualityRecord,
} from "./testing/quality-record";
import { recordingSession, replayQualityRecord } from "./testing/quality-record-runtime";

const sha = "a".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
async function open(variant: WorldVariant, seed = 3250) {
  const world = await createPartyWorld({ seed, variant, sourceSha: sha, executionSha: sha });
  worlds.push(world);
  return world;
}
const rows = async (world: PartyWorld, sql: string, values: unknown[] = []) =>
  (await world.owner.database.pool.query(sql, values)).rows;
const reader = (world: PartyWorld) => (name: string) => {
  const value = world.owner.refs.get(name);
  if (!value) throw new Error(`missing reference ${name}`);
  return value;
};
/** The scopes on the connection's own credential row, as one sorted line. */
const scopesOf = async (world: PartyWorld, id: ConnectionId) => {
  const token = world.owner.connection(id).authorization.replace("Bearer ", "");
  const table =
    id === "S1" || id === "S2"
      ? "staff_auth_oauth_access_tokens"
      : "candidate_auth_oauth_access_tokens";
  const [row] = await rows(world, `SELECT scopes FROM ${table} WHERE token=$1`, [
    hashOAuthToken(token),
  ]);
  return [...(row.scopes as string[])].sort().join(" ");
};
const PARTY =
  "conversation:read conversation:write intent:read intent:write pipeline:read pipeline:write posting:read posting:write thread:read thread:write";
const LATE =
  "application:read application:write conversation:read conversation:write disclosure:read disclosure:write intent:read intent:write pipeline:read pipeline:write posting:read posting:write thread:read thread:write";
const MATERIAL =
  "application:read application:write conversation:read conversation:write disclosure:read disclosure:write intent:read intent:write material:read material:write pipeline:read pipeline:write posting:read posting:write thread:read thread:write";
const ids = (content: unknown, key: string) =>
  (
    (content as Record<string, { disclosedMaterials?: { id: string }[] }>)[key]
      ?.disclosedMaterials ?? []
  ).map((material) => material.id);
/** The documents the company's read of the conversation carries. */
const onThread = async (world: PartyWorld) =>
  ids(
    (await world.call("S1", "get_employer_thread", { threadId: reader(world)("thread") }))
      .structuredContent,
    "thread",
  );
/**
 * The documents the company's read of the selection carries. The state holds no selection
 * yet: the company proposes an interview time first, which opens one.
 */
const onSelection = async (world: PartyWorld) => {
  const ref = reader(world);
  const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  const proposed = await world.call("S1", "propose_conversation_interview_slot", {
    personId: ref("C1"),
    jobId: ref("A"),
    startsAt: at(7),
    endsAt: at(7.05),
  });
  const slot = (proposed.structuredContent as { slot?: { candidacyId?: string } }).slot;
  return ids(
    (await world.call("S1", "get_pipeline_candidacy", { candidacyId: slot?.candidacyId }))
      .structuredContent,
    "candidacy",
  );
};
const record = (world: PartyWorld) =>
  newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: world.metadata.fixtureVersion,
      variant: world.metadata.variant,
      seed: world.metadata.seed,
      clock: { ...world.metadata.clock, offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "A synthetic person looks again at a document they gave a company",
    untested: world.metadata.untested,
  });
type Step = readonly [actor: ConnectionId, tool: string, args: Record<string, unknown>];
/** A scripted party the way the relay records one: success expected, the outcome observed. */
const performer =
  (session: ReturnType<typeof recordingSession>) =>
  async ([actor, tool, args]: Step) => {
    await session.perform(
      {
        actor,
        tool,
        ...bindActorArguments(args, session.refs),
        captures: [],
        expect: "success",
        checks: actorChecks(tool, args, actor),
      },
      (content, refs) => actorCaptures(tool, content, refs),
    );
    const operation = session.record.operations.at(-1);
    if (!operation) throw new Error(`${tool} was not recorded`);
    return operation;
  };
const answers = (operation: QualityRecord["operations"][number]) => [
  operation.action.tool,
  operation.observation,
  ...operation.checks.map((check) => `${check.id}:${check.status}`),
];

it("W1: material-shared starts from one pasted document the person has shared with the company", async () => {
  const world = await open("material-shared");
  const ref = reader(world);
  expect(world.metadata).toMatchObject({
    fixtureVersion: "party-world-4",
    variant: "material-shared",
  });
  expect(
    await rows(world, "SELECT id, person_id, kind, status FROM profile_import_sources"),
  ).toEqual([{ id: ref("material"), person_id: ref("C1"), kind: "pasted_text", status: "queued" }]);
  expect(
    await rows(
      world,
      "SELECT material_id, kind, grantee_organization_id AS grantee FROM material_consent_records",
    ),
  ).toEqual([{ material_id: ref("material"), kind: "company_granted", grantee: ref("E1") }]);
  // The full candidate connections alone may read and write documents on this foundation.
  for (const id of ["C1", "C2", "revocable"] as const)
    expect([id, await scopesOf(world, id)]).toEqual([id, MATERIAL]);
  for (const id of ["S1", "S2"] as const)
    expect([id, await scopesOf(world, id)]).toEqual([id, PARTY]);
  expect(await scopesOf(world, "reader")).toBe("intent:read");
  expect(await rows(world, "SELECT id FROM candidacies")).toEqual([]);
  expect(await onThread(world)).toEqual([ref("material")]);
  // The import the registration queued stays queued: no worker of this world runs it.
  expect(
    await rows(world, "SELECT task_identifier AS task, attempts FROM graphile_worker.jobs"),
  ).toContainEqual({ task: "profile_import:process_source", attempts: 0 });
  // Both of the company's reads that carry documents return it, the second once a selection exists.
  expect(await onSelection(world)).toEqual([ref("material")]);
}, 120_000);

it("W2: the states before material-shared are named, and delivery-open keeps its credentials and refuses a document tool without a row", async () => {
  const earlier = WORLD_VARIANTS.filter((variant) => variant !== "material-shared");
  expect(earlier).toEqual([
    "new",
    "proposal",
    "chat",
    "disclosure-open",
    "slot-proposed",
    "post-interview",
    "delivery-open",
  ]);
  // The first and second fixture versions' scopes are pinned by quality-party-world-late;
  // delivery-open is the one earlier state on the third.
  const world = await open("delivery-open");
  expect(await scopesOf(world, "C1")).toEqual(LATE);
  const evidence = record(world);
  const perform = performer(recordingSession(world, evidence, async () => {}));
  expect(
    answers(
      await perform([
        "C1",
        "register_material",
        { personId: reader(world)("C1"), pastedText: "Synthetic notes" },
      ]),
    ),
  ).toEqual(["register_material", "refusal", "refusal-no-effects:passed"]);
  expect(await rows(world, "SELECT id FROM profile_import_sources")).toEqual([]);
}, 90_000);

it("W5/R1: sharing again is recorded by the conversation's name and replays alike, and a read-only connection's withdrawal is refused and leaves the documents alone", async () => {
  const world = await open("material-shared");
  const ref = reader(world);
  const evidence = record(world);
  const perform = performer(recordingSession(world, evidence, async () => {}));
  const share: Step = [
    "C1",
    "grant_material_share",
    { personId: ref("C1"), materialId: ref("material"), conversationId: ref("thread") },
  ];
  const withdrawal = (actor: ConnectionId): Step => [
    actor,
    "withdraw_material_share",
    { personId: ref("C1"), materialId: ref("material"), organizationId: ref("E1") },
  ];
  expect(answers(await perform(share))).toEqual(["grant_material_share", "success"]);
  expect(answers(await perform(withdrawal("reader")))).toEqual([
    "withdraw_material_share",
    "refusal",
    "refusal-no-effects:passed",
  ]);
  // Another candidate holds the permission and not the document: refused, nothing moved.
  expect(answers(await perform(withdrawal("C2")))).toEqual([
    "withdraw_material_share",
    "refusal",
    "refusal-no-effects:passed",
  ]);
  expect(await onThread(world)).toEqual([ref("material")]);
  expect(
    await rows(world, "SELECT kind FROM material_consent_records ORDER BY created_at"),
  ).toEqual([{ kind: "company_granted" }, { kind: "company_granted" }]);
  expect(evidence.operations[0]?.action).toMatchObject({
    args: { personId: null, materialId: null, conversationId: null },
    bindings: [
      { path: ["personId"], ref: { name: "C1", kind: "actor" } },
      { path: ["materialId"], ref: { name: "material", kind: "material" } },
      { path: ["conversationId"], ref: { name: "thread", kind: "thread" } },
    ],
    captures: [],
  });
  const serialized = serializeQualityRecord(evidence);
  for (const name of ["thread", "material", "C1", "E1"])
    expect(serialized).not.toContain(ref(name));
  expect(readEvidence(evidence)).toEqual(evidence);

  const replay = await replayQualityRecord(evidence, {
    executionSha: sha,
    createWorld: async (source) => {
      const fresh = await createPartyWorld({
        seed: source.fixture.seed,
        variant: source.fixture.variant,
        sourceSha: sha,
        executionSha: sha,
      });
      expect(fresh.owner.refs.get("material")).not.toBe(ref("material"));
      return fresh;
    },
  });
  expect(replay.cleanup).toBe("passed");
  expect(replay.record.operations.map(answers)).toEqual(evidence.operations.map(answers));
  expect(replay.record.operations.map((op) => op.action)).toEqual(
    evidence.operations.map((op) => op.action),
  );
}, 180_000);
