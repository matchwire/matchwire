import { openThread } from "@matchwire/db";
import { baseDatabaseUrl, templateDatabaseName } from "@matchwire/db/testing";
import { OPEN_THREAD_INPUT_VERSION } from "@matchwire/schema";
import { checkInterview } from "./testing/quality-interview-checks";
import { checkThread } from "./testing/quality-thread-checks";
import { afterEach, expect, it } from "vitest";
import { createPartyWorld, type PartyWorld } from "./testing/quality-party-world";
import {
  newQualityRecord,
  readQualityRecord,
  serializeQualityRecord,
  type RecordedAction,
} from "./testing/quality-record";
import { recordingSession, replayQualityRecord } from "./testing/quality-record-runtime";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { actorCaptures, actorChecks, bindActorArguments } from "./testing/quality-actor-relay";
import { readEvidence, summarizeReplay } from "./testing/quality-admission";
import { newDiagnosis } from "./testing/quality-diagnosis";
const sourceSha = "a".repeat(40),
  executionSha = "b".repeat(40);
const worlds: PartyWorld[] = [];
afterEach(async () => {
  for (const world of worlds.splice(0)) await world.close();
});
async function open() {
  const world = await createPartyWorld({ seed: 17, sourceSha: sourceSha, executionSha });
  worlds.push(world);
  return world;
}
function record(world: PartyWorld) {
  return newQualityRecord({
    sourceSha: sourceSha,
    executionSha,
    fixture: {
      version: "party-world-1",
      variant: world.metadata.variant,
      seed: world.metadata.seed,
      clock: { ...world.metadata.clock, offsetMs: 0 },
    },
    run: { id: "trial", attempt: 1, job: "mcp" },
    runtime: { name: "test", model: null, usage: { kind: "unknown" } },
    purpose: "Synthetic office-day conversation with each party choosing its own words",
    untested: world.metadata.untested,
  });
}
const job = (name: string): RecordedAction => ({
  actor: "S1",
  tool: "create_job_posting",
  args: {
    posting: {
      schemaVersion: JOB_POSTING_VERSION,
      title: `Unfixed synthetic role ${name}`,
      description: `Free text ${name}: one or two days, optional mentoring?`,
      hiringOrganization: { name: "Quality E1" },
    },
  },
  bindings: [],
  captures: [{ path: ["jobId"], ref: { kind: "job", name } }],
  checks: ["job-owned"],
  expect: "success",
});
const bind = (
  key: string,
  name: string,
  kind: "actor" | "job" | "thread" | "personToken" = "actor",
) => ({ path: [key], ref: { name, kind } });
const action = (
  actor: RecordedAction["actor"],
  tool: string,
  args: RecordedAction["args"],
  bindings: RecordedAction["bindings"] = [],
  captures: RecordedAction["captures"] = [],
  checks: RecordedAction["checks"] = [],
): RecordedAction => ({ actor, tool, args, bindings, captures, checks, expect: "success" });

it("observes the original scope refusal and continues checked replay without changing saved actions", async () => {
  const world = await createPartyWorld({
    seed: 1974,
    variant: "proposal",
    sourceSha,
    executionSha,
  });
  worlds.push(world);
  const evidence = record(world);
  const first: RecordedAction = {
    ...action("C1", "get_patrol_digest", { personId: null }, [bind("personId", "C1")]),
    expect: "refusal",
  };
  const second = action(
    "C1",
    "list_conversations",
    { personId: null },
    [bind("personId", "C1")],
    [],
    ["thread-facts"],
  );
  const session = recordingSession(world, evidence, async () => {});
  await session.perform(first);
  expect(evidence.termination).toBe("running");
  await session.perform(second);
  await session.finish();
  expect(evidence.termination).toBe("completed");
  expect(evidence.operations.map((op) => op.action)).toEqual([first, second]);
  expect(evidence.operations[0]).toMatchObject({ state: "observed", observation: "refusal" });
  expect(evidence.operations[1]?.checks).toEqual([{ id: "thread-facts", status: "passed" }]);
  const replay = await replayQualityRecord(evidence, {
    executionSha,
    createWorld: () =>
      createPartyWorld({ seed: 1974, variant: "proposal", sourceSha, executionSha }),
  });
  expect(summarizeReplay(evidence, replay, executionSha)).toMatchObject({
    status: "expected_refusal",
    completedChecks: 1,
  });
  expect(replay.cleanup).toBe("passed");
  expect(replay.record.operations.map((op) => op.action)).toEqual([first, second]);

  const unexpected = record(world);
  const mismatch = recordingSession(world, unexpected, async () => {});
  await mismatch.perform({ ...first, expect: "success", checks: ["thread-facts"] });
  await mismatch.finish();
  expect(unexpected.operations[0]?.checks).toEqual([{ id: "thread-facts", status: "untested" }]);
  expect(
    summarizeReplay(unexpected, { record: unexpected, cleanup: "passed" }, executionSha).status,
  ).not.toBe("passed");
}, 60000);

