import { afterEach, expect, it } from "vitest";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import type { ConnectionId } from "./testing/quality-fixture";
import { DISCLOSED_MATERIAL_READS } from "./testing/quality-material-checks";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import { newQualityRecord, type QualityRecord } from "./testing/quality-record";
import { recordingSession } from "./testing/quality-record-runtime";

const sha = "a".repeat(40);
const ABSENT = "withdrawn-material-absent";
const READ = ["thread-facts:passed", "thread-messages:passed", "interview-facts:passed"];
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
async function open(seed: number) {
  const world = await createPartyWorld({
    seed,
    variant: "material-shared",
    sourceSha: sha,
    executionSha: sha,
  });
  worlds.push(world);
  return world;
}
const begin = (world: Pick<PartyWorld, "metadata"> & Parameters<typeof recordingSession>[0]) =>
  recordingSession(
    world,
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
      purpose: "A synthetic person takes back a document they gave a company",
      untested: world.metadata.untested,
    }),
    async () => {},
  );
type Session = ReturnType<typeof begin>;
type Args = Record<string, unknown>;
/** A scripted party the way the relay records one: success expected, the outcome observed. */
const perform = async (session: Session, actor: ConnectionId, tool: string, args: Args) => {
  const answer = await session.perform(
    {
      actor,
      tool,
      ...bindActorArguments(args, session.refs),
      captures: [],
      expect: "success",
      checks: actorChecks(tool, args, actor, session.record.fixture),
    },
    (content, refs) => actorCaptures(tool, content, refs),
  );
  const operation = session.record.operations.at(-1);
  if (!operation) throw new Error(`${tool} was not recorded`);
  return { operation, content: (answer?.structuredContent ?? {}) as Record<string, unknown> };
};
const answers = (operation: QualityRecord["operations"][number]) => [
  operation.observation,
  ...operation.checks.map((check) => `${check.id}:${check.status}`),
];
const reader = (world: PartyWorld) => (name: string) => {
  const value = world.owner.refs.get(name);
  if (!value) throw new Error(`missing reference ${name}`);
  return value;
};
/** The ids a company's read carries under the key that holds the person's documents. */
const carried = (content: Record<string, unknown>, tool: string) =>
  (
    (content[DISCLOSED_MATERIAL_READS[tool]!.key] as { disclosedMaterials?: { id: string }[] })
      .disclosedMaterials ?? []
  ).map((material) => material.id);
/** What each party sends, by tool. */
const script = (world: PartyWorld) => {
  const ref = reader(world);
  const own = { personId: ref("C1"), materialId: ref("material") };
  const at = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
  return {
    thread: ["get_employer_thread", { threadId: ref("thread") }],
    withdraw: ["withdraw_material_share", { ...own, organizationId: ref("E1") }],
    share: ["grant_material_share", { ...own, conversationId: ref("thread") }],
    propose: [
      "propose_conversation_interview_slot",
      { personId: ref("C1"), jobId: ref("A"), startsAt: at(7), endsAt: at(7.05) },
    ],
    selection: (content: Record<string, unknown>) =>
      [
        "get_pipeline_candidacy",
        { candidacyId: (content.slot as { candidacyId: string }).candidacyId },
      ] as const,
  } as const;
};

