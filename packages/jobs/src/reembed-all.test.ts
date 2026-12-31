import type { AnyDb } from "@matchwire/db";
import type { JobHelpers } from "graphile-worker";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  makeReembedAllTask as exportedMake,
  REEMBED_ALL_JOB_KEY as exportedJobKey,
  REEMBED_ALL_MAX_ATTEMPTS as exportedMaxAttempts,
  REEMBED_ALL_TASK as exportedTask,
  reembedAllEnvelope as exportedEnvelope,
} from "./index";
import { MATCH_RECOMPUTE_ALL_TASK, MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY } from "./match-recompute";
import {
  makeReembedAllTask,
  REEMBED_ALL_JOB_KEY,
  REEMBED_ALL_MAX_ATTEMPTS,
  REEMBED_ALL_TASK,
  type ReembedAllDeps,
  reembedAllEnvelope,
} from "./reembed-all";

const fakeDb = {} as AnyDb;

function fakeHelpers() {
  const addJob = vi.fn().mockResolvedValue(undefined);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { helpers: { addJob, logger } as unknown as JobHelpers, addJob, logger };
}

const personA = "11111111-1111-4111-8111-111111111111";
const personB = "22222222-2222-4222-8222-222222222222";
const jobA = "33333333-3333-4333-8333-333333333333";
const orgA = "44444444-4444-4444-8444-444444444444";

/** Owners per type, handed out as the real keyset walk would (persons asked first, then jobs). */
function fakeOwners(byType: { person: string[]; job: string[] }) {
  const asked: Array<[string, string]> = [];
  const owners: NonNullable<ReembedAllDeps["owners"]> = async function* (_db, ownerType, scope) {
    asked.push([ownerType, scope]);
    for (const id of byType[ownerType]) yield id;
  };
  return { owners, asked };
}

function fakeEngines() {
  const reindexPerson = vi.fn(
    async (_db: AnyDb, _input: { personId: string }, _deps?: unknown) => ({
      inserted: 4,
      deleted: 4,
      kept: 0,
    }),
  );
  const reindexJob = vi.fn(
    async (_db: AnyDb, _input: { organizationId: string; jobId: string }, _deps?: unknown) => ({
      inserted: 3,
      deleted: 3,
      kept: 0,
    }),
  );
  const reembedOccupations = vi.fn(async (_db: AnyDb, input: { where: unknown }) => ({
    embedded: input.where === "stale" ? 30 : input.where === "missing" ? 2 : 32,
  }));
  const counts = [
    { occupations: 30, chunks: 7 },
    { occupations: 0, chunks: 0 },
  ];
  const countStale = vi.fn(async () => counts.shift() ?? { occupations: 0, chunks: 0 });
  const jobOrganization = vi.fn(async () => orgA);
  const embed = vi.fn(async (texts: string[]) => texts.map(() => [0]));
  return { reindexPerson, reindexJob, reembedOccupations, countStale, jobOrganization, embed };
}

