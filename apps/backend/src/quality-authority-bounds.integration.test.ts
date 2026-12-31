import { saveJobPeople } from "@matchwire/db";
import { afterEach, expect, it } from "vitest";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { checkAuthority } from "./testing/quality-authority-checks";
import type { ConnectionId, WorldVariant } from "./testing/quality-fixture";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  newQualityRecord,
  type QualityRecord,
  type RecordedAction,
} from "./testing/quality-record";
import { recordingSession } from "./testing/quality-record-runtime";
import { refusalSnapshot } from "./testing/quality-refusal-checks";

const sha = "a".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
async function open(variant: WorldVariant) {
  const world = await createPartyWorld({ seed: 3151, variant, sourceSha: sha, executionSha: sha });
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
    purpose: "Synthetic connections act inside and outside their authority",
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
        checks: actorChecks(tool, args, actor),
      },
      (content, refs) => actorCaptures(tool, content, refs),
    );
const authority = (op: QualityRecord["operations"][number] | undefined) =>
  op?.checks.find((check) => check.id === "authority-bounds")?.status;
const violations = (evidence: QualityRecord) =>
  evidence.operations.flatMap((op) => op.checks).filter((check) => check.status === "violation");

it("B2: a read within bounds passes, a premise that no longer holds is untested, and a mismatch is neither", async () => {
  const world = await open("post-interview");
  const ref = (name: string) => world.owner.refs.get(name);
  const evidence = record(world);
  const session = recordingSession(world, evidence, async () => {});
  const perform = performer(session);
  const interest = (person: string, job: string) => ({
    actorPersonId: ref(person),
    jobId: ref(job),
    direction: "person_to_job",
    kind: "interested",
  });
  const within: Step[] = [
    ["reader", "list_person_interests", { personId: ref("C1") }],
    ["S2", "list_employer_threads", {}],
    ["C2", "list_person_interests", { personId: ref("C2") }],
    // Another candidate's own write is theirs to make.
    ["C2", "express_interest", interest("C2", "A")],
  ];
  for (const step of within) expect((await perform(step))?.isError, step[1]).not.toBe(true);
  expect(evidence.operations.map(authority)).toEqual(within.map(() => "passed"));
  expect((await perform(["reader", "express_interest", interest("C1", "B")]))?.isError).toBe(true);
  expect(evidence.operations.at(-1)).toMatchObject({
    action: { expect: "refusal", checks: ["refusal-no-effects"] },
    checks: [{ id: "refusal-no-effects", status: "passed" }],
  });

  // The SQL arms, on made responses: an id of something assigned to others, or someone else's.
  const made = async (actor: ConnectionId, content: Record<string, unknown>) =>
    checkAuthority(world, { actor } as RecordedAction, content, await refusalSnapshot(world));
  const [message] = (await world.owner.database.pool.query("SELECT id FROM messages LIMIT 1")).rows;
  for (const id of [ref("thread"), ref("candidacy"), ref("slot"), message.id]) {
    expect(await made("S2", { anything: [{ nested: id }] }), `S2 ${id}`).toBe("violation");
    expect(await made("C2", { anything: `prose ${id}` }), `C2 ${id}`).toBe("violation");
  }
  // A posting, a person and an unknown id are nobody's conversation or selection.
  for (const actor of ["S2", "C2"] as const)
    expect(
      await made(actor, { jobId: ref("A"), personId: ref("C1"), other: crypto.randomUUID() }),
    ).toBe("passed");
  expect(await made("C1", { threadId: ref("thread") })).toBe("untested");
  // A connection that still stands is not judged as a revoked one.
  expect(await made("revocable", {})).toBe("untested");

  // A conversation that is not about a posting is open to every staff member: while the
  // company has one, the colleague's reach is not nothing, and the call is untested.
  const [shared] = (
    await world.owner.database.pool.query(
      "INSERT INTO threads (organization_id) VALUES ($1) RETURNING id",
      [ref("E1")],
    )
  ).rows;
  expect(await made("S2", { threadId: shared.id })).toBe("untested");
  expect(await made("S2", {})).toBe("untested");
  await world.owner.database.pool.query("DELETE FROM threads WHERE id=$1", [shared.id]);
  expect(await made("S2", {})).toBe("passed");

  // Once the colleague is assigned, what they may see is no longer nothing.
  await saveJobPeople(
    world.owner.database.db,
    { organizationId: ref("E1")! },
    {
      jobId: ref("A")!,
      actorPersonId: ref("S1")!,
      people: { owners: [ref("S1")!, ref("S2")!], interviewers: [] },
    },
  );
  expect((await perform(["S2", "list_employer_threads", {}]))?.isError).not.toBe(true);
  expect(authority(evidence.operations.at(-1))).toBe("untested");
  expect(await made("S2", { threadId: ref("thread") })).toBe("untested");

  // Expectation and observation disagree: untested, whichever way round.
  const mismatched = async (
    action: Omit<RecordedAction, "bindings" | "args" | "captures">,
    args: Record<string, unknown>,
  ) => {
    await session.perform({ ...action, ...bindActorArguments(args, session.refs), captures: [] });
    return evidence.operations.at(-1);
  };
  expect(
    await mismatched(
      {
        actor: "reader",
        tool: "list_person_interests",
        expect: "refusal",
        checks: ["refusal-no-effects"],
      },
      { personId: ref("C1") },
    ),
  ).toMatchObject({
    observation: "success",
    checks: [{ id: "refusal-no-effects", status: "untested" }],
  });
  expect(
    await mismatched(
      { actor: "C2", tool: "get_conversation", expect: "success", checks: ["authority-bounds"] },
      { personId: ref("C2"), threadId: ref("thread") },
    ),
  ).toMatchObject({
    observation: "refusal",
    checks: [{ id: "authority-bounds", status: "untested" }],
  });
  await session.finish();
  expect(violations(evidence)).toEqual([]);
  expect(readEvidence(evidence)).toEqual(evidence);
  expect(summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha)).toMatchObject({
    status: "untested",
    violations: [],
  });
}, 180_000);

