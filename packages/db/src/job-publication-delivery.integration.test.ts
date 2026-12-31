import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { listDueJobPublicationDeliveries } from "./job-publication-delivery";
import { organizations } from "./schema";
import { createTestDb, type TestDb, truncateAll } from "./testing/harness";

/**
 * The reconciliation read (ADR-0251): what a destination is owed is each
 * job's newest outbox version without a settled receipt there (AC3); a
 * deleted job's tombstone becomes a candidate while its receipts stay, and an
 * organization's deletion takes them (AC6). The receipts are seeded as rows:
 * this suite pins the read alone.
 */

let t: TestDb;
let org: string;

type Kind = "updated" | "removed";

/** Append one outbox event for a job that may not exist: the ledger carries no FK to `jobs`. */
async function event(jobId: string, publicVersion: number, kind: Kind) {
  await t.db.execute(sql`INSERT INTO job_publication_outbox
    (job_id, organization_id, public_version, kind)
    VALUES (${jobId}, ${org}, ${publicVersion}, ${kind})`);
}

/** A job whose series is `kinds`, in order, from version 1. */
async function series(...kinds: Kind[]) {
  const jobId = randomUUID();
  for (const [index, kind] of kinds.entries()) await event(jobId, index + 1, kind);
  return jobId;
}

interface Receipt {
  destination?: "indexnow" | "google_indexing";
  publicVersion?: number;
  notification?: Kind;
  status?: "pending" | "accepted" | "unneeded" | "superseded" | "failed";
  attempts?: number;
  /** `pending` only: seconds from now until the next attempt (negative = already due). */
  waitSeconds?: number;
}

async function receipt(jobId: string, row: Receipt = {}) {
  const status = row.status ?? "accepted";
  await t.db.execute(sql`INSERT INTO job_publication_deliveries
    (destination, job_id, public_version, organization_id, notification, status, attempts,
      next_attempt_at, accepted_at)
    VALUES (${row.destination ?? "indexnow"}, ${jobId}, ${row.publicVersion ?? 1}, ${org},
      ${row.notification ?? "updated"}, ${status}, ${row.attempts ?? 0},
      CASE WHEN ${status} = 'pending'
        THEN statement_timestamp() + ${row.waitSeconds ?? 0} * interval '1 second' END,
      CASE WHEN ${status} = 'accepted' THEN statement_timestamp() END)`);
}

const due = (destination: "indexnow" | "google_indexing" = "indexnow", limit?: number) =>
  listDueJobPublicationDeliveries(t.db, { destination, limit });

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

describe("listDueJobPublicationDeliveries — the reconciliation (AC3)", () => {
  it("returns each job's newest version only, with the attempts and the last acceptance joined", async () => {
    const jobId = await series("updated", "updated", "removed");
    expect(await due()).toEqual([
      {
        jobId,
        organizationId: org,
        publicVersion: 3,
        eventKind: "removed",
        attempts: 0,
        lastAccepted: null,
      },
    ]);
    await receipt(jobId, { publicVersion: 1 });
    await receipt(jobId, { publicVersion: 2, notification: "removed", status: "superseded" });
    await receipt(jobId, {
      publicVersion: 3,
      notification: "removed",
      status: "pending",
      attempts: 2,
      waitSeconds: -1,
    });
    expect(await due()).toMatchObject([{ publicVersion: 3, attempts: 2, lastAccepted: "updated" }]);
  });

  it("leaves out a newest version that is settled, and a pending one until its time", async () => {
    for (const status of ["accepted", "unneeded", "failed", "superseded"] as const) {
      await receipt(await series("updated"), { status });
    }
    await receipt(await series("updated"), { status: "pending", attempts: 1, waitSeconds: 60 });
    expect(await due()).toEqual([]);
    const arrived = await series("updated");
    await receipt(arrived, { status: "pending", attempts: 1, waitSeconds: -1 });
    expect((await due()).map((row) => row.jobId)).toEqual([arrived]);
  });

  it("orders removals first, then the oldest event, and never exceeds the limit", async () => {
    const firstUpdated = await series("updated");
    const removed = await series("updated", "removed");
    const secondUpdated = await series("updated");
    const laterRemoved = await series("updated", "removed");
    expect((await due()).map((row) => row.jobId)).toEqual([
      removed,
      laterRemoved,
      firstUpdated,
      secondUpdated,
    ]);
    expect((await due("indexnow", 3)).map((row) => row.jobId)).toEqual([
      removed,
      laterRemoved,
      firstUpdated,
    ]);
    for (const limit of [0, 501, 1.5]) {
      await expect(due("indexnow", limit)).rejects.toThrow(RangeError);
    }
  });

  it("keeps the destinations apart: one's receipt changes nothing for the other", async () => {
    const jobId = await series("updated", "updated");
    await receipt(jobId, { destination: "google_indexing", publicVersion: 1 });
    await receipt(jobId, { destination: "google_indexing", publicVersion: 2 });
    expect(await due("google_indexing")).toEqual([]);
    expect(await due("indexnow")).toMatchObject([{ jobId, publicVersion: 2, lastAccepted: null }]);
  });
});

describe("deletion (AC6)", () => {
  it("a deleted job's tombstone becomes the candidate and its receipts stay; an organization's deletion takes them", async () => {
    const [job] = (
      await t.db.execute<{ id: string }>(
        sql`INSERT INTO jobs (organization_id, title, posting) VALUES (${org}, 'job', '{}'::jsonb) RETURNING id`,
      )
    ).rows;
    const jobId = (job as { id: string }).id;
    const versions = async () =>
      (
        await t.db.execute<{ v: number }>(
          sql`SELECT public_version AS v FROM job_publication_deliveries WHERE job_id = ${jobId} ORDER BY 1`,
        )
      ).rows.map((row) => row.v);
    await event(jobId, 1, "updated");
    await receipt(jobId);
    expect(await due()).toEqual([]);
    await t.db.execute(sql`DELETE FROM jobs WHERE id = ${jobId}`);
    expect(await due()).toMatchObject([
      { jobId, publicVersion: 2, eventKind: "removed", lastAccepted: "updated" },
    ]);
    expect(await versions()).toEqual([1]);
    // The tombstone's receipt is writable although its job is gone.
    await receipt(jobId, { publicVersion: 2, notification: "removed" });
    expect(await versions()).toEqual([1, 2]);
    await t.db.execute(sql`DELETE FROM organizations WHERE id = ${org}`);
    expect(await versions()).toEqual([]);
  });
});
