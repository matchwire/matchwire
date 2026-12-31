import type { AnyDb } from "@matchwire/db";
import { ReindexEmbeddingUnavailableError } from "@matchwire/rag";
import type { JobHelpers } from "graphile-worker";
import { describe, expect, it, vi } from "vitest";
import {
  MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
  MATCH_RECOMPUTE_OWNER_TASK,
  matchRecomputeOwnerEnvelope,
} from "./match-recompute";
import { makeReindexJobTask, makeReindexPersonTask } from "./reindex";

const fakeDb = {} as AnyDb;

function fakeHelpers() {
  const addJob = vi.fn().mockResolvedValue(undefined);
  return { helpers: { addJob } as unknown as JobHelpers, addJob };
}

describe("rag:reindex_person chains exactly one match:recompute_owner", () => {
  const personId = crypto.randomUUID();
  const payload = { personId };

  it("a successful reindex runs the reindex once, then enqueues the owner's recompute with fanOut: true, keyed per owner", async () => {
    const reindexPerson = vi.fn().mockResolvedValue(undefined);
    const task = makeReindexPersonTask({ db: () => fakeDb, reindexPerson });
    const { helpers, addJob } = fakeHelpers();

    await task(payload, helpers);

    expect(reindexPerson).toHaveBeenCalledTimes(1);
    expect(reindexPerson).toHaveBeenCalledWith(fakeDb, payload);
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(addJob).toHaveBeenCalledWith(
      MATCH_RECOMPUTE_OWNER_TASK,
      { ownerType: "person", ownerId: personId, fanOut: true },
      {
        jobKey: `match:recompute:person:${personId}`,
        maxAttempts: MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
        priority: -10,
      },
    );
    // The chained payload is what the receiving task will parse.
    expect(() => matchRecomputeOwnerEnvelope.parse(addJob.mock.calls[0]?.[1])).not.toThrow();
    // The chain is ORDERED after the reindex: chunks land first.
    const reindexOrder = reindexPerson.mock.invocationCallOrder[0] ?? Number.NaN;
    const chainOrder = addJob.mock.invocationCallOrder[0] ?? Number.NaN;
    expect(reindexOrder).toBeLessThan(chainOrder);
  });

  it("a failed reindex enqueues nothing (the task rejects for the Graphile retry)", async () => {
    const reindexPerson = vi.fn().mockRejectedValue(new Error("reindex failed"));
    const task = makeReindexPersonTask({ db: () => fakeDb, reindexPerson });
    const { helpers, addJob } = fakeHelpers();

    await expect(task(payload, helpers)).rejects.toThrow("reindex failed");
    expect(addJob).not.toHaveBeenCalled();
  });

  it("rejects the task for Graphile retry and enqueues nothing when embeddings are degraded", async () => {
    const reindexPerson = vi
      .fn()
      .mockRejectedValue(
        new ReindexEmbeddingUnavailableError(new Error("embedder returned a wrong vector count")),
      );
    const task = makeReindexPersonTask({ db: () => fakeDb, reindexPerson });
    const { helpers, addJob } = fakeHelpers();

    await expect(task(payload, helpers)).rejects.toBeInstanceOf(ReindexEmbeddingUnavailableError);
    expect(addJob).not.toHaveBeenCalled();
  });

  it("a malformed payload rejects before the reindex or any enqueue", async () => {
    const reindexPerson = vi.fn();
    const task = makeReindexPersonTask({ db: () => fakeDb, reindexPerson });
    const { helpers, addJob } = fakeHelpers();

    await expect(task({ personId: "not-a-uuid" }, helpers)).rejects.toThrow();
    expect(reindexPerson).not.toHaveBeenCalled();
    expect(addJob).not.toHaveBeenCalled();
  });
});

describe("rag:reindex_job chains exactly one match:recompute_owner", () => {
  const organizationId = crypto.randomUUID();
  const jobId = crypto.randomUUID();
  const payload = { organizationId, jobId };

  it("a successful reindex enqueues the job's recompute with fanOut: true, keyed per owner", async () => {
    const reindexJob = vi.fn().mockResolvedValue(undefined);
    const task = makeReindexJobTask({ db: () => fakeDb, reindexJob });
    const { helpers, addJob } = fakeHelpers();

    await task(payload, helpers);

    expect(reindexJob).toHaveBeenCalledTimes(1);
    expect(reindexJob).toHaveBeenCalledWith(fakeDb, payload);
    expect(addJob).toHaveBeenCalledTimes(1);
    expect(addJob).toHaveBeenCalledWith(
      MATCH_RECOMPUTE_OWNER_TASK,
      { ownerType: "job", ownerId: jobId, fanOut: true },
      {
        jobKey: `match:recompute:job:${jobId}`,
        maxAttempts: MATCH_RECOMPUTE_OWNER_MAX_ATTEMPTS,
        priority: -10,
      },
    );
    // Ids only ride the queue: the organization stays behind.
    expect(Object.keys(addJob.mock.calls[0]?.[1] ?? {}).sort()).toEqual([
      "fanOut",
      "ownerId",
      "ownerType",
    ]);
  });

  it("a failed reindex enqueues nothing", async () => {
    const reindexJob = vi.fn().mockRejectedValue(new Error("reindex failed"));
    const task = makeReindexJobTask({ db: () => fakeDb, reindexJob });
    const { helpers, addJob } = fakeHelpers();

    await expect(task(payload, helpers)).rejects.toThrow("reindex failed");
    expect(addJob).not.toHaveBeenCalled();
  });

  it("a malformed payload rejects before the reindex or any enqueue", async () => {
    const reindexJob = vi.fn();
    const task = makeReindexJobTask({ db: () => fakeDb, reindexJob });
    const { helpers, addJob } = fakeHelpers();

    await expect(task({ organizationId, jobId: "not-a-uuid" }, helpers)).rejects.toThrow();
    expect(reindexJob).not.toHaveBeenCalled();
    expect(addJob).not.toHaveBeenCalled();
  });
});
