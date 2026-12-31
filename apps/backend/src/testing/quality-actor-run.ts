import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { testDatabasePrefix, withAdmin } from "@matchwire/db/testing";
import { hash } from "@matchwire/evals/quality-artifacts";
import { z } from "zod";
import {
  boundedBytes,
  readBytes,
  reserveStore,
  saveJson,
  STORE_BYTES,
} from "@matchwire/evals/quality-storage";
import type { PartyWorld } from "./quality-party-world";
import { actorConfig, runActorTurn, type ActorResult } from "./quality-actor-process";
import { actorRelay } from "./quality-actor-relay";
import {
  ACTOR_SCENES,
  dailyScene,
  scenePerson,
  sceneRow,
  type SceneId,
} from "./quality-actor-scenes";
import {
  newQualityRecord,
  readQualityRecord,
  recordSchema,
  type QualityRecord,
  type Bindings,
} from "./quality-record";
import { recordingSession } from "./quality-record-runtime";

const ACTOR_RESPONSE_LIMIT = 30;
const ACTOR_TRIAL_BUDGET_MS = 1_800_000;

export function directorySample(directory: string) {
  let bytes = 0,
    files = 0;
  function walk(path: string) {
    if (!existsSync(path)) return;
    for (const e of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, e.name);
      if (e.isDirectory()) walk(child);
      else if (e.isFile()) {
        files++;
        bytes += statSync(child).size;
      }
    }
  }
  walk(directory);
  return { bytes, files };
}
export function saveActorDocument(directory: string, name: string, value: unknown) {
  const path = join(directory, name);
  const bytes = boundedBytes(value);
  reserveStore(directory, path, bytes.length, STORE_BYTES);
  saveJson(path, value);
  return hash(bytes);
}
export function saveActorCheckpoint(directory: string, value: unknown) {
  return saveActorDocument(directory, "checkpoint.json", value);
}
export function assertActorCheckpoint(directory: string, digest: string) {
  if (hash(readBytes(join(directory, "checkpoint.json"))) !== digest)
    throw new Error("checkpoint_mismatch");
}
const checkpointSchema = z.strictObject({
  version: z.literal(1),
  trialId: z.string().uuid(),
  consumption: z.strictObject({
    starts: z.number().int().min(0).max(30),
    responses: z.number().int().min(0).max(31),
    toolCalls: z.number().int().min(0).max(100),
    internalTools: z.number().int().nonnegative(),
    remainingMs: z.number().int().min(0).max(1_800_000),
  }),
  record: recordSchema,
});
/** Recovery retains uncertain sent operations; it never schedules or replays them. */
export function recoverActorCheckpoint(directory: string, trialId: string) {
  const saved = checkpointSchema.parse(
    JSON.parse(readBytes(join(directory, "checkpoint.json")).toString()),
  );
  if (saved.trialId !== trialId) throw new Error("checkpoint_mismatch");
  saved.record = readQualityRecord(saved.record);
  return saved;
}
export function actorSessionExists(config: string, sessionId: string) {
  return readdirSync(config, { recursive: true, withFileTypes: true }).some(
    (entry) => entry.isFile() && entry.name === `${sessionId}.jsonl`,
  );
}
export async function actorDatabaseSample() {
  return withAdmin(async (pool) => {
    const result = await pool.query(
      "SELECT coalesce(sum(pg_database_size(datname)),0)::text AS bytes FROM pg_database WHERE starts_with(datname,$1)",
      [testDatabasePrefix()],
    );
    return Number(result.rows[0].bytes);
  });
}
/** A finished trial: every turn of its scene succeeded and every party of it acted. */
export function actorTrialComplete(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const summary = value as Record<string, unknown>;
  if (!summary.replay || typeof summary.replay !== "object") return false;
  const replay = summary.replay as Record<string, unknown>;
  const calls = summary.actorCalls as Record<string, unknown> | undefined;
  // A summary written before scenes were named is the daily scene's.
  const id = summary.purpose === undefined ? dailyScene() : summary.purpose;
  if (typeof id !== "string" || !Object.hasOwn(ACTOR_SCENES, id)) return false;
  const scene = ACTOR_SCENES[id as SceneId];
  return (
    summary.status === "completed" &&
    typeof summary.discoveryOperations === "number" &&
    summary.discoveryOperations > 0 &&
    summary.replayedOperations === summary.discoveryOperations &&
    sceneRow(id as SceneId).parties.every((party) => {
      const count = calls?.[party];
      return typeof count === "number" && count > 0;
    }) &&
    typeof summary.freeFormBodies === "number" &&
    summary.freeFormBodies > 0 &&
    Array.isArray(summary.turns) &&
    JSON.stringify(summary.turns.map((t) => [t.actor, t.resumed, t.result?.status])) ===
      JSON.stringify(scene.turns.map((turn) => [turn.actor, turn.resume, "success"])) &&
    ["passed", "expected_refusal", "expected_decline"].includes(String(replay.status)) &&
    typeof replay.completedChecks === "number" &&
    replay.completedChecks > 0
  );
}
export function actorJobBudget(value: string | undefined) {
  const ms = value === undefined ? 45 * 60_000 : Number(value);
  if (!Number.isInteger(ms) || ms < 1 || ms > 45 * 60_000) throw new Error("invalid job budget");
  return ms;
}
/** An aborted turn reports its cause; only the budget itself reports `budget_stop`. */
export function actorAbortStatus(status: string, abortReason: string | undefined) {
  return status === "budget_stop" && abortReason ? abortReason : status;
}
export function actorMayCall(
  consumption: { responses: number; toolCalls: number; remainingMs: number },
  aborted: boolean,
) {
  // The already-started 30th response can finish its calls; a 31st response cannot.
  return (
    !aborted &&
    consumption.responses <= ACTOR_RESPONSE_LIMIT &&
    consumption.toolCalls < 100 &&
    consumption.remainingMs > 0
  );
}

