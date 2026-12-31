import {
  employerImportDraftSchema,
  type JobPosting,
  JOB_POSTING_VERSION,
  PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createOrgImportSources,
  deleteOrgImportSource,
  getOrgImportSourceForProcessing,
  listOrgImportSources,
  markOrgImportSourceDrafted,
  markOrgImportSourceFailed,
  markOrgImportSourceProcessing,
  markOrgImportSourceStage,
  OrgImportSourceRefusedError,
  resolveOrgImportDraftEntries,
  retryOrgImportSource,
} from "./organization-import-sources";
import { jobs, organizations } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * Real-database coverage of the employer import-tray choke module per
 * ADR-0056. The candidate tray is mirrored onto org-owned rows: `job_id` is the face
 * discriminator, and no person column exists anywhere on the row.
 */

let t: TestDb;
let organizationId: string;
let otherOrganizationId: string;

const context = () => ({ organizationId });

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization A" }).returning(),
  ).id;
  otherOrganizationId = first(
    await t.db.insert(organizations).values({ name: "organization B" }).returning(),
  ).id;
});

async function seedJob(owner: string = organizationId) {
  const title = "Backend Engineer";
  return first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: owner,
        title,
        posting: {
          schemaVersion: JOB_POSTING_VERSION,
          title,
          description: "Build the marketplace.",
        } as JobPosting,
      })
      .returning(),
  );
}

async function orgImportJobs(): Promise<
  Array<{ payload: Record<string, unknown>; max_attempts: number }>
> {
  const result = await t.db.execute(
    sql`SELECT p.payload, j.max_attempts FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'org_import:process_source'
        ORDER BY p.id`,
  );
  return result.rows as Array<{ payload: Record<string, unknown>; max_attempts: number }>;
}

const companyDraft = employerImportDraftSchema.parse({
  fragment: {
    intro: "### About us\nWe build instrumentation SaaS.",
    facts: [{ label: "Founded", value: "2013" }],
    links: [{ label: "Careers page", url: "https://example.com/recruit" }],
  },
  resolved: {},
});

describe("createOrgImportSources", () => {
  it("registers queued company-face rows and enqueues one ids-only job per row, same tx", async () => {
    const rows = await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [
        { kind: "url", ref: "https://example.com/about", label: "example.com/about" },
        { kind: "file_document", ref: "imports/org/x/deck-abc.pdf", label: "deck.pdf" },
      ],
    });
    expect(rows.map((row) => row.status)).toEqual(["queued", "queued"]);
    expect(rows.map((row) => row.jobId)).toEqual([null, null]);
    // Registration order survives the single-transaction batch.
    expect(
      (await listOrgImportSources(t.db, context(), { jobId: null })).map((row) => row.label),
    ).toEqual(["example.com/about", "deck.pdf"]);

    const enqueued = await orgImportJobs();
    expect(enqueued).toHaveLength(2);
    // IDs ONLY — the payload never carries file bodies, URLs, or keys.
    expect(enqueued.map((job) => Object.keys(job.payload).sort())).toEqual([
      ["organizationId", "sourceId"],
      ["organizationId", "sourceId"],
    ]);
    expect(enqueued.map((job) => job.payload.sourceId)).toEqual(rows.map((row) => row.id));
    expect(enqueued.map((job) => job.max_attempts)).toEqual([3, 3]);
  });

  it("registers job-face rows under an existing job of this organization", async () => {
    const job = await seedJob();
    const rows = await createOrgImportSources(t.db, context(), {
      jobId: job.id,
      sources: [{ kind: "url", ref: "https://example.com/jd", label: "example.com/jd" }],
    });
    expect(rows[0]?.jobId).toBe(job.id);
    expect(await orgImportJobs()).toHaveLength(1);
  });

  it("refuses a job outside the organization (indistinguishable from missing)", async () => {
    const strangerJob = await seedJob(otherOrganizationId);
    await expect(
      createOrgImportSources(t.db, context(), {
        jobId: strangerJob.id,
        sources: [{ kind: "url", ref: "https://example.com/jd", label: "jd" }],
      }),
    ).rejects.toThrow(RangeError);
    expect(await orgImportJobs()).toHaveLength(0);
  });

  it("rejects a kind outside the employer vocabulary before any write", async () => {
    await expect(
      createOrgImportSources(t.db, context(), {
        jobId: null,
        sources: [{ kind: "lapras" as never, ref: "lapras", label: "LAPRAS" }],
      }),
    ).rejects.toThrow();
    expect(await listOrgImportSources(t.db, context(), { jobId: null })).toHaveLength(0);
  });

  it("registers a pasted_text row queued with in-row content, ref empty, same-tx enqueue", async () => {
    const job = await seedJob();
    const rows = await createOrgImportSources(t.db, context(), {
      jobId: job.id,
      sources: [
        {
          kind: "pasted_text",
          ref: "",
          label: "Why we need an accounting manager",
          content:
            "Why we need an accounting manager\nAble to close monthly accounts independently.",
        },
      ],
    });
    expect(rows[0]?.status).toBe("queued");
    expect(rows[0]?.ref).toBe("");
    expect(rows[0]?.content).toBe(
      "Why we need an accounting manager\nAble to close monthly accounts independently.",
    );
    const enqueued = await orgImportJobs();
    expect(enqueued).toHaveLength(1);
    // IDs ONLY — the payload never carries the pasted body.
    expect(Object.keys(enqueued[0]?.payload ?? {}).sort()).toEqual(["organizationId", "sourceId"]);
  });

  it("refuses blank-only and over-ceiling pastes all-or-nothing (zero rows, zero jobs)", async () => {
    for (const content of ["   \n\t ", "a".repeat(60_001)]) {
      await expect(
        createOrgImportSources(t.db, context(), {
          jobId: null,
          sources: [
            { kind: "url", ref: "https://example.com/about", label: "about" },
            { kind: "pasted_text", ref: "", label: "paste", content },
          ],
        }),
      ).rejects.toThrow();
    }
    expect(await listOrgImportSources(t.db, context(), { jobId: null })).toHaveLength(0);
    expect(await orgImportJobs()).toHaveLength(0);
  });

  it("keeps ref and content mutually exclusive by kind", async () => {
    await expect(
      createOrgImportSources(t.db, context(), {
        jobId: null,
        sources: [{ kind: "pasted_text", ref: "https://example.com", label: "x", content: "Body" }],
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      createOrgImportSources(t.db, context(), {
        jobId: null,
        sources: [{ kind: "url", ref: "https://example.com", label: "x", content: "Body" }],
      }),
    ).rejects.toThrow(RangeError);
    expect(await listOrgImportSources(t.db, context(), { jobId: null })).toHaveLength(0);
  });
});

