import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { parseDocument } from "yaml";
import { DAILY_PRODUCERS, ORIGINAL_RETENTION_DAYS } from "@matchwire/evals/quality-collection";
import {
  DAY_MS,
  dailyGithub,
  diagnosisDocument,
  inventoryOf,
  producers,
  settledTrial,
  writerDocument,
} from "./testing/quality-daily-github-fixture";
import { readDailyRecords } from "./testing/quality-daily-records";

// Noon in Tokyo: an hour either way stays on the same JST day.
const NOW = Date.parse("2026-12-20T03:00:00Z");
const HOUR_MS = 3600_000;
const CURRENT = { runId: 90, attempt: 1 };
let directory: string;
let github: ReturnType<typeof dailyGithub>;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "daily-records-"));
  github = dailyGithub(NOW);
  // The reader judges expiry on the present time, so the present is the fixture's clock.
  vi.spyOn(Date, "now").mockImplementation(() => github.clock.now);
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(directory, { recursive: true, force: true });
});

const read = async () => {
  await using transport = github.transport();
  return await readDailyRecords({ transport, token: "", current: CURRENT, directory });
};
const runsOf = (records: Awaited<ReturnType<typeof read>>["records"]) =>
  records.map((record) => record.inventory.source.runId);
/** The present run as its diagnosis job sees it: both originals published, itself under way. */
const present = () =>
  github.attempt(CURRENT.runId, NOW - HOUR_MS, [...producers(), { name: "Quality diagnosis" }]);

test("a stopped day stays a living record beside today's, and a complete writer document ends one", async () => {
  const finished = github.attempt(10, NOW - 5 * DAY_MS, producers());
  const stopped = github.attempt(11, NOW - 3 * DAY_MS, producers());
  github.attempt(12, NOW - 4 * DAY_MS, [
    { name: "Quality diagnosis", payload: diagnosisDocument(null) },
    { name: "Quality writer", payload: writerDocument(inventoryOf(github, finished), "complete") },
  ]);
  // Past the seven days of an original, and so past everything a run can file.
  github.attempt(9, NOW - 7.5 * DAY_MS, producers());
  present();
  const history = await read();
  expect(runsOf(history.records)).toEqual([11, 90]);
  expect(history.records[0]).toMatchObject({
    inventory: inventoryOf(github, stopped),
    triedAt: 0,
  });
  expect(history.records[0]?.writer).toBeUndefined();
  expect(history).toMatchObject({ today: "known", starts: [], partial: [], refused: [] });
  expect(history.bound).toBeUndefined();
});

test("a run of the old seven jobs is read with its diagnosis and its pending writer", async () => {
  const at = NOW - 2 * DAY_MS;
  const published = github.attempt(20, at, producers());
  const inventory = inventoryOf(github, published);
  const first = settledTrial(inventory, 0, at);
  const later = github.attempt(21, at + HOUR_MS, [
    { name: "Quality daily collection", payload: { inventories: [inventory] } },
    { name: "Quality diagnosis start", payload: diagnosisDocument(null) },
    { name: "Quality diagnosis", payload: diagnosisDocument(inventory, [first]) },
    {
      name: "Quality writer",
      conclusion: "failure",
      payload: writerDocument(inventory, "pending", [
        {
          occurrence: first.start.occurrence,
          digest: first.start.digest,
          classification: "no_violation",
          sourceSha: inventory.source.sha,
          mainSha: "c".repeat(40),
          replays: [1, 2].map(() => ({
            sha: "c".repeat(40),
            completedChecks: 1,
            violations: 0,
            status: "passed",
          })),
          disposition: "no_violation",
          owner: null,
        },
      ]),
    },
  ]);
  const [record] = (await read()).records;
  expect(record).toMatchObject({
    inventory,
    triedAt: at + HOUR_MS + 4 * 60_000,
    writer: { receipt: later["Quality writer"], settled: [first.start.occurrence] },
  });
  expect([...record!.results.values()]).toEqual([first]);
});