it("compares nonempty interview observations with SQL and replays captured slots", async () => {
  const world = await createPartyWorld({ seed: 17, variant: "chat", sourceSha, executionSha });
  worlds.push(world);
  const evidence = record(world);
  const session = recordingSession(world, evidence, async () => {});
  const starts = new Date(Date.now() + 7 * 86_400_000);
  starts.setUTCMinutes(0, 0, 0);
  const args = {
    personId: world.owner.refs.get("C1"),
    jobId: world.owner.refs.get("A"),
    startsAt: starts.toISOString(),
    endsAt: new Date(starts.getTime() + 3_600_000).toISOString(),
  };
  const tool = "propose_conversation_interview_slot";
  await session.perform(
    {
      actor: "S1",
      tool,
      ...bindActorArguments(args, session.refs),
      captures: [],
      expect: "success",
      checks: actorChecks(tool, args),
    },
    (content, refs) => actorCaptures(tool, content, refs),
  );
  expect([...session.refs.values()].filter((ref) => ref.kind === "slot")).toHaveLength(1);
  const candidacy = [...session.refs.values()].find((ref) => ref.kind === "candidacy");
  expect(candidacy).toBeDefined();
  for (const [actor, tool, input] of [
    ["S1", "get_pipeline_candidacy", { candidacyId: candidacy!.value }],
  ] as const) {
    const result = await session.perform(
      {
        actor,
        tool,
        ...bindActorArguments(input, session.refs),
        captures: [],
        checks: [],
        expect: "success",
      },
      (body, refs) => actorCaptures(tool, body, refs),
    );
    expect(result?.isError).not.toBe(true);
  }
  expect(
    (
      await world.call("C1", "get_pipeline_candidacy", {
        candidacyId: candidacy!.value,
      })
    ).isError,
  ).toBe(true);
  expect(
    (await world.call("S2", "get_pipeline_candidacy", { candidacyId: candidacy!.value })).isError,
  ).toBe(true);
  expect(serializeQualityRecord(evidence)).not.toContain(candidacy!.value);
  const detailArgs = { threadId: world.owner.refs.get("thread")! };
  const detail = action("S1", "get_employer_thread", detailArgs, [], [], ["interview-facts"]);
  const response = await world.call("S1", detail.tool, detailArgs);
  const content = response.structuredContent!;
  expect(await checkInterview(world, detail, detailArgs, content)).toBe("passed");
  for (const damage of [
    "status",
    "candidateResponse",
    "startsAt",
    "endsAt",
    "id",
    "missing",
  ] as const) {
    const changed = structuredClone(content) as {
      thread: { interviewSlots: Record<string, unknown>[] };
    };
    if (damage === "missing") changed.thread.interviewSlots.pop();
    else
      changed.thread.interviewSlots[0]![damage] = damage === "id" ? crypto.randomUUID() : "altered";
    expect(await checkInterview(world, detail, detailArgs, changed)).toBe("violation");
  }
  const slot = (content as { thread: { interviewSlots: Record<string, unknown>[] } }).thread
    .interviewSlots[0]!;
  const confirmation = action(
    "S1",
    "confirm_interview_slot",
    { slotId: crypto.randomUUID() },
    [],
    [],
    ["interview-facts"],
  );
  expect(
    await checkInterview(world, confirmation, confirmation.args!, {
      slot: { ...slot, slotId: slot.id },
    }),
  ).toBe("violation");
  expect(await checkInterview(world, { ...detail, actor: "C1" }, detailArgs, content)).toBe(
    "untested",
  );
  expect(await checkInterview(world, detail, { threadId: crypto.randomUUID() }, content)).toBe(
    "untested",
  );
  await session.perform({ ...detail, ...bindActorArguments(detailArgs, session.refs) });
  expect(await session.finish()).toMatchObject({
    checked: 2,
    operationCoverage: { total: 3, checked: 2 },
  });
  expect(readEvidence(evidence)).toEqual(evidence);
  const replay = await replayQualityRecord(evidence, {
    executionSha,
    createWorld: async () => {
      const fresh = await createPartyWorld({ seed: 17, variant: "chat", sourceSha, executionSha });
      expect(
        (await fresh.call("S1", "get_pipeline_candidacy", { candidacyId: candidacy!.value }))
          .isError,
      ).toBe(true);
      return fresh;
    },
  });
  expect(summarizeReplay(evidence, replay, executionSha)).toMatchObject({
    status: "passed",
    completedChecks: 2,
  });
  expect(replay.cleanup).toBe("passed");
});