describe("listOrgImportSources — the face predicate", () => {
  it("keeps the company face and each job face disjoint", async () => {
    const job = await seedJob();
    await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [{ kind: "url", ref: "https://example.com/about", label: "company" }],
    });
    await createOrgImportSources(t.db, context(), {
      jobId: job.id,
      sources: [{ kind: "url", ref: "https://example.com/jd", label: "job" }],
    });
    expect(
      (await listOrgImportSources(t.db, context(), { jobId: null })).map((row) => row.label),
    ).toEqual(["company"]);
    expect(
      (await listOrgImportSources(t.db, context(), { jobId: job.id })).map((row) => row.label),
    ).toEqual(["job"]);
  });

  it("never crosses organizations", async () => {
    await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [{ kind: "url", ref: "https://example.com/about", label: "mine" }],
    });
    expect(
      await listOrgImportSources(t.db, { organizationId: otherOrganizationId }, { jobId: null }),
    ).toHaveLength(0);
  });
});

describe("worker transitions", () => {
  async function seedQueuedRow() {
    const [row] = await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [{ kind: "url", ref: "https://example.com/about", label: "about" }],
    });
    if (row === undefined) throw new Error("fixture");
    return row;
  }

  it("claims queued → processing → drafted, storing the parsed draft", async () => {
    const row = await seedQueuedRow();
    expect((await markOrgImportSourceProcessing(t.db, context(), row.id))?.status).toBe(
      "processing",
    );
    const drafted = await markOrgImportSourceDrafted(t.db, context(), row.id, companyDraft);
    expect(drafted?.status).toBe("drafted");
    expect(drafted?.draft?.fragment).toEqual(companyDraft.fragment);
    expect(drafted?.error).toBeNull();
  });

  it("stores the closed failure code on failed", async () => {
    const row = await seedQueuedRow();
    await markOrgImportSourceProcessing(t.db, context(), row.id);
    const failed = await markOrgImportSourceFailed(t.db, context(), row.id, "fetch_failed");
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toBe("fetch_failed");
  });

  it("stage: processing opens reading, the stage verb advances, settling clears", async () => {
    const row = await seedQueuedRow();
    expect(row.stage).toBeNull();
    // A queued row is not in a stage yet.
    expect(await markOrgImportSourceStage(t.db, context(), row.id, "extracting")).toBeNull();

    expect((await markOrgImportSourceProcessing(t.db, context(), row.id))?.stage).toBe("reading");
    expect((await markOrgImportSourceStage(t.db, context(), row.id, "extracting"))?.stage).toBe(
      "extracting",
    );
    const drafted = await markOrgImportSourceDrafted(t.db, context(), row.id, companyDraft);
    expect(drafted?.stage).toBeNull();
    // A settled row refuses a late stage write (stale retry protection).
    expect(await markOrgImportSourceStage(t.db, context(), row.id, "extracting")).toBeNull();

    const failedRow = await seedQueuedRow();
    await markOrgImportSourceProcessing(t.db, context(), failedRow.id);
    const failed = await markOrgImportSourceFailed(t.db, context(), failedRow.id, "fetch_failed");
    expect(failed?.stage).toBeNull();
  });

  it("never regresses a settled row (stale retry stands down)", async () => {
    const row = await seedQueuedRow();
    await markOrgImportSourceProcessing(t.db, context(), row.id);
    await markOrgImportSourceDrafted(t.db, context(), row.id, companyDraft);
    expect(await markOrgImportSourceProcessing(t.db, context(), row.id)).toBeNull();
    expect(await markOrgImportSourceFailed(t.db, context(), row.id, "fetch_failed")).toBeNull();
    const kept = await getOrgImportSourceForProcessing(t.db, context(), row.id);
    expect(kept?.status).toBe("drafted");
  });

  it("is invisible to the wrong organization", async () => {
    const row = await seedQueuedRow();
    expect(
      await getOrgImportSourceForProcessing(t.db, { organizationId: otherOrganizationId }, row.id),
    ).toBeNull();
    expect(
      await markOrgImportSourceProcessing(t.db, { organizationId: otherOrganizationId }, row.id),
    ).toBeNull();
  });
});

