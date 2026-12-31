import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  countAcceptedJobPublicationDeliveries,
  isJobPublicationDestinationRateLimited,
  type JobPublicationDeliveryRecord,
  listDueJobPublicationDeliveries,
  recordJobPublicationDelivery,
  requeueFailedJobPublicationDeliveries,
  summarizeJobPublicationDeliveries,
} from "./job-publication-delivery";
import { organizations } from "./schema";
import { createTestDb, type TestDb, truncateAll } from "./testing/harness";
import { behindUncommitted } from "./testing/lock-race";

/**
 * The receipts' writer and the operator's reads (ADR-0251): a result for an
 * older version never moves a newer one and an acceptance is never rewritten
 * (AC4); only `failed` receipts come back by requeue (AC5).
 */

let t: TestDb;
let org: string;

/** Append one outbox event for a job that may not exist: the ledger carries no FK to `jobs`. */
async function event(jobId: string, publicVersion: number, kind: "updated" | "removed") {
  await t.db.execute(sql`INSERT INTO job_publication_outbox
    (job_id, organization_id, public_version, kind)
    VALUES (${jobId}, ${org}, ${publicVersion}, ${kind})`);
}

/** A job whose series is `kinds`, in order, from version 1. */
async function series(...kinds: ("updated" | "removed")[]) {
  const jobId = randomUUID();
  for (const [index, kind] of kinds.entries()) await event(jobId, index + 1, kind);
  return jobId;
}

type RecordOverrides = Partial<JobPublicationDeliveryRecord> & { jobId: string };

const input = (overrides: RecordOverrides): JobPublicationDeliveryRecord => ({
  destination: "indexnow",
  organizationId: org,
  publicVersion: 1,
  notification: "updated",
  status: "accepted",
  outcome: "accepted",
  attempts: 0,
  ...overrides,
});

const record = (overrides: RecordOverrides) => recordJobPublicationDelivery(t.db, input(overrides));

async function receipts(jobId: string, destination = "indexnow") {
  return (
    await t.db.execute<{
      v: number;
      status: string;
      outcome: string | null;
      attempts: number;
      waits: boolean;
      accepted: boolean;
      stamp: string;
    }>(sql`SELECT public_version AS v, status, last_outcome AS outcome, attempts,
        next_attempt_at IS NOT NULL AS waits, accepted_at IS NOT NULL AS accepted,
        updated_at::text AS stamp
      FROM job_publication_deliveries
      WHERE job_id = ${jobId} AND destination = ${destination} ORDER BY public_version`)
  ).rows;
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  const [row] = await t.db.insert(organizations).values({ name: "owner" }).returning();
  org = (row as { id: string }).id;
});

describe("recordJobPublicationDelivery — order and repeats (AC4)", () => {
  it("supersedes this destination's older pending and failed versions, and no other destination's", async () => {
    const jobId = await series("updated", "updated", "updated");
    await record({ jobId, publicVersion: 1, status: "pending", outcome: "server_error" });
    await record({ jobId, publicVersion: 2, status: "failed", outcome: "rejected" });
    await record({ jobId, destination: "google_indexing", status: "pending", outcome: null });
    expect(await record({ jobId, publicVersion: 3 })).toBe("accepted");
    expect(await receipts(jobId)).toMatchObject([
      { v: 1, status: "superseded", outcome: "server_error", waits: false },
      { v: 2, status: "superseded", outcome: "rejected", waits: false },
      { v: 3, status: "accepted", accepted: true },
    ]);
    expect(await receipts(jobId, "google_indexing")).toMatchObject([{ v: 1, status: "pending" }]);
  });

  it("a result that arrives for an older version lands superseded and leaves the newer one as it was", async () => {
    const jobId = await series("updated", "removed");
    await record({
      jobId,
      publicVersion: 2,
      notification: "removed",
      status: "pending",
      outcome: "rate_limited",
      retryAfterMs: 60_000,
    });
    const [newerBefore] = (await receipts(jobId)).filter((row) => row.v === 2);
    for (const status of ["pending", "failed", "unneeded"] as const) {
      expect(await record({ jobId, publicVersion: 1, status, outcome: null }), status).toBe(
        "superseded",
      );
    }
    expect(await receipts(jobId)).toEqual([
      expect.objectContaining({ v: 1, status: "superseded", waits: false }),
      newerBefore,
    ]);
    // An acceptance is a fact about the destination and stays one, even late.
    const late = await series("updated", "updated");
    await record({ jobId: late, publicVersion: 2, status: "pending", outcome: "server_error" });
    expect(await record({ jobId: late, publicVersion: 1 })).toBe("accepted");
  });

  it("serializes two versions of one job written at once, so the older one is not missed", async () => {
    const jobId = await series("updated", "updated");
    const waiting = { jobId, status: "pending", outcome: "server_error" } as const;
    // The newer version's writer starts behind the older one's open
    // transaction and is seen waiting on it before that transaction commits.
    const { held: older, outcome: newer } = await behindUncommitted(
      t,
      (tx) => recordJobPublicationDelivery(tx, input(waiting)),
      (b) => recordJobPublicationDelivery(b, input({ ...waiting, publicVersion: 2 })),
    );
    if (newer.error !== undefined) throw newer.error;
    expect([older, newer.value]).toEqual(["pending", "pending"]);
    expect(await receipts(jobId)).toMatchObject([
      { v: 1, status: "superseded" },
      { v: 2, status: "pending" },
    ]);
  });

  it("never rewrites an accepted receipt", async () => {
    const jobId = await series("updated");
    expect(await record({ jobId })).toBe("accepted");
    const before = await receipts(jobId);
    for (const status of ["pending", "failed", "unneeded", "accepted"] as const) {
      expect(await record({ jobId, status, outcome: "rejected", attempts: 9 }), status).toBe(
        "accepted",
      );
    }
    expect(await receipts(jobId)).toEqual(before);
  });

  it("refuses a malformed id, version, attempt count or wait", async () => {
    const jobId = await series("updated");
    for (const bad of [
      { jobId: "not-a-uuid" },
      { jobId, publicVersion: 0 },
      { jobId, attempts: -1 },
      { jobId, retryAfterMs: -1 },
      { jobId, retryAfterMs: Number.POSITIVE_INFINITY },
    ]) {
      await expect(record(bad)).rejects.toThrow(RangeError);
    }
    expect(await receipts(jobId)).toEqual([]);
  });
});

