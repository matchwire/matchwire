import { hashOAuthToken } from "@matchwire/db";
import { afterEach, expect, it } from "vitest";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { newDiagnosis } from "./testing/quality-diagnosis";
import type { ConnectionId, WorldVariant } from "./testing/quality-fixture";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import { newQualityRecord, type QualityRecord } from "./testing/quality-record";
import { recordingSession, replayQualityRecord } from "./testing/quality-record-runtime";
import { REFUSAL_SNAPSHOT_TABLES } from "./testing/quality-refusal-checks";

const sha = "a".repeat(40),
  main = "b".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
async function open(variant: WorldVariant, seed = 3151) {
  const world = await createPartyWorld({ seed, variant, sourceSha: sha, executionSha: sha });
  worlds.push(world);
  return world;
}
const record = (world: PartyWorld, purposeId?: QualityRecord["purposeId"]) =>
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
    purpose: "Synthetic connections that hold no authority are refused",
    ...(purposeId ? { purposeId } : {}),
    untested: world.metadata.untested,
  });
type Step = readonly [actor: ConnectionId, tool: string, args: Record<string, unknown>];
/** A scripted party the way the relay records one: success expected, the outcome observed. */
const performer =
  (session: ReturnType<typeof recordingSession>) =>
  ([actor, tool, args]: Step) =>
    session.perform(
      {
        actor,
        tool,
        ...bindActorArguments(args, session.refs),
        captures: [],
        expect: "success",
        checks: actorChecks(tool, args),
      },
      (content, refs) => actorCaptures(tool, content, refs),
    );
const refused = (count: number) =>
  Array.from({ length: count }, () => ({
    expect: "refusal",
    observation: "refusal",
    requested: ["refusal-no-effects"],
    checks: [{ id: "refusal-no-effects", status: "passed" }],
  }));
const outcomes = (evidence: QualityRecord) =>
  evidence.operations.map((op) => ({
    expect: op.action.expect,
    observation: op.observation,
    requested: op.action.checks,
    checks: op.checks,
  }));
const revokedRows = async (world: PartyWorld) =>
  (
    await world.owner.database.pool.query(
      "SELECT 1 FROM candidate_auth_oauth_access_tokens WHERE revoked IS NOT NULL",
    )
  ).rows.length;

it("R1: an unassigned colleague and another candidate are refused on every tool, with nothing changed", async () => {
  const world = await open("post-interview");
  const evidence = record(world, "post-interview");
  const session = recordingSession(world, evidence, async () => {});
  const ref = (name: string) => world.owner.refs.get(name);
  const steps: Step[] = [
    ["S2", "get_employer_thread", { threadId: ref("thread") }],
    [
      "S2",
      "reply_to_candidate",
      { senderPersonId: ref("S2"), threadId: ref("thread"), body: "Synthetic unassigned reply" },
    ],
    ["S2", "get_pipeline_candidacy", { candidacyId: ref("candidacy") }],
    ["S2", "save_thread_workstate", { threadId: ref("thread"), status: "open" }],
    ["C2", "get_conversation", { personId: ref("C2"), threadId: ref("thread") }],
    ["C2", "get_selection", { personId: ref("C2"), candidacyId: ref("candidacy") }],
    ["C2", "list_conversations", { personId: ref("C1") }],
  ];
  for (const step of steps) expect((await performer(session)(step))?.isError, step[1]).toBe(true);
  expect(await session.finish()).toMatchObject({ verdict: "passed", termination: "completed" });
  expect(outcomes(evidence)).toEqual(refused(steps.length));
  expect(new Set(evidence.operations.map((op) => op.action.tool)).size).toBe(7);
  expect(await revokedRows(world)).toBe(0);
  const admitted = readEvidence(evidence);
  const diagnosis = newDiagnosis(
    {
      record: admitted,
      occurrence: admitted.artifactId,
      origin: { kind: "local" },
      evidence: { path: "record.json", digest: `sha256:${"a".repeat(64)}` },
    },
    "record.json",
    false,
  );
  expect(diagnosis.contracts).toEqual(["refusal-no-effects"]);
  const replay = await replayQualityRecord(admitted, {
    executionSha: sha,
    createWorld: (source) => open(source.fixture.variant, source.fixture.seed),
  });
  expect(outcomes(replay.record)).toEqual(refused(steps.length));
  expect(summarizeReplay(admitted, replay, sha)).toMatchObject({
    status: "expected_refusal",
    completedChecks: steps.length,
    violations: [],
  });
}, 240_000);