it("checks both actual thread displays and reply histories and admits their evidence", async () => {
  const world = await createPartyWorld({
    seed: 17,
    variant: "proposal",
    sourceSha: sourceSha,
    executionSha,
  });
  worlds.push(world);
  const qualityRecord = record(world),
    session = recordingSession(world, qualityRecord, async () => {});
  const read = (actor: "C1" | "S1", detail: boolean) => {
    const isCandidate = actor === "C1";
    const tool = isCandidate
      ? detail
        ? "get_conversation"
        : "list_conversations"
      : detail
        ? "get_employer_thread"
        : "list_employer_threads";
    const args = { ...(isCandidate && { personId: null }), ...(detail && { threadId: null }) };
    return action(
      actor,
      tool,
      args,
      [
        ...(isCandidate ? [bind("personId", actor)] : []),
        ...(detail ? [bind("threadId", "thread", "thread")] : []),
      ],
      [],
      actorChecks(tool, args),
    );
  };
  // The same body twice is two legitimate messages, with no hidden extra MCP reads.
  for (const actor of ["C1", "S1"] as const) {
    const isCandidate = actor === "C1";
    const tool = isCandidate ? "reply_to_conversation" : "reply_to_candidate";
    const key = isCandidate ? "personId" : "senderPersonId";
    for (let i = 0; i < 2; i++)
      await session.perform(
        action(
          actor,
          tool,
          { [key]: null, threadId: null, body: "Same synthetic words" },
          [bind(key, actor), bind("threadId", "thread", "thread")],
          [],
          ["message-persisted"],
        ),
      );
    await session.perform(read(isCandidate ? "S1" : "C1", true));
  }
  for (const actor of ["C1", "S1"] as const) {
    const first = read(actor, false);
    await session.perform(first);
    await session.perform({ ...first, args: { ...first.args, limit: 20 } });
  }
  expect(await session.finish()).toMatchObject({
    checked: 13,
    operationCoverage: { total: 10, checked: 10 },
  });
  expect(readEvidence(qualityRecord)).toEqual(qualityRecord);
  const diagnosis = newDiagnosis(
    {
      record: qualityRecord,
      occurrence: qualityRecord.artifactId,
      origin: { kind: "local" },
      evidence: { path: "record.json", digest: `sha256:${"a".repeat(64)}` },
    },
    "record.json",
    false,
  );
  expect(diagnosis.contracts).toEqual([
    "interview-facts",
    "message-persisted",
    "thread-facts",
    "thread-messages",
  ]);
  for (const actor of ["C1", "S1"] as const) {
    for (const [detail, contract, damage] of [
      [false, "thread-facts", "empty"],
      [false, "thread-facts", "count"],
      [false, "thread-facts", "id"],
      [true, "thread-facts", "latest"],
      [true, "thread-messages", "missing"],
      [true, "thread-messages", "body"],
      [true, "thread-messages", "sender"],
      [true, "thread-messages", "origin"],
      [true, "thread-messages", "order"],
    ] as const) {
      const faulty = record(world);
      await recordingSession(
        {
          ...world,
          call: async (...args) => {
            const response = await world.call(...args);
            const key =
              actor === "C1"
                ? detail
                  ? "conversation"
                  : "conversations"
                : detail
                  ? "thread"
                  : "threads";
            type Display = {
              threadId: string;
              messageCount: number;
              latestMessageAt: string | null;
              messages: Record<string, unknown>[];
            };
            const value = response.structuredContent?.[key] as Display | Display[];
            const entry = Array.isArray(value) ? value[0]! : value;
            if (damage === "empty" && Array.isArray(value)) value.splice(0);
            else if (damage === "count") entry.messageCount++;
            else if (damage === "id") entry.threadId = crypto.randomUUID();
            else if (damage === "latest") entry.latestMessageAt = null;
            else if (damage === "missing") entry.messages.pop();
            else if (damage === "order") entry.messages.reverse();
            else if (["body", "sender", "origin"].includes(damage))
              entry.messages[0]![damage === "sender" ? "senderPersonId" : damage] = "altered";
            return response;
          },
        },
        faulty,
        async () => {},
      ).perform(read(actor, detail));
      expect(faulty.operations[0]?.checks).toContainEqual({ id: contract, status: "violation" });
    }
  }
  for (const recordedAction of [
    { ...read("S1", false), args: { status: "open" } },
    {
      ...read("C1", false),
      args: { personId: null, cursor: "unsupported" },
      expect: "refusal" as const,
    },
    { ...read("S1", true), actor: "S2" as const, expect: "refusal" as const },
  ]) {
    const normal = record(world);
    await recordingSession(world, normal, async () => {}).perform(recordedAction);
    expect(normal.operations[0]?.checks.every((c) => c.status === "untested")).toBe(true);
    expect(readEvidence(normal)).toEqual(normal);
  }
}, 120000);

