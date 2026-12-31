import {
  JOB_POSTING_VERSION,
  type JobPosting,
  PUBLIC_JOB_FACE_STATE_FIELDS,
  PUBLIC_JOB_POSTING_FIELDS,
  PUBLIC_JOB_PUBLICATION_FIELDS,
  publicJobPath,
  type RequisitionState,
} from "@matchwire/schema";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { grantJobExternalPublication } from "./job-external-publication";
import {
  createJobPosting,
  publishJobPosting,
  saveJobPosting,
  setJobAssigneeOnly,
} from "./job-posting";
import {
  getPublicJobFace,
  getPublicJobPublication,
  listPublicJobIndexPage,
  listPublicJobSitemapBoundaries,
  listPublicJobSitemapPage,
  type PublicJobSitemapEntry,
} from "./job-public-publication";
import { organizations } from "./schema";
import {
  grantInput,
  publicationReference,
  seedExternalPublication,
} from "./testing/external-publication-fixture";
import { createTestDb, truncateAll, type TestDb } from "./testing/harness";
import { seedOccupationRows } from "./testing/occupation-rows";
import type { Transaction } from "./transaction";

/**
 * The anonymous read's eligibility matrix (AC7): nonexistent / malformed /
 * draft / market-only / withdrawn / at-and-before the deadline / short
 * content → null; eligible → the public model with its key set pinned;
 * assignee_only never enters; the read writes nothing.
 */

let t: TestDb;
let org: string;

/** Externally ready: the six recruiting-entity items plus a Japan work location. */
const READY = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: "Design and operate search and matching infrastructure.",
  occupations: [{ id: "00000000-0000-4000-8000-000000000053", name: "Software Engineer" }],
  hiringOrganization: {
    name: "VRT Discovery Ltd.",
    address: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo",
  },
  contact: { email: "careers@vrt-find.example" },
  employmentType: "FULL_TIME",
  jobLocations: ["JP-13"],
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
  materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
  laborConditions: { placeOfWork: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo" },
};

const ISO_MS = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

interface Seed {
  /** The job's id; omitted = the column's default. A test that places a row between two others names it. */
  id?: string;
  posting?: Record<string, unknown>;
  published?: boolean;
  assigneeOnly?: boolean;
  /** `none` = no permission row; otherwise the row's shape. */
  permission?: "none" | "market-only" | "withdrawn" | { validThrough: string } | "indexable";
  /** Number of `job_versions` rows (0 leaves the job version-less). */
  versions?: number;
  /** The requisition seat's state; omitted = no seat row (the implicit open seat). */
  requisition?: RequisitionState;
  /** The listing instant (ISO 8601 with offset); omitted = the fixture's one fixed day. */
  originalPublishedAt?: string;
}

