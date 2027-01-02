import {
  candidacies,
  consentRecords,
  erasePerson,
  erasedSelectionCounts,
  getEmployerActivitySummary,
  organizations,
  persons,
  requisitions,
  SHARING_END_GRACE_MS,
  withTransaction,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  openCandidacyForTest,
  reachMutualForTest,
  seedJob,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { runSharingEndSweep } from "./sharing-end-sweep";

let t: TestDb;
let organizationId: string;
let jobId: string;
const day = 24 * 60 * 60 * 1000;
const edges = { deleteStoredObjects: async () => {} };

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(() => t.drop());
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(await t.db.insert(organizations).values({ name: "Test" }).returning()).id;
  jobId = await seedJob(t.db, organizationId, { publishedAt: new Date() });
});
afterEach(() => {
  vi.useRealTimers();
});

async function open(occurredAt: Date) {
  const personId = first(
    await t.db
      .insert(persons)
      .values({
        name: "Test",
        resume: { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test" } },
      })
      .returning(),
  ).id;
  await openCandidacyForTest(t.db, { personId, jobId, occurredAt });
  return personId;
}

it("catches up on a quiet seat after missed sweeps and keeps the inclusive boundary", async () => {
  const now = Date.now();
  vi.setSystemTime(now);
  for (const age of [0, 20, 10]) {
    await erasePerson(t.db, await open(new Date(now - age * day)), edges);
  }
  const seat = first(await t.db.select().from(requisitions));
  const read = async () => first(await t.db.select().from(erasedSelectionCounts));
  const recent = async () =>
    (await getEmployerActivitySummary(t.db, { organizationId }, { side: "staff", personId: null }))
      .last30d.applications;
  const version = async () =>
    first((await t.db.execute(sql`select xmin from erased_selection_counts`)).rows).xmin;
  const equal = new Date(now + 20 * day);
  const future = new Date(now + 30 * day);
  vi.setSystemTime(equal);
  expect(await recent()).toBe(2);
  expect(await runSharingEndSweep(t.db)).toEqual({
    closedPairs: 0,
    withdrawnConsents: 0,
    closedMaterialShares: 0,
    closedThreads: 0,
    reachedLimit: false,
  });
  expect((await read()).deadlines).toEqual([equal, future]);
  const cleaned = await version();
  await runSharingEndSweep(t.db);
  expect(await version()).toBe(cleaned);
  vi.setSystemTime(future);
  expect(await recent()).toBe(1);
  vi.setSystemTime(future.getTime() + 1);
  expect(await recent()).toBe(0);
  await runSharingEndSweep(t.db);
  expect(await read()).toEqual({
    organizationId,
    requisitionId: seat.id,
    createdAt: seat.createdAt,
    activityCount: 3,
    funnelCount: 3,
    deadlines: [],
  });
});

it("prunes a locked row without overwriting a concurrent increment", async () => {
  const now = Date.now();
  vi.setSystemTime(now);
  await erasePerson(t.db, await open(new Date(now - 29 * day)), edges);
  const second = await open(new Date(now));
  let cleanup: Promise<unknown> | undefined;
  await withTransaction(t.db, async (tx) => {
    await erasePerson(tx, second, edges);
    vi.setSystemTime(now + 2 * day);
    cleanup = runSharingEndSweep(t.other).catch((error: unknown) => error);
    const waiting = sql`select exists(
      select from pg_locks where not granted and pg_backend_pid() = any(pg_blocking_pids(pid))
    ) as blocked`;
    await expect
      .poll(async () => (await tx.execute(waiting)).rows[0]?.blocked, { timeout: 5000 })
      .toBe(true);
  });
  expect(await cleanup).toMatchObject({ closedPairs: 0 });
  expect(await t.db.select().from(erasedSelectionCounts)).toMatchObject([
    { activityCount: 2, funnelCount: 2, deadlines: [new Date(now + 30 * day)] },
  ]);
});

it("reports cleanup failure while committing the ordinary sharing closure", async () => {
  const ended = new Date(Date.now() - SHARING_END_GRACE_MS - day);
  const personId = await open(ended);
  // The pair became mutual before it ended, so the end is the newest event.
  await reachMutualForTest(t.db, {
    personId,
    jobId,
    occurredAt: new Date(ended.getTime() - day),
  });
  await t.db.update(candidacies).set({ state: "withdrawn", stateChangedAt: ended });
  await t.db.execute(sql`alter table erased_selection_counts rename to unavailable`);
  try {
    await expect(runSharingEndSweep(t.db)).rejects.toThrow(/erased_selection_counts/);
    expect((await t.db.select().from(consentRecords)).some((row) => row.kind === "withdrawn")).toBe(
      true,
    );
  } finally {
    await t.db.execute(sql`alter table unavailable rename to erased_selection_counts`);
  }
});
