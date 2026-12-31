import { afterEach, expect, it } from "vitest";
import { unpublishJobPosting, getJobPosting } from "@matchwire/db";
import { createTestDb } from "@matchwire/db/testing";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { SLOT_OFFSETS_MS } from "./testing/quality-fixture";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  newQualityRecord,
  recordSchema,
  serializeQualityRecord,
  type QualityRecord,
} from "./testing/quality-record";
import { recordingSession, replayQualityRecord } from "./testing/quality-record-runtime";
import { sceneCoverage } from "./testing/quality-scene-coverage";
import { reconciledReading } from "./testing/quality-scene-reconciliation";

const sourceSha = "a".repeat(40),
  executionSha = "b".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
const record = (world: PartyWorld, sha = sourceSha) =>
  newQualityRecord({
    sourceSha: sha,
    executionSha: sha === sourceSha ? executionSha : sha,
    fixture: {
      version: world.metadata.fixtureVersion,
      variant: world.metadata.variant,
      seed: world.metadata.seed,
      clock: { ...world.metadata.clock, offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Continue a synthetic selection from a later starting state",
    untested: world.metadata.untested,
  });
type Step = readonly [actor: "C1" | "S1", tool: string, args: Record<string, unknown>];
/** A scripted party whose steps reach for every reference the state's seeding left. */
const script = (ref: (name: string) => string): Step[] => [
  ["S1", "get_employer_thread", { threadId: ref("thread") }],
  [
    "C1",
    "respond_interview_slot",
    { personId: ref("C1"), slotId: ref("slot"), response: "accepted" },
  ],
  ["S1", "confirm_interview_slot", { slotId: ref("slot") }],
  ["S1", "get_pipeline_candidacy", { candidacyId: ref("candidacy") }],
];

it.each(["slot-proposed"] as const)(
  "records %s through its seeded references and replays it from the same state in another world",
  async (variant) => {
    const world = await createPartyWorld({ seed: 17, variant, sourceSha, executionSha });
    worlds.push(world);
    const evidence = record(world);
    const session = recordingSession(world, evidence, async () => {});
    const ref = (name: string) => {
      const value = world.owner.refs.get(name);
      if (!value) throw new Error(`missing seeded reference ${name}`);
      return value;
    };
    for (const [actor, tool, args] of script(ref)) {
      const observed = await session.perform(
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
      expect([tool, observed?.isError === true]).toEqual([tool, false]);
    }
    expect(await session.finish()).toMatchObject({ verdict: "passed", termination: "completed" });
    expect(readEvidence(evidence)).toEqual(evidence);
    // T2: no purpose starts from `slot-proposed`; this record's reading is that state's row.
    expect(sceneCoverage(evidence)).toEqual(reconciledReading("slot-proposed", null));
    // The seeded ids are named, never stored: nothing but a logical reference crosses.
    const seeded = ["thread", "slot", "candidacy"];
    const serialized = serializeQualityRecord(evidence);
    for (const name of seeded) expect(serialized).not.toContain(ref(name));
    expect(
      new Set(evidence.operations.flatMap((op) => op.action.bindings.map((b) => b.ref.name))),
    ).toEqual(new Set(["C1", ...seeded]));
    // Nothing the seeding left was learned from a response during the recording.
    expect(
      evidence.operations
        .flatMap((op) => op.action.captures)
        .filter((capture) => seeded.includes(capture.ref.kind)),
    ).toEqual([]);

    let replayed: PartyWorld["metadata"] | undefined;
    const replay = await replayQualityRecord(evidence, {
      executionSha,
      createWorld: async (source) => {
        const fresh = await createPartyWorld({
          seed: source.fixture.seed,
          variant: source.fixture.variant,
          sourceSha,
          executionSha,
        });
        replayed = fresh.metadata;
        for (const name of seeded) expect(fresh.owner.refs.get(name)).not.toBe(ref(name));
        // The replayed interview sits at the same distance from its own world's anchor.
        const [slot] = (
          await fresh.owner.database.pool.query("SELECT starts_at, ends_at FROM interview_slots")
        ).rows;
        const anchor = Date.parse(fresh.metadata.clock.anchor);
        expect({
          startsAt: slot.starts_at.getTime() - anchor,
          endsAt: slot.ends_at.getTime() - anchor,
        }).toEqual(SLOT_OFFSETS_MS[variant]);
        return fresh;
      },
    });
    expect(replayed).toMatchObject({ fixtureVersion: evidence.fixture.version, variant });
    expect(replayed?.untested).toEqual(evidence.untested);
    expect(summarizeReplay(evidence, replay, executionSha)).toMatchObject({
      status: "passed",
      violations: [],
    });
    expect(replay.cleanup).toBe("passed");
    expect(replay.record.operations.map((op) => [op.state, op.action])).toEqual(
      evidence.operations.map((op) => ["observed", op.action]),
    );
  },
  90_000,
);

/** A slot-proposed record that reads the seeded slot's thread and its selection record. */
function slotRecord(sha: string) {
  const evidence = newQualityRecord({
    sourceSha: sha,
    executionSha: sha,
    fixture: {
      version: "party-world-2",
      variant: "slot-proposed",
      seed: 17,
      clock: { kind: "relative", anchor: new Date().toISOString(), offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Read a proposed interview from its seeded starting state",
    untested: [],
  });
  const observed = (
    tool: string,
    key: string,
    name: string,
    kind: "job" | "thread" | "candidacy",
    checks: QualityRecord["operations"][number]["checks"],
  ): QualityRecord["operations"][number] => ({
    state: "observed",
    replayable: true,
    missing: "none",
    observation: "success",
    action: {
      actor: "S1",
      tool,
      args: { [key]: null },
      bindings: [{ path: [key], ref: { kind, name } }],
      captures: [],
      expect: "success",
      checks: checks.map(
        (check) => check.id,
      ) as QualityRecord["operations"][number]["action"]["checks"],
    },
    checks,
  });
  evidence.operations.push(
    observed("get_employer_thread", "threadId", "thread", "thread", [
      { id: "interview-facts", status: "passed" },
    ]),
    observed("get_pipeline_candidacy", "candidacyId", "candidacy", "candidacy", []),
  );
  evidence.termination = "completed";
  return recordSchema.parse(evidence);
}

it("ends a replay as an environment failure when the state's seeding fails or its world is another version", async () => {
  const observer = await createTestDb();
  try {
    const evidence = slotRecord(sourceSha);
    let name = "";
    const broken = await replayQualityRecord(evidence, {
      executionSha: sourceSha,
      createWorld: (source) =>
        createPartyWorld({
          seed: source.fixture.seed,
          variant: source.fixture.variant,
          sourceSha,
          executionSha: sourceSha,
          // The employer takes the posting off the market before proposing the interview.
          beforeSeedStep: async (step, { db, refs }) => {
            if (step !== "slot-proposal") return;
            name = new URL(db.url).pathname.slice(1);
            const context = { organizationId: refs.get("E1")! };
            const viewer = { side: "staff", personId: refs.get("S1")! } as const;
            const jobId = refs.get("A")!;
            const job = await getJobPosting(db.db, context, viewer, jobId);
            await unpublishJobPosting(db.db, context, viewer, {
              jobId,
              expectedVersion: job!.version,
            });
          },
        }),
    });
    // The other foundation: a world that was built, on the version the record does not name.
    const foreign = await replayQualityRecord(evidence, {
      executionSha: sourceSha,
      createWorld: () =>
        createPartyWorld({ seed: 17, variant: "chat", sourceSha, executionSha: sourceSha }),
    });
    for (const replay of [broken, foreign]) {
      expect(replay).toMatchObject({
        termination: "environment_error",
        verdict: "incomplete",
        reached: 0,
        cleanup: "passed",
      });
      expect(summarizeReplay(evidence, replay, sourceSha)).toMatchObject({
        status: "environment_error",
        completedChecks: 0,
        violations: [],
      });
    }
    expect(name).not.toBe("");
    expect(
      (await observer.pool.query("SELECT datname FROM pg_database WHERE datname=$1", [name])).rows,
    ).toEqual([]);
  } finally {
    await observer.drop();
  }
}, 60_000);