test("a writer document that could not restore the one before it keeps what that one settled", async () => {
  const inventory = inventoryOf(github, github.attempt(22, NOW - 4 * DAY_MS, producers()));
  const { start } = settledTrial(inventory, 0, NOW);
  const sha = "c".repeat(40);
  const outcome = {
    occurrence: start.occurrence,
    digest: start.digest,
    classification: "no_violation",
    sourceSha: inventory.source.sha,
    mainSha: sha,
    replays: [1, 2].map(() => ({ sha, completedChecks: 1, violations: 0, status: "passed" })),
    disposition: "no_violation",
    owner: null,
  };
  const write = (runId: number, at: number, document: ReturnType<typeof writerDocument>) =>
    github.attempt(runId, at, [
      { name: "Quality diagnosis", payload: diagnosisDocument(null) },
      { name: "Quality writer", payload: document },
    ])["Quality writer"]!;
  const first = write(23, NOW - 3 * DAY_MS, writerDocument(inventory, "pending", [outcome]));
  const unrestored = writerDocument(inventory, "pending");
  const naming = { qualityWrite: { ...unrestored.qualityWrite, predecessor: first } };
  const last = write(24, NOW - 2 * DAY_MS, naming);
  expect((await read()).records[0]!.writer).toEqual({
    receipt: last,
    settled: [start.occurrence],
  });
  // What the earlier one settled is unknown now, and no start may be spent on it again.
  github.faults.set(`/artifacts/${first.id}/zip`, 404);
  expect(await read()).toMatchObject({
    records: [],
    refused: [{ runId: 22, reason: "document-unread" }],
    unreadable: [{ runId: 23, job: "Quality writer" }],
  });
});

test("a rerun's copies of finished jobs add no second record and no second start", async () => {
  const published = github.attempt(30, NOW - HOUR_MS, producers());
  const inventory = inventoryOf(github, published);
  const trial = settledTrial(inventory, 0, NOW - HOUR_MS);
  github.attempt(31, NOW - HOUR_MS, [
    { name: "Quality diagnosis", payload: diagnosisDocument(inventory, [trial]) },
    { name: "Quality writer", conclusion: "failure" },
  ]);
  for (const runId of [30, 31]) github.copy(runId);
  const history = await read();
  expect(runsOf(history.records)).toEqual([30]);
  expect(history.starts).toEqual([trial.start]);
  expect(history).toMatchObject({ today: "known", partial: [], refused: [] });
  // The writer left no document, and the diagnosis says which record it was handed.
  expect(history.records[0]!.triedAt).toBe(NOW - HOUR_MS + 2 * 60_000);
});

test("a run older than the window that was rerun today still shows the starts it took", async () => {
  const inventory = inventoryOf(github, github.attempt(35, NOW - DAY_MS, producers()));
  const trial = settledTrial(inventory, 0, NOW - HOUR_MS);
  github.attempt(
    34,
    NOW - HOUR_MS,
    [{ name: "Quality diagnosis", payload: diagnosisDocument(inventory, [trial]) }],
    { created: NOW - 20 * DAY_MS },
  );
  expect(await read()).toMatchObject({ starts: [trial.start], today: "known" });
});

test("run 49102388789: a start that reserved nothing leaves no record and blocks nothing", async () => {
  github.attempt(
    49102388789,
    NOW - HOUR_MS,
    [
      { name: "Quality daily start", payload: { start: { start: false } } },
      { name: "Quality evidence producer", conclusion: "skipped" },
      { name: "Harness tests", conclusion: "skipped" },
      { name: "Quality daily UI" },
      { name: "Quality daily MCP" },
      { name: "Quality collection recovery", conclusion: "skipped" },
      { name: "Quality daily collection", conclusion: "failure", payload: {} },
      { name: "Quality diagnosis start", payload: diagnosisDocument(null) },
      { name: "Quality diagnosis", payload: diagnosisDocument(null) },
      { name: "Quality writer", conclusion: "failure" },
    ],
    { event: "workflow_dispatch" },
  );
  expect(await read()).toEqual({
    records: [],
    starts: [],
    today: "known",
    unread: [],
    partial: [],
    refused: [],
    unreadable: [],
  });
});

test("an attempt with one producer's evidence is named partial and stays unfiled", async () => {
  const [start, mcp] = producers();
  github.attempt(40, NOW - DAY_MS, [
    start!,
    mcp!,
    { name: "Quality daily UI", conclusion: "failure" },
  ]);
  expect(await read()).toMatchObject({
    records: [],
    partial: [{ runId: 40, attempt: 1 }],
    refused: [],
  });
});

test.each([
  ["today", NOW - HOUR_MS, "spent"],
  ["yesterday", NOW - DAY_MS, "known"],
] as const)("a diagnosis job of %s that ended without a document", async (_day, at, today) => {
  github.attempt(50, at, [{ name: "Quality diagnosis", conclusion: "cancelled" }]);
  expect(await read()).toMatchObject({ today, refused: [] });
});

