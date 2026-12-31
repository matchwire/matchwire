import {
  type CandidateProfile,
  importSourceDraftSchema,
  URL_MAX_LENGTH,
  CANDIDATE_PROFILE_VERSION,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  createImportSources,
  deleteImportSource,
  getImportSourceForProcessing,
  ImportSourceRefusedError,
  listImportSources,
  markImportSourceDrafted,
  markImportSourceFailed,
  markImportSourceProcessing,
  markImportSourceStage,
  markImportSourceThumbnailFailed,
  markImportSourceThumbnailProcessing,
  markImportSourceThumbnailReady,
  resolveImportDraftEntries,
  retryImportSource,
} from "./profile-import-sources";
import { organizations, persons } from "./schema";
import { createTestDb, first, type TestDb, truncateAll } from "./testing/harness";

/**
 * Real-database coverage of the import-tray choke module per ADR-0056.
 */

const resume = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Test Person" } };

let t: TestDb;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  await t.db.execute(sql`DELETE FROM graphile_worker._private_jobs`);
  await t.db.insert(organizations).values({ name: "organization A" });
});

async function seedPerson(overrides: { name?: string; resume?: CandidateProfile } = {}) {
  return first(
    await t.db
      .insert(persons)
      .values({
        name: overrides.name ?? "Test Person",
        resume: overrides.resume ?? (resume as CandidateProfile),
      })
      .returning(),
  );
}

/** Queued `profile_import:process_source` rows, insertion-ordered. */
async function importJobs(): Promise<
  Array<{ payload: Record<string, unknown>; max_attempts: number }>
> {
  const result = await t.db.execute(
    sql`SELECT p.payload, j.max_attempts FROM graphile_worker.jobs j
        JOIN graphile_worker._private_jobs p ON p.id = j.id
        WHERE j.task_identifier = 'profile_import:process_source'
        ORDER BY p.id`,
  );
  return result.rows as Array<{ payload: Record<string, unknown>; max_attempts: number }>;
}

const draftFixture = importSourceDraftSchema.parse({
  fragment: { work: [{ name: "Acme", position: "Engineer", startDate: "2020-04" }] },
  resolved: {},
});

