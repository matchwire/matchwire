import { readFileSync } from "node:fs";
import { type AnyDb, matchRankings } from "@matchwire/db";
import { MATCH_RECOMPUTE_FANOUT } from "@matchwire/rag";
import type { AddJobFunction, JobHelpers } from "graphile-worker";
import { describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import {
  bootstrapMatchRecompute,
  MATCH_RECOMPUTE_ALL_CRON,
  MATCH_RECOMPUTE_ALL_PAGE,
  MATCH_RECOMPUTE_ALL_TASK,
  MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
  MATCH_RECOMPUTE_OWNER_TASK,
  makeMatchRecomputeAllTask,
  makeMatchRecomputeOwnerTask,
  matchRecomputeOwnerJobKey,
  type RecomputeAllMatchesDeps,
} from "./match-recompute";

const fakeDb = {} as AnyDb;

function fakeHelpers() {
  const addJob = vi.fn().mockResolvedValue(undefined);
  const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  return { helpers: { addJob, logger } as unknown as JobHelpers, addJob, logger };
}

const uuids = (n: number) => Array.from({ length: n }, () => crypto.randomUUID());

describe("match:recompute_owner fan-out (AC2-a)", () => {
  it("fanOut: true with depth+5 counterparts enqueues exactly the stored depth, in rank order, each fanOut: false and keyed per counterpart", async () => {
    const personId = crypto.randomUUID();
    const counterpartIds = uuids(MATCH_RECOMPUTE_FANOUT + 5);
    const recompute = vi.fn().mockResolvedValue({ rows: counterpartIds.length, counterpartIds });
    const task = makeMatchRecomputeOwnerTask({ db: () => fakeDb, recompute });
    const { helpers, addJob, logger } = fakeHelpers();

    await task({ ownerType: "person", ownerId: personId, fanOut: true }, helpers);

    expect(recompute).toHaveBeenCalledExactlyOnceWith(fakeDb, {
      ownerType: "person",
      ownerId: personId,
    });
    expect(addJob).toHaveBeenCalledTimes(MATCH_RECOMPUTE_FANOUT);
    // The constant really is the stored depth (100) — the assertion above is
    // not vacuously "0" (the identity itself is pinned in @matchwire/rag).
    expect(MATCH_RECOMPUTE_FANOUT).toBe(100);
    for (const [i, call] of addJob.mock.calls.entries()) {
      const id = counterpartIds[i];
      expect(call).toEqual([
        MATCH_RECOMPUTE_OWNER_TASK,
        { ownerType: "job", ownerId: id, fanOut: false },
        {
          jobKey: `match:recompute:job:${id}`,
          maxAttempts: MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
          // The floor's fan-out is sweep-band work: literal 10 —
          // the reindex chain enqueues the SAME task at -10.
          priority: 10,
        },
      ]);
    }
    // The 5 past the stored depth are NOT enqueued: the ranking itself is
    // what bounds the reach, and the engine returning more changes nothing.
    const enqueuedIds = addJob.mock.calls.map((call) => (call[1] as { ownerId: string }).ownerId);
    for (const id of counterpartIds.slice(MATCH_RECOMPUTE_FANOUT)) {
      expect(enqueuedIds).not.toContain(id);
    }
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      `match:recompute_owner owner=person:${personId} rows=105 fanOut=100`,
    );
  });

  it("fewer counterparts than the window fan out to all of them; none fan out to nobody", async () => {
    const { helpers, addJob } = fakeHelpers();
    const three = uuids(3);
    await makeMatchRecomputeOwnerTask({
      db: () => fakeDb,
      recompute: vi.fn().mockResolvedValue({ rows: 3, counterpartIds: three }),
    })({ ownerType: "person", ownerId: crypto.randomUUID(), fanOut: true }, helpers);
    expect(addJob).toHaveBeenCalledTimes(3);
    expect(addJob.mock.calls.map((call) => (call[1] as { ownerId: string }).ownerId)).toEqual(
      three,
    );

    addJob.mockClear();
    await makeMatchRecomputeOwnerTask({
      db: () => fakeDb,
      recompute: vi.fn().mockResolvedValue({ rows: 0, counterpartIds: [] }),
    })({ ownerType: "person", ownerId: crypto.randomUUID(), fanOut: true }, helpers);
    expect(addJob).not.toHaveBeenCalled();
  });

  it("a job owner's counterparts are persons (the mirror), keyed as persons", async () => {
    const jobId = crypto.randomUUID();
    const counterpartIds = uuids(2);
    const { helpers, addJob } = fakeHelpers();
    await makeMatchRecomputeOwnerTask({
      db: () => fakeDb,
      recompute: vi.fn().mockResolvedValue({ rows: 2, counterpartIds }),
    })({ ownerType: "job", ownerId: jobId, fanOut: true }, helpers);
    expect(addJob.mock.calls).toEqual(
      counterpartIds.map((id) => [
        MATCH_RECOMPUTE_OWNER_TASK,
        { ownerType: "person", ownerId: id, fanOut: false },
        {
          jobKey: matchRecomputeOwnerJobKey({ ownerType: "person", ownerId: id }),
          maxAttempts: 3,
          priority: 10,
        },
      ]),
    );
  });
});

