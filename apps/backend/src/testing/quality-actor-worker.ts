// A bare process that seeds through the core's fire points (`createPartyWorld`
// → `seedPartyFixture` → `publishJobPosting`): their default channel list reads
// the booted edition (`defaultChannels()`), which hard-errors in a
// process that never decided one. Decide it first, the way quality-backend.ts
// does for the server it owns.
import "./edition-setup";
import {
  buildTemplateDatabase,
  dropTestDatabases,
  testDatabasePrefix,
  withAdmin,
} from "@matchwire/db/testing";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadJson } from "@matchwire/evals/quality-storage";
import { admitLocal, summarizeReplay } from "./quality-admission";
import {
  actorDatabaseSample,
  directorySample,
  exploreActorWorld,
  saveActorDocument,
} from "./quality-actor-run";
import { reservedScene } from "./quality-actor-scenes";
import { createPartyWorld, seededToolCalls, type PartyWorld } from "./quality-party-world";
import { operationCoverage, readQualityRecord, serializeQualityRecord } from "./quality-record";
import { replayQualityRecord } from "./quality-record-runtime";
import { sceneCoverage } from "./quality-scene-coverage";

if (!/^qr[a-f0-9]{12}$/.test(process.env.MW_TEST_DB_KEY ?? "")) process.exit(1);
const abort = new AbortController();
process.once("SIGTERM", () => abort.abort());
process.once("disconnect", () => abort.abort());
const root = process.env.MW_ACTOR_ROOT;
// The MCP producer explores the purpose its daily reservation names, from that purpose's
// starting state and with its parties; a manual run reserves nothing and plays the daily row.
const purpose = reservedScene(process.env.MW_DAILY_PURPOSE);
if (!root || !purpose) process.exit(1);
const temporary = join(root, "actors"),
  store = join(root, "store");
mkdirSync(temporary, { recursive: true, mode: 0o700 });
mkdirSync(store, { recursive: true, mode: 0o700 });
let world: PartyWorld | undefined;
try {
  await buildTemplateDatabase();
  const sourceSha = process.env.MW_ACTOR_SHA ?? "";
  world = await createPartyWorld({
    seed: 1974,
    variant: purpose.variant,
    sourceSha,
    executionSha: sourceSha,
    signal: abort.signal,
    parentOwnsProcessGroup: true,
  });
  const explored = await exploreActorWorld(world, {
    sourceSha,
    trialId: process.env.MW_ACTOR_TRIAL ?? "",
    runId: `run-${process.env.GITHUB_RUN_ID}`,
    job: "actor-mcp",
    attempt: Number(process.env.GITHUB_RUN_ATTEMPT),
    model: process.env.MW_ACTOR_MODEL ?? "opus",
    command: process.env.MW_ACTOR_CLAUDE ?? "claude",
    oauth: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? "",
    selection: process.env.MW_DAILY_SELECTION,
    purpose: purpose.id,
    temporary,
    store,
    signal: abort.signal,
    onPid: (pid) => process.send?.({ pid }),
  });
  const record = readQualityRecord(
    JSON.parse(serializeQualityRecord(explored.record, explored.secrets)),
  );
  const original = join(store, "record.json");
  saveActorDocument(store, "record.json", record);
  const admitted = admitLocal(original);
  await world.close();
  world = undefined;
  rmSync(temporary, { recursive: true, force: true });
  const replay = await replayQualityRecord(admitted.record, {
    executionSha: sourceSha,
    createWorld: (source) =>
      createPartyWorld({
        seed: source.fixture.seed,
        variant: source.fixture.variant,
        sourceSha,
        executionSha: sourceSha,
        signal: abort.signal,
        budgetMs: 300_000,
        parentOwnsProcessGroup: true,
      }),
  });
  const replaySummary = summarizeReplay(record, replay, sourceSha);
  explored.samples.push({
    phase: "replay-complete",
    actor: directorySample(temporary),
    databaseBytes: await actorDatabaseSample(),
  });
  const summary = {
    purpose: purpose.id,
    status: explored.status,
    consumption: explored.consumption,
    turns: explored.turns,
    manifests: explored.manifests,
    samples: explored.samples,
    actorCleanup: directorySample(temporary),
    replay: replaySummary,
    // Per purpose and state: the stages reached, the ones a check judged, and the rest.
    sceneCoverage: sceneCoverage(record),
    replaySceneCoverage: sceneCoverage(replay.record),
    discoveryCoverage: operationCoverage(record),
    replayCoverage: operationCoverage(replay.record),
    operationResults: replay.record.operations.map((op, index) => ({
      index,
      actor: op.action.actor,
      tool: op.action.tool,
      expected: op.action.expect,
      observation: op.observation,
      state: op.state,
      replayable: op.replayable,
      checks: op.checks,
    })),
    replayedOperations: replay.record.operations.filter((o) => o.state === "observed").length,
    discoveryOperations: record.operations.filter((o) => o.state === "observed").length,
    actorCalls: Object.fromEntries(
      purpose.parties.map((id) => [
        id,
        record.operations.filter((o) => o.state === "observed" && o.action.actor === id).length,
      ]),
    ),
    freeFormBodies: record.operations.filter(
      (o) => typeof o.action.args?.body === "string" && o.action.args.body.length > 0,
    ).length,
    admission: "accepted",
    fixtureSetup: {
      variant: purpose.variant,
      seededToolCalls: seededToolCalls(purpose.variant),
      untested: record.untested,
    },
  };
  saveActorDocument(store, "summary.json", summary);
  process.send?.({ finished: true }, () => process.disconnect());
} catch {
  // Recover the safe checkpoint; never serialize the thrown provider/product diagnostics.
  const checkpoint = (() => {
    try {
      return loadJson(join(store, "checkpoint.json"));
    } catch {
      return null;
    }
  })();
  saveActorDocument(store, "failure.json", { status: "incomplete", checkpoint });
  process.exitCode = 1;
} finally {
  let clean = true;
  try {
    await world?.close();
  } catch {
    clean = false;
  }
  try {
    await dropTestDatabases();
  } catch {
    clean = false;
  }
  try {
    rmSync(temporary, { recursive: true, force: true });
  } catch {
    clean = false;
  }
  try {
    const database = await withAdmin(
      async (pool) =>
        (
          await pool.query(
            "SELECT count(*)::int AS databases, coalesce(sum(pg_database_size(datname)),0)::text AS bytes FROM pg_database WHERE starts_with(datname,$1)",
            [testDatabasePrefix()],
          )
        ).rows[0],
    );
    if (database.databases !== 0) clean = false;
    saveActorDocument(store, "cleanup.json", {
      clean,
      databaseCount: database.databases,
      databaseBytes: Number(database.bytes),
      actor: directorySample(temporary),
    });
  } catch {
    clean = false;
  }
  if (!clean) process.exitCode = 1;
  if (process.connected) process.disconnect();
}