describe("createImportSources", () => {
  it("registers queued rows and enqueues one ids-only job per row, same transaction", async () => {
    const person = await seedPerson();
    const rows = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        { kind: "url", ref: "https://example.com/a", label: "example.com/a" },
        { kind: "file_json_resume", ref: "imports/x/resume-abc.json", label: "resume.json" },
      ],
    });
    expect(rows.map((row) => row.status)).toEqual(["queued", "queued"]);
    expect(rows[0]?.draft).toEqual({
      fragment: { basics: { url: "https://example.com/a" } },
      resolved: {},
    });
    expect(rows[1]?.draft).toBeNull();
    // Registration order survives the single-transaction batch.
    expect(rows.map((row) => row.label)).toEqual(["example.com/a", "resume.json"]);
    expect((await listImportSources(t.db, person.id)).map((row) => row.label)).toEqual([
      "example.com/a",
      "resume.json",
    ]);

    const jobs = await importJobs();
    expect(jobs).toHaveLength(2);
    // IDs ONLY — the payload never carries file bodies, URLs, or keys.
    expect(jobs.map((job) => Object.keys(job.payload).sort())).toEqual([
      ["sourceId"],
      ["sourceId"],
    ]);
    expect(jobs.map((job) => job.payload.sourceId)).toEqual(rows.map((row) => row.id));
    expect(jobs.map((job) => job.max_attempts)).toEqual([3, 3]);
  });

  it("seeds only non-duplicate URL drafts using the links editor normalization", async () => {
    const person = await seedPerson({
      resume: {
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: {
          name: "Test Person",
          url: "https://example.com/home",
          profiles: [{ network: "github", url: "https://github.com/test/" }],
        },
      },
    });
    const rows = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        { kind: "url", ref: "https://example.com/home", label: "homepage" },
        { kind: "url", ref: "https://GITHUB.com/test/", label: "github" },
        { kind: "url", ref: "https://portfolio.example/", label: "portfolio" },
      ],
    });
    expect(rows.map((row) => row.status)).toEqual(["queued", "queued", "queued"]);
    expect(rows.map((row) => row.draft)).toEqual([
      null,
      null,
      { fragment: { basics: { url: "https://portfolio.example/" } }, resolved: {} },
    ]);
    expect(await importJobs()).toHaveLength(3);
  });

  it("validates the registration-time URL draft at the canonical write boundary", async () => {
    const person = await seedPerson();
    const overLimitUrl = `https://example.com/${"a".repeat(URL_MAX_LENGTH)}`;

    for (const ref of ["not a url", overLimitUrl]) {
      await expect(
        createImportSources(t.db, {
          personId: person.id,
          sources: [{ kind: "url", ref, label: "invalid" }],
        }),
      ).rejects.toThrow();
    }

    expect(await listImportSources(t.db, person.id)).toEqual([]);
    expect(await importJobs()).toHaveLength(0);
  });

  it("stores synchronous-path rows as drafted with no job", async () => {
    const person = await seedPerson();
    const [row] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "lapras", ref: "lapras", label: "LAPRAS", draft: draftFixture }],
    });
    expect(row?.status).toBe("drafted");
    expect(row?.draft?.fragment.work).toHaveLength(1);
    expect(await importJobs()).toHaveLength(0);
  });

  it("persists born-failed specs beside their siblings: failed+code, no job, no seed, no thumbnail lane", async () => {
    const person = await seedPerson();
    const rows = await createImportSources(t.db, {
      personId: person.id,
      // The thumbnails gate is ON: the queued URL opens a lane, the failed
      // one must not (its ref is empty — a refused URL is no coordinate).
      thumbnails: true,
      sources: [
        { kind: "url", ref: "", label: "http://169.254.169.254/latest", error: "unfetchable_url" },
        { kind: "url", ref: "https://example.com/ok", label: "ok" },
        { kind: "pasted_text", ref: "", label: "Overview", error: "content_too_large" },
      ],
    });
    expect(rows.map((row) => [row.status, row.error])).toEqual([
      ["failed", "unfetchable_url"],
      ["queued", null],
      ["failed", "content_too_large"],
    ]);
    // No review seed and no stored body on the born-failed rows.
    expect(rows[0]?.draft).toBeNull();
    expect(rows[2]?.content).toBeNull();
    expect(rows.map((row) => row.thumbnailStatus)).toEqual([null, "queued", null]);
    // Only the queued sibling enqueues — process job AND thumbnail job.
    const jobs = await importJobs();
    expect(jobs.map((job) => job.payload.sourceId)).toEqual([rows[1]?.id]);
    const renders = await t.db.execute(
      sql`SELECT p.payload FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          WHERE j.task_identifier = 'profile_import:render_thumbnail'`,
    );
    expect(
      (renders.rows as Array<{ payload: { sourceId?: string } }>).map((r) => r.payload.sourceId),
    ).toEqual([rows[1]?.id]);
  });

  it("refuses contradictory born-failed specs and codes outside the closed vocabulary", async () => {
    const person = await seedPerson();
    const contradictions = [
      // A failed row cannot also carry a draft.
      { kind: "lapras", ref: "lapras", label: "L", draft: draftFixture, error: "upload_failed" },
      // A failed paste stores no body.
      { kind: "pasted_text", ref: "", label: "p", content: "Body", error: "content_too_large" },
      // The code comes from the closed vocabulary.
      { kind: "url", ref: "", label: "u", error: "not_a_code" },
    ] as const;
    for (const source of contradictions) {
      await expect(
        createImportSources(t.db, {
          personId: person.id,
          sources: [source as never],
        }),
      ).rejects.toThrow();
    }
    expect(await listImportSources(t.db, person.id)).toEqual([]);
    expect(await importJobs()).toHaveLength(0);
  });

  it("refuses a nonexistent person", async () => {
    await expect(
      createImportSources(t.db, {
        personId: "00000000-0000-4000-8000-00000000dead",
        sources: [{ kind: "url", ref: "https://example.com", label: "example.com" }],
      }),
    ).rejects.toThrow(RangeError);
  });

  it("registers a pasted_text row queued with in-row content, ref empty, same-tx enqueue", async () => {
    const person = await seedPerson();
    const rows = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        {
          kind: "pasted_text",
          ref: "",
          label: "Work history highlights",
          content:
            "Work history highlights\nThree years of Go and payment infrastructure operations.",
        },
      ],
      thumbnails: true,
    });
    expect(rows[0]?.status).toBe("queued");
    expect(rows[0]?.ref).toBe("");
    expect(rows[0]?.content).toBe(
      "Work history highlights\nThree years of Go and payment infrastructure operations.",
    );
    // Storage-less by construction: no thumbnail lane opens even with the gate on.
    expect(rows[0]?.thumbnailStatus).toBeNull();
    const jobs = await importJobs();
    expect(jobs).toHaveLength(1);
    // IDs ONLY — the payload never carries the pasted body.
    expect(Object.keys(jobs[0]?.payload ?? {}).sort()).toEqual(["sourceId"]);
  });

  it("refuses blank-only and over-ceiling pastes all-or-nothing (zero rows, zero jobs)", async () => {
    const person = await seedPerson();
    for (const content of ["   \n\t ", "a".repeat(60_001)]) {
      await expect(
        createImportSources(t.db, {
          personId: person.id,
          sources: [
            { kind: "url", ref: "https://example.com/a", label: "a" },
            { kind: "pasted_text", ref: "", label: "paste", content },
          ],
        }),
      ).rejects.toThrow();
    }
    expect(await listImportSources(t.db, person.id)).toHaveLength(0);
    expect(await importJobs()).toHaveLength(0);
  });

  it("keeps ref and content mutually exclusive by kind, and refuses kinds outside the vocabulary", async () => {
    const person = await seedPerson();
    await expect(
      createImportSources(t.db, {
        personId: person.id,
        sources: [{ kind: "pasted_text", ref: "https://example.com", label: "x", content: "Body" }],
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      createImportSources(t.db, {
        personId: person.id,
        sources: [{ kind: "url", ref: "https://example.com", label: "x", content: "Body" }],
      }),
    ).rejects.toThrow(RangeError);
    await expect(
      createImportSources(t.db, {
        personId: person.id,
        sources: [{ kind: "google_drive_file" as never, ref: "file-1", label: "x" }],
      }),
    ).rejects.toThrow();
    expect(await listImportSources(t.db, person.id)).toHaveLength(0);
  });

  it("the DB CHECK admits pasted_text and rejects vocabulary outside the kind list", async () => {
    const person = await seedPerson();
    await t.db.execute(
      sql`INSERT INTO profile_import_sources (person_id, kind, ref, content, label, status)
          VALUES (${person.id}, 'pasted_text', '', 'Body', 'paste', 'queued')`,
    );
    const violation = await t.db
      .execute(
        sql`INSERT INTO profile_import_sources (person_id, kind, ref, label, status)
            VALUES (${person.id}, 'notion_page', 'page-1', 'x', 'queued')`,
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(violation).toBeInstanceOf(Error);
    // Drizzle wraps the pg error — the constraint name rides the cause.
    expect(String((violation as Error).cause ?? violation)).toContain(
      "profile_import_sources_kind_check",
    );
  });
});

describe("worker transitions", () => {
  it("queued → processing → drafted stores the fragment and clears error", async () => {
    const person = await seedPerson();
    const [row] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "url", ref: "https://example.com", label: "example.com" }],
    });
    if (row === undefined) throw new Error("fixture");

    expect((await markImportSourceProcessing(t.db, row.id))?.status).toBe("processing");
    const drafted = await markImportSourceDrafted(t.db, row.id, draftFixture);
    expect(drafted?.status).toBe("drafted");
    expect(drafted?.error).toBeNull();
    expect(drafted?.draft?.fragment.work?.[0]?.name).toBe("Acme");
    expect(drafted?.draft?.fragment.basics?.url).toBe("https://example.com");
  });

  it("settle merges extracted basics while preserving the registered URL and latest resolution", async () => {
    const person = await seedPerson();
    const [row] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "url", ref: "https://registered.example/", label: "registered" }],
    });
    if (row === undefined) throw new Error("fixture");
    await resolveImportDraftEntries(t.db, {
      personId: person.id,
      sourceId: row.id,
      entries: { "basics:url": "dismissed" },
    });
    await markImportSourceProcessing(t.db, row.id);
    const settled = await markImportSourceDrafted(t.db, row.id, {
      fragment: {
        basics: { url: "https://extracted.example/", summary: "Extracted introduction" },
        work: [{ name: "Acme", position: "Engineer", provenance: "observed" }],
      },
      resolved: {},
    });
    expect(settled?.draft).toMatchObject({
      fragment: {
        basics: { url: "https://registered.example/", summary: "Extracted introduction" },
        work: [{ name: "Acme", position: "Engineer" }],
      },
      resolved: { "basics:url": "dismissed" },
    });
  });

  it("stage: processing opens reading, the stage verb advances, settling clears", async () => {
    const person = await seedPerson();
    const [a, b] = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        { kind: "url", ref: "https://example.com/a", label: "a" },
        { kind: "url", ref: "https://example.com/b", label: "b" },
      ],
    });
    if (a === undefined || b === undefined) throw new Error("fixture");
    expect(a.stage).toBeNull(); // queued rows carry no stage

    expect((await markImportSourceProcessing(t.db, a.id))?.stage).toBe("reading");
    expect((await markImportSourceStage(t.db, a.id, "extracting"))?.stage).toBe("extracting");
    const drafted = await markImportSourceDrafted(t.db, a.id, draftFixture);
    expect(drafted?.stage).toBeNull();
    // A settled row refuses a late stage write (stale retry protection).
    expect(await markImportSourceStage(t.db, a.id, "extracting")).toBeNull();
    // A queued row is not in a stage yet either.
    expect(await markImportSourceStage(t.db, b.id, "extracting")).toBeNull();

    await markImportSourceProcessing(t.db, b.id);
    const failed = await markImportSourceFailed(t.db, b.id, "fetch_failed");
    expect(failed?.stage).toBeNull();
  });

  it("failed rows keep their closed-vocabulary code; settled rows never regress", async () => {
    const person = await seedPerson();
    const [a, b] = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        { kind: "url", ref: "https://example.com/a", label: "a" },
        { kind: "url", ref: "https://example.com/b", label: "b" },
      ],
    });
    if (a === undefined || b === undefined) throw new Error("fixture");

    const failed = await markImportSourceFailed(t.db, a.id, "fetch_failed");
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toBe("fetch_failed");
    // One row's failure never touches its sibling.
    expect((await getImportSourceForProcessing(t.db, b.id))?.status).toBe("queued");
    // A settled row refuses further transitions (stale retry protection).
    expect(await markImportSourceProcessing(t.db, a.id)).toBeNull();
    expect(await markImportSourceDrafted(t.db, a.id, draftFixture)).toBeNull();

    await markImportSourceDrafted(t.db, b.id, draftFixture);
    expect(await markImportSourceFailed(t.db, b.id, "fetch_failed")).toBeNull();
  });

  it("worker reads resolve by id — the caller's org does not scope", async () => {
    const person = await seedPerson();
    const [row] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "url", ref: "https://example.com", label: "example.com" }],
    });
    if (row === undefined) throw new Error("fixture");
    expect(await getImportSourceForProcessing(t.db, row.id)).toMatchObject({ id: row.id });
  });
});

