import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  appendJobPublicationEvent,
  type JobPublicationEvent,
  latestJobPublicationEvent,
  listJobPublicationEvents,
} from "./job-publication-outbox";
import { organizations } from "./schema";
import { createTestDb, truncateAll, type TestDb } from "./testing/harness";
import { behindUncommitted } from "./testing/lock-race";
import { withTransaction } from "./transaction";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The versioned publication outbox (ADR-0234): the writer re-reads the ONE
 * public judgement inside the caller's transaction and records `updated` /
 * `removed` as a per-job monotone series (AC10); two writers on one job are
 * serialized by the permission row's lock, so versions never skip or repeat
 * (AC11); a job row's deletion leaves a `removed` tombstone with
 * no private content when, and only when, the series exists (AC13); the
 * keyset read returns every event once in global order and the latest read
 * returns the highest version (AC14). The producers ride their own chokes
 * (`job-publication-producers.integration.test.ts`) and the deadline its
 * sweep (`@matchwire/jobs`).
 */

let t: TestDb;
let org: string;

const READY = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Design and operate search and matching infrastructure.",
  hiringOrganization: {
    name: "VRT Discovery Ltd.",
    address: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo",
  },
  contact: { email: "careers@vrt-find.example" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
  laborConditions: { placeOfWork: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo" },
};

interface Seed {
  /** `none` = no permission row; a number = an indexable row at that version (0 = market-only). */
  permission?: "none" | number;
  requisition?: "open" | "on_hold" | "filled" | "closed";
}

async function seedJob(seed: Seed = {}): Promise<string> {
  const [row] = (
    await t.db.execute<{ id: string }>(sql`INSERT INTO jobs
      (organization_id, title, posting, published_at)
      VALUES (${org}, 'job', ${JSON.stringify(READY)}::jsonb,
        statement_timestamp() - interval '7 days')
      RETURNING id`)
  ).rows;
  const jobId = (row as { id: string }).id;
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${org}, ${jobId}, 1, ${JSON.stringify(READY)}::jsonb)`);
  if (seed.requisition !== undefined) {
    await t.db.execute(sql`INSERT INTO requisitions (organization_id, job_id, state)
      VALUES (${org}, ${jobId}, ${seed.requisition})`);
  }
  const permission = seed.permission ?? 1;
  if (permission === "none") return jobId;
  if (permission === 0) {
    await t.db.execute(sql`INSERT INTO job_external_publications (job_id, organization_id)
      VALUES (${jobId}, ${org})`);
    return jobId;
  }
  await t.db.execute(sql`INSERT INTO job_external_publications
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
    VALUES (${jobId}, ${org}, 'indexable', ${permission}, 1,
      statement_timestamp() - interval '7 days', statement_timestamp() + interval '30 days')`);
  return jobId;
}

const append = (jobId: string) =>
  withTransaction(t.db, (tx) => appendJobPublicationEvent(tx, { jobId, organizationId: org }));

async function series(jobId: string) {
  return (
    await t.db.execute<{
      public_version: number;
      kind: string;
      occurred_at: string;
    }>(
      sql`SELECT public_version, kind, occurred_at::text
        FROM job_publication_outbox WHERE job_id = ${jobId} ORDER BY public_version`,
    )
  ).rows;
}

async function instants(jobId: string) {
  const [row] = (
    await t.db.execute<{ first: string | null; content: string | null }>(
      sql`SELECT first_published_at::text AS first, content_updated_at::text AS content
        FROM job_external_publications WHERE job_id = ${jobId}`,
    )
  ).rows;
  return row as { first: string | null; content: string | null };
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

describe("appendJobPublicationEvent — the writer (AC10)", () => {
  it("a job never granted writes nothing: no permission row, or version 0", async () => {
    for (const permission of ["none", 0] as const) {
      const jobId = await seedJob({ permission });
      expect(await append(jobId), String(permission)).toBeNull();
      expect(await series(jobId)).toEqual([]);
    }
  });

  it("grant → updated(1), save → updated(2), close → removed(3), save while closed → nothing, reopen → updated(4), withdraw → removed(5); first_published_at stays at (1), content_updated_at moves to (4)", async () => {
    const jobId = await seedJob({ requisition: "open" });

    const granted = await append(jobId);
    expect(granted).toMatchObject({
      jobId,
      organizationId: org,
      publicVersion: 1,
      kind: "updated",
      publicPath: `/public/jobs/${jobId}`,
    });
    const afterGrant = await instants(jobId);
    expect(afterGrant.first).not.toBeNull();
    expect(afterGrant.content).toBe(afterGrant.first);

    await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
      VALUES (${org}, ${jobId}, 2, ${JSON.stringify(READY)}::jsonb)`);
    const saved = await append(jobId);
    expect(saved).toMatchObject({ publicVersion: 2, kind: "updated" });
    const afterSave = await instants(jobId);
    expect(afterSave.first).toBe(afterGrant.first);
    expect(afterSave.content).not.toBe(afterGrant.content);

    await t.db.execute(sql`UPDATE requisitions SET state = 'closed' WHERE job_id = ${jobId}`);
    const closed = await append(jobId);
    expect(closed).toMatchObject({ publicVersion: 3, kind: "removed" });
    expect(await instants(jobId)).toEqual(afterSave);

    // Removed after removed: no change to deliver, nothing written.
    expect(await append(jobId)).toBeNull();
    expect(await instants(jobId)).toEqual(afterSave);

    await t.db.execute(sql`UPDATE requisitions SET state = 'open' WHERE job_id = ${jobId}`);
    const reopened = await append(jobId);
    expect(reopened).toMatchObject({ publicVersion: 4, kind: "updated" });
    const afterReopen = await instants(jobId);
    expect(afterReopen.first).toBe(afterGrant.first);
    expect(afterReopen.content).not.toBe(afterSave.content);

    await t.db.execute(
      sql`UPDATE job_external_publications SET mode = 'market-only', version = 2, stop_reason = 'withdrawn' WHERE job_id = ${jobId}`,
    );
    const withdrawn = await append(jobId);
    expect(withdrawn).toMatchObject({ publicVersion: 5, kind: "removed" });
    expect(await instants(jobId)).toEqual(afterReopen);

    const rows = await series(jobId);
    expect(rows.map((row) => row.public_version)).toEqual([1, 2, 3, 4, 5]);
    expect(rows.map((row) => row.kind)).toEqual([
      "updated",
      "updated",
      "removed",
      "updated",
      "removed",
    ]);
    const occurred = rows.map((row) => row.occurred_at);
    expect([...occurred].sort()).toEqual(occurred);
    expect(new Set(occurred).size).toBe(5);
    // (job, version) is UNIQUE: a second row for one version is impossible.
    await expect(
      t.db.execute(sql`INSERT INTO job_publication_outbox
        (job_id, organization_id, public_version, kind)
        VALUES (${jobId}, ${org}, 5, 'updated')`),
    ).rejects.toSatisfy((error: unknown) => {
      // The driver's message sits on the cause chain, one object below the query wrapper.
      const wrapper = error as { message?: string; cause?: { message?: string } };
      return `${wrapper.message} ${wrapper.cause?.message ?? ""}`.includes(
        "job_publication_outbox_job_version_unique",
      );
    });
  });

  it("a series starts with updated: a granted job that is not public yet (closed seat, short content) writes no removed, and its first updated comes when it is public", async () => {
    const jobId = await seedJob({ requisition: "closed" });
    expect(await append(jobId)).toBeNull();
    expect(await series(jobId)).toEqual([]);
    expect((await instants(jobId)).first).toBeNull();
    await t.db.execute(sql`UPDATE requisitions SET state = 'open' WHERE job_id = ${jobId}`);
    expect(await append(jobId)).toMatchObject({
      publicVersion: 1,
      kind: "updated",
    });
  });

  it("an unpublished permitted job is removed (paused face), and a re-publish is updated on the same id", async () => {
    const jobId = await seedJob();
    await append(jobId);
    await t.db.execute(sql`UPDATE jobs SET published_at = NULL WHERE id = ${jobId}`);
    expect(await append(jobId)).toMatchObject({ publicVersion: 2, kind: "removed" });
    await t.db.execute(sql`UPDATE jobs SET published_at = now() WHERE id = ${jobId}`);
    expect(await append(jobId)).toMatchObject({
      jobId,
      publicVersion: 3,
      kind: "updated",
    });
  });

  it("a malformed id writes nothing and throws nothing", async () => {
    expect(await append("not-a-uuid")).toBeNull();
  });
});