describe("resolveOrgImportDraftEntries", () => {
  async function seedDraftedRow(jobId: string | null = null) {
    const [row] = await createOrgImportSources(t.db, context(), {
      jobId,
      sources: [{ kind: "url", ref: "https://example.com/about", label: "about" }],
    });
    if (row === undefined) throw new Error("fixture");
    await markOrgImportSourceProcessing(t.db, context(), row.id);
    const drafted = await markOrgImportSourceDrafted(t.db, context(), row.id, companyDraft);
    if (drafted === null) throw new Error("fixture");
    return drafted;
  }

  it("merges entries; the last human word wins per key", async () => {
    const row = await seedDraftedRow();
    await resolveOrgImportDraftEntries(t.db, context(), {
      jobId: null,
      sourceId: row.id,
      entries: { "fact:founded": "applied", intro: "dismissed" },
    });
    const updated = await resolveOrgImportDraftEntries(t.db, context(), {
      jobId: null,
      sourceId: row.id,
      entries: { intro: "applied" },
    });
    expect(updated.draft?.resolved).toEqual({ "fact:founded": "applied", intro: "applied" });
    // The fragment itself is untouched by consumption bookkeeping.
    expect(updated.draft?.fragment).toEqual(companyDraft.fragment);
  });

  it("refuses a row on the other face", async () => {
    const job = await seedJob();
    const row = await seedDraftedRow();
    await expect(
      resolveOrgImportDraftEntries(t.db, context(), {
        jobId: job.id,
        sourceId: row.id,
        entries: { intro: "applied" },
      }),
    ).rejects.toThrow(OrgImportSourceRefusedError);
  });

  it("refuses a row without a draft", async () => {
    const [row] = await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [{ kind: "url", ref: "https://example.com/about", label: "about" }],
    });
    await expect(
      resolveOrgImportDraftEntries(t.db, context(), {
        jobId: null,
        sourceId: row?.id ?? "",
        entries: { intro: "applied" },
      }),
    ).rejects.toMatchObject({ reason: "no_draft" });
  });
});

describe("deleteOrgImportSource", () => {
  it("removes the row idempotently, scoped to the face", async () => {
    const [row] = await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [{ kind: "url", ref: "https://example.com/about", label: "about" }],
    });
    if (row === undefined) throw new Error("fixture");
    const job = await seedJob();
    // The wrong face deletes nothing.
    expect(
      await deleteOrgImportSource(t.db, context(), { jobId: job.id, sourceId: row.id }),
    ).toBeNull();
    expect(
      (await deleteOrgImportSource(t.db, context(), { jobId: null, sourceId: row.id }))?.id,
    ).toBe(row.id);
    expect(
      await deleteOrgImportSource(t.db, context(), { jobId: null, sourceId: row.id }),
    ).toBeNull();
    expect(await listOrgImportSources(t.db, context(), { jobId: null })).toHaveLength(0);
  });
});