describe("thumbnail lane", () => {
  /** Queued `profile_import:render_thumbnail` rows, insertion-ordered. */
  async function thumbnailJobs(): Promise<
    Array<{ payload: Record<string, unknown>; max_attempts: number }>
  > {
    const result = await t.db.execute(
      sql`SELECT p.payload, j.max_attempts FROM graphile_worker.jobs j
          JOIN graphile_worker._private_jobs p ON p.id = j.id
          WHERE j.task_identifier = 'profile_import:render_thumbnail'
          ORDER BY p.id`,
    );
    return result.rows as Array<{ payload: Record<string, unknown>; max_attempts: number }>;
  }

  it("with thumbnails, url/.pdf rows open the lane and enqueue the renderer in the same transaction; ineligible rows stay NULL", async () => {
    const person = await seedPerson();
    const rows = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        { kind: "url", ref: "https://example.com/a", label: "example.com/a" },
        { kind: "file_document", ref: "imports/o/p/resume-ab12cd34.pdf", label: "resume.pdf" },
        { kind: "file_document", ref: "imports/o/p/resume-ab12cd34.docx", label: "resume.docx" },
        { kind: "file_json_resume", ref: "imports/o/p/resume-ab12cd34.json", label: "r.json" },
        {
          kind: "file_json_resume",
          ref: "inline:resume.json",
          label: "resume-inline.json",
          draft: draftFixture,
        },
      ],
      thumbnails: true,
    });
    expect(rows.map((row) => row.thumbnailStatus)).toEqual(["queued", "queued", null, null, null]);
    expect(rows.every((row) => row.thumbnailRef === null)).toBe(true);

    const jobs = await thumbnailJobs();
    expect(jobs).toHaveLength(2);
    // IDs ONLY — no URL, no key, no bytes ride the queue.
    expect(jobs.map((job) => Object.keys(job.payload).sort())).toEqual([
      ["sourceId"],
      ["sourceId"],
    ]);
    expect(jobs.map((job) => job.payload.sourceId)).toEqual([rows[0]?.id, rows[1]?.id]);
    expect(jobs.map((job) => job.max_attempts)).toEqual([3, 3]);
  });

  it("without the thumbnails gate (storage-less registration) no lane opens and nothing enqueues", async () => {
    const person = await seedPerson();
    const rows = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "url", ref: "https://example.com/a", label: "example.com/a" }],
    });
    expect(rows[0]?.thumbnailStatus).toBeNull();
    expect(await thumbnailJobs()).toHaveLength(0);
  });

  it("queued → processing → ready stores the key; settled lanes never move", async () => {
    const person = await seedPerson();
    const [row] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "url", ref: "https://example.com", label: "example.com" }],
      thumbnails: true,
    });
    if (row === undefined) throw new Error("fixture");

    expect((await markImportSourceThumbnailProcessing(t.db, row.id))?.thumbnailStatus).toBe(
      "processing",
    );
    const key = `imports/${person.id}/thumbnails/${row.id}-ab12cd34.jpg`;
    const ready = await markImportSourceThumbnailReady(t.db, row.id, key);
    expect(ready?.thumbnailStatus).toBe("ready");
    expect(ready?.thumbnailRef).toBe(key);
    // Settled lanes refuse every further transition (stale retry protection).
    expect(await markImportSourceThumbnailProcessing(t.db, row.id)).toBeNull();
    expect(await markImportSourceThumbnailFailed(t.db, row.id)).toBeNull();
    expect(await markImportSourceThumbnailReady(t.db, row.id, key)).toBeNull();
    // The extraction lane is untouched throughout — the two lanes are independent.
    expect((await getImportSourceForProcessing(t.db, row.id))?.status).toBe("queued");
  });

  it("failed settles the lane; a lane-less or deleted row refuses (the renderer's no-op / compensation cue)", async () => {
    const person = await seedPerson();
    const [withLane, laneless] = await createImportSources(t.db, {
      personId: person.id,
      sources: [
        { kind: "url", ref: "https://example.com/a", label: "a" },
        { kind: "file_json_resume", ref: "imports/o/p/resume-ab12cd34.json", label: "r.json" },
      ],
      thumbnails: true,
    });
    if (withLane === undefined || laneless === undefined) throw new Error("fixture");

    expect((await markImportSourceThumbnailFailed(t.db, withLane.id))?.thumbnailStatus).toBe(
      "failed",
    );
    // NULL lane (ineligible kind) refuses — the lane never opens by accident.
    expect(await markImportSourceThumbnailProcessing(t.db, laneless.id)).toBeNull();
    // Deleted row refuses — the renderer deletes its just-uploaded object.
    await deleteImportSource(t.db, { personId: person.id, sourceId: withLane.id });
    expect(
      await markImportSourceThumbnailReady(t.db, withLane.id, "imports/o/p/thumbnails/x.jpg"),
    ).toBeNull();
  });

  it("the DB CHECK rejects vocabulary outside the thumbnail lane", async () => {
    const person = await seedPerson();
    const violation = await t.db
      .execute(
        sql`INSERT INTO profile_import_sources (person_id, kind, ref, label, status, thumbnail_status)
            VALUES (${person.id}, 'url', 'https://example.com', 'example.com', 'queued', 'drafted')`,
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(violation).toBeInstanceOf(Error);
    // Drizzle wraps the pg error — the constraint name rides the cause.
    expect(String((violation as Error).cause ?? violation)).toContain(
      "profile_import_sources_thumbnail_status_check",
    );
  });
});