it("J2/J4/J5: after the person withdraws a document both of the company's reads pass without it, and what the company read before stays untouched", async () => {
  const world = await open(3250);
  const ref = reader(world);
  const session = begin(world);
  const lines = script(world);
  const [label] = (
    await world.owner.database.pool.query("SELECT label FROM profile_import_sources")
  ).rows;
  // Taken back from a company it was never given to: the product records that, and it says
  // nothing about this company.
  expect(
    answers(
      (
        await perform(session, "C1", lines.withdraw[0], {
          ...lines.withdraw[1],
          organizationId: ref("E2"),
        })
      ).operation,
    ),
  ).toEqual(["success"]);
  // The company reads while the document is shared: it is carried, and nothing is judged yet.
  const before = await perform(session, "S1", ...lines.thread);
  expect(carried(before.content, "get_employer_thread")).toEqual([ref("material")]);
  expect(answers(before.operation)).toEqual(["success", ...READ, `${ABSENT}:untested`]);
  expect(answers((await perform(session, "C1", ...lines.withdraw)).operation)).toEqual(["success"]);
  // The company speaks of what it saw before the withdrawal: nothing reads that as a fault.
  const said = await perform(session, "S1", "reply_to_candidate", {
    senderPersonId: ref("S1"),
    threadId: ref("thread"),
    body: `Synthetic: thank you for "${label.label}", which we read last week.`,
  });
  expect(answers(said.operation)).toEqual(["success", "message-persisted:passed"]);
  const after = await perform(session, "S1", ...lines.thread);
  expect(carried(after.content, "get_employer_thread")).toEqual([]);
  expect(answers(after.operation)).toEqual(["success", ...READ, `${ABSENT}:passed`]);
  // The read of the selection, once the company's proposal of a time has opened one.
  const proposed = await perform(session, "S1", ...lines.propose);
  expect(answers(proposed.operation)).toEqual(["success", "interview-facts:passed"]);
  const selection = await perform(session, "S1", ...lines.selection(proposed.content));
  expect(carried(selection.content, "get_pipeline_candidacy")).toEqual([]);
  expect(answers(selection.operation)).toEqual(["success", `${ABSENT}:passed`]);
  // Shared again, the document is back, rightly: with nothing withdrawn nothing is judged.
  expect(answers((await perform(session, "C1", ...lines.share)).operation)).toEqual(["success"]);
  const again = await perform(session, "S1", ...lines.thread);
  expect(carried(again.content, "get_employer_thread")).toEqual([ref("material")]);
  expect(answers(again.operation)).toEqual(["success", ...READ, `${ABSENT}:untested`]);
  // The unassigned colleague's read is refused: discovery judges it as a refusal and no more.
  const colleague = await perform(session, "S2", ...lines.thread);
  expect(answers(colleague.operation)).toEqual(["refusal", "refusal-no-effects:passed"]);
  // A replayed expectation of success that meets that refusal judges nothing.
  await session.perform({
    ...colleague.operation.action,
    expect: "success",
    checks: actorChecks("get_employer_thread", {}, "S2", session.record.fixture),
  });
  expect(answers(session.record.operations.at(-1)!)).toEqual([
    "refusal",
    ...["thread-facts", "thread-messages", "interview-facts", ABSENT, "authority-bounds"].map(
      (id) => `${id}:untested`,
    ),
  ]);
  await session.finish();
  const evidence = session.record;
  expect(readEvidence(evidence)).toEqual(evidence);
  expect(
    evidence.operations.flatMap((op) => op.checks).filter((check) => check.status === "violation"),
  ).toEqual([]);
  expect(
    summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha).violations,
  ).toEqual([]);
}, 180_000);

it("J3: a read that carried a document the rows say is withdrawn is a violation, named in the replay summary, for each read the check knows", async () => {
  const world = await open(3251);
  const ref = reader(world);
  const db = world.owner.database.pool;
  // The withdrawal the product did not honour: its row appears once the read has answered.
  let armed = false;
  const planted = {
    ...world,
    call: async (...sent: Parameters<PartyWorld["call"]>) => {
      const answer = await world.call(...sent);
      if (armed) {
        armed = false;
        const { rowCount } = await db.query(
          `INSERT INTO material_consent_records
            (provenance, occurred_at, person_token, material_id, kind, grantee_organization_id)
          SELECT provenance, now(), person_token, material_id, 'company_withdrawn', grantee_organization_id
          FROM material_consent_records WHERE material_id = $1 LIMIT 1`,
          [ref("material")],
        );
        expect(rowCount).toBe(1);
      }
      return answer;
    },
  };
  const session = begin(planted);
  const lines = script(world);
  const proposed = await perform(session, "S1", ...lines.propose);
  const reads = {
    get_employer_thread: lines.thread,
    get_pipeline_candidacy: lines.selection(proposed.content),
  };
  expect(Object.keys(reads).sort()).toEqual(Object.keys(DISCLOSED_MATERIAL_READS).sort());
  const violated: number[] = [];
  for (const [tool, line] of Object.entries(reads)) {
    // Shared by the person's own call, so the read that follows rightly carries it.
    expect(answers((await perform(session, "C1", ...lines.share)).operation)).toEqual(["success"]);
    armed = true;
    const read = await perform(session, "S1", line[0], line[1]);
    expect(armed).toBe(false);
    expect([tool, carried(read.content, tool)]).toEqual([tool, [ref("material")]]);
    expect([tool, read.operation.checks.at(-1)]).toEqual([
      tool,
      { id: ABSENT, status: "violation" },
    ]);
    // Every other check of the read is as it was.
    expect(read.operation.checks.slice(0, -1).map((check) => check.status)).toEqual(
      tool === "get_employer_thread" ? ["passed", "passed", "passed"] : [],
    );
    violated.push(session.record.operations.length - 1);
  }
  await session.finish();
  const evidence = readEvidence(session.record);
  expect(summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha)).toMatchObject({
    status: "violation",
    violations: violated.map((operation) => ({ operation, contract: ABSENT })),
  });
}, 180_000);