async function seedJob(seed: Seed = {}): Promise<string> {
  const posting = JSON.stringify(seed.posting ?? READY);
  const published = seed.published ?? true;
  const [row] = (
    await t.db.execute<{ id: string }>(sql`INSERT INTO jobs
      (id, organization_id, title, posting, assignee_only, published_at)
      VALUES (${seed.id === undefined ? sql`DEFAULT` : sql`${seed.id}::uuid`},
        ${org}, 'job', ${posting}::jsonb, ${seed.assigneeOnly ?? false},
        CASE WHEN ${published}::boolean THEN statement_timestamp() - interval '7 days' ELSE NULL END)
      RETURNING id`)
  ).rows;
  const jobId = (row as { id: string }).id;
  for (let version = 1; version <= (seed.versions ?? 2); version += 1) {
    await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting, created_at)
      VALUES (${org}, ${jobId}, ${version}, ${posting}::jsonb,
        statement_timestamp() - make_interval(days => ${10 - version}::int))`);
  }
  if (seed.requisition !== undefined) {
    await t.db.execute(sql`INSERT INTO requisitions (organization_id, job_id, state)
      VALUES (${org}, ${jobId}, ${seed.requisition})`);
  }
  const permission = seed.permission ?? "indexable";
  if (permission === "none") return jobId;
  if (permission === "market-only") {
    await t.db.execute(sql`INSERT INTO job_external_publications (job_id, organization_id)
      VALUES (${jobId}, ${org})`);
    return jobId;
  }
  const validThrough =
    typeof permission === "object"
      ? sql.raw(permission.validThrough)
      : sql`statement_timestamp() + interval '30 days'`;
  await t.db.execute(sql`INSERT INTO job_external_publications
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through, stop_reason)
    VALUES (${jobId}, ${org}, ${permission === "withdrawn" ? "market-only" : "indexable"}, 1, 1,
      ${seed.originalPublishedAt ?? "2026-09-01T00:00:00+09:00"}::timestamptz, ${validThrough},
      ${permission === "withdrawn" ? "withdrawn" : null})`);
  return jobId;
}

async function snapshot(): Promise<unknown[][]> {
  const names = [
    "jobs",
    "job_versions",
    "job_external_publications",
    "requisitions",
    "impressions",
    "disclosure_events",
  ];
  return Promise.all(
    names.map(
      async (name) =>
        (
          await t.db.execute(
            sql.raw(
              `SELECT row_to_json(r)::text AS row FROM ${name} r ORDER BY row_to_json(r)::text`,
            ),
          )
        ).rows,
    ),
  );
}

/** Run the read inside a read-only transaction and prove nothing changed. */
async function readOnly<T>(run: (tx: Transaction) => Promise<T>): Promise<T> {
  const before = await snapshot();
  const result = await t.db.transaction(run, { accessMode: "read only" });
  expect(await snapshot()).toEqual(before);
  return result;
}

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t?.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  // The save chokes refuse an occupation number that names no row.
  await seedOccupationRows(t.db, [{ id: "00000000-0000-4000-8000-000000000053" }]);
  const [row] = await t.db.insert(organizations).values({ name: "owner" }).returning();
  org = (row as { id: string }).id;
});

describe("getPublicJobPublication — the eligible model", () => {
  it("returns exactly the public model: the pinned key set, the allowlisted view, and three stated facts as millisecond UTC ISO text", async () => {
    const jobId = await seedJob();
    const model = await readOnly((tx) => getPublicJobPublication(tx, jobId));
    expect(model).not.toBeNull();
    const publication = model as NonNullable<typeof model>;
    expect(Object.keys(publication).sort()).toEqual([...PUBLIC_JOB_PUBLICATION_FIELDS].sort());
    expect(publication.jobId).toBe(jobId);
    expect(publication.originalPublishedAt).toBe("2026-08-31T15:00:00.000Z");
    expect(publication.validThrough).toMatch(ISO_MS);
    expect(publication.postingUpdatedAt).toMatch(ISO_MS);
    // The newest version row is version 2 (10 - 2 = 8 days back), not version 1.
    const eightDaysBack = Date.now() - 8 * 24 * 3600 * 1000;
    expect(Math.abs(new Date(publication.postingUpdatedAt).getTime() - eightDaysBack)).toBeLessThan(
      60_000,
    );
    expect(
      Object.keys(publication.view).every((key) =>
        (PUBLIC_JOB_POSTING_FIELDS as readonly string[]).includes(key),
      ),
    ).toBe(true);
    expect(publication.view.title).toBe(READY.title);
    expect(publication.view.hiringOrganization).toEqual(READY.hiringOrganization);
    expect(publication.view.contact).toEqual(READY.contact);
    // The record facts and the non-public keys are not there to find.
    const json = JSON.stringify(publication);
    for (const name of [
      "organizationId",
      "organization_id",
      "version",
      "assigneeOnly",
      "assignee_only",
      "occupations",
      "materialRequirements",
      "schemaVersion",
      "firstPublishedAt",
      "contentUpdatedAt",
      "permissionStatus",
    ]) {
      expect(json, name).not.toContain(`"${name}"`);
    }
  });

  it("assignee_only never enters: a confidential job that is published, permitted, in date and complete IS public", async () => {
    const jobId = await seedJob({ assigneeOnly: true });
    const model = await readOnly((tx) => getPublicJobPublication(tx, jobId));
    expect(model?.jobId).toBe(jobId);
  });

  it("a legacy single jobLocation reaches the view as the plural list", async () => {
    const { jobLocations: _dropped, ...rest } = READY;
    const jobId = await seedJob({ posting: { ...rest, jobLocation: "JP-13" } });
    const model = await readOnly((tx) => getPublicJobPublication(tx, jobId));
    expect(model?.view.jobLocations).toEqual(["JP-13"]);
    expect(Object.hasOwn(model?.view ?? {}, "jobLocation")).toBe(false);
  });
});

describe("getPublicJobPublication — every OFF switch is the same null", () => {
  it("a withdrawal is a null on the very next read — no worker, no cache between", async () => {
    const jobId = await seedJob();
    expect((await getPublicJobPublication(t.db, jobId))?.jobId).toBe(jobId);
    await t.db.execute(
      sql`UPDATE job_external_publications SET mode = 'market-only', version = 2, stop_reason = 'withdrawn' WHERE job_id = ${jobId}`,
    );
    expect(await getPublicJobPublication(t.db, jobId)).toBeNull();
  });

  it("short content: no address, and a work location outside Japan, are judged by the schema readiness", async () => {
    const noAddress = await seedJob({
      posting: { ...READY, hiringOrganization: { name: READY.hiringOrganization.name } },
    });
    const abroad = await seedJob({ posting: { ...READY, jobLocations: ["JP-13", "US-CA"] } });
    expect(await readOnly((tx) => getPublicJobPublication(tx, noAddress))).toBeNull();
    expect(await readOnly((tx) => getPublicJobPublication(tx, abroad))).toBeNull();
  });

  it("a stored document the contract cannot read is the same null — never a thrown error", async () => {
    const jobId = await seedJob({ posting: { title: 42 } });
    expect(await readOnly((tx) => getPublicJobPublication(tx, jobId))).toBeNull();
    expect(await readOnly((tx) => getPublicJobFace(tx, jobId))).toEqual({ kind: "absent" });
  });
});

/**
 * The state matrix (AC1–AC3): one judgement, four arms, decided top-down —
 * absent before closed before paused before public — on the DB clock and
 * the current seat state, with no worker between; the stated arms carry the
 * two names and nothing else; the eligible-model read is the public arm and
 * nothing else.
 */
describe("getPublicJobFace — the state matrix (AC1)", () => {
  const face = (jobId: string) => readOnly((tx) => getPublicJobFace(tx, jobId));

  it("absent: a malformed or unknown id, no permission, market-only, withdrawn, short content, no version — every one the same bare arm", async () => {
    await seedJob();
    for (const id of ["not-a-uuid", "", "00000000-0000-4000-8000-000000000000"]) {
      expect(await face(id)).toEqual({ kind: "absent" });
    }
    for (const seed of [
      { permission: "none" as const },
      { permission: "market-only" as const },
      { permission: "withdrawn" as const },
      { posting: { ...READY, hiringOrganization: { name: READY.hiringOrganization.name } } },
      { versions: 0 },
      // A permitted DRAFT that never had a permission row is absent, not paused:
      // the paused arm's premise is a permission row (the grant choke requires
      // market publication, so a permitted draft was public once).
      { published: false, permission: "none" as const },
    ]) {
      expect(await face(await seedJob(seed)), JSON.stringify(seed)).toEqual({ kind: "absent" });
    }
  });

  it("closed: filled, closed, the deadline at the instant and one second before — the two names, nothing else", async () => {
    for (const seed of [
      { requisition: "filled" as const },
      { requisition: "closed" as const },
      { permission: { validThrough: "statement_timestamp()" } },
      { permission: { validThrough: "statement_timestamp() - interval '1 second'" } },
    ]) {
      const jobId = await seedJob(seed);
      const result = await face(jobId);
      expect(result, JSON.stringify(seed)).toEqual({
        kind: "closed",
        jobId,
        title: READY.title,
        organizationName: READY.hiringOrganization.name,
      });
      expect(Object.keys(result).sort()).toEqual([...PUBLIC_JOB_FACE_STATE_FIELDS].sort());
    }
  });

  it("paused: on_hold, and a permitted job taken off the market — the same two-name shape", async () => {
    for (const seed of [{ requisition: "on_hold" as const }, { published: false }]) {
      const jobId = await seedJob(seed);
      expect(await face(jobId), JSON.stringify(seed)).toEqual({
        kind: "paused",
        jobId,
        title: READY.title,
        organizationName: READY.hiringOrganization.name,
      });
    }
  });

  it("public: no seat row, an open seat, and a deadline an hour ahead — the eligible model; assignee_only never enters", async () => {
    for (const seed of [
      {},
      { requisition: "open" as const },
      { permission: { validThrough: "statement_timestamp() + interval '1 hour'" } },
      { assigneeOnly: true },
    ]) {
      const jobId = await seedJob(seed);
      const result = await face(jobId);
      expect(result.kind, JSON.stringify(seed)).toBe("public");
      if (result.kind === "public") {
        expect(Object.keys(result.publication).sort()).toEqual(
          [...PUBLIC_JOB_PUBLICATION_FIELDS].sort(),
        );
        expect(result.publication.jobId).toBe(jobId);
      }
    }
  });

  it("the order of the arms: withdrawn ∧ closed → absent, expired ∧ on_hold → closed, unpublished ∧ closed → closed, short content ∧ closed → absent", async () => {
    expect(await face(await seedJob({ permission: "withdrawn", requisition: "closed" }))).toEqual({
      kind: "absent",
    });
    expect(
      (
        await face(
          await seedJob({
            permission: { validThrough: "statement_timestamp() - interval '1 second'" },
            requisition: "on_hold",
          }),
        )
      ).kind,
    ).toBe("closed");
    expect((await face(await seedJob({ published: false, requisition: "closed" }))).kind).toBe(
      "closed",
    );
    expect(
      await face(
        await seedJob({
          posting: { ...READY, hiringOrganization: { name: READY.hiringOrganization.name } },
          requisition: "closed",
        }),
      ),
    ).toEqual({ kind: "absent" });
  });

  it("the stated arms carry no body, wage, location, contact, address, deadline, organization id or version (AC2)", async () => {
    for (const seed of [{ requisition: "closed" as const }, { requisition: "on_hold" as const }]) {
      const json = JSON.stringify(await face(await seedJob(seed)));
      for (const absent of [
        READY.description,
        READY.contact.email,
        READY.hiringOrganization.address,
        "JP-13",
        "6000000",
        "validThrough",
        "originalPublishedAt",
        "organizationId",
        "version",
        "assigneeOnly",
        "view",
        org,
      ]) {
        expect(json, absent).not.toContain(absent);
      }
    }
  });

  it("a close committed between two reads is the closed arm on the very next read, and a reopen is the public arm again — no worker, no cache between (AC5's read half)", async () => {
    const jobId = await seedJob({ requisition: "open" });
    expect((await getPublicJobFace(t.db, jobId)).kind).toBe("public");
    await t.db.execute(sql`UPDATE requisitions SET state = 'closed' WHERE job_id = ${jobId}`);
    expect((await getPublicJobFace(t.db, jobId)).kind).toBe("closed");
    await t.db.execute(sql`UPDATE requisitions SET state = 'open' WHERE job_id = ${jobId}`);
    const reopened = await getPublicJobFace(t.db, jobId);
    expect(reopened.kind).toBe("public");
    if (reopened.kind === "public") {
      expect(reopened.publication.originalPublishedAt).toBe("2026-08-31T15:00:00.000Z");
    }
  });
});

describe("getPublicJobPublication — the public arm and nothing else (AC3)", () => {
  it("filled, closed and on_hold are null, as are an absent and a paused job", async () => {
    for (const state of ["filled", "closed", "on_hold"] as const) {
      const jobId = await seedJob({ requisition: state });
      expect(await readOnly((tx) => getPublicJobPublication(tx, jobId)), state).toBeNull();
    }
    for (const seed of [{ permission: "none" as const }, { published: false }]) {
      const jobId = await seedJob(seed);
      expect(
        await readOnly((tx) => getPublicJobPublication(tx, jobId)),
        JSON.stringify(seed),
      ).toBeNull();
    }
    const open = await seedJob({ requisition: "open" });
    expect((await readOnly((tx) => getPublicJobPublication(tx, open)))?.jobId).toBe(open);
  });
});

/**
 * The sitemap's set reads: the union of the pages read
 * from the index's boundaries is exactly the set of ids the one judgement
 * calls `public` — no duplicate, nothing the page would refuse, nothing the
 * page would serve left out — and `lastmod` is the outbox writer's
 * `content_updated_at`, moved by nothing else.
 */

const NO_ADDRESS = { ...READY, hiringOrganization: { name: READY.hiringOrganization.name } };

/** The pages read from every boundary, in index order. */
async function sitemapPages(pageSize: number): Promise<PublicJobSitemapEntry[][]> {
  const boundaries = await readOnly((tx) => listPublicJobSitemapBoundaries(tx, { pageSize }));
  const pages: PublicJobSitemapEntry[][] = [];
  for (const fromJobId of boundaries) {
    pages.push(
      await readOnly((tx) => listPublicJobSitemapPage(tx, { fromJobId, limit: pageSize })),
    );
  }
  return pages;
}

/** The ids the judgement calls `public`, in `jobs.id` order (a uuid's byte order is its lowercase text order). */
async function publicIds(ids: string[]): Promise<string[]> {
  const found: string[] = [];
  for (const id of ids) {
    if ((await getPublicJobFace(t.db, id)).kind === "public") found.push(id);
  }
  return found.sort();
}

describe("sitemap set reads — set identity with the one judgement (AC1)", () => {
  it("the union of the pages over the index's boundaries is exactly the public id set, in order, without a duplicate, at every page size", async () => {
    const seeds: Seed[] = [
      // public: the plain job, an open seat, a confidential job, a deadline an hour ahead —
      // far enough that the set stays still while the test reads it
      {},
      { requisition: "open" },
      { assigneeOnly: true },
      { permission: { validThrough: "statement_timestamp() + interval '1 hour'" } },
      // absent: no permission, market-only, withdrawn, short content, no version, an unreadable document, a never-permitted draft
      { permission: "none" },
      { permission: "market-only" },
      { permission: "withdrawn" },
      { posting: NO_ADDRESS },
      { versions: 0 },
      { posting: { title: 42 } },
      { published: false, permission: "none" },
      // closed: filled, closed, the deadline at the instant and one second before
      { requisition: "filled" },
      { requisition: "closed" },
      { permission: { validThrough: "statement_timestamp()" } },
      { permission: { validThrough: "statement_timestamp() - interval '1 second'" } },
      // paused: on_hold, and a permitted job taken off the market
      { requisition: "on_hold" },
      { published: false },
      // one more public row so the set has five
      {},
    ];
    const ids: string[] = [];
    for (const seed of seeds) ids.push(await seedJob(seed));
    const expected = await publicIds(ids);
    expect(expected).toHaveLength(5);

    for (const pageSize of [1, 2, 3, 5, 5000]) {
      const pages = await sitemapPages(pageSize);
      const union = pages.flat();
      expect(
        union.map((entry) => entry.jobId),
        `pageSize ${pageSize}`,
      ).toEqual(expected);
      expect(new Set(union.map((entry) => entry.jobId)).size, `pageSize ${pageSize}`).toBe(
        union.length,
      );
      for (const entry of union) {
        expect(Object.keys(entry).sort()).toEqual(["jobId", "lastmod", "publicPath"]);
        expect(entry.publicPath).toBe(publicJobPath(entry.jobId));
      }
    }
  });
});

describe("sitemap set reads — the prelude is not the truth (AC2)", () => {
  it("short content, a version-less job and an unreadable document pass the SQL prelude (each is a boundary) but reach no page — the judgement decides", async () => {
    const noAddress = await seedJob({ posting: NO_ADDRESS });
    const versionless = await seedJob({ versions: 0 });
    const unreadable = await seedJob({ posting: { title: 42 } });
    const eligible = await seedJob();
    // The prelude alone builds the boundaries: all four are permitted,
    // published, in date and open, so with pageSize 1 each is a boundary.
    expect(await readOnly((tx) => listPublicJobSitemapBoundaries(tx, { pageSize: 1 }))).toEqual(
      [noAddress, versionless, unreadable, eligible].sort(),
    );
    // The pages hand every row to the judgement: three of the four are absent.
    const union = (await sitemapPages(1)).flat().map((entry) => entry.jobId);
    expect(union).toEqual([eligible]);
    const all = await readOnly((tx) =>
      listPublicJobSitemapPage(tx, {
        fromJobId: "00000000-0000-4000-8000-000000000000",
        limit: 10,
      }),
    );
    expect(all.map((entry) => entry.jobId)).toEqual([eligible]);
    for (const id of [noAddress, versionless, unreadable]) {
      expect(await getPublicJobFace(t.db, id)).toEqual({ kind: "absent" });
    }
  });
});

describe("sitemap set reads — boundary stability (AC3)", () => {
  it("five eligible rows among ineligible ones at pageSize 2 are three boundaries and pages of 2, 2 and 1 in id order without overlap", async () => {
    const eligible: string[] = [];
    for (let n = 0; n < 5; n += 1) {
      eligible.push(await seedJob({ requisition: "open" }));
      await seedJob(
        [
          { permission: "withdrawn" as const },
          { requisition: "closed" as const },
          { permission: "market-only" as const },
          { requisition: "on_hold" as const },
          { published: false },
        ][n] as Seed,
      );
    }
    const sorted = [...eligible].sort();
    const boundaries = await readOnly((tx) => listPublicJobSitemapBoundaries(tx, { pageSize: 2 }));
    expect(boundaries).toEqual([sorted[0], sorted[2], sorted[4]]);
    const pages = (await sitemapPages(2)).map((page) => page.map((entry) => entry.jobId));
    expect(pages).toEqual([[sorted[0], sorted[1]], [sorted[2], sorted[3]], [sorted[4]]]);
    // A key past the tail is an empty page, not an error.
    expect(
      await readOnly((tx) =>
        listPublicJobSitemapPage(tx, {
          fromJobId: "ffffffff-ffff-4fff-8fff-ffffffffffff",
          limit: 2,
        }),
      ),
    ).toEqual([]);
    // A key between two boundaries is a window from that key — today's set, contiguous.
    const between = await readOnly((tx) =>
      listPublicJobSitemapPage(tx, { fromJobId: sorted[1] as string, limit: 2 }),
    );
    expect(between.map((entry) => entry.jobId)).toEqual([sorted[1], sorted[2]]);
  });

  it("an empty eligible set is an empty boundary list and an empty page from any key", async () => {
    await seedJob({ permission: "withdrawn" });
    await seedJob({ requisition: "closed" });
    expect(await readOnly((tx) => listPublicJobSitemapBoundaries(tx, { pageSize: 2 }))).toEqual([]);
    expect(
      await readOnly((tx) =>
        listPublicJobSitemapPage(tx, {
          fromJobId: "00000000-0000-4000-8000-000000000000",
          limit: 2,
        }),
      ),
    ).toEqual([]);
  });
});

/**
 * A set that moved between the index read and the page read, moved by a
 * write rather than by the clock: every page is still a contiguous window of
 * today's set from its key, so boundaries read before the move overlap by
 * one where a job left and skip one where a job joined, and boundaries read
 * again are exact.
 */
describe("sitemap set reads — a set that moved after the boundaries were read", () => {
  const PAGE_SIZE = 2;
  const AN_HOUR_AHEAD = { validThrough: "statement_timestamp() + interval '1 hour'" };

  const boundariesNow = () =>
    readOnly((tx) => listPublicJobSitemapBoundaries(tx, { pageSize: PAGE_SIZE }));

  /** The pages read from the given boundaries — the ones a crawler holds, not the ones the set has now. */
  async function pagesFrom(boundaries: string[]): Promise<string[][]> {
    const pages: string[][] = [];
    for (const fromJobId of boundaries) {
      const page = await readOnly((tx) =>
        listPublicJobSitemapPage(tx, { fromJobId, limit: PAGE_SIZE }),
      );
      pages.push(page.map((entry) => entry.jobId));
    }
    return pages;
  }

  /** Five public jobs, in `jobs.id` order. */
  async function seedFive(): Promise<[string, string, string, string, string]> {
    const ids: string[] = [];
    for (let n = 0; n < 5; n += 1) ids.push(await seedJob({ permission: AN_HOUR_AHEAD }));
    const [first, second, third, fourth, fifth] = ids.sort() as [
      string,
      string,
      string,
      string,
      string,
    ];
    return [first, second, third, fourth, fifth];
  }

  const withdraw = (jobId: string) =>
    t.db.execute(
      sql`UPDATE job_external_publications SET mode = 'market-only', version = 2, stop_reason = 'withdrawn' WHERE job_id = ${jobId}`,
    );

  const duplicates = (ids: string[]) => ids.filter((id, index) => ids.indexOf(id) !== index);

  it("a job that left the first window: the stale boundaries still reach every job that stayed, never the one that left, and overlap on the second boundary's job alone; boundaries read again are exact", async () => {
    const [first, second, third, fourth, fifth] = await seedFive();
    const stale = await boundariesNow();
    expect(stale).toEqual([first, third, fifth]);

    await withdraw(second);

    const pages = await pagesFrom(stale);
    expect(pages).toEqual([[first, third], [third, fourth], [fifth]]);
    const union = pages.flat();
    expect([...new Set(union)]).toEqual([first, third, fourth, fifth]);
    expect(union).not.toContain(second);
    expect(duplicates(union)).toEqual([third]);

    expect(await boundariesNow()).toEqual([first, fourth]);
    const fresh = (await sitemapPages(PAGE_SIZE)).flat().map((entry) => entry.jobId);
    expect(fresh).toEqual([first, third, fourth, fifth]);
    expect(duplicates(fresh)).toEqual([]);
  });

  it("the boundary's own job left: the page from that key is the next two jobs after it", async () => {
    const [first, , third, fourth, fifth] = await seedFive();
    expect(await boundariesNow()).toEqual([first, third, fifth]);

    await withdraw(third);

    expect(await pagesFrom([third])).toEqual([[fourth, fifth]]);
  });

  it("a job that joined the first window: the stale boundaries miss the job it pushed out of that window; boundaries read again reach all six without a duplicate", async () => {
    const id = (n: number) => `00000000-0000-4000-8000-0000000000${String(n).padStart(2, "0")}`;
    const [first, second, third, fourth, fifth] = [10, 20, 30, 40, 50].map(id) as [
      string,
      string,
      string,
      string,
      string,
    ];
    for (const jobId of [third, first, fifth, second, fourth]) {
      await seedJob({ id: jobId, permission: AN_HOUR_AHEAD });
    }
    const stale = await boundariesNow();
    expect(stale).toEqual([first, third, fifth]);

    const joined = await seedJob({ id: id(15), permission: AN_HOUR_AHEAD });
    expect(joined).toBe(id(15));

    const pages = await pagesFrom(stale);
    expect(pages).toEqual([[first, joined], [third, fourth], [fifth]]);
    expect(pages.flat()).not.toContain(second);

    expect(await boundariesNow()).toEqual([first, second, fourth]);
    const fresh = (await sitemapPages(PAGE_SIZE)).flat().map((entry) => entry.jobId);
    expect(fresh).toEqual([first, joined, second, third, fourth, fifth]);
    expect(duplicates(fresh)).toEqual([]);
  });
});

describe("sitemap set reads — expiry and reopening (AC4)", () => {
  const wholePage = () =>
    listPublicJobSitemapPage(t.db, {
      fromJobId: "00000000-0000-4000-8000-000000000000",
      limit: 5000,
    });
  const listed = async () => (await wholePage()).map((entry) => entry.jobId);

  it("the deadline at the instant and one second before are off the page; an hour ahead is on it — the DB clock, no worker", async () => {
    await seedJob({ permission: { validThrough: "statement_timestamp() - interval '1 second'" } });
    await seedJob({ permission: { validThrough: "statement_timestamp()" } });
    const ahead = await seedJob({
      permission: { validThrough: "statement_timestamp() + interval '1 hour'" },
    });
    expect(await listed()).toEqual([ahead]);
  });

  it("a close is gone on the next read, a reopen is back, a withdrawal is gone", async () => {
    const jobId = await seedJob({ requisition: "open" });
    expect(await listed()).toEqual([jobId]);
    await t.db.execute(sql`UPDATE requisitions SET state = 'closed' WHERE job_id = ${jobId}`);
    expect(await listed()).toEqual([]);
    expect(await listPublicJobSitemapBoundaries(t.db, { pageSize: 5000 })).toEqual([]);
    await t.db.execute(sql`UPDATE requisitions SET state = 'open' WHERE job_id = ${jobId}`);
    expect(await listed()).toEqual([jobId]);
    expect(await listPublicJobSitemapBoundaries(t.db, { pageSize: 5000 })).toEqual([jobId]);
    await t.db.execute(
      sql`UPDATE job_external_publications SET mode = 'market-only', version = 2, stop_reason = 'withdrawn' WHERE job_id = ${jobId}`,
    );
    expect(await listed()).toEqual([]);
  });
});

/** The statutory publish items in full: the market publish gate judges them. */
const READY_TO_PUBLISH: JobPosting = {
  ...READY,
  schemaVersion: JOB_POSTING_VERSION,
  employmentType: "FULL_TIME",
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
  materialRequirements: [{ kind: "resume", stage: "match", necessity: "required" }],
  laborConditions: {
    placeOfWork: "5F Discovery Building, 1-1-1 Roppongi, Minato, Tokyo",
    placeOfWorkChangeScope: "Company-designated offices",
    workScopeChange: "Duties assigned by the company",
    contractPeriod: { type: "indefinite" },
    probation: { exists: true, detail: "Three months with unchanged terms" },
    workingHours: { start: "09:00", end: "18:00", breakMinutes: 60, overtime: true },
    socialInsurance: ["health_insurance", "employees_pension"],
    smokingPolicy: { measures: "no_smoking_indoors" },
  },
} as JobPosting;

/** Millisecond truncation of a microsecond UTC ISO instant — `to_char`'s `MS` truncates too. */
const toMs = (instant: string | null | undefined) =>
  instant?.replace(/(\.\d{3})\d*Z$/, "$1Z") ?? null;

describe("sitemap set reads — lastmod is content_updated_at and nothing else moves it (AC5)", () => {
  it("the grant's content_updated_at; unchanged by reads and a confidentiality flip; advanced by a save to the new content_updated_at", async () => {
    const fixture = await seedExternalPublication(t);
    const context = { organizationId: fixture.org };
    // The fixture's staff person stays able to write the job once it is confidential (ADR-0149).
    const viewer = { side: "staff" as const, personId: fixture.staff.id };
    const { jobId } = await createJobPosting(t.db, context, { posting: READY_TO_PUBLISH });
    await publishJobPosting(t.db, context, viewer, { jobId, expectedVersion: 1 });
    const granted = await grantJobExternalPublication(
      t.db,
      publicationReference(fixture, "ui"),
      grantInput(fixture, { jobId, expectedPostingVersion: 1 }),
    );
    const page = async () =>
      (await listPublicJobSitemapPage(t.db, { fromJobId: jobId, limit: 1 }))[0];
    const stored = async () =>
      (
        (
          await t.db.execute<{ at: string | null }>(
            sql`SELECT to_char(content_updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at
              FROM job_external_publications WHERE job_id = ${jobId}`,
          )
        ).rows[0] as { at: string | null }
      ).at;

    const first = await page();
    expect(first?.jobId).toBe(jobId);
    expect(first?.lastmod).toMatch(ISO_MS);
    expect(first?.lastmod).toBe(toMs(granted.permission.contentUpdatedAt));
    expect(first?.lastmod).toBe(await stored());

    // Reads move nothing: the face, the boundaries, the page itself.
    await getPublicJobFace(t.db, jobId);
    await listPublicJobSitemapBoundaries(t.db, { pageSize: 5000 });
    await page();
    expect((await page())?.lastmod).toBe(first?.lastmod);

    // A confidentiality flip (ADR-0149) is a staff-side fact: no outbox event, no lastmod.
    // The staff member may flip it as the job's owner, seated by the publication above.
    await setJobAssigneeOnly(t.db, context, {
      jobId,
      assigneeOnly: true,
      actorPersonId: fixture.staff.id,
    });
    expect((await page())?.lastmod).toBe(first?.lastmod);
    expect((await page())?.jobId).toBe(jobId);

    // A save of the public body is an `updated` event: lastmod is the new content_updated_at.
    await saveJobPosting(t.db, context, viewer, {
      jobId,
      expectedVersion: 1,
      posting: { ...READY_TO_PUBLISH, description: `${READY_TO_PUBLISH.description} Update.` },
    });
    const saved = await page();
    expect(saved?.lastmod).toBe(await stored());
    expect(saved?.lastmod).not.toBe(first?.lastmod);
    expect(new Date(saved?.lastmod ?? 0).getTime()).toBeGreaterThan(
      new Date(first?.lastmod ?? 0).getTime(),
    );
  });

  it("a grant that predates the ledger (content_updated_at NULL) states no lastmod", async () => {
    const jobId = await seedJob();
    const [entry] = await readOnly((tx) =>
      listPublicJobSitemapPage(tx, { fromJobId: jobId, limit: 1 }),
    );
    expect(entry).toEqual({ jobId, publicPath: publicJobPath(jobId), lastmod: null });
  });
});

/** Every page of the index at `limit`, walked by offset until a page is empty. */
async function indexPages(
  limit: number,
  tx?: Transaction,
): Promise<{ pages: string[][]; totals: number[] }> {
  const pages: string[][] = [];
  const totals: number[] = [];
  for (let offset = 0; ; offset += limit) {
    const page = await listPublicJobIndexPage(tx ?? t.db, { offset, limit });
    totals.push(page.total);
    if (page.items.length === 0) return { pages, totals };
    pages.push(page.items.map((item) => item.jobId));
  }
}

/** An ISO 8601 instant with an offset as microseconds since the epoch — `Date` alone stops at milliseconds. */
function micros(iso: string): bigint {
  const fraction = iso.match(/\.(\d+)/)?.[1] ?? "";
  const whole = Date.parse(iso.replace(/\.\d+/, ""));
  return BigInt(whole) * 1000n + BigInt(fraction.padEnd(6, "0").slice(0, 6));
}

/** Listing order: newest instant first, ties broken by id descending. */
function listingOrder(rows: { id: string; at: bigint }[]): string[] {
  return [...rows]
    .sort((a, b) => (a.at === b.at ? (a.id < b.id ? 1 : -1) : a.at < b.at ? 1 : -1))
    .map((row) => row.id);
}

describe("index page read — set identity with the sitemap and the one judgement", () => {
  it("returns exactly the public arm's models: the union of its pages equals the union of the sitemap's pages, whatever the page size, the total is the public set's size, and the read writes nothing", async () => {
    // Every arm of the matrix, twice over where the arm has two causes.
    const seeds: Seed[] = [
      {},
      { requisition: "open" },
      { assigneeOnly: true },
      { requisition: "closed" },
      { requisition: "filled" },
      { requisition: "on_hold" },
      { published: false },
      { permission: "withdrawn" },
      { permission: "none" },
      { permission: "market-only" },
      { permission: { validThrough: "statement_timestamp() - interval '1 second'" } },
      { posting: NO_ADDRESS },
      { versions: 0 },
      { posting: { not: "a posting" } },
    ];
    const ids = await Promise.all(seeds.map((seed) => seedJob(seed)));
    const expected = new Set(await publicIds(ids));
    expect(expected.size).toBe(3);
    const sitemapUnion = new Set((await sitemapPages(2)).flat().map((entry) => entry.jobId));
    expect(sitemapUnion).toEqual(expected);
    for (const limit of [1, 2, 3, 50]) {
      const { pages, totals } = await readOnly((tx) => indexPages(limit, tx));
      const union = pages.flat();
      expect(new Set(union), `limit ${limit}`).toEqual(expected);
      expect(union.length, `limit ${limit}`).toBe(expected.size);
      expect(new Set(totals), `limit ${limit}`).toEqual(new Set([3]));
    }
    // Each item is the same model the by-id read serves, with the pinned key set.
    const page = await listPublicJobIndexPage(t.db, { offset: 0, limit: 50 });
    expect(Object.keys(page).sort()).toEqual(["items", "total"]);
    expect(page.items).toHaveLength(3);
    for (const item of page.items) {
      expect(item).toEqual(await getPublicJobPublication(t.db, item.jobId));
      expect(Object.keys(item).sort()).toEqual([...PUBLIC_JOB_PUBLICATION_FIELDS].sort());
    }
  });

  it("an empty eligible set is one empty page with a total of zero", async () => {
    await seedJob({ permission: "withdrawn" });
    await seedJob({ requisition: "closed" });
    expect(await listPublicJobIndexPage(t.db, { offset: 0, limit: 20 })).toEqual({
      items: [],
      total: 0,
    });
  });
});

describe("index page read — order, offset and total", () => {
  it("45 public jobs: offset 0 is 20 items, offset 40 is 5, offset 60 is none — the total is 45 on every page, newest listing first, no duplicate and no gap across pages", async () => {
    // 45 rows over 15 distinct instants, three rows each: every instant is a
    // tie the id breaks, and ties straddle both page boundaries (20 and 40).
    const rows: { id: string; at: bigint }[] = [];
    for (let index = 0; index < 45; index += 1) {
      const day = String(1 + (index % 15)).padStart(2, "0");
      const originalPublishedAt = `2026-08-${day}T00:00:00+09:00`;
      rows.push({ id: await seedJob({ originalPublishedAt }), at: micros(originalPublishedAt) });
    }
    const expected = listingOrder(rows);
    const first = await readOnly((tx) => listPublicJobIndexPage(tx, { offset: 0, limit: 20 }));
    expect(first.total).toBe(45);
    expect(first.items.map((item) => item.jobId)).toEqual(expected.slice(0, 20));
    const second = await listPublicJobIndexPage(t.db, { offset: 20, limit: 20 });
    expect(second.total).toBe(45);
    expect(second.items.map((item) => item.jobId)).toEqual(expected.slice(20, 40));
    const third = await listPublicJobIndexPage(t.db, { offset: 40, limit: 20 });
    expect(third.total).toBe(45);
    expect(third.items.map((item) => item.jobId)).toEqual(expected.slice(40));
    expect(third.items).toHaveLength(5);
    expect(await listPublicJobIndexPage(t.db, { offset: 60, limit: 20 })).toEqual({
      items: [],
      total: 45,
    });
    // At the boundary itself: an offset equal to the total is past the set.
    expect(await listPublicJobIndexPage(t.db, { offset: 45, limit: 20 })).toEqual({
      items: [],
      total: 45,
    });
    const union = [first, second, third].flatMap((page) => page.items.map((item) => item.jobId));
    expect(new Set(union).size).toBe(45);
    expect(union).toEqual(expected);
  });

  it("two rows twelve microseconds apart keep their order, and the pages at every limit are contiguous", async () => {
    const days = [
      "2026-09-03T00:00:00+09:00",
      "2026-09-01T00:00:00+09:00",
      "2026-09-02T00:00:00+09:00",
      "2026-09-02T00:00:00+09:00",
      "2026-08-30T12:34:56.789012+09:00",
      "2026-08-30T12:34:56.789000+09:00",
    ];
    const rows = await Promise.all(
      days.map(async (originalPublishedAt) => ({
        id: await seedJob({ originalPublishedAt }),
        at: micros(originalPublishedAt),
      })),
    );
    const expected = listingOrder(rows);
    expect((await readOnly((tx) => indexPages(50, tx))).pages).toEqual([expected]);
    expect((await indexPages(2)).pages).toEqual([
      expected.slice(0, 2),
      expected.slice(2, 4),
      expected.slice(4, 6),
    ]);
    expect((await indexPages(1)).pages).toEqual(expected.map((id) => [id]));
    expect((await indexPages(4)).pages).toEqual([expected.slice(0, 4), expected.slice(4)]);
  });
});

describe("index page read — the judgement decides the total and the pages", () => {
  it("rows the prelude lets through but the judgement calls absent are in neither the total nor a page: every page but the last holds exactly limit items", async () => {
    const a = await seedJob({ originalPublishedAt: "2026-09-07T00:00:00+09:00" });
    const noAddress = await seedJob({
      posting: NO_ADDRESS,
      originalPublishedAt: "2026-09-06T00:00:00+09:00",
    });
    const b = await seedJob({ originalPublishedAt: "2026-09-05T00:00:00+09:00" });
    const unreadable = await seedJob({
      posting: { title: 42 },
      originalPublishedAt: "2026-09-04T00:00:00+09:00",
    });
    const versionless = await seedJob({
      versions: 0,
      originalPublishedAt: "2026-09-03T00:00:00+09:00",
    });
    const c = await seedJob({ originalPublishedAt: "2026-09-02T00:00:00+09:00" });
    const d = await seedJob({ originalPublishedAt: "2026-09-01T00:00:00+09:00" });
    const e = await seedJob({ originalPublishedAt: "2026-08-31T00:00:00+09:00" });
    // Outside the prelude altogether: neither counted nor listed.
    await seedJob({ requisition: "filled", originalPublishedAt: "2026-09-08T00:00:00+09:00" });
    await seedJob({ requisition: "closed", originalPublishedAt: "2026-09-08T00:00:00+09:00" });
    await seedJob({ requisition: "on_hold", originalPublishedAt: "2026-09-08T00:00:00+09:00" });
    await seedJob({ published: false, originalPublishedAt: "2026-09-08T00:00:00+09:00" });
    await seedJob({ permission: "withdrawn" });
    await seedJob({ permission: "none" });
    await seedJob({
      permission: { validThrough: "statement_timestamp()" },
      originalPublishedAt: "2026-09-08T00:00:00+09:00",
    });
    // The three absent rows DO pass the prelude — each is a sitemap boundary.
    const boundaries = await listPublicJobSitemapBoundaries(t.db, { pageSize: 1 });
    for (const id of [noAddress, unreadable, versionless]) expect(boundaries).toContain(id);
    expect(boundaries).toHaveLength(8);

    const { pages, totals } = await indexPages(2);
    expect(pages).toEqual([[a, b], [c, d], [e]]);
    expect(new Set(totals)).toEqual(new Set([5]));
    expect((await indexPages(3)).pages).toEqual([
      [a, b, c],
      [d, e],
    ]);
  });
});

describe("index page read — the input's bounds", () => {
  it("a negative or non-integer offset and a non-positive or non-integer limit are RangeErrors", async () => {
    await seedJob();
    for (const offset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(
        listPublicJobIndexPage(t.db, { offset, limit: 2 }),
        String(offset),
      ).rejects.toBeInstanceOf(RangeError);
    }
    for (const limit of [0, -1, 1.5, Number.NaN]) {
      await expect(
        listPublicJobIndexPage(t.db, { offset: 0, limit }),
        String(limit),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });
});
