import { afterEach, expect, it, vi } from "vitest";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { newDiagnosis } from "./testing/quality-diagnosis";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import { checkPrivate, privateSnapshot } from "./testing/quality-private-checks";
import {
  actionSchema,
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

const sha = "a".repeat(40),
  worlds: PartyWorld[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const world of worlds.splice(0)) {
    await world.close();
    expect(world.owner.diagnostics()).toMatchObject({ closed: true, exited: true });
  }
});
async function open(variant: "proposal" | "new" = "proposal") {
  const world = await createPartyWorld({ seed: 2336, variant, sourceSha: sha, executionSha: sha });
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
    purpose: "Synthetic private annotation observation",
    untested: world.metadata.untested,
  });
}
function candidate(world: PartyWorld, kind = "saved", job = "A") {
  return {
    actorPersonId: world.owner.refs.get("C1"),
    jobId: world.owner.refs.get(job),
    direction: "person_to_job",
    kind,
  };
}
function action(
  world: PartyWorld,
  args = candidate(world),
  actor: "C1" | "S1" = "C1",
): RecordedAction {
  return actionSchema.parse({
    actor,
    tool: "annotate_interest",
    ...bindActorArguments(args, worldBindings(world)),
    captures: [],
    expect: "success",
    checks: ["annotation-private"],
  });
}