describe("retryOrgImportSource", () => {
  async function seedFailedRow(face: { jobId: string | null }, owner: string = organizationId) {
    const [row] = await createOrgImportSources(
      t.db,
      { organizationId: owner },
      {
        jobId: face.jobId,
        sources: [{ kind: "url", ref: "https://example.com/failed", label: "failed" }],
      },
    );
    if (row === undefined) throw new Error("fixture");
    await markOrgImportSourceProcessing(t.db, { organizationId: owner }, row.id);
    await markOrgImportSourceFailed(t.db, { organizationId: owner }, row.id, "fetch_failed");
    return row;
  }

  it("returns a failed row to queued (error and stage cleared) with one ids-only job in the same tx", async () => {
    const row = await seedFailedRow({ jobId: null });
    // A stale stage on a failed row (never written today) must not survive the re-queue.
    await t.db.execute(
      sql`UPDATE organization_import_sources SET stage = 'extracting' WHERE id = ${row.id}`,
    );
    const jobsBefore = (await orgImportJobs()).length;

    const retried = await retryOrgImportSource(t.db, context(), { jobId: null, sourceId: row.id });
    expect(retried).toMatchObject({
      id: row.id,
      status: "queued",
      error: null,
      stage: null,
      draft: null,
    });
    const queue = await orgImportJobs();
    expect(queue).toHaveLength(jobsBefore + 1);
    expect(queue.at(-1)?.payload).toEqual({ organizationId, sourceId: row.id });
    expect(queue.at(-1)?.max_attempts).toBe(PROCESS_ORG_IMPORT_SOURCE_MAX_ATTEMPTS);
    expect((await getOrgImportSourceForProcessing(t.db, context(), row.id))?.status).toBe("queued");
  });

  it("refuses queued, processing and drafted rows, another organization's row and the other face — nothing written", async () => {
    const [queued, processing, drafted] = await createOrgImportSources(t.db, context(), {
      jobId: null,
      sources: [
        { kind: "url", ref: "https://example.com/q", label: "q" },
        { kind: "url", ref: "https://example.com/p", label: "p" },
        { kind: "url", ref: "https://example.com/d", label: "d" },
      ],
    });
    if (queued === undefined || processing === undefined || drafted === undefined) {
      throw new Error("fixture");
    }
    await markOrgImportSourceProcessing(t.db, context(), processing.id);
    await markOrgImportSourceProcessing(t.db, context(), drafted.id);
    await markOrgImportSourceDrafted(t.db, context(), drafted.id, companyDraft);
    const foreign = await seedFailedRow({ jobId: null }, otherOrganizationId);
    const job = await seedJob();
    const companyFace = await seedFailedRow({ jobId: null });
    const jobFace = await seedFailedRow({ jobId: job.id });
    const jobsBefore = (await orgImportJobs()).length;

    for (const sourceId of [queued.id, processing.id, drafted.id, foreign.id]) {
      expect(await retryOrgImportSource(t.db, context(), { jobId: null, sourceId })).toBeNull();
    }
    // The face predicate: a company-face row is invisible to a job-face retry and vice versa.
    expect(
      await retryOrgImportSource(t.db, context(), { jobId: job.id, sourceId: companyFace.id }),
    ).toBeNull();
    expect(
      await retryOrgImportSource(t.db, context(), { jobId: null, sourceId: jobFace.id }),
    ).toBeNull();

    expect(await orgImportJobs()).toHaveLength(jobsBefore);
    const statuses = Object.fromEntries(
      (await listOrgImportSources(t.db, context(), { jobId: null })).map((row) => [
        row.id,
        row.status,
      ]),
    );
    expect(statuses).toEqual({
      [queued.id]: "queued",
      [processing.id]: "processing",
      [drafted.id]: "drafted",
      [companyFace.id]: "failed",
    });
    expect(
      (
        await listOrgImportSources(t.db, { organizationId: otherOrganizationId }, { jobId: null })
      )[0],
    ).toMatchObject({ id: foreign.id, status: "failed", error: "fetch_failed" });
    expect((await listOrgImportSources(t.db, context(), { jobId: job.id }))[0]).toMatchObject({
      id: jobFace.id,
      status: "failed",
    });
  });
});