it("records real arbitrary text and sequential IDs, then replays the same meaning in a fresh clone without an LLM", async () => {
  const first = await open();
  const qualityRecord = record(first);
  const saved: string[] = [];
  const session = recordingSession(first, qualityRecord, async (text) => {
    saved.push(text);
  });
  await session.perform(job("firstDraft"));
  await session.perform(job("secondDraft"));
  for (const name of ["firstDraft", "secondDraft"])
    await session.perform(
      action(
        "S1",
        "get_job_posting",
        { jobId: null },
        [bind("jobId", name, "job")],
        [],
        ["job-owned"],
      ),
    );
  await session.perform(
    action(
      "C1",
      "express_interest",
      { actorPersonId: null, jobId: null, direction: "person_to_job", kind: "interested" },
      [bind("actorPersonId", "C1"), bind("jobId", "A", "job")],
      [],
      ["interest-persisted"],
    ),
  );
  await session.perform(
    action(
      "S1",
      "list_job_interests",
      { jobId: null },
      [bind("jobId", "A", "job")],
      [
        {
          path: ["interests", 0, "personToken"],
          ref: { kind: "personToken", name: "candidateToken" },
        },
      ],
    ),
  );
  await session.perform(
    action(
      "S1",
      "propose_jobs",
      {
        actorPersonId: null,
        personToken: null,
        jobIds: [null],
      },
      [
        bind("actorPersonId", "S1"),
        bind("personToken", "candidateToken", "personToken"),
        { path: ["jobIds", 0], ref: { name: "A", kind: "job" } },
      ],
      [],
      ["interest-persisted"],
    ),
  );
  await session.perform(
    action(
      "C1",
      "list_conversations",
      { personId: null },
      [bind("personId", "C1")],
      [
        {
          path: ["conversations", 0, "threadId"],
          ref: { kind: "thread", name: "discoveredThread" },
        },
      ],
    ),
  );
  const body = 'Unpinned synthetic body: Tuesday or Thursday? ["one", null] is ordinary text.';
  for (const [actor, tool, key] of [
    ["C1", "reply_to_conversation", "personId"],
    ["S1", "reply_to_candidate", "senderPersonId"],
  ] as const)
    await session.perform(
      action(
        actor,
        tool,
        { [key]: null, threadId: null, body },
        [bind(key, actor), bind("threadId", "discoveredThread", "thread")],
        [{ path: ["message", "messageId"], ref: { kind: "message", name: `message${actor}` } }],
        ["message-persisted"],
      ),
    );
  expect(await session.finish()).toMatchObject({ verdict: "passed", reached: 10, checked: 8 });
  expect(qualityRecord.manifests).toHaveLength(2);
  expect(saved.some((s) => JSON.parse(s).operations.at(-1)?.state === "prepared")).toBe(true);
  expect(saved.some((s) => JSON.parse(s).operations.at(-1)?.state === "sent")).toBe(true);
  const serialized = serializeQualityRecord(qualityRecord, first.owner.secrets());
  expect(serialized).toContain(body.replaceAll('"', '\\"'));
  for (const id of [...first.owner.refs.values(), ...session.refs.values()].flatMap((v) =>
    typeof v === "string" ? [v] : [v.value],
  ))
    expect(serialized).not.toContain(id);
  let second: PartyWorld | undefined;
  let replayRows: { id: string; title: string }[] = [];
  const replay = await replayQualityRecord(JSON.parse(serialized), {
    executionSha: "c".repeat(40),
    createWorld: async () => {
      second = await open();
      const close = second.close;
      const owned = second;
      second.close = async () => {
        if (!owned.owner.diagnostics().closed)
          replayRows = (
            await owned.owner.database.pool.query("SELECT id,title FROM jobs WHERE title LIKE $1", [
              "Unfixed%",
            ])
          ).rows;
        await close();
      };
      return second;
    },
  });
  expect(replay).toMatchObject({
    verdict: "passed",
    reached: 10,
    checked: 8,
    sourceSha: sourceSha,
    executionSha: "c".repeat(40),
    cleanup: "passed",
  });
  expect(second!.owner.database.url).not.toBe(first.owner.database.url);
  expect(replay.record.artifactId).toBe(qualityRecord.artifactId);
  expect(replay.executionId).not.toBe(qualityRecord.artifactId);
  expect(qualityRecord.executionSha).toBe(executionSha);
  const originalRows = (
    await first.owner.database.pool.query("SELECT id,title FROM jobs WHERE title LIKE $1", [
      "Unfixed%",
    ])
  ).rows;
  expect(originalRows).toHaveLength(2);
  expect(replayRows.map((r) => r.title).sort()).toEqual(originalRows.map((r) => r.title).sort());
  for (const row of originalRows) expect(replayRows.map((r) => r.id)).not.toContain(row.id);
  expect(replay.record.operations.map((op) => op.action)).toEqual(
    qualityRecord.operations.map((op) => op.action),
  );
}, 60000);

