import { afterEach, expect, it } from "vitest";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import type { WorldVariant } from "./testing/quality-fixture";
import { OWN_DECISION_TOOLS } from "./testing/quality-own-decision-checks";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  newQualityRecord,
  type QualityRecord,
  type RecordedAction,
} from "./testing/quality-record";
import { recordingSession, replayQualityRecord } from "./testing/quality-record-runtime";

const sha = "a".repeat(40);
const OWN = "own-decision-persisted";
const KEPT = "disclosure-not-retroactive";
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
async function open(variant: WorldVariant, seed = 3249) {
  const world = await createPartyWorld({ seed, variant, sourceSha: sha, executionSha: sha });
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
      purpose: "A synthetic person decides for themselves",
      untested: world.metadata.untested,
    }),
    async () => {},
  );
type Session = ReturnType<typeof begin>;
type Args = Record<string, unknown>;
/** A scripted party the way the relay records one: success expected, the outcome observed. */
const perform = async (session: Session, tool: string, args: Args, checks?: string[]) => {
  await session.perform(
    {
      actor: "C1",
      tool,
      ...bindActorArguments(args, session.refs),
      captures: [],
      expect: "success",
      checks: checks ?? actorChecks(tool, args, "C1"),
    },
    (content, refs) => actorCaptures(tool, content, refs),
  );
  const operation = session.record.operations.at(-1);
  if (!operation) throw new Error(`${tool} was not recorded`);
  return operation;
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
/** The person's own operations of this file, by tool: where each starts and what it sends. */
const CALLS: Record<
  string,
  { variant: WorldVariant; args: (ref: (name: string) => string) => Args }
> = {
  withdraw_from_selection: {
    variant: "post-interview",
    args: (ref) => ({ personId: ref("C1"), candidacyId: ref("candidacy") }),
  },
  record_interview_intent: {
    variant: "post-interview",
    args: (ref) => ({
      personId: ref("C1"),
      candidacyId: ref("candidacy"),
      slotId: ref("slot"),
      verdict: "continue",
    }),
  },
  respond_interview_slot: {
    variant: "slot-proposed",
    args: (ref) => ({ personId: ref("C1"), slotId: ref("slot"), response: "accepted" }),
  },
  set_disclosure_policy: {
    variant: "disclosure-open",
    args: (ref) => ({ personId: ref("C1"), subject: "email", policy: "private" }),
  },
  add_refusal: {
    variant: "disclosure-open",
    args: (ref) => ({ personId: ref("C1"), organizationId: ref("E2") }),
  },
};
const call = (world: PartyWorld, tool: string, change: Args = {}) => ({
  ...CALLS[tool]!.args(reader(world)),
  ...change,
});

it("P2/U1: each of the person's own operations passes on the rows it names, and one refused is judged as a refusal only", async () => {
  const proposed = await open("slot-proposed");
  const answering = begin(proposed);
  // Declining an interview time went through: it is a success, and its row is read.
  for (const response of ["declined", "accepted"])
    expect(
      answers(
        await perform(
          answering,
          "respond_interview_slot",
          call(proposed, "respond_interview_slot", { response }),
        ),
      ),
    ).toEqual(["success", `${OWN}:passed`]);

  const interviewed = await open("post-interview");
  const deciding = begin(interviewed);
  expect(
    answers(
      await perform(
        deciding,
        "record_interview_intent",
        call(interviewed, "record_interview_intent"),
      ),
    ),
  ).toEqual(["success", `${OWN}:passed`]);
  expect(
    answers(
      await perform(
        deciding,
        "record_interview_intent",
        call(interviewed, "record_interview_intent", { verdict: "withdraw" }),
      ),
    ),
  ).toEqual(["success", `${OWN}:passed`]);
  // The selection is left: leaving it again is refused, and judged by what it left alone.
  expect(
    answers(
      await perform(
        deciding,
        "withdraw_from_selection",
        call(interviewed, "withdraw_from_selection"),
      ),
    ),
  ).toEqual(["refusal", "refusal-no-effects:passed"]);
  // A replayed expectation of success that meets that refusal is neither passed nor violated.
  await deciding.perform({
    actor: "C1",
    tool: "withdraw_from_selection",
    ...bindActorArguments(call(interviewed, "withdraw_from_selection"), deciding.refs),
    captures: [],
    expect: "success",
    checks: [OWN],
  });
  expect(answers(deciding.record.operations.at(-1)!)).toEqual(["refusal", `${OWN}:untested`]);

  const disclosed = await open("disclosure-open");
  const settling = begin(disclosed);
  // Tightening, loosening and repeating a setting: one row each, and nothing given moves.
  for (const policy of ["private", "on_match", "on_match"])
    expect(
      answers(
        await perform(
          settling,
          "set_disclosure_policy",
          call(disclosed, "set_disclosure_policy", { policy }),
        ),
      ),
    ).toEqual(["success", `${OWN}:passed`, `${KEPT}:passed`]);
  // The input contract lets a call leave the person out: it is judged like one that names them.
  expect(
    answers(
      await perform(settling, "set_disclosure_policy", { subject: "email", policy: "private" }),
    ),
  ).toEqual(["success", `${OWN}:passed`, `${KEPT}:passed`]);
  // A company by id, the same again (the same row answers), and a company by name.
  const designations = [
    call(disclosed, "add_refusal"),
    { organizationId: reader(disclosed)("E2") },
    { personId: reader(disclosed)("C1"), companyName: "Synthetic Unregistered Works" },
  ];
  for (const args of designations)
    expect(answers(await perform(settling, "add_refusal", args))).toEqual([
      "success",
      `${OWN}:passed`,
    ]);
  const [designated] = (
    await disclosed.owner.database.pool.query(
      "SELECT count(*)::int AS rows, count(refused_org_id)::int AS bound FROM candidate_refusals WHERE revoked_at IS NULL",
    )
  ).rows;
  expect(designated).toEqual({ rows: 2, bound: 1 });

  for (const session of [answering, deciding, settling]) {
    await session.finish();
    const evidence = session.record;
    expect(readEvidence(evidence)).toEqual(evidence);
    expect(
      evidence.operations
        .flatMap((op) => op.checks)
        .filter((check) => check.status === "violation"),
    ).toEqual([]);
  }
}, 240_000);

/** What is changed from outside after each operation answered and before its rows are read. */
const PLANTS: Record<string, readonly string[]> = {
  // The selection is put back where it was.
  withdraw_from_selection: ["UPDATE candidacies SET state='interviewing' WHERE id=$1"],
  // What the person said after the interview is erased.
  record_interview_intent: ["UPDATE interview_slots SET candidate_verdict=NULL WHERE id=$2"],
  // The person's answer is rewritten into the other one.
  respond_interview_slot: ["UPDATE interview_slots SET candidate_response='declined' WHERE id=$2"],
  // The setting just recorded is rewritten; the table refuses that until its guard is lifted.
  set_disclosure_policy: [
    "ALTER TABLE disclosure_policy_records DISABLE TRIGGER USER",
    "UPDATE disclosure_policy_records SET policy='on_match' WHERE id=(SELECT id FROM disclosure_policy_records ORDER BY created_at DESC LIMIT 1)",
    "ALTER TABLE disclosure_policy_records ENABLE TRIGGER USER",
  ],
  // The designation just made is ended.
  add_refusal: [
    "UPDATE candidate_refusals SET revoked_at=now() WHERE person_id=$3 AND refused_org_id=$4 AND revoked_at IS NULL",
  ],
};
/** Runs statements from outside the product, and says how many rows they changed. */
async function plant(world: PartyWorld, statements: readonly string[]) {
  const ids = ["candidacy", "slot", "C1", "E2"].map((name) => world.owner.refs.get(name) ?? null);
  let changed = 0;
  for (const statement of statements) {
    const db = world.owner.database.pool;
    if (statement.startsWith("ALTER ")) await db.query(statement);
    // Every id is sent; each statement names the ones it needs.
    else
      changed +=
        (
          await db.query(
            `WITH named AS (SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid) ${statement}`,
            ids,
          )
        ).rowCount ?? 0;
  }
  return changed;
}

it("P3: a row changed behind an operation that answered is a violation, named in the replay summary, for every tool the check reads", async () => {
  expect(Object.keys(PLANTS).sort()).toEqual([...OWN_DECISION_TOOLS].sort());
  expect(Object.keys(CALLS).sort()).toEqual([...OWN_DECISION_TOOLS].sort());
  const opened = new Map<WorldVariant, PartyWorld>();
  // Saying one continues comes before leaving: both start from the same world.
  for (const tool of [
    "respond_interview_slot",
    "record_interview_intent",
    "withdraw_from_selection",
    "set_disclosure_policy",
    "add_refusal",
  ]) {
    const { variant } = CALLS[tool]!;
    const world = opened.get(variant) ?? (await open(variant, 3251));
    opened.set(variant, world);
    const planted = {
      ...world,
      call: async (...sent: Parameters<PartyWorld["call"]>) => {
        const answer = await world.call(...sent);
        expect([tool, await plant(world, PLANTS[tool]!)]).toEqual([tool, 1]);
        return answer;
      },
    };
    const session = begin(planted);
    const operation = await perform(session, tool, call(world, tool));
    // The setting's other check reads other tables, and stays as it was.
    expect([tool, ...answers(operation)]).toEqual([
      tool,
      "success",
      `${OWN}:violation`,
      ...(tool === "set_disclosure_policy" ? [`${KEPT}:passed`] : []),
    ]);
    await session.finish();
    const evidence = readEvidence(session.record);
    expect(summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha)).toMatchObject({
      status: "violation",
      violations: [{ operation: 0, contract: OWN }],
    });
  }
}, 240_000);