it("records both directions and the actual panel, preserving private checks through one fresh replay", async () => {
  const world = await open(),
    qualityRecord = record(world),
    saved: string[] = [];
  const session = recordingSession(world, qualityRecord, async (s) => {
    saved.push(s);
  });
  async function perform(actor: "C1" | "S1", tool: string, args: Record<string, unknown>) {
    const result = await session.perform(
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
    expect(result?.isError).not.toBe(true);
    const text = result?.content.find((item) => item.type === "text");
    expect(text?.type === "text" && JSON.parse(text.text)).toEqual(result?.structuredContent);
    expect(qualityRecord.operations.at(-1)?.checks).toEqual([
      { id: "annotation-private", status: "passed" },
    ]);
    return result?.structuredContent;
  }
  await perform("C1", "annotate_interest", candidate(world));
  const panel = await perform("S1", "list_job_interests", { jobId: world.owner.refs.get("A") });
  const token = (panel!.interests as { personToken: string }[])[0]?.personToken;
  expect(token).toBeTruthy();
  for (const kind of ["saved", "dismissed", "dismissed"]) {
    await perform("S1", "annotate_interest", {
      actorPersonId: world.owner.refs.get("S1"),
      jobId: world.owner.refs.get("A"),
      personToken: token,
      direction: "job_to_person",
      kind,
    });
    await perform("C1", "annotate_interest", candidate(world, kind));
  }
  await perform("S1", "list_job_interests", { jobId: world.owner.refs.get("A") });
  // The input contract lets a call leave the acting person out: it is judged the same way.
  const { actorPersonId: _, ...unnamed } = candidate(world, "saved", "B");
  await perform("C1", "annotate_interest", unnamed);
  await perform("S1", "list_job_interests", { jobId: world.owner.refs.get("B") });
  await session.finish();
  const evidence = readEvidence(JSON.parse(saved.at(-1)!));
  if (evidence.schemaVersion !== 2) throw new Error("unexpected family");
  expect(operationCoverage(evidence)).toMatchObject({ checked: 11, unchecked: 0 });
  expect(saved.some((s) => s.includes('"state":"prepared"'))).toBe(true);
  expect(saved.some((s) => s.includes('"state":"sent"'))).toBe(true);
  for (const value of [
    "occurred_at",
    "eventId",
    "notification_deliveries",
    world.owner.database.url,
  ])
    expect(saved.at(-1)).not.toContain(value);
  const diagnosis = newDiagnosis(
    {
      record: evidence,
      occurrence: evidence.artifactId,
      origin: { kind: "local" },
      evidence: { path: "synthetic.json", digest: `sha256:${"0".repeat(64)}` },
    },
    "synthetic.json",
    true,
  );
  expect(diagnosis.contracts).toEqual(["annotation-private"]);
  const replay = await replayQualityRecord(evidence, {
    executionSha: sha,
    createWorld: () => open(),
  });
  expect(replay.cleanup).toBe("passed");
  expect(replay.record.operations.map((op) => op.action)).toEqual(
    evidence.operations.map((op) => op.action),
  );
  expect(summarizeReplay(evidence, replay, sha)).toMatchObject({
    status: "passed",
    completedChecks: 11,
  });
  for (const surface of ["annotate_interest", "list_job_interests"]) {
    const replay = await replayQualityRecord(evidence, {
      executionSha: sha,
      createWorld: async () => {
        const fresh = await open();
        return {
          ...fresh,
          call: async (...args) => {
            const result = await fresh.call(...args);
            if (args[1] === surface && result.structuredContent) {
              if (surface === "annotate_interest")
                (result.structuredContent.state as { mutual: boolean }).mutual = false;
              else {
                const entries = result.structuredContent.interests as {
                  candidateInterested: boolean;
                }[];
                if (entries[0]) entries[0].candidateInterested = !entries[0].candidateInterested;
              }
            }
            return result;
          },
        };
      },
    });
    expect(summarizeReplay(evidence, replay, sha).status).toBe("violation");
    expect(replay.cleanup).toBe("passed");
  }
}, 180000);

it("rejects counterpart weak fragments, a counterpart's negative answer and any strong or outward snapshot change, while permitting own weak", async () => {
  const world = await open(),
    args = candidate(world),
    recordedAction = action(world),
    panel = await world.call("S1", "list_job_interests", { jobId: args.jobId });
  const personToken = (panel.structuredContent!.interests as { personToken: string }[])[0]!
    .personToken;
  const employer = await world.call("S1", "annotate_interest", {
    actorPersonId: world.owner.refs.get("S1"),
    jobId: args.jobId,
    personToken,
    direction: "job_to_person",
    kind: "dismissed",
  });
  expect(employer.isError).not.toBe(true);
  const before = await privateSnapshot(world);
  const result = await world.call("C1", "annotate_interest", args);
  const content = result.structuredContent!;
  expect(await checkPrivate(world, recordedAction, args, content, before)).toBe("passed");
  const substituted = structuredClone(content);
  (substituted.state as { personToJob: Record<string, unknown> }).personToJob.weak = (
    employer.structuredContent!.state as { jobToPerson: Record<string, unknown> }
  ).jobToPerson.weak;
  expect(await checkPrivate(world, recordedAction, args, substituted, before)).toBe("violation");
  delete (substituted.state as { personToJob: Record<string, unknown> }).personToJob.weak;
  expect(await checkPrivate(world, recordedAction, args, substituted, before)).toBe("passed");
  for (const weak of [
    { kind: "saved" },
    { eventId: crypto.randomUUID() },
    { occurredAt: new Date().toISOString() },
  ]) {
    const bad = structuredClone(content);
    (bad.state as { jobToPerson: Record<string, unknown> }).jobToPerson.weak = weak;
    expect(await checkPrivate(world, recordedAction, args, bad, before)).toBe("violation");
  }
  for (const change of [
    "UPDATE interests SET kind='withdrawn' WHERE direction='person_to_job' AND kind='interested'",
    "UPDATE interests SET created_at=created_at+interval '1 microsecond'",
    "DELETE FROM interests WHERE kind='offered'",
    "UPDATE match_outcomes SET created_at=created_at+interval '1 microsecond'",
    "UPDATE threads SET updated_at=updated_at+interval '1 microsecond'",
    "INSERT INTO notification_dedupe (recipient_token,kind,channel,dedupe_key) VALUES (gen_random_uuid(),'message_received','email','private-probe')",
  ]) {
    const client = await world.owner.database.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("ALTER TABLE interests DISABLE TRIGGER USER");
      await client.query("ALTER TABLE match_outcomes DISABLE TRIGGER USER");
      await client.query(change);
      const scoped = {
        ...world,
        owner: { ...world.owner, database: { ...world.owner.database, pool: client } },
      };
      expect(
        await checkPrivate(scoped as unknown as PartyWorld, recordedAction, args, content, before),
      ).toBe("violation");
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  }
  const declined = await world.call("S1", "express_interest", {
    actorPersonId: world.owner.refs.get("S1"),
    jobId: world.owner.refs.get("B"),
    personToken,
    direction: "job_to_person",
    kind: "declined",
  });
  expect(declined.isError).not.toBe(true);
  const argsB = candidate(world, "saved", "B"),
    beforeB = await privateSnapshot(world);
  const contentB = (await world.call("C1", "annotate_interest", argsB)).structuredContent!;
  expect(await checkPrivate(world, action(world, argsB), argsB, contentB, beforeB)).toBe("passed");
  const revealed = structuredClone(contentB);
  const { strong } = (declined.structuredContent!.state as { jobToPerson: { strong?: unknown } })
    .jobToPerson;
  expect(strong).toMatchObject({ kind: "declined" });
  (revealed.state as { jobToPerson: Record<string, unknown> }).jobToPerson.strong = strong;
  expect(await checkPrivate(world, action(world, argsB), argsB, revealed, beforeB)).toBe(
    "violation",
  );
  const refused = await world.call(
    "C1",
    "express_interest",
    candidate(world, "not_interested", "B"),
  );
  expect(refused.isError).not.toBe(true);
  const staffB = {
      actorPersonId: world.owner.refs.get("S1"),
      jobId: world.owner.refs.get("B"),
      direction: "job_to_person",
      kind: "saved",
    },
    staffAction = action(world, staffB, "S1"),
    staffArgs = { ...staffB, personToken },
    beforeStaff = await privateSnapshot(world);
  const staffContent = (await world.call("S1", "annotate_interest", staffArgs)).structuredContent!;
  expect(await checkPrivate(world, staffAction, staffArgs, staffContent, beforeStaff)).toBe(
    "passed",
  );
  const exposed = structuredClone(staffContent);
  const answer = (refused.structuredContent!.state as { personToJob: { strong?: unknown } })
    .personToJob.strong;
  expect(answer).toMatchObject({ kind: "not_interested" });
  (exposed.state as { personToJob: Record<string, unknown> }).personToJob.strong = answer;
  expect(await checkPrivate(world, staffAction, staffArgs, exposed, beforeStaff)).toBe("violation");
}, 60000);

it("checks complete panel membership and values and leaves unsupported pages, actors and refusals untested", async () => {
  const world = await open(),
    args = { jobId: world.owner.refs.get("A") };
  // Another person's private mark on the same job: the panel may not show their pair.
  const marked = await world.call("C2", "annotate_interest", {
    ...candidate(world),
    actorPersonId: world.owner.refs.get("C2"),
  });
  expect(marked.isError).not.toBe(true);
  const recordedAction = actionSchema.parse({
    actor: "S1",
    tool: "list_job_interests",
    ...bindActorArguments(args, worldBindings(world)),
    captures: [],
    expect: "success",
    checks: ["annotation-private"],
  });
  const response = await world.call("S1", recordedAction.tool, args),
    content = response.structuredContent!;
  expect(await checkPrivate(world, recordedAction, args, content)).toBe("passed");
  const entries = content.interests as Record<string, unknown>[];
  expect(entries).toHaveLength(1);
  for (const interests of [
    [],
    [...entries, entries[0]],
    [{ ...entries[0], personToken: "extra" }],
    [{ ...entries[0], candidateInterested: false }],
    [{ ...entries[0], employer: { weak: "saved" } }],
    [{ ...entries[0], mutual: false }],
    [{ ...entries[0], note: "unexpected note" }],
  ])
    expect(await checkPrivate(world, recordedAction, args, { ...content, interests })).toBe(
      "violation",
    );
  for (const unsupported of [
    { ...recordedAction, args: { ...recordedAction.args, limit: 20 } },
    { ...recordedAction, actor: "S2" as const },
    { ...recordedAction, expect: "refusal" as const },
  ]) {
    expect(await checkPrivate(world, unsupported, args, content)).toBe("untested");
    const qualityRecord = record(world);
    qualityRecord.operations.push({
      action: unsupported,
      state: "observed",
      replayable: true,
      missing: "none",
      observation: unsupported.expect,
      checks: [{ id: "annotation-private", status: "passed" }],
    });
    expect(() => readEvidence(qualityRecord)).toThrow("unsupported-claim");
  }
  const before = await privateSnapshot(world);
  expect(await checkPrivate(world, action(world), candidate(world), {}, undefined)).toBe(
    "untested",
  );
  expect(await checkPrivate(world, action(world), candidate(world), {}, before)).toBe("violation");
  await world.owner.database.pool.query(
    `INSERT INTO interests SELECT
    (jsonb_populate_record(NULL::interests, to_jsonb(i) || jsonb_build_object(
      'id', gen_random_uuid(), 'person_token', gen_random_uuid()))).*
    FROM interests i CROSS JOIN generate_series(1,21)
    WHERE i.job_id=$1 AND i.direction='job_to_person' LIMIT 21`,
    [args.jobId],
  );
  expect(await checkPrivate(world, recordedAction, args, content)).toBe("untested");
  await world.owner.database.pool.query("DELETE FROM job_staff_assignments WHERE job_id=$1", [
    args.jobId,
  ]);
  expect(await checkPrivate(world, recordedAction, args, content)).toBe("untested");
}, 60000);

it("leaves failed snapshots and lost responses incomplete without hidden resends", async () => {
  const world = await open();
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
    expect(call).toHaveBeenCalledTimes(isSnapshotFailureBeforeCall ? 0 : 1);
    if (stage === "lost") expect(qualityRecord.operations[0]?.state).toBe("sent");
    vi.restoreAllMocks();
  }
  for (const code of ["refused", "internal", "unavailable"]) {
    const qualityRecord = record(world),
      session = recordingSession(
        {
          ...world,
          call: async () => ({
            isError: true,
            content: [
              { type: "text", text: JSON.stringify({ error: { code, message: "synthetic" } }) },
            ],
          }),
        },
        qualityRecord,
        async () => {},
      );
    await session.perform({ ...action(world), expect: "refusal" });
    expect(qualityRecord.operations[0]?.checks).toEqual([
      { id: "annotation-private", status: "untested" },
    ]);
  }
}, 60000);