it("does not re-send a write whose actual HTTP response was lost after commit", async () => {
  const first = await open();
  const qualityRecord = record(first);
  const original = first.call;
  first.call = async (...args) => {
    await original(...args);
    throw new Error("synthetic disconnect after response");
  };
  await recordingSession(first, qualityRecord, async () => {}).perform(job("unknownDraft"));
  expect(qualityRecord.operations[0]).toMatchObject({ state: "sent", observation: null });
  expect(
    (await first.owner.database.pool.query("SELECT count(*)::int AS n FROM jobs")).rows[0].n,
  ).toBe(3);
  let count = -1;
  const replay = await replayQualityRecord(readQualityRecord(qualityRecord), {
    executionSha,
    createWorld: async () => {
      const world = await open();
      const close = world.close;
      world.close = async () => {
        if (!world.owner.diagnostics().closed)
          count = (await world.owner.database.pool.query("SELECT count(*)::int AS n FROM jobs"))
            .rows[0].n;
        await close();
      };
      return world;
    },
  });
  expect(replay).toMatchObject({ verdict: "incomplete", reached: 0, termination: "unmeasured" });
  expect(count).toBe(2);
});

it("checks the live input schema before send and records redaction as unreplayable, never modified semantics", async () => {
  const first = await open();
  let callCount = 0;
  const original = first.call;
  first.call = async (...args) => {
    callCount++;
    return original(...args);
  };
  const invalid = record(first);
  const s = recordingSession(first, invalid, async () => {});
  await s.perform({ ...job("bad"), args: { posting: { title: 42 } } });
  expect(invalid.termination).toBe("invalid_input");
  expect(callCount).toBe(0);
  const redacted = record(first);
  const captured: string[] = [];
  const unsafe = job("unsafe");
  unsafe.args!.posting = { body: `Free text containing ${first.owner.secrets()[0]}` };
  await recordingSession(first, redacted, async (safe) => {
    captured.push(safe);
  }).perform(unsafe);
  expect(redacted).toMatchObject({
    termination: "recording_error",
    operations: [
      { state: "prepared", replayable: false, missing: "redacted", action: { args: null } },
    ],
  });
  expect(callCount).toBe(0);
  expect(captured.join("")).not.toContain(first.owner.secrets()[0]);
  const blocked = record(first);
  await recordingSession(first, blocked, async () => {
    throw new Error("checkpoint storage unavailable");
  }).perform(job("notSent"));
  expect(blocked.termination).toBe("recording_error");
  expect(callCount).toBe(0);
});