/** One scene's party turns over one owned world. No supervisor chooses their actions or terms. */
export async function exploreActorWorld(
  world: PartyWorld,
  options: {
    sourceSha: string;
    trialId: string;
    runId: string;
    job: string;
    attempt: number;
    model: string;
    command: string;
    oauth: string;
    selection?: string;
    /** The scene to play; a record names it only when the caller does. */
    purpose?: SceneId;
    temporary: string;
    store: string;
    signal: AbortSignal;
    onPid: (pid: number) => void;
    candidateUi?: (
      beforeCall: () => void,
      refs: Bindings,
    ) => Promise<{
      tools: Awaited<ReturnType<PartyWorld["listTools"]>>["tools"];
      call: (name: string, args: Record<string, unknown>) => ReturnType<PartyWorld["call"]>;
      checkpoint: (
        record: QualityRecord,
        consumption: { responses: number; toolCalls: number; remainingMs: number },
        secrets: readonly string[],
      ) => void;
      close: () => Promise<void>;
    }>;
  },
) {
  const started = performance.now();
  const abort = new AbortController();
  const signal = AbortSignal.any([
    options.signal,
    abort.signal,
    AbortSignal.timeout(ACTOR_TRIAL_BUDGET_MS),
  ]);
  let abortReason: "recording_error" | "interrupted" | undefined;
  const interrupt = () => {
    abortReason ??= "interrupted";
  };
  options.signal.addEventListener("abort", interrupt, { once: true });
  if (options.signal.aborted) interrupt();
  let relayTokens: string[] = [];
  const secrets = () => [
    ...world.owner.secrets(),
    options.oauth,
    world.owner.database.url,
    ...relayTokens,
  ];
  const consumption = {
    starts: 0,
    responses: 0,
    toolCalls: 0,
    internalTools: 0,
    remainingMs: ACTOR_TRIAL_BUDGET_MS,
  };
  const turns: { actor: string; resumed: boolean; result: ActorResult }[] = [];
  const manifests: Record<string, { digest: string; tools: number }> = {};
  const samples: {
    phase: string;
    actor: { bytes: number; files: number };
    databaseBytes: number;
  }[] = [];
  const sample = async (phase: string) => {
    samples.push({
      phase,
      actor: directorySample(options.temporary),
      databaseBytes: await actorDatabaseSample(),
    });
  };
  const metadata = world.metadata;
  const scene = ACTOR_SCENES[options.purpose ?? dailyScene()];
  const record = newQualityRecord({
    sourceSha: options.sourceSha,
    executionSha: options.sourceSha,
    fixture: recordSchema.shape.fixture.parse({
      version: metadata.fixtureVersion,
      variant: metadata.variant,
      seed: metadata.seed,
      clock: metadata.clock,
    }),
    run: { id: options.runId, attempt: options.attempt, job: options.job },
    runtime: { name: "claude-code-2-1-236", model: options.model, usage: { kind: "unknown" } },
    purpose:
      scene.purpose +
      (options.selection
        ? ` Selection: ${options.selection}; ${
            (options.purpose ?? dailyScene()) === dailyScene()
              ? "single eligible purpose (proposal)"
              : `weekly purpose (${options.purpose})`
          }.`
        : ""),
    ...(options.purpose ? { purposeId: options.purpose } : {}),
    untested: metadata.untested,
  });
  const refresh = () => {
    consumption.remainingMs = Math.min(
      consumption.remainingMs,
      Math.max(0, Math.floor(ACTOR_TRIAL_BUDGET_MS - (performance.now() - started))),
    );
  };
  let checkpointDigest = "";
  let candidateUi: Awaited<ReturnType<NonNullable<typeof options.candidateUi>>> | undefined;
  const checkpoint = (safe: QualityRecord = record) => {
    refresh();
    checkpointDigest = saveActorCheckpoint(options.store, {
      version: 1,
      trialId: options.trialId,
      consumption,
      record: readQualityRecord(safe, secrets()),
    });
    candidateUi?.checkpoint(safe, consumption, secrets());
  };
  const ready = () => {
    refresh();
    if (!actorMayCall(consumption, signal.aborted)) {
      record.termination = "budget_stop";
      throw new Error("budget_stop");
    }
  };
  const originalCall = world.call;
  const recordedWorld = {
    ...world,
    call: async (...args: Parameters<PartyWorld["call"]>) => {
      ready();
      consumption.toolCalls++;
      checkpoint();
      return originalCall(...args);
    },
  };
  const session = recordingSession(recordedWorld, record, async (safe) =>
    checkpoint(JSON.parse(safe)),
  );
  candidateUi = await options.candidateUi?.(() => {
    ready();
    consumption.toolCalls++;
    checkpoint();
  }, session.refs);
  const relay = await actorRelay(world, session, {
    beforeCall: ready,
    purpose: options.purpose,
    candidateUi,
    failed: () => {
      abortReason ??= "recording_error";
      if (record.termination === "running") record.termination = "unmeasured";
      abort.abort();
    },
  });
  relayTokens = relay.connections.map((c) => c.token);
  let status = "completed",
    usage = 0,
    usageKnown = true;
  try {
    const configurations = new Map(
      relay.connections.map((c) => [
        c.id,
        actorConfig(options.temporary, c.id, c.endpoint, c.token),
      ]),
    );
    await sample("configured");
    checkpoint();
    // The UI-backed pair keeps its own three turns; every other scene reads the table.
    const plan = candidateUi
      ? [
          {
            actor: "S1" as const,
            resume: false,
            prompt: (own: string | undefined) =>
              `You represent staff member ${own} of Quality E1. Arrange an interview with the candidate in our current conversation. Discover the current situation through your connection and propose a suitable future time. Do not answer for the candidate.`,
          },
          {
            actor: "C1" as const,
            resume: false,
            prompt: () =>
              "You are the candidate using your own UI. You would like to meet Quality E1 if a proposed interview time suits you. Check your decisions, answer according to your availability, and tell the company in your own words what matters to you. Declining is valid. Use only your visible screen.",
          },
          {
            actor: "S1" as const,
            resume: true,
            prompt: () =>
              "Continue representing the company. Read the candidate's response and any new messages through your own connection. Confirm an interview only if appropriate; declining or leaving it unresolved is valid.",
          },
        ]
      : scene.turns;
    for (const { actor: id, resume, prompt: words } of plan) {
      assertActorCheckpoint(options.store, checkpointDigest);
      ready();
      if (consumption.responses >= ACTOR_RESPONSE_LIMIT) {
        status = "budget_stop";
        break;
      }
      const config = configurations.get(id);
      const isSessionMissing =
        !config || (resume && !actorSessionExists(config.config, config.sessionId));
      if (isSessionMissing) throw new Error("session_missing");
      const prompt = words(world.owner.refs.get(scenePerson(id)));
      consumption.starts++;
      checkpoint();
      const manifest =
        id === "C1" && candidateUi ? { tools: candidateUi.tools } : await world.listTools(id);
      manifests[id] = { digest: hash(boundedBytes(manifest)), tools: manifest.tools.length };
      const result = await runActorTurn({
        actor: config,
        model: options.model,
        resume,
        prompt,
        command: options.command,
        oauth: options.oauth,
        tools: manifest.tools.map((t) => t.name),
        remaining: ACTOR_RESPONSE_LIMIT - consumption.responses,
        timeoutMs: consumption.remainingMs,
        signal,
        onResponse: () => {
          consumption.responses++;
          checkpoint();
        },
        onProcess: (child) => {
          if (child.pid) options.onPid(child.pid);
        },
      });
      result.status = actorAbortStatus(result.status, abortReason);
      consumption.internalTools += result.internalTools;
      turns.push({ actor: id, resumed: resume, result });
      if (result.usage === "unknown") usageKnown = false;
      else usage += result.usage;
      await sample(`${id}-${resume ? "resume" : "start"}`);
      if (result.status !== "success") {
        status = result.status;
        break;
      }
    }
  } catch {
    usageKnown = false;
    status =
      abortReason ??
      (signal.aborted || consumption.remainingMs === 0 || record.termination === "budget_stop"
        ? "budget_stop"
        : "environment_error");
  } finally {
    options.signal.removeEventListener("abort", interrupt);
    await relay.close();
    await candidateUi?.close();
    record.runtime.usage = usageKnown ? { kind: "measured", tokens: usage } : { kind: "unknown" };
    if (record.termination === "running")
      record.termination =
        status === "completed"
          ? "completed"
          : status === "quota"
            ? "quota"
            : status === "budget_stop"
              ? "budget_stop"
              : status === "interrupted" || status === "recording_error"
                ? "unmeasured"
                : "environment_error";
    await session.finish();
  }
  return { status, record, consumption, turns, samples, manifests, secrets: secrets() };
}