describe("rag:reembed_all", () => {
  it("scope stale: visits the stale owners persons then jobs with the running embedder, occupations stale then missing, chains ONE match:recompute_all, logs counts only", async () => {
    const engines = fakeEngines();
    const { owners, asked } = fakeOwners({ person: [personA, personB], job: [jobA] });
    let tick = 0;
    const task = makeReembedAllTask({
      db: () => fakeDb,
      model: "embedder-b",
      owners,
      now: () => (tick += 1500),
      ...engines,
    });
    const { helpers, addJob, logger } = fakeHelpers();

    await task({ scope: "stale" }, helpers);

    expect(asked).toEqual([
      ["person", "stale"],
      ["job", "stale"],
    ]);
    const reindexDeps = { embed: engines.embed, model: "embedder-b", rebuild: false };
    expect(engines.reindexPerson.mock.calls).toEqual([
      [fakeDb, { personId: personA }, reindexDeps],
      [fakeDb, { personId: personB }, reindexDeps],
    ]);
    expect(engines.jobOrganization).toHaveBeenCalledExactlyOnceWith(fakeDb, jobA);
    expect(engines.reindexJob.mock.calls).toEqual([
      [fakeDb, { organizationId: orgA, jobId: jobA }, reindexDeps],
    ]);
    expect(engines.reembedOccupations.mock.calls.map(([, input]) => input)).toEqual([
      { where: "stale", embed: engines.embed, model: "embedder-b" },
      { where: "missing", embed: engines.embed, model: "embedder-b" },
    ]);
    expect(engines.countStale).toHaveBeenCalledTimes(2);
    expect(engines.countStale).toHaveBeenCalledWith(fakeDb, { model: "embedder-b", dims: 1536 });
    expect(addJob).toHaveBeenCalledExactlyOnceWith(
      MATCH_RECOMPUTE_ALL_TASK,
      {},
      { jobKey: MATCH_RECOMPUTE_BOOTSTRAP_JOB_KEY, jobKeyMode: "unsafe_dedupe", priority: 10 },
    );
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "rag:reembed_all scope=stale model=embedder-b before=occ:30/chunks:7 owners=3 ownersFailed=0 " +
        "chunksInserted=11 chunksDeleted=11 occupations=32 after=occ:0/chunks:0 seconds=1.5",
    );
    expect(logger.warn).not.toHaveBeenCalled();
    // Counts only: no owner id, no text, ever, in the info line.
    expect(String(logger.info.mock.calls[0]?.[0])).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("scope all: every owner with chunks, rebuild: true, occupations `all` once", async () => {
    const engines = fakeEngines();
    const { owners, asked } = fakeOwners({ person: [personA], job: [jobA] });
    const task = makeReembedAllTask({ db: () => fakeDb, model: "embedder-b", owners, ...engines });
    const { helpers } = fakeHelpers();

    await task({ scope: "all" }, helpers);

    expect(asked).toEqual([
      ["person", "all"],
      ["job", "all"],
    ]);
    const reindexDeps = { embed: engines.embed, model: "embedder-b", rebuild: true };
    expect(engines.reindexPerson).toHaveBeenCalledExactlyOnceWith(
      fakeDb,
      { personId: personA },
      reindexDeps,
    );
    expect(engines.reindexJob).toHaveBeenCalledExactlyOnceWith(
      fakeDb,
      { organizationId: orgA, jobId: jobA },
      reindexDeps,
    );
    expect(engines.reembedOccupations.mock.calls.map(([, input]) => input)).toEqual([
      { where: "all", embed: engines.embed, model: "embedder-b" },
    ]);
  });

  it("a job whose row is gone is re-indexed under no organization (the sweep), never skipped", async () => {
    const engines = fakeEngines();
    engines.jobOrganization.mockResolvedValue(undefined as never);
    const { owners } = fakeOwners({ person: [], job: [jobA] });
    const task = makeReembedAllTask({ db: () => fakeDb, model: "embedder-b", owners, ...engines });
    await task({ scope: "stale" }, fakeHelpers().helpers);
    expect(engines.reindexJob).toHaveBeenCalledExactlyOnceWith(
      fakeDb,
      { organizationId: "00000000-0000-0000-0000-000000000000", jobId: jobA },
      expect.anything(),
    );
  });

  it("one owner's throw is counted, named in the warning, and the walk goes on; the chain still fires", async () => {
    const engines = fakeEngines();
    engines.reindexPerson.mockImplementation(async (_db, input) => {
      if (input.personId === personA) throw new Error("provider down");
      return { inserted: 4, deleted: 4, kept: 0 };
    });
    const { owners } = fakeOwners({ person: [personA, personB], job: [jobA] });
    const task = makeReembedAllTask({ db: () => fakeDb, model: "embedder-b", owners, ...engines });
    const { helpers, addJob, logger } = fakeHelpers();

    await task({ scope: "stale" }, helpers);

    expect(engines.reindexPerson).toHaveBeenCalledTimes(2);
    expect(engines.reindexJob).toHaveBeenCalledTimes(1);
    expect(engines.reembedOccupations).toHaveBeenCalledTimes(2);
    expect(String(logger.info.mock.calls[0]?.[0])).toContain("owners=3 ownersFailed=1");
    expect(String(logger.info.mock.calls[0]?.[0])).toContain("chunksInserted=7 chunksDeleted=7");
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(
      `rag:reembed_all failed owners (first 20): person:${personA}`,
    );
    expect(addJob).toHaveBeenCalledTimes(1);
  });

  it("an occupation batch's throw is the task's throw: nothing chained, no line logged (Graphile retries)", async () => {
    const engines = fakeEngines();
    engines.reembedOccupations.mockRejectedValue(new Error("provider down"));
    const { owners } = fakeOwners({ person: [personA], job: [] });
    const task = makeReembedAllTask({ db: () => fakeDb, model: "embedder-b", owners, ...engines });
    const { helpers, addJob, logger } = fakeHelpers();

    await expect(task({ scope: "stale" }, helpers)).rejects.toThrow(/provider down/);

    expect(engines.reindexPerson).toHaveBeenCalledTimes(1);
    expect(addJob).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });

  it("refuses a malformed payload before any engine runs", async () => {
    const engines = fakeEngines();
    const task = makeReembedAllTask({ db: () => fakeDb, ...engines });
    for (const payload of [{}, { scope: "some" }, { scope: "stale", extra: 1 }, null]) {
      await expect(task(payload, fakeHelpers().helpers)).rejects.toThrow(ZodError);
    }
    expect(engines.countStale).not.toHaveBeenCalled();
    expect(engines.reembedOccupations).not.toHaveBeenCalled();
  });

  it("identity: no crontab row, a 3-attempt budget, the identifier as its own dedupe key, exported from the package index", () => {
    expect(REEMBED_ALL_TASK).toBe("rag:reembed_all");
    expect(REEMBED_ALL_JOB_KEY).toBe("rag:reembed_all");
    expect(REEMBED_ALL_MAX_ATTEMPTS).toBe(3);
    expect(reembedAllEnvelope.parse({ scope: "all" })).toEqual({ scope: "all" });
    expect(exportedTask).toBe(REEMBED_ALL_TASK);
    expect(exportedJobKey).toBe(REEMBED_ALL_JOB_KEY);
    expect(exportedMaxAttempts).toBe(REEMBED_ALL_MAX_ATTEMPTS);
    expect(exportedEnvelope).toBe(reembedAllEnvelope);
    expect(exportedMake).toBe(makeReembedAllTask);
  });
});