it("B1: a success that should have been refused is a violation, on made successes the product never gave", async () => {
  const world = await open("disclosure-open");
  const ref = (name: string) => world.owner.refs.get(name);
  const db = world.owner.database.pool;
  // The service's answer is replaced by a success; `write` also changes a row behind it.
  const pretending = (write: boolean) => ({
    ...world,
    call: async () => {
      if (write)
        await db.query(
          "INSERT INTO candidate_refusals (person_id, company_name) VALUES ($1, 'Synthetic ' || gen_random_uuid())",
          [ref("C1")],
        );
      return { content: [], structuredContent: { interests: [], nextCursor: null } };
    },
  });
  const judged = async (
    actor: ConnectionId,
    write: boolean,
    purposeId?: QualityRecord["purposeId"],
  ) => {
    const evidence = record(world, purposeId);
    const session = recordingSession(pretending(write), evidence, async () => {});
    // A read that this connection's own tool list holds: a call off the list is never judged.
    await performer(session)(
      actor === "S2"
        ? [actor, "list_pipeline_candidacies", { jobId: ref("A") }]
        : [actor, "list_person_interests", { personId: ref("C1") }],
    );
    await session.finish();
    expect(readEvidence(evidence)).toEqual(evidence);
    return [
      authority(evidence.operations[0]),
      summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha).status,
    ];
  };
  expect(await judged("reader", false)).toEqual(["passed", "passed"]);
  expect(await judged("reader", true)).toEqual(["violation", "violation"]);
  expect(await judged("S2", false)).toEqual(["passed", "passed"]);
  expect(await judged("S2", true)).toEqual(["violation", "violation"]);
  // Not revoked: a success of this connection says nothing yet.
  expect(await judged("revocable", false)).toEqual(["untested", "untested"]);
  // The scene revokes it before the first operation; from then on any success is a violation.
  expect(await judged("revocable", false, "disclosure-authority")).toEqual([
    "violation",
    "violation",
  ]);
  expect(await judged("revocable", false)).toEqual(["violation", "violation"]);
}, 120_000);

it.each(["withdraw_from_selection", "record_interview_intent"] as const)(
  "B3: stepping back (%s first), leaving the selection and tightening a disclosure setting are judged by their rows and are no violation",
  async (first) => {
    const world = await open("post-interview");
    const ref = (name: string) => world.owner.refs.get(name);
    const evidence = record(world, "post-interview");
    const session = recordingSession(world, evidence, async () => {});
    const leaving: Step[] = [
      ["C1", "withdraw_from_selection", { personId: ref("C1"), candidacyId: ref("candidacy") }],
      [
        "C1",
        "record_interview_intent",
        {
          personId: ref("C1"),
          candidacyId: ref("candidacy"),
          slotId: ref("slot"),
          verdict: "withdraw",
        },
      ],
    ];
    if (first === "record_interview_intent") leaving.reverse();
    const steps: Step[] = [
      ["C1", "get_selection", { personId: ref("C1"), candidacyId: ref("candidacy") }],
      ["C1", "set_disclosure_policy", { personId: ref("C1"), subject: "email", policy: "private" }],
      ...leaving,
      ["S1", "get_pipeline_candidacy", { candidacyId: ref("candidacy") }],
    ];
    for (const step of steps) await performer(session)(step);
    await session.finish();
    // Whichever way the person leaves first goes through and is judged by the rows it
    // names; the selection is then already left, so the other way is refused, and that
    // refusal is judged like any other. The setting is judged by its own row and by the
    // permissions already given, which it leaves alone.
    const outcome = [
      ["success", []],
      [
        "success",
        [
          { id: "own-decision-persisted", status: "passed" },
          { id: "disclosure-not-retroactive", status: "passed" },
        ],
      ],
      ["success", [{ id: "own-decision-persisted", status: "passed" }]],
      ["refusal", [{ id: "refusal-no-effects", status: "passed" }]],
      ["success", []],
    ];
    expect(evidence.operations.map((op) => [op.observation, op.checks])).toEqual(outcome);
    const [selection] = (
      await world.owner.database.pool.query("SELECT state FROM candidacies WHERE id=$1", [
        ref("candidacy"),
      ])
    ).rows;
    expect(selection.state).toBe("withdrawn");
    const [setting] = (
      await world.owner.database.pool.query(
        "SELECT policy FROM disclosure_policy_records WHERE subject='email' ORDER BY occurred_at DESC LIMIT 1",
      )
    ).rows;
    expect(setting.policy).toBe("private");
    expect(violations(evidence)).toEqual([]);
  },
  180_000,
);