describe("match:recompute_owner does not recurse (AC2-b)", () => {
  it("fanOut: false recomputes the owner once and enqueues NOTHING, however many counterparts it has", async () => {
    const jobId = crypto.randomUUID();
    // A planted escape: a result that WOULD fan out depth-wide if the flag were ignored.
    const recompute = vi
      .fn()
      .mockResolvedValue({ rows: 25, counterpartIds: uuids(MATCH_RECOMPUTE_FANOUT + 5) });
    const task = makeMatchRecomputeOwnerTask({ db: () => fakeDb, recompute });
    const { helpers, addJob, logger } = fakeHelpers();

    await task({ ownerType: "job", ownerId: jobId, fanOut: false }, helpers);

    expect(recompute).toHaveBeenCalledTimes(1);
    expect(addJob).not.toHaveBeenCalled();
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      `match:recompute_owner owner=job:${jobId} rows=25 fanOut=0`,
    );
  });
});

describe("match:recompute_owner payload and failure (AC2-c)", () => {
  it.each([
    ["fanOut missing", { ownerType: "person", ownerId: crypto.randomUUID() }],
    ["ownerType org", { ownerType: "org", ownerId: crypto.randomUUID(), fanOut: true }],
    ["non-uuid ownerId", { ownerType: "job", ownerId: "not-a-uuid", fanOut: true }],
    [
      "an extra key (strict envelope)",
      { ownerType: "job", ownerId: crypto.randomUUID(), fanOut: true, name: "pii" },
    ],
  ])(
    "rejects a malformed payload (%s) with a ZodError before the engine runs",
    async (_label, payload) => {
      const recompute = vi.fn();
      const task = makeMatchRecomputeOwnerTask({ db: () => fakeDb, recompute });
      const { helpers, addJob } = fakeHelpers();
      await expect(task(payload, helpers)).rejects.toThrow(ZodError);
      expect(recompute).not.toHaveBeenCalled();
      expect(addJob).not.toHaveBeenCalled();
    },
  );

  it("the engine's failure propagates (the Graphile retry) and enqueues nothing", async () => {
    const recompute = vi.fn().mockRejectedValue(new RangeError("job x does not exist"));
    const task = makeMatchRecomputeOwnerTask({ db: () => fakeDb, recompute });
    const { helpers, addJob } = fakeHelpers();
    await expect(
      task({ ownerType: "job", ownerId: crypto.randomUUID(), fanOut: true }, helpers),
    ).rejects.toThrow(/does not exist/);
    expect(addJob).not.toHaveBeenCalled();
  });
});

