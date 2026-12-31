import type { AnyDb } from "@matchwire/db";
import { describe, expect, it, vi } from "vitest";
import { type ExhaustedJobs, reportExhaustedJobs } from "./exhausted-jobs";

/** A database whose one statement answers with `rows`, as node-postgres hands them over. */
function answering(rows: Array<Record<string, unknown>>): AnyDb {
  return { execute: vi.fn(async () => ({ rows })) } as unknown as AnyDb;
}

describe("reportExhaustedJobs", () => {
  it("writes one line and calls the observer once per task whose jobs used up their attempts", async () => {
    const log = vi.fn();
    const onExhaustedJobs = vi.fn();
    const db = answering([
      {
        task: "test-ee-task",
        count: "5647",
        oldest_created_at: new Date("2026-08-10T15:00:00.013Z"),
        last_failed_at: new Date("2026-09-18T20:00:00.003Z"),
      },
      {
        task: "rag:reindex_person",
        count: "51",
        oldest_created_at: new Date("2026-07-15T12:54:03.373Z"),
        last_failed_at: new Date("2026-11-02T03:47:16.283Z"),
      },
    ]);

    const counted = await reportExhaustedJobs(db, { log, onExhaustedJobs });

    const expected: ExhaustedJobs[] = [
      {
        task: "test-ee-task",
        count: 5647,
        oldestCreatedAt: new Date("2026-08-10T15:00:00.013Z"),
        lastFailedAt: new Date("2026-09-18T20:00:00.003Z"),
      },
      {
        task: "rag:reindex_person",
        count: 51,
        oldestCreatedAt: new Date("2026-07-15T12:54:03.373Z"),
        lastFailedAt: new Date("2026-11-02T03:47:16.283Z"),
      },
    ];
    expect(counted).toEqual(expected);
    expect(onExhaustedJobs.mock.calls).toEqual(expected.map((row) => [row]));
    expect(log.mock.calls).toEqual([
      [
        "queue:exhausted_jobs task=test-ee-task count=5647 " +
          "oldestCreatedAt=2026-08-10T15:00:00.013Z lastFailedAt=2026-09-18T20:00:00.003Z",
      ],
      [
        "queue:exhausted_jobs task=rag:reindex_person count=51 " +
          "oldestCreatedAt=2026-07-15T12:54:03.373Z lastFailedAt=2026-11-02T03:47:16.283Z",
      ],
    ]);
  });

  it("writes nothing and calls nothing when no job used up its attempts", async () => {
    const log = vi.fn();
    const onExhaustedJobs = vi.fn();
    expect(await reportExhaustedJobs(answering([]), { log, onExhaustedJobs })).toEqual([]);
    expect(log).not.toHaveBeenCalled();
    expect(onExhaustedJobs).not.toHaveBeenCalled();
  });

  it("throws what the statement throws, so the run is an ordinary failed attempt", async () => {
    const failure = new Error("connection terminated");
    const db = { execute: vi.fn(async () => Promise.reject(failure)) } as unknown as AnyDb;
    const onExhaustedJobs = vi.fn();
    await expect(reportExhaustedJobs(db, { log: vi.fn(), onExhaustedJobs })).rejects.toBe(failure);
    expect(onExhaustedJobs).not.toHaveBeenCalled();
  });
});