test("the time bound ends the read with what it has, and the next run on the same data goes on", async () => {
  for (const [index, runId] of [60, 61, 62].entries())
    github.attempt(runId, NOW - (4 - index) * DAY_MS, producers());
  const whole = await read();
  expect(runsOf(whole.records)).toEqual([60, 61, 62]);
  const total = github.requests.length;
  // The last record is under way when the 120 seconds are over.
  github.clock.perRequest = Math.ceil(120_000 / (total - 1));
  const stopped = await read();
  expect(runsOf(stopped.records)).toEqual([60, 61]);
  expect(stopped).toMatchObject({
    bound: "deadline",
    today: "known",
    unread: [{ runId: 62, attempt: 1 }],
    refused: [],
  });
  github.clock.perRequest = 0;
  expect(runsOf((await read()).records)).toEqual([60, 61, 62]);
});

test("a bound before every document is read leaves today's starts unknown", async () => {
  github.attempt(70, NOW - HOUR_MS, producers());
  github.attempt(71, NOW - HOUR_MS, [
    { name: "Quality diagnosis", payload: diagnosisDocument(null) },
  ]);
  github.clock.perRequest = 25_000;
  const history = await read();
  expect(history).toMatchObject({ bound: "deadline", today: "bound", records: [] });
  expect(history.unread.map(({ runId }) => runId).sort()).toEqual([70, 71]);
});

test("an original that does not match is refused by name, and the record beside it is read", async () => {
  const lost = github.attempt(80, NOW - 2 * DAY_MS, producers());
  github.attempt(81, NOW - DAY_MS, producers());
  const id = lost["Quality daily MCP"]!.id;
  const body = Buffer.from(github.bodies.get(id)!);
  body[body.length - 2] = 0x20;
  github.bodies.set(id, body);
  const history = await read();
  expect(runsOf(history.records)).toEqual([81]);
  expect(history.refused).toEqual([
    { runId: 80, attempt: 1, job: "evidence", reason: "artifact-content-mismatch" },
  ]);
});

test("an unread writer document passes over the records born before it, and no later one", async () => {
  github.attempt(82, NOW - 3 * DAY_MS, producers());
  github.attempt(83, NOW - 2 * DAY_MS, [
    { name: "Quality diagnosis", payload: diagnosisDocument(null) },
    { name: "Quality writer", payload: { qualityWrite: {} } },
  ]);
  github.attempt(84, NOW - DAY_MS, producers());
  const history = await read();
  expect(runsOf(history.records)).toEqual([84]);
  expect(history.unreadable).toEqual([
    { ...CURRENT, runId: 83, job: "Quality writer", reason: "read-failed" },
  ]);
  expect(history.refused).toEqual([
    { ...CURRENT, runId: 82, job: "evidence", reason: "document-unread" },
  ]);
});

test("an unread document beside a finished record is named and refuses nothing", async () => {
  const finished = github.attempt(85, NOW - 4 * DAY_MS, producers());
  github.attempt(86, NOW - 3 * DAY_MS, [
    { name: "Quality diagnosis", payload: diagnosisDocument(null) },
    { name: "Quality writer", payload: writerDocument(inventoryOf(github, finished), "complete") },
  ]);
  github.attempt(87, NOW - 2 * DAY_MS, [{ name: "Quality diagnosis", payload: {} }]);
  expect(await read()).toMatchObject({
    records: [],
    refused: [],
    unreadable: [{ runId: 87, job: "Quality diagnosis" }],
  });
});

test("a listing that fails for any reason but the bound is thrown, in fixed words", async () => {
  present();
  github.faults.set("/workflows/harness-tests.yml/runs", 403);
  await expect(read()).rejects.toThrow("listing-incomplete");
});

// The reader lists only the days an original lives and treats a producer's originals as
// gone once it ended before this retention; a workflow that kept originals longer would
// leave the older ones unread without a red.
test("the original retention the history reader assumes is the one the daily producers upload with", () => {
  const { jobs } = parseDocument(
    readFileSync(new URL("../../../.github/workflows/harness-tests.yml", import.meta.url), "utf8"),
  ).toJS() as {
    jobs: Record<
      string,
      { name: string; steps: { id?: string; with?: Record<string, unknown> }[] }
    >;
  };
  for (const producer of DAILY_PRODUCERS) {
    const owners = Object.values(jobs).filter((job) => job.name.includes(`'${producer}'`));
    expect(owners, producer).toHaveLength(1);
    const uploads = owners[0]!.steps.filter((step) => step.id === "upload");
    expect(uploads, producer).toHaveLength(1);
    expect(uploads[0]!.with?.["retention-days"], producer).toBe(ORIGINAL_RETENTION_DAYS);
  }
});
