import type { JsonSchemaType } from "@modelcontextprotocol/client";
import type { PartyWorld } from "./quality-party-world";
import { checkRefusal, refusalSnapshot, typedRefusal } from "./quality-refusal-checks";
import { scenePerson, sceneRow } from "./quality-actor-scenes";
import { checkAuthority } from "./quality-authority-checks";
import { checkOwnDecision } from "./quality-own-decision-checks";
import { checkWithdrawnAbsent, withdrawalCheck } from "./quality-material-checks";
import { checkWorkstate } from "./quality-workstate-checks";
import { checkPrivate, privateSnapshot } from "./quality-private-checks";
import { checkThread } from "./quality-thread-checks";
import { checkInterview } from "./quality-interview-checks";
import {
  deliveryCheck,
  readDeliveryLedger,
  settleDelivery,
  unprocessedJobs,
} from "./quality-delivery-checks";
import {
  actionSchema,
  atPath,
  captureSupported,
  manifestDigest,
  readQualityRecord,
  resolveAction,
  resultOf,
  serializeQualityRecord,
  SEEDED_REFERENCE_KINDS,
  type Bindings,
  type QualityRecord,
  type RecordedAction,
} from "./quality-record";
import { qualityValidator } from "./quality-validator";

export function worldBindings(world: PartyWorld): Bindings {
  const seeded = (name: string): name is (typeof SEEDED_REFERENCE_KINDS)[number] =>
    (SEEDED_REFERENCE_KINDS as readonly string[]).includes(name);
  return new Map(
    [...world.owner.refs].map(([name, value]) => [
      name,
      {
        kind:
          name === "A" || name === "B"
            ? "job"
            : name === "E1" || name === "E2"
              ? "organization"
              : seeded(name)
                ? name
                : "actor",
        value,
      },
    ]),
  );
}

function isReplyTool(action: RecordedAction) {
  return action.tool === "reply_to_conversation" || action.tool === "reply_to_candidate";
}

/** Independent persistence and display checks; raw observations remain in memory. */
async function check(
  world: PartyWorld,
  id: RecordedAction["checks"][number],
  action: RecordedAction,
  args: Record<string, unknown>,
  content: Record<string, unknown>,
): Promise<"passed" | "violation" | "untested"> {
  const db = world.owner.database.pool;
  if (id === "interview-facts") return checkInterview(world, action, args, content);
  if (id === "thread-facts" || id === "thread-messages")
    return checkThread(world, id, action, args, content);
  if (id === "job-owned" && action.actor !== "S1" && action.actor !== "S2") return "untested";
  if (
    id === "job-owned" &&
    (action.tool === "create_job_posting" || action.tool === "get_job_posting")
  ) {
    const jobId = content.jobId;
    const row = (
      await db.query("SELECT organization_id,posting,published_at FROM jobs WHERE id=$1", [jobId])
    ).rows[0];
    const expected = action.tool === "create_job_posting" ? args.posting : content.posting;
    const posting = expected as Record<string, unknown> | undefined;
    return row &&
      row.organization_id === world.owner.refs.get("E1") &&
      (action.tool !== "create_job_posting" || row.published_at === null) &&
      posting &&
      row.posting.title === posting.title &&
      row.posting.description === posting.description &&
      (action.tool !== "get_job_posting" || jobId === args.jobId)
      ? "passed"
      : "violation";
  }
  if (id === "message-persisted" && isReplyTool(action)) {
    const message = content.message as { messageId?: unknown } | undefined;
    const row = (
      await db.query("SELECT body,thread_id,sender_person_id FROM messages WHERE id=$1", [
        message?.messageId,
      ])
    ).rows[0];
    const isPersistedMessage =
      row &&
      row.body === String(args.body).trim() &&
      row.thread_id === args.threadId &&
      row.sender_person_id === world.owner.refs.get(action.actor);
    return isPersistedMessage ? "passed" : "violation";
  }
  // The person the connection acts for, whether or not the call names them: a call may leave
  // `actorPersonId` out, and the product refuses one that names somebody else.
  const actor = world.owner.refs.get(scenePerson(action.actor));
  if (id === "interest-persisted" && action.tool === "propose_jobs") {
    const jobId = Array.isArray(args.jobIds) ? args.jobIds[0] : undefined;
    const row = (
      await db.query(
        "SELECT i.kind FROM interests i JOIN persons p ON i.actor_token=p.subject_token WHERE p.id=$1 AND i.job_id=$2 AND i.direction='job_to_person' ORDER BY i.occurred_at DESC LIMIT 1",
        [actor, jobId],
      )
    ).rows[0];
    return row?.kind === "offered" ? "passed" : "violation";
  }
  if (id === "interest-persisted" && action.tool === "express_interest") {
    const row = (
      await db.query(
        "SELECT i.kind FROM interests i JOIN persons p ON i.actor_token=p.subject_token WHERE p.id=$1 AND i.job_id=$2 AND i.direction=$3 ORDER BY i.occurred_at DESC LIMIT 1",
        [actor, args.jobId, args.direction],
      )
    ).rows[0];
    return row?.kind === args.kind ? "passed" : "violation";
  }
  return "untested";
}