it("retains a real oracle violation through a later environment failure and cleanup", async () => {
  const world = await open();
  const qualityRecord = record(world);
  const call = world.call;
  let writes = 0;
  world.call = async (...args) => {
    writes++;
    if (writes === 2) throw new Error("owned later transport failure");
    const observed = await call(...args);
    // Isolated observation fault only: the real product row remains untouched.
    if (args[1] === "create_job_posting")
      observed.structuredContent = {
        ...(observed.structuredContent as object),
        jobId: world.owner.refs.get("A"),
      };
    return observed;
  };
  const session = recordingSession(world, qualityRecord, async () => {});
  await session.perform(job("firstDraft"));
  await session.perform(job("secondDraft"));
  expect(await session.finish()).toMatchObject({
    verdict: "contract_violation",
    termination: "environment_error",
  });
  await world.close();
});

it("accepts a normal published job read while detecting publication during draft creation", async () => {
  const world = await open();
  const normal = recordingSession(world, record(world), async () => {});
  await normal.perform(
    action(
      "S1",
      "get_job_posting",
      { jobId: null },
      [bind("jobId", "A", "job")],
      [],
      ["job-owned"],
    ),
  );
  expect((await normal.finish()).verdict).toBe("passed");
  const { publishJobPosting } = await import("@matchwire/db");
  const posting = (
    await world.owner.database.pool.query("SELECT posting FROM jobs WHERE id=$1", [
      world.owner.refs.get("A"),
    ])
  ).rows[0].posting;
  const faulty = recordingSession(
    {
      ...world,
      call: async (...args) => {
        const response = await world.call(...args);
        if (args[1] === "create_job_posting" && !response.isError) {
          const created = response.structuredContent as { jobId: string; version: number };
          await publishJobPosting(
            world.owner.database.db,
            { organizationId: world.owner.refs.get("E1")! },
            { side: "staff", personId: world.owner.refs.get("S1")! },
            { jobId: created.jobId, expectedVersion: created.version },
          );
        }
        return response;
      },
    },
    record(world),
    async () => {},
  );
  const create = job("unexpectedPublication");
  create.args = { posting };
  await faulty.perform(create);
  expect((await faulty.finish()).verdict).toBe("contract_violation");
});