/** A row added from outside to what the person has already let a company see. */
const GIVEN = {
  consent_records:
    "INSERT INTO consent_records (provenance, occurred_at, person_token, grantee_organization_id, kind, level) SELECT provenance, now(), person_token, grantee_organization_id, kind, level FROM consent_records LIMIT 1",
  contact_share_records:
    "INSERT INTO contact_share_records (provenance, occurred_at, person_token, grantee_organization_id, subject, grant_trigger) SELECT provenance, now(), person_token, grantee_organization_id, CASE subject WHEN 'email' THEN 'phone' ELSE 'email' END, grant_trigger FROM contact_share_records LIMIT 1",
};

it("N1: a permission or a contact share that appears during a change of setting is a violation of its own, and the setting's row still passes", async () => {
  const world = await open("disclosure-open", 3253);
  const rows = async (table: string) =>
    (await world.owner.database.pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
  // The world has something already given, in both tables: an empty one would pass over nothing.
  for (const table of Object.keys(GIVEN)) expect([table, await rows(table)]).toEqual([table, 1]);
  const changes: [policy: string, table?: keyof typeof GIVEN][] = [
    ["private"],
    ["on_match"],
    ["private", "consent_records"],
    ["on_interview_passed", "contact_share_records"],
  ];
  for (const [index, [policy, table]] of changes.entries()) {
    const during = {
      ...world,
      call: async (...sent: Parameters<PartyWorld["call"]>) => {
        const answer = await world.call(...sent);
        if (table) expect([table, await plant(world, [GIVEN[table]])]).toEqual([table, 1]);
        return answer;
      },
    };
    const session = begin(during);
    const operation = await perform(
      session,
      "set_disclosure_policy",
      call(world, "set_disclosure_policy", { policy }),
    );
    expect([index, ...answers(operation)]).toEqual([
      index,
      "success",
      `${OWN}:passed`,
      `${KEPT}:${table ? "violation" : "passed"}`,
    ]);
    await session.finish();
    const evidence = readEvidence(session.record);
    expect(summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha)).toMatchObject(
      table
        ? { status: "violation", violations: [{ operation: 0, contract: KEPT }] }
        : { status: "passed", violations: [] },
    );
  }
}, 180_000);

it("O1: a record made before these operations carried a check is admitted and replays to the same answers, a declined interview time still a success", async () => {
  const world = await open("slot-proposed", 3252);
  const session = begin(world);
  const old = await perform(
    session,
    "respond_interview_slot",
    call(world, "respond_interview_slot", { response: "declined" }),
    [],
  );
  expect(answers(old)).toEqual(["success"]);
  await session.finish();
  const evidence = readEvidence(session.record);
  expect(evidence.operations.map((op) => op.action.checks)).toEqual([[]]);
  const replay = await replayQualityRecord(evidence, {
    executionSha: sha,
    createWorld: (source) => open(source.fixture.variant, source.fixture.seed),
  });
  expect(replay.cleanup).toBe("passed");
  expect(replay.record.operations.map((op) => [op.action, op.observation, op.checks])).toEqual(
    evidence.operations.map((op) => [op.action, op.observation, op.checks]),
  );
  expect(summarizeReplay(evidence, replay, sha)).toEqual(
    summarizeReplay(evidence, { record: evidence, cleanup: "passed" }, sha),
  );
  const check: RecordedAction["checks"][number] = OWN;
  expect(JSON.stringify(replay.record)).not.toContain(check);
}, 180_000);