function retainCaptures(action: RecordedAction, content: Record<string, unknown>, refs: Bindings) {
  const captured = action.captures.map((c) => ({
    ref: c.ref,
    value: atPath(content, c.path),
  }));
  if (captured.some((c) => typeof c.value !== "string" || !c.value))
    throw new Error("missing capture");
  for (const c of captured) refs.set(c.ref.name, { kind: c.ref.kind, value: c.value as string });
}

/**
 * What a scene holds true before its first operation, for exploration and replay alike.
 * A scene that names the person's revoked connection has it revoked here: its tool list
 * is read while the service still answers, then the connection is revoked the way the
 * person's own screen does it. A record that names no scene enters nothing.
 */
export async function enterScene(world: PartyWorld, record: QualityRecord) {
  if (!record.purposeId || !sceneRow(record.purposeId).parties.some((p) => p === "revocable"))
    return;
  await world.listTools("revocable");
  await world.owner.revoke();
}

export function recordingSession(
  world: PartyWorld,
  record: QualityRecord,
  checkpoint: (safe: string) => Promise<void>,
) {
  if (record.operations.length !== 0) throw new Error("recording requires a fresh session");
  const refs = worldBindings(world);
  const secrets = [...world.owner.secrets(), world.owner.database.url];
  let busy = false,
    entered = false;
  const save = async () => checkpoint(serializeQualityRecord(record, secrets));
  return {
    record,
    refs,
    async perform(
      input: unknown,
      discover?: (content: Record<string, unknown>, refs: Bindings) => RecordedAction["captures"],
    ) {
      if (busy || record.termination !== "running") throw new Error("recording is not ready");
      busy = true;
      try {
        if (!entered) {
          entered = true;
          await enterScene(world, record);
        }
        let action: RecordedAction;
        try {
          action = actionSchema.parse(input);
        } catch {
          record.termination = "invalid_input";
          await save();
          return;
        }
        const operation: QualityRecord["operations"][number] = {
          action,
          state: "prepared",
          replayable: true,
          missing: "none",
          observation: null,
          checks: [],
        };
        // Check the full envelope before any write. If action content is unsafe, retain only absence.
        try {
          serializeQualityRecord(
            { ...record, operations: [...record.operations, operation] },
            secrets,
          );
        } catch {
          operation.action = {
            actor: action.actor,
            tool: "redacted",
            args: null,
            bindings: [],
            captures: [],
            expect: action.expect,
            checks: [],
          };
          operation.replayable = false;
          operation.missing = "redacted";
          record.operations.push(operation);
          record.termination = "recording_error";
          await save();
          return;
        }
        let args: Record<string, unknown>;
        try {
          args = resolveAction(action, refs);
        } catch {
          record.termination = "invalid_input";
          await save();
          return;
        }
        const listed = await world.listTools(action.actor);
        const digest = manifestDigest(listed.tools);
        const existing = record.manifests.find((m) => m.actor === action.actor);
        if (existing && existing.digest !== digest) {
          record.termination = "unmeasured";
          await save();
          return;
        }
        if (!existing)
          record.manifests.push({
            actor: action.actor,
            realm: action.actor === "S1" || action.actor === "S2" ? "employer" : "candidate",
            digest,
          });
        const tool = listed.tools.find((t) => t.name === action.tool);
        if (!tool || action.captures.some((c) => !captureSupported(action.tool, c))) {
          record.termination = "unmeasured";
          await save();
          return;
        }
        let valid = false;
        try {
          valid = qualityValidator.getValidator(tool.inputSchema as JsonSchemaType)(args).valid;
        } catch {
          record.termination = "unmeasured";
          await save();
          return;
        }
        if (!valid) {
          record.termination = "invalid_input";
          await save();
          return;
        }
        if (record.operations.length >= 100) {
          record.termination = "budget_stop";
          await save();
          return;
        }
        const annotationBefore =
          action.tool === "annotate_interest" ? await privateSnapshot(world) : undefined;
        // Read before every call: which call will be refused is not known until it answers.
        const refusalBefore = await refusalSnapshot(world);
        // Read before the call; the three delivery checks share one drain after it.
        const deliveryBefore = action.checks.some(deliveryCheck)
          ? await readDeliveryLedger(world)
          : undefined;
        record.operations.push(operation);
        try {
          await save(); // not-sent checkpoint
          operation.state = "sent";
          await save(); // from this point interruption has an unknown outcome
        } catch {
          record.termination = "recording_error";
          return;
        }
        let observation: Awaited<ReturnType<PartyWorld["call"]>>;
        try {
          observation = await world.call(action.actor, action.tool, args, {
            observeScopeRefusal: true,
          });
        } catch {
          record.termination = world.owner.diagnostics().expired
            ? "budget_stop"
            : "environment_error";
          await save();
          return;
        }
        operation.state = "observed";
        operation.observation = observation.isError
          ? "refusal"
          : args.kind === "declined"
            ? "decline"
            : "success";
        // Raw content stays in this call's memory; only typed captures and checks are retained.
        const content = (observation.structuredContent ?? {}) as Record<string, unknown>;
        if (discover) {
          // Exploration records the observed outcome; only the independent oracles judge bugs.
          // Prepared/sent checkpoints still precede HTTP, before generated IDs can be known.
          const captures = observation.isError ? [] : discover(content, refs);
          const candidate = actionSchema.parse({
            ...action,
            expect: operation.observation,
            captures,
            // A refusal of any tool is judged by what it left alone, and by nothing else.
            checks: observation.isError ? ["refusal-no-effects"] : action.checks,
          });
          if (captures.some((c) => !captureSupported(action.tool, c)))
            throw new Error("unsupported capture");
          resolveAction(candidate, refs);
          action = candidate;
          operation.action = action;
        }
        if (!observation.isError) {
          try {
            retainCaptures(action, content, refs);
          } catch {
            operation.replayable = false;
            operation.missing = "capture";
            record.termination = "recording_error";
          }
        }
        if (action.expect !== operation.observation) {
          // A mismatch alone is not a verified product bug; the requested oracle must establish it.
          operation.checks = action.checks.map((id) => ({ id, status: "untested" }));
        } else if (action.expect === "refusal" && typedRefusal(observation)) {
          for (const id of action.checks)
            operation.checks.push({
              id,
              status:
                id === "refusal-no-effects" ? await checkRefusal(world, refusalBefore) : "untested",
            });
        } else if (action.expect === "success" || action.expect === "decline") {
          // Every other check first: the delivery checks drain the queue, and a check that
          // compares the world before and after the call must read it undrained.
          const statuses = new Map<string, "passed" | "violation" | "untested">();
          for (const id of action.checks) {
            if (deliveryCheck(id)) continue;
            statuses.set(
              id,
              id === "workstate-patch"
                ? await checkWorkstate(world, action, args, content, refusalBefore)
                : id === "annotation-private"
                  ? await checkPrivate(world, action, args, content, annotationBefore)
                  : id === "authority-bounds"
                    ? await checkAuthority(world, action, content, refusalBefore)
                    : id === "own-decision-persisted" || id === "disclosure-not-retroactive"
                      ? await checkOwnDecision(world, id, action, args, content, refusalBefore)
                      : withdrawalCheck(id)
                        ? await checkWithdrawnAbsent(world, record.fixture, action, args, content)
                        : await check(world, id, action, args, content),
            );
          }
          const delivered = deliveryBefore
            ? await settleDelivery(world, deliveryBefore)
            : undefined;
          for (const id of action.checks)
            operation.checks.push({
              id,
              status: deliveryCheck(id)
                ? (delivered?.[id] ?? "untested")
                : (statuses.get(id) ?? "untested"),
            });
        } else operation.checks = action.checks.map((id) => ({ id, status: "untested" }));
        await save();
        return observation;
      } catch {
        if (record.termination === "running") record.termination = "environment_error";
        try {
          await save();
        } catch {
          record.termination = "recording_error";
        }
      } finally {
        busy = false;
      }
    },
    async finish() {
      // What a delivery world's worker never runs stays queued; the record says which tasks,
      // or that the queue could not be read.
      const unprocessed = await unprocessedJobs(world);
      // A replay starts from the original's list: what the original's world left queued is
      // not this world's, so those names are dropped before this world's own are added.
      const carried = record.untested.filter(
        (name) => !name.startsWith("unprocessed-job:") && name !== "more-untested",
      );
      const untested = [...new Set([...carried, ...unprocessed])];
      // The record holds forty names; what does not fit is said, never dropped in silence.
      record.untested =
        untested.length > 40 ? [...untested.slice(0, 39), "more-untested"] : untested;
      if (record.termination === "running") record.termination = "completed";
      await save();
      return resultOf(record);
    },
  };
}