describe("two writers on one job (AC11)", () => {
  it("are serialized by the permission row's lock: both land, versions are consecutive, none skipped or repeated", async () => {
    const jobId = await seedJob({ requisition: "open" });
    await append(jobId);
    // The second writer starts behind the first one's open transaction and is
    // seen waiting on the lock before that transaction commits.
    const { held: a, outcome } = await behindUncommitted(
      t,
      (tx) => appendJobPublicationEvent(tx, { jobId, organizationId: org }),
      (second) =>
        withTransaction(second, (tx) =>
          appendJobPublicationEvent(tx, { jobId, organizationId: org }),
        ),
    );
    if (outcome.error !== undefined) throw outcome.error;
    const b = outcome.value;
    expect(a?.publicVersion).toBe(2);
    expect(b?.publicVersion).toBe(3);
    expect((await series(jobId)).map((row) => row.public_version)).toEqual([1, 2, 3]);
  });
});

describe("the deletion tombstone (AC13)", () => {
  it("DELETE FROM jobs appends removed at max + 1, only when the series exists; the row has no private column", async () => {
    const announced = await seedJob({ requisition: "open" });
    await append(announced);
    const silent = await seedJob({ permission: "none" });
    await t.db.execute(sql`DELETE FROM jobs WHERE id IN (${announced}, ${silent})`);
    expect(await series(announced)).toMatchObject([
      { public_version: 1, kind: "updated" },
      { public_version: 2, kind: "removed" },
    ]);
    expect(await series(silent)).toEqual([]);
    const [survivor] = (
      await t.db.execute<{ organization_id: string }>(
        sql`SELECT organization_id FROM job_publication_outbox WHERE job_id = ${announced} AND kind = 'removed'`,
      )
    ).rows;
    expect(survivor).toEqual({ organization_id: org });
    // The column set is pinned: ids, versions, instants — no person, body, contact or attribution.
    const columns = (
      await t.db.execute<{ column_name: string }>(
        sql`SELECT column_name FROM information_schema.columns
          WHERE table_schema = 'public' AND table_name = 'job_publication_outbox' ORDER BY column_name`,
      )
    ).rows.map((row) => (row as { column_name: string }).column_name);
    expect(columns).toEqual([
      "id",
      "job_id",
      "kind",
      "occurred_at",
      "organization_id",
      "public_version",
    ]);
  });

  it("a deletion-time event on a job whose last word is already removed is still written — the deletion is a new fact", async () => {
    const jobId = await seedJob({ requisition: "open" });
    await append(jobId);
    await t.db.execute(sql`UPDATE requisitions SET state = 'closed' WHERE job_id = ${jobId}`);
    await append(jobId);
    await t.db.execute(sql`DELETE FROM jobs WHERE id = ${jobId}`);
    expect((await series(jobId)).map((row) => `${row.public_version}:${row.kind}`)).toEqual([
      "1:updated",
      "2:removed",
      "3:removed",
    ]);
  });
});