describe("listImportSources / deleteImportSource", () => {
  it("lists only the person's rows in registration order; delete is idempotent", async () => {
    const person = await seedPerson();
    const other = await seedPerson({ name: "Other" });
    await createImportSources(t.db, {
      personId: person.id,
      sources: [
        { kind: "url", ref: "https://example.com/1", label: "one" },
        { kind: "url", ref: "https://example.com/2", label: "two" },
      ],
    });
    await createImportSources(t.db, {
      personId: other.id,
      sources: [{ kind: "url", ref: "https://example.com/3", label: "three" }],
    });

    const rows = await listImportSources(t.db, person.id);
    expect(rows.map((row) => row.label)).toEqual(["one", "two"]);

    const firstRow = rows[0];
    if (firstRow === undefined) throw new Error("fixture");
    expect(
      (await deleteImportSource(t.db, { personId: person.id, sourceId: firstRow.id }))?.id,
    ).toBe(firstRow.id);
    expect(
      await deleteImportSource(t.db, { personId: person.id, sourceId: firstRow.id }),
    ).toBeNull();
    // Another person's id cannot delete my row (person scoping).
    const [remaining] = await listImportSources(t.db, person.id);
    if (remaining === undefined) throw new Error("fixture");
    expect(
      await deleteImportSource(t.db, { personId: other.id, sourceId: remaining.id }),
    ).toBeNull();
  });
});