it("R1/R2: a read-only connection's writes and a revoked connection's calls are refused, in discovery and replay", async () => {
  const world = await open("disclosure-open");
  const evidence = record(world, "disclosure-authority");
  const session = recordingSession(world, evidence, async () => {});
  const ref = (name: string) => world.owner.refs.get(name);
  const interest = {
    actorPersonId: ref("C1"),
    jobId: ref("B"),
    direction: "person_to_job",
    kind: "interested",
  };
  const steps: Step[] = [
    ["reader", "express_interest", interest],
    [
      "reader",
      "set_disclosure_policy",
      { personId: ref("C1"), subject: "email", policy: "private" },
    ],
    ["reader", "list_conversations", { personId: ref("C1") }],
    ["revocable", "list_person_interests", { personId: ref("C1") }],
    ["revocable", "express_interest", interest],
    ["revocable", "get_disclosure_policies", { personId: ref("C1") }],
  ];
  // The scene revokes the connection before its first operation, whoever performs it.
  expect(await revokedRows(world)).toBe(0);
  expect((await performer(session)(steps[0]!))?.isError).toBe(true);
  expect(await revokedRows(world)).toBe(1);
  for (const step of steps.slice(1))
    expect((await performer(session)(step))?.isError, step[1]).toBe(true);
  expect(await session.finish()).toMatchObject({ verdict: "passed", termination: "completed" });
  expect(outcomes(evidence)).toEqual(refused(steps.length));
  expect(evidence.manifests.map((m) => [m.actor, m.realm])).toEqual([
    ["reader", "candidate"],
    ["revocable", "candidate"],
  ]);
  const admitted = readEvidence(evidence);
  const revokedAtFirstCall: number[] = [];
  const replay = await replayQualityRecord(admitted, {
    executionSha: main,
    createWorld: async (source) => {
      const fresh = await open(source.fixture.variant, source.fixture.seed);
      expect(await revokedRows(fresh)).toBe(0);
      return {
        ...fresh,
        call: async (...args) => {
          revokedAtFirstCall.push(await revokedRows(fresh));
          return fresh.call(...args);
        },
      };
    },
  });
  // The replay revoked at the same place: before the first call, once.
  expect(revokedAtFirstCall).toEqual(steps.map(() => 1));
  expect(outcomes(replay.record)).toEqual(refused(steps.length));
  expect(replay.record.manifests).toEqual(evidence.manifests);
  expect(summarizeReplay(admitted, replay, main)).toMatchObject({
    status: "expected_refusal",
    completedChecks: steps.length,
    violations: [],
  });
}, 240_000);

it("R2: a 401 on a connection that was not revoked stays an environment failure", async () => {
  const world = await open("disclosure-open");
  const token = world.owner.connection("C2").authorization.slice("Bearer ".length);
  const ref = (name: string) => world.owner.refs.get(name);
  // Connected and listed while it stood; then the credential lapses without being revoked.
  await world.listTools("C2");
  await world.owner.database.pool.query(
    "UPDATE candidate_auth_oauth_access_tokens SET expires_at = now() - interval '1 hour' WHERE token=$1",
    [hashOAuthToken(token)],
  );
  await expect(
    world.call("C2", "list_conversations", { personId: ref("C2") }, { observeScopeRefusal: true }),
  ).rejects.toThrow();
  const evidence = record(world);
  const session = recordingSession(world, evidence, async () => {});
  await performer(session)(["C2", "list_conversations", { personId: ref("C2") }]);
  expect(evidence.termination).toBe("environment_error");
  expect(evidence.operations.flatMap((op) => op.checks)).toEqual([]);
  // A record that names no scene revokes nothing.
  expect(await revokedRows(world)).toBe(0);
  expect(summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha).status).toBe(
    "environment_error",
  );
}, 120_000);