describe("match:recompute_all task body (R4)", () => {
  it("ignores its payload, logs the walk on EVERY fire (an empty tree: oldestAgeHours=none) and never throws", async () => {
    const recomputeAll = vi.fn().mockResolvedValue({ persons: 0, jobs: 0, rows: 0, failed: 0 });
    const freshness = vi.fn().mockResolvedValue({ tables: 0, oldestComputedAt: null });
    const task = makeMatchRecomputeAllTask({
      db: () => fakeDb,
      recomputeAll,
      freshness,
      now: () => new Date("2026-08-28T18:00:00Z"),
    });
    const { helpers, logger } = fakeHelpers();
    await task({ anything: "ignored" }, helpers);
    expect(recomputeAll).toHaveBeenCalledTimes(1);
    expect(recomputeAll.mock.calls[0]?.[0]).toBe(fakeDb);
    expect(freshness).toHaveBeenCalledExactlyOnceWith(fakeDb);
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "match:recompute_all persons=0 jobs=0 rows=0 failed=0 tables=0 oldestAgeHours=none",
    );
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("reads the staleness BEFORE the walk and appends tables= and oldestAgeHours= (one decimal) to the ONE info line", async () => {
    const calls: string[] = [];
    // 25.5 hours before the fixed clock — the age the line must report.
    const freshness = vi.fn(async () => {
      calls.push("freshness");
      return { tables: 7, oldestComputedAt: new Date("2026-08-27T16:30:00Z") };
    });
    const recomputeAll = vi.fn(async () => {
      calls.push("walk");
      return { persons: 3, jobs: 4, rows: 42, failed: 0 };
    });
    const task = makeMatchRecomputeAllTask({
      db: () => fakeDb,
      recomputeAll,
      freshness,
      now: () => new Date("2026-08-28T18:00:00Z"),
    });
    const { helpers, logger } = fakeHelpers();
    await task({}, helpers);
    // The snapshot is taken before the walk rewrites every table.
    expect(calls).toEqual(["freshness", "walk"]);
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "match:recompute_all persons=3 jobs=4 rows=42 failed=0 tables=7 oldestAgeHours=25.5",
    );
  });

  it("names the failed owners (first 20, type:id) in a warning and still completes", async () => {
    const failedIds = uuids(25);
    const recomputeAll = vi.fn(async (_db: AnyDb, deps: RecomputeAllMatchesDeps = {}) => {
      for (const [i, ownerId] of failedIds.entries()) {
        deps.onOwnerError?.(
          { ownerType: i % 2 === 0 ? "person" : "job", ownerId },
          new Error("boom"),
        );
      }
      return { persons: 30, jobs: 10, rows: 1234, failed: 25 };
    });
    const task = makeMatchRecomputeAllTask({
      db: () => fakeDb,
      recomputeAll,
      freshness: vi.fn().mockResolvedValue({ tables: 40, oldestComputedAt: null }),
      now: () => new Date("2026-08-28T18:00:00Z"),
    });
    const { helpers, logger } = fakeHelpers();
    await expect(task({}, helpers)).resolves.toBeUndefined();
    expect(logger.info).toHaveBeenCalledExactlyOnceWith(
      "match:recompute_all persons=30 jobs=10 rows=1234 failed=25 tables=40 oldestAgeHours=none",
    );
    expect(logger.warn).toHaveBeenCalledTimes(1);
    const warning = String(logger.warn.mock.calls[0]?.[0]);
    for (const [i, ownerId] of failedIds.slice(0, 20).entries()) {
      const ownerType = i % 2 === 0 ? "person" : "job";
      expect(warning).toContain(`${ownerType}:${ownerId}`);
    }
    for (const ownerId of failedIds.slice(20)) expect(warning).not.toContain(ownerId);
  });
});