describe("retryImportSource", () => {
  it("requeues ONLY the owner's failed row, clearing error while preserving URL draft, job in the same tx", async () => {
    const person = await seedPerson();
    const other = await seedPerson({ name: "Other" });
    const [row] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "url", ref: "https://example.com/x", label: "x" }],
    });
    if (row === undefined) throw new Error("fixture");
    await markImportSourceProcessing(t.db, row.id);
    await markImportSourceFailed(t.db, row.id, "extraction_unavailable");
    const jobsBefore = (await importJobs()).length;

    // Another person's session cannot requeue the row (person scoping).
    expect(await retryImportSource(t.db, { personId: other.id, sourceId: row.id })).toBeNull();

    const retried = await retryImportSource(t.db, {
      personId: person.id,
      sourceId: row.id,
    });
    expect(retried).toMatchObject({
      id: row.id,
      status: "queued",
      error: null,
      draft: { fragment: { basics: { url: "https://example.com/x" } }, resolved: {} },
    });
    // Exactly one new ids-only job rode the retry's transaction.
    const jobs = await importJobs();
    expect(jobs).toHaveLength(jobsBefore + 1);
    const lastJob = jobs.at(-1);
    expect(lastJob?.payload).toEqual({ sourceId: row.id });
    expect(lastJob?.max_attempts).toBe(3);
  });

  it("no-ops on non-failed rows and missing rows (null, nothing enqueued)", async () => {
    const person = await seedPerson();
    const [queued] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "url", ref: "https://example.com/q", label: "q" }],
    });
    const [drafted] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "lapras", ref: "lapras", label: "LAPRAS", draft: draftFixture }],
    });
    if (queued === undefined || drafted === undefined) throw new Error("fixture");
    const jobsBefore = (await importJobs()).length;

    for (const sourceId of [queued.id, drafted.id, crypto.randomUUID()]) {
      expect(await retryImportSource(t.db, { personId: person.id, sourceId })).toBeNull();
    }
    // The drafted row kept its draft; nothing new entered the queue.
    const rows = await listImportSources(t.db, person.id);
    expect(rows.find((row) => row.id === drafted.id)?.draft?.fragment.work).toHaveLength(1);
    expect(await importJobs()).toHaveLength(jobsBefore);
  });
});