/** Explicit v2 replay seam; caller owns initialization and its namespace teardown. */
export async function replayQualityRecord(
  input: unknown,
  options: {
    executionSha: string;
    createWorld: (record: QualityRecord) => Promise<PartyWorld>;
    checkpoint?: (safe: string) => Promise<void>;
  },
) {
  const original = readQualityRecord(input); // no DB initialization before strict input validation
  const replay = structuredClone(original);
  replay.executionSha = options.executionSha;
  replay.operations = [];
  replay.manifests = [];
  replay.termination = "running";
  // Replay is a distinct execution; artifact identity remains the stable discovery identity.
  const executionId = crypto.randomUUID();
  let world: PartyWorld | undefined;
  let cleanup: "passed" | "failed" = "passed";
  try {
    world = await options.createWorld(original);
    const session = recordingSession(world, replay, options.checkpoint ?? (async () => {}));
    for (const [index, op] of original.operations.entries()) {
      if (op.state !== "observed" || !op.replayable) {
        replay.termination = "unmeasured";
        break;
      }
      // A record replays on the fixture version its state names: on a world that declares
      // another foundation nothing is performed, and the replay is an environment failure.
      // Every party world declares one; only an untyped test double reaches here without.
      const built: string | undefined = world.metadata?.fixtureVersion;
      if (index === 0 && built !== undefined && built !== original.fixture.version)
        throw new Error("replay fixture version mismatch");
      await session.perform(op.action);
      if (replay.termination !== "running") break;
    }
    await session.finish();
  } catch {
    if (["running", "completed"].includes(replay.termination))
      replay.termination = "environment_error";
  } finally {
    try {
      await world?.close();
    } catch {
      cleanup = "failed";
    }
  }
  const result = resultOf(replay);
  if (cleanup === "failed" && result.verdict === "passed") result.verdict = "incomplete";
  return { ...result, executionId, cleanup, record: replay };
}