describe("bootstrapMatchRecompute enqueue options (R6)", () => {
  /** A db whose `select().from(table).limit()` answers per table — the two probes the predicate runs. */
  function fakeDbAnswering(answers: { rankings: boolean; chunks: boolean }): AnyDb {
    return {
      select: () => ({
        from: (table: unknown) => ({
          limit: async () => {
            const hasRows = table === matchRankings ? answers.rankings : answers.chunks;
            return hasRows ? [{ id: crypto.randomUUID() }] : [];
          },
        }),
      }),
    } as unknown as AnyDb;
  }

  it("enqueues match:recompute_all under the bootstrap key with unsafe_dedupe when the table is empty and chunks exist", async () => {
    const addJob = vi.fn().mockResolvedValue(undefined);
    const logger = { info: vi.fn() };
    await expect(
      bootstrapMatchRecompute({
        db: fakeDbAnswering({ rankings: false, chunks: true }),
        addJob: addJob as unknown as AddJobFunction,
        logger,
      }),
    ).resolves.toEqual({ enqueued: true });
    expect(addJob).toHaveBeenCalledExactlyOnceWith(
      MATCH_RECOMPUTE_ALL_TASK,
      {},
      { jobKey: "match:recompute_all:bootstrap", jobKeyMode: "unsafe_dedupe", priority: 10 },
    );
    expect(logger.info).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["table non-empty", { rankings: true, chunks: true }],
    ["chunks empty", { rankings: false, chunks: false }],
    ["table non-empty, chunks empty", { rankings: true, chunks: false }],
  ])("enqueues nothing when %s", async (_label, answers) => {
    const addJob = vi.fn();
    await expect(
      bootstrapMatchRecompute({
        db: fakeDbAnswering(answers),
        addJob: addJob as unknown as AddJobFunction,
      }),
    ).resolves.toEqual({ enqueued: false });
    expect(addJob).not.toHaveBeenCalled();
  });
});

describe("identifiers and public surface (R1, AC6-b)", () => {
  it("pins the task ids, the cron line and the job keys", () => {
    expect(MATCH_RECOMPUTE_OWNER_TASK).toBe("match:recompute_owner");
    expect(MATCH_RECOMPUTE_ALL_TASK).toBe("match:recompute_all");
    expect(MATCH_RECOMPUTE_ALL_CRON).toBe("0 18 * * * match:recompute_all ?priority=10");
    expect(MATCH_RECOMPUTE_ALL_PAGE).toBe(200);
    const ownerId = crypto.randomUUID();
    expect(matchRecomputeOwnerJobKey({ ownerType: "person", ownerId })).toBe(
      `match:recompute:person:${ownerId}`,
    );
    expect(matchRecomputeOwnerJobKey({ ownerType: "job", ownerId })).toBe(
      `match:recompute:job:${ownerId}`,
    );
  });

  it("no trigger source imports the impressions writer, and the db import is exactly the allowed set (R7)", () => {
    // The banned token is assembled, so a verbatim replace-all over the word
    // cannot rewrite this pin into vacuity.
    const banned = `${"record"}Impressions`;
    for (const file of ["match-recompute.ts", "reindex.ts"]) {
      const source = readFileSync(new URL(`./${file}`, import.meta.url), "utf8");
      // The walk read real content: the file defines what it is named for.
      expect(source, file).toMatch(
        file === "reindex.ts" ? /makeReindexJobTask/ : /MATCH_RECOMPUTE_OWNER_TASK\s*=/,
      );
      expect(source, file).not.toContain(banned);
    }
    // EVERY `@matchwire/db` import statement of each file, by identity — a
    // second import line (the widening one level below a first-match read)
    // is as visible as the first.
    const dbImports = (file: string) =>
      [
        ...readFileSync(new URL(`./${file}`, import.meta.url), "utf8").matchAll(
          /import \{([^}]+)\} from "@matchwire[/]db";/g,
        ),
      ].map((match) =>
        (match[1] ?? "")
          .split(",")
          .map((part) => part.trim().replace(/^type\s+/, ""))
          .filter(Boolean)
          .sort(),
      );
    expect(dbImports("match-recompute.ts")).toEqual([
      ["AnyDb", "chunks", "getDb", "hasAnyMatchRankings", "matchRankingsFreshness"],
    ]);
    expect(dbImports("reindex.ts")).toEqual([["AnyDb", "getDb"]]);
  });
});