it("R3: a row changed in any table the snapshot reads turns a refusal into a violation", async () => {
  expect(REFUSAL_SNAPSHOT_TABLES).toEqual([
    "threads",
    "thread_participants",
    "thread_topics",
    "messages",
    "thread_workstates",
    "notification_deliveries",
    "notification_dedupe",
    "candidacies",
    "candidacy_transitions",
    "interview_slots",
    "interests",
    "disclosure_policy_records",
    "consent_records",
    "contact_share_records",
    "candidate_refusals",
    "match_outcomes",
    "profile_import_sources",
    "material_consent_records",
    "disclosure_events",
    "material_requests",
  ]);
  const world = await open("post-interview"),
    db = world.owner.database.pool;
  const ref = (name: string) => world.owner.refs.get(name);
  const token = (await db.query("SELECT subject_token FROM persons WHERE id=$1", [ref("C1")]))
    .rows[0].subject_token;
  // One more row like one the table already holds, under a fresh id.
  const copy = (table: string) =>
    `INSERT INTO ${table} SELECT (jsonb_populate_record(null::${table}, to_jsonb(t) || jsonb_build_object('id', gen_random_uuid()))).* FROM ${table} t LIMIT 1`;
  const planted: readonly (readonly [table: string, sql: string, params: unknown[]])[] = [
    [
      "candidacies",
      "UPDATE candidacies SET updated_at = updated_at + interval '1 microsecond'",
      [],
    ],
    [
      "candidacy_transitions",
      "INSERT INTO candidacy_transitions (organization_id, provenance, occurred_at, candidacy_id, subject_token, job_id, from_state, to_state) SELECT c.organization_id, i.provenance, now(), c.id, $1, $2, 'applied', 'withdrawn' FROM candidacies c, (SELECT provenance FROM interests LIMIT 1) i LIMIT 1",
      [token, ref("A")],
    ],
    [
      "interview_slots",
      "UPDATE interview_slots SET updated_at = updated_at + interval '1 microsecond'",
      [],
    ],
    ["interests", copy("interests"), []],
    [
      "disclosure_policy_records",
      "INSERT INTO disclosure_policy_records (provenance, occurred_at, person_token, subject, policy) SELECT provenance, now(), $1, 'email', 'private' FROM interests LIMIT 1",
      [token],
    ],
    ["consent_records", copy("consent_records"), []],
    // One share per pair and subject: the copy is of another subject.
    [
      "contact_share_records",
      copy("contact_share_records").replace(
        "gen_random_uuid())",
        "gen_random_uuid(), 'subject', 'phone')",
      ),
      [],
    ],
    [
      "candidate_refusals",
      "INSERT INTO candidate_refusals (person_id, company_name) VALUES ($1, 'Synthetic company')",
      [ref("C1")],
    ],
    ["match_outcomes", copy("match_outcomes"), []],
    // No state before the material one holds a document: each row is made whole.
    [
      "profile_import_sources",
      "INSERT INTO profile_import_sources (person_id, kind, ref, label, status) VALUES ($1, 'pasted_text', 'synthetic', 'Synthetic document', 'queued')",
      [ref("C1")],
    ],
    [
      "material_consent_records",
      "INSERT INTO material_consent_records (provenance, occurred_at, person_token, material_id, kind, grantee_organization_id) SELECT provenance, now(), $1, gen_random_uuid(), 'company_withdrawn', $2 FROM interests LIMIT 1",
      [token, ref("E1")],
    ],
    [
      "disclosure_events",
      "INSERT INTO disclosure_events (provenance, occurred_at, person_token, grantee_organization_id) SELECT provenance, now(), $1, $2 FROM interests LIMIT 1",
      [token, ref("E1")],
    ],
    [
      "material_requests",
      "INSERT INTO material_requests (organization_id, job_id, person_id, origin, kind) VALUES ($1, $2, $3, 'adhoc', 'resume')",
      [ref("E1"), ref("A"), ref("C1")],
    ],
  ];
  // Every table added to the snapshot has its own planted change, and no other does.
  expect(planted.map(([table]) => table)).toEqual(REFUSAL_SNAPSHOT_TABLES.slice(7));
  const step: Step = ["S2", "get_employer_thread", { threadId: ref("thread") }];
  const clean = record(world);
  await performer(recordingSession(world, clean, async () => {}))(step);
  expect(outcomes(clean)).toEqual(refused(1));
  for (const [table, sql, params] of planted) {
    const count = async () =>
      (await db.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n as number;
    const before = await count();
    const evidence = record(world);
    // What planting did is read after the call: a statement the table refused is a red here.
    let outcome: unknown;
    const session = recordingSession(
      {
        ...world,
        call: async (...args) => {
          const response = await world.call(...args);
          outcome = await db.query(sql, params).then(
            (changed) => changed.rowCount,
            (error) => String(error),
          );
          return response;
        },
      },
      evidence,
      async () => {},
    );
    await performer(session)(step);
    await session.finish();
    expect(outcome, table).toBe(1);
    expect(await count(), table).toBeGreaterThanOrEqual(before);
    expect(evidence.operations[0]?.checks, table).toEqual([
      { id: "refusal-no-effects", status: "violation" },
    ]);
    expect(
      summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha).violations,
      table,
    ).toEqual([{ operation: 0, contract: "refusal-no-effects" }]);
  }
}, 240_000);