describe("the operator's reads and the way back (AC5)", () => {
  it("requeue returns failed receipts to pending with their attempts cleared, and moves nothing else", async () => {
    const jobs: Record<string, string> = {};
    for (const status of ["pending", "accepted", "unneeded", "failed"] as const) {
      jobs[status] = await series("updated");
      await record({
        jobId: jobs[status] as string,
        status,
        outcome: status === "accepted" ? "accepted" : "server_error",
        attempts: 8,
        retryAfterMs: 60_000,
      });
    }
    const otherFailed = await series("updated");
    await record({ jobId: otherFailed, status: "failed", outcome: "rejected", attempts: 1 });
    const old = await series("updated", "updated");
    await record({ jobId: old, publicVersion: 1, status: "failed", outcome: "rejected" });
    await record({ jobId: old, publicVersion: 2 });

    expect(await summarizeJobPublicationDeliveries(t.db, "indexnow")).toMatchObject({
      counts: { pending: 1, accepted: 2, unneeded: 1, superseded: 1, failed: 2 },
      failed: [
        { jobId: jobs.failed, publicVersion: 1, lastOutcome: "server_error", attempts: 8 },
        { jobId: otherFailed, publicVersion: 1, lastOutcome: "rejected", attempts: 1 },
      ],
    });
    const requeue = (jobId?: string) =>
      requeueFailedJobPublicationDeliveries(t.db, { destination: "indexnow", jobId });
    expect(await requeue("not-a-uuid")).toBe(0);
    expect(await requeue(jobs.accepted)).toBe(0);
    expect(await requeue(jobs.failed)).toBe(1);
    expect(await receipts(jobs.failed as string)).toMatchObject([
      { status: "pending", attempts: 0, waits: true, outcome: "server_error" },
    ]);
    const due = await listDueJobPublicationDeliveries(t.db, { destination: "indexnow" });
    expect(due.map((row) => row.jobId)).toEqual([jobs.failed]);
    expect(
      await requeueFailedJobPublicationDeliveries(t.db, { destination: "google_indexing" }),
    ).toBe(0);
    expect(await requeue()).toBe(1);
    const summary = await summarizeJobPublicationDeliveries(t.db, "indexnow");
    expect(summary.counts).toEqual({
      pending: 3,
      accepted: 2,
      unneeded: 1,
      superseded: 1,
      failed: 0,
    });
    expect(summary.oldestPendingSeconds).toBeGreaterThanOrEqual(0);
    expect(
      (await summarizeJobPublicationDeliveries(t.db, "google_indexing")).oldestPendingSeconds,
    ).toBeNull();
  });

  it("counts acceptances since an instant by what they said, per destination", async () => {
    const since = new Date(Date.now() - 60_000);
    for (const notification of ["updated", "updated", "removed"] as const) {
      await record({ jobId: await series("updated"), notification });
    }
    await record({ jobId: await series("updated"), status: "failed", outcome: "rejected" });
    await record({ jobId: await series("updated"), destination: "google_indexing" });
    const count = (destination: "indexnow" | "google_indexing", from: Date) =>
      countAcceptedJobPublicationDeliveries(t.db, { destination, since: from });
    expect(await count("indexnow", since)).toEqual({ updated: 2, removed: 1 });
    expect(await count("google_indexing", since)).toEqual({ updated: 1, removed: 0 });
    expect(await count("indexnow", new Date(Date.now() + 60_000))).toEqual({
      updated: 0,
      removed: 0,
    });
  });

  it("reads a destination as rate limited only while such a receipt still waits", async () => {
    const limited = () => isJobPublicationDestinationRateLimited(t.db, "indexnow");
    const jobId = await series("updated");
    const wait = { jobId, status: "pending" } as const;
    await record({ ...wait, outcome: "server_error", retryAfterMs: 60_000 });
    expect(await limited()).toBe(false);
    await record({ ...wait, outcome: "rate_limited", retryAfterMs: 0 });
    expect(await limited()).toBe(false);
    await record({ ...wait, outcome: "rate_limited", retryAfterMs: 60_000 });
    expect(await limited()).toBe(true);
    expect(await isJobPublicationDestinationRateLimited(t.db, "google_indexing")).toBe(false);
  });
});