it("bounds the whole replay process before initialization and cleans an acquired world after a held checkpoint", async () => {
  const { runQualityReplay } = await import("./testing/quality-record-owner");
  const observer = await open();
  const source = record(observer);
  const session = recordingSession(observer, source, async () => {});
  await session.perform(job("cliDraft"));
  await session.finish();
  const databaseUrl = baseDatabaseUrl();
  let prefix = "";
  const assertClean = async () => {
    expect(prefix.startsWith("mw_test_qr")).toBe(true);
    const pattern = `${prefix.replaceAll("_", "\\_")}%`;
    expect(
      (
        await observer.owner.database.pool.query(
          "SELECT datname FROM pg_database WHERE datname LIKE $1",
          [pattern],
        )
      ).rows,
    ).toHaveLength(0);
    expect(
      (
        await observer.owner.database.pool.query(
          "SELECT pid FROM pg_stat_activity WHERE datname LIKE $1",
          [pattern],
        )
      ).rows,
    ).toHaveLength(0);
  };
  const early = await runQualityReplay(source, executionSha, {
    databaseUrl,
    template: templateDatabaseName(),
    budgetMs: 1,
    onNamespace: (p) => {
      prefix = p;
    },
  });
  expect(early).toMatchObject({
    verdict: "incomplete",
    termination: "budget_stop",
    cleanup: "passed",
  });
  await assertClean();
  const aborted = new AbortController();
  aborted.abort();
  const preAborted = await runQualityReplay(source, executionSha, {
    databaseUrl,
    template: templateDatabaseName(),
    signal: aborted.signal,
    onNamespace: (p) => {
      prefix = p;
    },
  });
  expect(preAborted).toMatchObject({
    verdict: "incomplete",
    termination: "budget_stop",
    cleanup: "passed",
  });
  await assertClean();
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = false;
  let backendPid = 0;
  // The bound is the test's own signal, raised inside the held checkpoint; the
  // budget is only a ceiling against a hang, never the trigger.
  const bound = new AbortController();
  try {
    const late = await runQualityReplay(source, executionSha, {
      databaseUrl,
      template: templateDatabaseName(),
      budgetMs: 120000,
      signal: bound.signal,
      onBackend: (pid) => {
        backendPid = pid;
      },
      onNamespace: (p) => {
        prefix = p;
      },
      checkpoint: async () => {
        expect(backendPid).toBeGreaterThan(0);
        process.kill(backendPid, "SIGSTOP");
        reached = true;
        bound.abort();
        await held;
      },
    });
    expect(reached).toBe(true);
    expect(() => process.kill(backendPid, 0)).toThrow();
    expect(late).toMatchObject({
      verdict: "incomplete",
      termination: "budget_stop",
      cleanup: "passed",
    });
    expect((late.record as { operations: { state: string }[] }).operations[0]?.state).toBe(
      "prepared",
    );
    await assertClean();
  } finally {
    release();
  }
  await assertClean();
  const recordingFailure = await runQualityReplay(source, executionSha, {
    databaseUrl,
    template: templateDatabaseName(),
    onNamespace: (p) => {
      prefix = p;
    },
    checkpoint: async () => {
      throw new Error("synthetic checkpoint failure");
    },
  });
  expect(recordingFailure).toMatchObject({
    verdict: "incomplete",
    termination: "recording_error",
    cleanup: "passed",
  });
  await assertClean();
}, 120000);