describe("the readers (AC14)", () => {
  it("listJobPublicationEvents walks every event exactly once in global order through afterId / limit; latestJobPublicationEvent is the highest version", async () => {
    const jobs = [await seedJob(), await seedJob(), await seedJob()];
    const written: JobPublicationEvent[] = [];
    for (let round = 0; round < 2; round += 1) {
      for (const jobId of jobs) {
        const event = await append(jobId);
        if (event !== null) written.push(event);
      }
    }
    expect(written).toHaveLength(6);
    const walked: JobPublicationEvent[] = [];
    let afterId = 0;
    for (;;) {
      const page = await listJobPublicationEvents(t.db, { afterId, limit: 2 });
      if (page.length === 0) break;
      walked.push(...page);
      const lastEvent = page[page.length - 1];
      afterId = lastEvent?.id ?? afterId;
    }
    const ids = walked.map((event) => event.id);
    expect(ids).toEqual(written.map((event) => event.id));
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(walked).toEqual(written);
    for (const jobId of jobs) {
      const latest = await latestJobPublicationEvent(t.db, jobId);
      expect(latest?.publicVersion).toBe(2);
      expect(latest?.publicPath).toBe(`/public/jobs/${jobId}`);
    }
    expect(
      await latestJobPublicationEvent(t.db, "00000000-0000-4000-8000-000000000000"),
    ).toBeNull();
    expect(await latestJobPublicationEvent(t.db, "not-a-uuid")).toBeNull();
    expect(await listJobPublicationEvents(t.db, { afterId: walked[5]?.id })).toEqual([]);
  });

  it("expectKind: a caller that expects removed writes nothing when the face re-read under the lock is public (a deadline extended between a sweep's scan and its write)", async () => {
    const jobId = await seedJob({ requisition: "open" });
    await append(jobId);
    const event = await withTransaction(t.db, (tx) =>
      appendJobPublicationEvent(tx, {
        jobId,
        organizationId: org,
        expectKind: "removed",
      }),
    );
    expect(event).toBeNull();
    expect(await series(jobId)).toHaveLength(1);
  });

  it("refuses an out-of-range page", async () => {
    await expect(listJobPublicationEvents(t.db, { limit: 0 })).rejects.toThrow(RangeError);
    await expect(listJobPublicationEvents(t.db, { limit: 501 })).rejects.toThrow(RangeError);
    await expect(listJobPublicationEvents(t.db, { afterId: -1 })).rejects.toThrow(RangeError);
  });
});