describe("resolveImportDraftEntries bookkeeping", () => {
  it("merges resolutions, later reviews overwrite, refusals are typed", async () => {
    const person = await seedPerson();
    const [row] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "lapras", ref: "lapras", label: "LAPRAS", draft: draftFixture }],
    });
    if (row === undefined) throw new Error("fixture");

    const once = await resolveImportDraftEntries(t.db, {
      personId: person.id,
      sourceId: row.id,
      entries: { "work:a": "applied" },
    });
    expect(once.draft?.resolved).toEqual({ "work:a": "applied" });

    const twice = await resolveImportDraftEntries(t.db, {
      personId: person.id,
      sourceId: row.id,
      entries: { "work:a": "dismissed", "work:b": "applied" },
    });
    expect(twice.draft?.resolved).toEqual({ "work:a": "dismissed", "work:b": "applied" });

    await expect(
      resolveImportDraftEntries(t.db, {
        personId: person.id,
        sourceId: crypto.randomUUID(),
        entries: { x: "applied" },
      }),
    ).rejects.toThrow(ImportSourceRefusedError);

    const [queued] = await createImportSources(t.db, {
      personId: person.id,
      sources: [{ kind: "file_document", ref: "imports/x/resume.pdf", label: "resume.pdf" }],
    });
    if (queued === undefined) throw new Error("fixture");
    await expect(
      resolveImportDraftEntries(t.db, {
        personId: person.id,
        sourceId: queued.id,
        entries: { x: "applied" },
      }),
    ).rejects.toMatchObject({ reason: "no_draft" });
  });
});