it("checks real first-page limits and each actor's timestamp precision without a product projector", async () => {
  const world = await open(),
    { database, refs } = world.owner;
  const reads = (actor: "C1" | "S1", limit?: number) =>
    action(
      actor,
      actor === "C1" ? "list_conversations" : "list_employer_threads",
      { ...(actor === "C1" && { personId: null }), ...(limit !== undefined && { limit }) },
      actor === "C1" ? [bind("personId", "C1")] : [],
      [],
      ["thread-facts"],
    );
  const argsFor = (actor: "C1" | "S1", limit?: number) => ({
    ...(actor === "C1" && { personId: refs.get("C1") }),
    ...(limit !== undefined && { limit }),
  });
  for (const actor of ["C1", "S1"] as const) {
    const response = await world.call(actor, reads(actor).tool, argsFor(actor));
    expect(
      await checkThread(
        world,
        "thread-facts",
        reads(actor),
        argsFor(actor),
        response.structuredContent!,
      ),
    ).toBe("passed");
  }
  // Own clone, production thread writer, no message-row writes or fixture-version changes.
  const ids: string[] = [];
  for (const [org, candidate, staff, job] of [
    ["E1", "C1", "S1", "A"],
    ["E1", "C2", "S1", "B"],
    ["E2", "C1", "C2", null],
  ] as const) {
    const thread = await openThread(database.db, {
      schemaVersion: OPEN_THREAD_INPUT_VERSION,
      organizationId: refs.get(org)!,
      ...(job && { subject: { kind: "job" as const, ref: refs.get(job)! } }),
      participants: [
        { personId: refs.get(candidate)!, role: "candidate" },
        { personId: refs.get(staff)!, role: "employer" },
      ],
    });
    ids.push(thread.id);
  }
  const ownIds = { C1: [ids[0]!, ids[2]!].sort(), S1: [ids[0]!, ids[1]!].sort() };
  ids.sort();
  // The smallest ID is newer by microseconds; a millisecond reader must use descending ID instead.
  for (const [i, id] of ids.entries())
    await database.pool.query(
      "UPDATE threads SET created_at=TIMESTAMPTZ '2000-01-01 00:00:00+00' + $1::int * interval '1 microsecond' WHERE id=$2",
      [3 - i, id],
    );
  for (const tied of [false, true]) {
    if (tied)
      await database.pool.query(
        "UPDATE threads SET created_at=TIMESTAMPTZ '2000-01-01 00:00:00.000003+00' WHERE id=ANY($1::uuid[])",
        [ids],
      );
    for (const actor of ["C1", "S1"] as const) {
      let omitted: unknown;
      for (const limit of [undefined, 1, 2, 3, 20, 50]) {
        const recorded = reads(actor, limit),
          args = argsFor(actor, limit);
        const response = await world.call(actor, recorded.tool, args),
          content = response.structuredContent!;
        expect(response.isError).not.toBe(true);
        const key = actor === "C1" ? "conversations" : "threads";
        const expectedIds = actor === "C1" || tied ? [...ownIds[actor]].reverse() : ownIds[actor];
        expect((content[key] as { threadId: string }[]).map((r) => r.threadId)).toEqual(
          expectedIds.slice(0, limit ?? 20),
        );
        expect(await checkThread(world, "thread-facts", recorded, args, content)).toBe("passed");
        if (limit === undefined) omitted = content;
        if (limit === 20) expect(content).toEqual(omitted);
        if (limit === 2) {
          const swapped = structuredClone(content);
          (swapped[key] as unknown[]).reverse();
          expect(await checkThread(world, "thread-facts", recorded, args, swapped)).toBe(
            "violation",
          );
        }
        if (limit === 1) {
          const badCursor = structuredClone(content);
          // A cursor on the wire is a digest, a dot and the list's own cursor.
          const [digest, own] = (content.nextCursor as string).split(".") as [string, string];
          const cursorOf = (value: unknown) =>
            `${digest}.${Buffer.from(JSON.stringify(value)).toString("base64url")}`;
          const anchor = JSON.parse(Buffer.from(own, "base64url").toString("utf8"));
          badCursor.nextCursor = cursorOf(
            actor === "C1"
              ? ownIds.C1[0]
              : { ...anchor, lastActivityAt: "2000-01-01 00:00:00.000004+00" },
          );
          const unbound = structuredClone(content);
          unbound.nextCursor = own;
          expect(await checkThread(world, "thread-facts", recorded, args, unbound)).toBe(
            "violation",
          );
          expect(await checkThread(world, "thread-facts", recorded, args, badCursor)).toBe(
            "violation",
          );
          if (actor === "S1") {
            const equivalent = structuredClone(content);
            equivalent.nextCursor = cursorOf({
              ...anchor,
              lastActivityAt: anchor.lastActivityAt
                .replace(" 00:", " 09:")
                .replace("+00", "+09:00"),
            });
            expect(await checkThread(world, "thread-facts", recorded, args, equivalent)).toBe(
              "passed",
            );
            equivalent.nextCursor = cursorOf({
              ...anchor,
              lastActivityAt: anchor.lastActivityAt.replace(" ", "T"),
            });
            expect(await checkThread(world, "thread-facts", recorded, args, equivalent)).toBe(
              "violation",
            );
          }
        }
      }
    }
  }
  // An unmodelled staff scene cannot be hidden behind a valid first-page limit.
  await database.pool.query("UPDATE threads SET subject_kind=NULL, subject_ref=NULL WHERE id=$1", [
    ownIds.S1[0],
  ]);
  const response = await world.call("S1", "list_employer_threads", { limit: 1 });
  expect(
    await checkThread(
      world,
      "thread-facts",
      reads("S1", 1),
      { limit: 1 },
      response.structuredContent!,
    ),
  ).toBe("untested");
}, 120000);
