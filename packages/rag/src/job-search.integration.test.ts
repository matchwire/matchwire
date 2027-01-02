import { createHash } from "node:crypto";
import {
  impressions,
  jobs,
  organizationKnownNames,
  organizations,
  renameOrganization,
} from "@matchwire/db";
import {
  createTestDb,
  first,
  setRecruitmentForTest,
  STOPPED_STATES,
  type TestDb,
  truncateAll,
} from "@matchwire/db/testing";
import {
  type JobPosting,
  jobPostingSchema,
  jobSearchHitSchema,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { asc, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  JOB_SEARCH_COMPANY_NAME_LANE,
  JOB_SEARCH_RANKER_VERSION,
  searchJobsForViewer,
} from "./job-search";
import { reindexJob } from "./reindex";

/**
 * Exercises the job-level free-word search seam against a real database with
 * a deterministic, keyless embedding seam.
 */

const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

/** Deterministic unit vector on a text-derived axis (identical text → aligned). */
function embeddingFor(text: string): number[] {
  let hash = 0;
  for (const char of text) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  const vector = new Array<number>(1536).fill(0);
  vector[hash % 1536] = 1;
  return vector;
}

const fakeEmbedder = {
  embed: async (texts: string[]): Promise<number[][]> => texts.map(embeddingFor),
};

/**
 * A query embedder returning a fixed mixture of text axes, so chunk
 * similarities are graded (weight / mixture norm) instead of binary — the
 * knob that makes best-chunk and ordering assertions meaningful.
 */
function mixtureEmbedder(weights: Record<string, number>) {
  const vector = new Array<number>(1536).fill(0);
  for (const [text, weight] of Object.entries(weights)) {
    const axis = embeddingFor(text);
    for (let i = 0; i < 1536; i += 1) vector[i] = (vector[i] ?? 0) + weight * (axis[i] ?? 0);
  }
  return { embed: async (texts: string[]): Promise<number[][]> => texts.map(() => vector) };
}

function norm(weights: Record<string, number>): number {
  return Math.sqrt(Object.values(weights).reduce((sum, weight) => sum + weight * weight, 0));
}

function posting(description: string, overrides: Partial<JobPosting> = {}): JobPosting {
  return jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Role",
    description,
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });
}

let t: TestDb;
let organizationId: string;

beforeAll(async () => {
  t = await createTestDb();
});
afterAll(async () => {
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "organization" }).returning(),
  ).id;
});

async function seedJob(
  doc: JobPosting,
  options: { organization?: string; published?: boolean } = {},
) {
  const organization = options.organization ?? organizationId;
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organization,
        title: doc.title,
        posting: doc,
        publishedAt: (options.published ?? true) ? new Date() : null,
      })
      .returning(),
  );
  await reindexJob(t.db, { organizationId: organization, jobId: job.id }, fakeEmbedder);
  return job;
}

async function storedImpressions() {
  return await t.db.select().from(impressions).orderBy(asc(impressions.rank));
}

describe("published-only visibility (the market is the whole install)", () => {
  it("never returns a draft or an unpublished-after-indexing job, and DOES return another employer's published job", async () => {
    const text = "Build the data platform with Python.";
    const visible = await seedJob(posting(text));
    // Draft: zero chunks (reindex treats it as a missing owner).
    await seedJob(posting(text), { published: false });
    // Unpublished AFTER indexing: chunks still present, publishedAt null. The
    // chunk query leaves it out, and so does the filter at load time.
    const stale = await seedJob(posting(text));
    await t.db.update(jobs).set({ publishedAt: null }).where(eq(jobs.id, stale.id));
    // Candidates can see published postings across organizations.
    const otherOrg = first(
      await t.db.insert(organizations).values({ name: "other organization" }).returning(),
    ).id;
    const otherEmployers = await seedJob(posting(text), { organization: otherOrg });

    const hits = await searchJobsForViewer(
      t.db,
      { query: text, viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );

    expect(new Set(hits.map((hit) => hit.jobId))).toEqual(new Set([visible.id, otherEmployers.id]));
    // The draft and the unpublished-after-indexing job stay out.
    expect(hits.map((hit) => hit.jobId)).not.toContain(stale.id);
    expect(hits[0]?.snippet).toBe(text);
    for (const hit of hits) expect(jobSearchHitSchema.parse(hit)).toEqual(hit);
    expect(new Set((await storedImpressions()).map((row) => row.itemRef))).toEqual(
      new Set([visible.id, otherEmployers.id]),
    );
  });
});

describe("the organization exclusion on the candidate face", () => {
  it.each(["dense", "name"])("filters the %s lane before the cut", async (lane) => {
    const text = "Build the data platform with Python.";
    const company = first(
      await t.db.insert(organizations).values({ name: "River Works" }).returning(),
    );
    const firstJob = await seedJob(posting(text), { organization: company.id });
    const secondJob = await seedJob(posting(text), { organization: company.id });
    const query = lane === "dense" ? text : "River Works";
    const input = { query, viewerToken: VIEWER, limit: 1 };
    const deps = { embed: fakeEmbedder.embed };
    const [before] = await searchJobsForViewer(t.db, input, {
      ...deps,
      recordImpressions: async () => undefined,
    });
    if (before === undefined) throw new Error("missing first result");
    const sibling = before.jobId === firstJob.id ? secondJob : firstJob;
    const after = await searchJobsForViewer(
      t.db,
      { ...input, isOrganizationExcluded: async () => new Set([before.jobId]) },
      deps,
    );
    expect(after.map((hit) => hit.jobId)).toEqual([sibling.id]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([sibling.id]);
  });

  it("drops an excluded organization's postings from the dense lane and the company-name lane, logs only what it returns, asks each organization once, and reads today's set with no answer handed in", async () => {
    const text = "Build the data platform with Python.";
    const visible = await seedJob(posting(text));
    const excludedOrg = first(
      await t.db.insert(organizations).values({ name: "Paused Ltd." }).returning(),
    ).id;
    const hidden = await seedJob(posting(text), { organization: excludedOrg });
    const asked: string[] = [];
    const isOrganizationExcluded = async (organizationId: string) => {
      asked.push(organizationId);
      return organizationId === excludedOrg;
    };

    const dense = await searchJobsForViewer(
      t.db,
      { query: text, viewerToken: VIEWER, isOrganizationExcluded },
      { embed: fakeEmbedder.embed },
    );
    expect(dense.map((hit) => hit.jobId)).toEqual([visible.id]);
    expect(new Set(asked)).toEqual(new Set([organizationId, excludedOrg]));
    expect(asked).toHaveLength(2);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([visible.id]);

    // The company-name lane: the excluded company's own name finds nothing
    // and logs nothing.
    asked.length = 0;
    const lane = await searchJobsForViewer(
      t.db,
      { query: "Paused Ltd.", viewerToken: VIEWER, isOrganizationExcluded },
      { embed: fakeEmbedder.embed },
    );
    expect(lane).toEqual([]);
    expect(asked).toEqual([excludedOrg]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([visible.id]);

    // No answer handed in: today's read, both employers.
    const everyone = await searchJobsForViewer(
      t.db,
      { query: text, viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );
    expect(new Set(everyone.map((hit) => hit.jobId))).toEqual(new Set([visible.id, hidden.id]));
  });
});

describe("a job that stopped recruiting", () => {
  const text = "Build the data platform with Python.";
  const find = async (query: string, limit = 10) =>
    (
      await searchJobsForViewer(
        t.db,
        { query, viewerToken: VIEWER, limit },
        { embed: fakeEmbedder.embed },
      )
    ).map((hit) => hit.jobId);

  it("is found neither by words nor by the company's name, is not logged, and is found again once reopened", async () => {
    const job = await seedJob(posting(text));
    for (const state of STOPPED_STATES) {
      await setRecruitmentForTest(t.db, { organizationId, jobId: job.id }, state);
      expect(await find(text), state).toEqual([]);
      expect(await find("organization"), state).toEqual([]);
    }
    expect(await storedImpressions()).toEqual([]);

    await setRecruitmentForTest(t.db, { organizationId, jobId: job.id }, "open");
    expect(await find(text)).toEqual([job.id]);
    expect(await find("organization")).toEqual([job.id]);
  });

  it("takes no place from an open job: words and the company's name find the open one behind a pool's worth of stopped ones", async () => {
    const open = await seedJob(posting("Run the data platform."));
    // One hit asked for is a pool of ten, filled here by stopped jobs that are
    // newer and nearer to the words than the open one.
    for (let i = 0; i < 10; i += 1) {
      const stopped = await seedJob(posting(text));
      await setRecruitmentForTest(t.db, { organizationId, jobId: stopped.id }, "closed");
    }
    expect(await find("organization", 1)).toEqual([open.id]);
    const byWords = await searchJobsForViewer(
      t.db,
      { query: text, viewerToken: VIEWER, limit: 1 },
      mixtureEmbedder({ [text]: 1, "Run the data platform.": 0.5 }),
    );
    expect(byWords.map((hit) => hit.jobId)).toEqual([open.id]);
  });
});

describe("keyed posting loading", () => {
  it("a organization containing an invalid-posting job that never matches the query still searches successfully", async () => {
    const text = "Searchable job posting.";
    const match = await seedJob(posting(text));
    // Raw-seeded schema-violating posting, never reindexed → zero chunks →
    // never ranked, so the keyed fetch, which would throw on it, never reads it.
    await t.db.insert(jobs).values({
      organizationId: organizationId,
      title: "Broken row",
      posting: { broken: true } as never,
      publishedAt: new Date(),
    });

    const hits = await searchJobsForViewer(
      t.db,
      { query: text, viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([match.id]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([match.id]);
  });
});

describe("owner dedupe", () => {
  it("refreshes a generated title after indexing and keeps a quotation and both ranks", async () => {
    const titleHit = await seedJob(posting("Maintain office printers."));
    const quote = "Build new tools at matchwire.";
    const bodyHit = await seedJob(posting(quote, { title: "Platform" }));
    const weights = { "Role @ matchwire": 0.8, [quote]: 0.3 };
    await renameOrganization(t.db, { organizationId }, { name: "River Works" });
    const hits = await searchJobsForViewer(
      t.db,
      { query: "tools", viewerToken: VIEWER },
      { embed: mixtureEmbedder(weights).embed },
    );
    expect(hits.map((hit) => hit.jobId)).toEqual([titleHit.id, bodyHit.id]);
    expect(hits.map((hit) => hit.job.hiringOrganization.name)).toEqual([
      "River Works",
      "River Works",
    ]);
    expect(hits.map((hit) => hit.snippet)).toEqual(["Role @ River Works", quote]);
    expect(hits[0]?.score).toBeCloseTo(0.8 / norm(weights), 5);
    expect(hits[1]?.score).toBeCloseTo(0.3 / norm(weights), 5);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([
      titleHit.id,
      bodyHit.id,
    ]);
  });

  it("a job with multiple matching chunks appears once, scored by its best chunk with that chunk's snippet", async () => {
    const descriptionA = "Own the realtime ingestion pipeline.";
    const skillA = "Kafka streaming";
    const descriptionB = "Maintain the nightly batch window.";
    const jobA = await seedJob(posting(descriptionA, { skills: [skillA] }));
    const jobB = await seedJob(posting(descriptionB));
    const weights = { [descriptionA]: 0.8, [skillA]: 0.5, [descriptionB]: 0.3 };

    const hits = await searchJobsForViewer(
      t.db,
      { query: "realtime kafka", viewerToken: VIEWER },
      { embed: mixtureEmbedder(weights).embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([jobA.id, jobB.id]);
    // Job A matched on BOTH its description (0.8) and skills (0.5) chunks:
    // one hit, best-chunk score, best chunk's text as snippet.
    expect(hits[0]?.score).toBeCloseTo(0.8 / norm(weights), 5);
    expect(hits[0]?.snippet).toBe(descriptionA);
    expect(hits[1]?.score).toBeCloseTo(0.3 / norm(weights), 5);
    expect(hits[1]?.snippet).toBe(descriptionB);
  });
});

describe("facets filter before the cut", () => {
  const d1 = "Contractor platform role.";
  const d2 = "Untyped employment role.";
  const d3 = "Full time platform role.";
  const weights = { [d1]: 0.9, [d2]: 0.7, [d3]: 0.5 };

  async function seedFacetJobs() {
    const contractor = await seedJob(posting(d1, { employmentType: "CONTRACTOR" }));
    const untyped = await seedJob(posting(d2));
    const fullTime = await seedJob(posting(d3, { employmentType: "FULL_TIME" }));
    return { contractor, untyped, fullTime };
  }

  it("non-matching and missing-field jobs are absent; a matching job beyond the unfiltered top-N still ranks", async () => {
    const { contractor, fullTime } = await seedFacetJobs();
    const embed = mixtureEmbedder(weights).embed;

    const unfiltered = await searchJobsForViewer(
      t.db,
      { query: "platform", viewerToken: VIEWER, limit: 1 },
      { embed },
    );
    expect(unfiltered.map((hit) => hit.jobId)).toEqual([contractor.id]);

    const filtered = await searchJobsForViewer(
      t.db,
      {
        query: "platform",
        viewerToken: VIEWER,
        limit: 1,
        facets: { employmentType: ["FULL_TIME"] },
      },
      { embed },
    );
    // The FULL_TIME job ranks 3rd unfiltered (beyond limit 1), yet returns:
    // facets apply BEFORE the cut. The untyped job (missing field) is excluded.
    expect(filtered.map((hit) => hit.jobId)).toEqual([fullTime.id]);
  });

  it("the logged set is byte-identical to the returned (facet-filtered) set", async () => {
    const { fullTime } = await seedFacetJobs();

    const hits = await searchJobsForViewer(
      t.db,
      { query: "platform", viewerToken: VIEWER, facets: { employmentType: ["FULL_TIME"] } },
      { embed: mixtureEmbedder(weights).embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([fullTime.id]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([fullTime.id]);
  });

  it("conjoins location and salary facets, retaining undisclosed pay and excluding below-bound pay", async () => {
    const tokyoWellPaid = await seedJob(
      posting("Tokyo well paid.", {
        jobLocation: "JP-13",
        baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
      }),
    );
    await seedJob(
      posting("Osaka well paid.", {
        jobLocation: "JP-27",
        baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
      }),
    );
    await seedJob(
      posting("Tokyo underpaid.", {
        jobLocation: "JP-13",
        baseSalary: { currency: "JPY", min: 4_000_000, max: 5_000_000, unit: "YEAR" },
      }),
    );
    // Undisclosed pay carries no comparable value and remains eligible.
    const tokyoUndisclosed = await seedJob(
      posting("Tokyo pay undisclosed.", { jobLocation: "JP-13" }),
    );
    const embed = mixtureEmbedder({
      "Tokyo well paid.": 0.5,
      "Osaka well paid.": 0.5,
      "Tokyo underpaid.": 0.5,
      "Tokyo pay undisclosed.": 0.5,
    }).embed;

    const hits = await searchJobsForViewer(
      t.db,
      {
        query: "well paid tokyo",
        viewerToken: VIEWER,
        facets: { jobLocation: ["JP-13"], minBaseSalary: { currency: "JPY", min: 8_000_000 } },
      },
      { embed },
    );

    // Equal scores → jobId tiebreak (ascending), so a sorted set compare.
    const expected = [tokyoWellPaid.id, tokyoUndisclosed.id].sort((a, b) => a.localeCompare(b));
    expect(hits.map((hit) => hit.jobId)).toEqual(expected);
  });

  it("preserves country locations and minBaseSalaries through the effective-frame projection", async () => {
    const tokyo = await seedJob(
      posting("Tokyo country reach.", {
        jobLocation: "JP-13",
        baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" },
      }),
    );
    // Inside the JP country entry but below the JPY row → excluded.
    await seedJob(
      posting("Osaka underpaid.", {
        jobLocation: "JP-27",
        baseSalary: { currency: "JPY", min: 4_000_000, max: 4_500_000, unit: "YEAR" },
      }),
    );
    // USD posting reaching its row, but outside JP → excluded by location.
    await seedJob(
      posting("California well paid.", {
        jobLocation: "US-CA",
        baseSalary: { currency: "USD", min: 150_000, unit: "YEAR" },
      }),
    );
    const embed = mixtureEmbedder({
      "Tokyo country reach.": 0.5,
      "Osaka underpaid.": 0.5,
      "California well paid.": 0.5,
    }).embed;

    const hits = await searchJobsForViewer(
      t.db,
      {
        query: "well paid",
        viewerToken: VIEWER,
        facets: {
          jobLocation: ["JP"],
          minBaseSalaries: [
            { currency: "JPY", min: 5_000_000 },
            { currency: "USD", min: 100_000 },
          ],
        },
      },
      { embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([tokyo.id]);
  });
});

describe("impressions at the return boundary", () => {
  it("writes exactly one correct row per returned hit, one shared setHash, contiguous ranks", async () => {
    const dA = "Impression subject A.";
    const dB = "Impression subject B.";
    const jobA = await seedJob(posting(dA));
    const jobB = await seedJob(posting(dB));

    const hits = await searchJobsForViewer(
      t.db,
      { query: "impressions", viewerToken: VIEWER, surface: "test:job-search" },
      { embed: mixtureEmbedder({ [dA]: 0.9, [dB]: 0.6 }).embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([jobA.id, jobB.id]);
    const rows = await storedImpressions();
    expect(rows).toHaveLength(2);
    const expectedHash = createHash("sha256")
      .update(hits.map((hit) => hit.jobId).join("\n"))
      .digest("hex");
    rows.forEach((row, index) => {
      expect(row.viewerToken).toBe(VIEWER);
      expect(row.itemKind).toBe("job");
      expect(row.itemRef).toBe(hits[index]?.jobId);
      expect(row.surface).toBe("test:job-search");
      expect(row.rank).toBe(index);
      expect(row.setHash).toBe(expectedHash);
      expect(row.rankerVersion).toBe(JOB_SEARCH_RANKER_VERSION);
      expect(row.score).toBeCloseTo(hits[index]?.score ?? Number.NaN, 5);
      expect(row.provenance).toBe("observed");
      expect(row.organizationId).toBe(organizationId);
    });
  });

  it("defaults the surface to job-search and the limit to 10", async () => {
    await seedJob(posting("Default surface subject."));

    const hits = await searchJobsForViewer(
      t.db,
      { query: "Default surface subject.", viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );

    expect(hits).toHaveLength(1);
    expect((await storedImpressions())[0]?.surface).toBe("job-search");
  });

  it("an empty result set logs nothing and returns []", async () => {
    await seedJob(posting("Nothing shares this axis."));

    const hits = await searchJobsForViewer(
      t.db,
      { query: "orthogonal query text", viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );

    expect(hits).toEqual([]);
    expect(await storedImpressions()).toHaveLength(0);
  });

  it("a failing impressions write fails the whole call and persists nothing (exposure-or-fail)", async () => {
    const text = "Exposure or fail subject.";
    await seedJob(posting(text));

    await expect(
      searchJobsForViewer(
        t.db,
        { query: text, viewerToken: VIEWER },
        {
          embed: fakeEmbedder.embed,
          recordImpressions: async () => {
            throw new Error("impressions unavailable");
          },
        },
      ),
    ).rejects.toThrow("impressions unavailable");
    expect(await storedImpressions()).toHaveLength(0);
  });
});

describe("company-name lane", () => {
  const RANKER = "job-search:company-name+dense-owner:3";

  async function seedCompany(name: string, ...knownNames: string[]): Promise<string> {
    const id = first(await t.db.insert(organizations).values({ name }).returning()).id;
    for (const known of knownNames) {
      await t.db.insert(organizationKnownNames).values({ organizationId: id, name: known });
    }
    return id;
  }

  /** A published posting of `organization` with an explicit publication instant (the lane's order key). */
  async function seedCompanyJob(
    organization: string,
    doc: JobPosting,
    publishedAt: Date | null,
  ): Promise<string> {
    const job = first(
      await t.db
        .insert(jobs)
        .values({ organizationId: organization, title: doc.title, posting: doc, publishedAt })
        .returning(),
    );
    await reindexJob(t.db, { organizationId: organization, jobId: job.id }, fakeEmbedder);
    return job.id;
  }

  const jan = new Date(Date.UTC(2026, 0, 1));
  const feb = new Date(Date.UTC(2026, 1, 1));
  const mar = new Date(Date.UTC(2026, 2, 1));

  it("an official-name query puts that company's published postings first, newest first, with an embedding the dense lane cannot match; drafts stay out", async () => {
    const hoge = await seedCompany("株式会社Hoge");
    const older = await seedCompanyJob(hoge, posting("Older Hoge role."), jan);
    const newer = await seedCompanyJob(hoge, posting("Newer Hoge role."), feb);
    await seedCompanyJob(hoge, posting("Draft Hoge role."), null);
    await seedJob(posting("Unrelated employer role."));

    // The hash-axis embedder aligns only identical texts: no chunk is the
    // query, so the dense lane sees nothing — the name lane alone finds them.
    const hits = await searchJobsForViewer(
      t.db,
      { query: "株式会社Hoge", viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([newer, older]);
    for (const hit of hits) {
      expect(hit.score).toBe(1);
      expect(hit.snippet).toBe("株式会社Hoge");
      expect(hit.matchedName).toBeUndefined();
      expect(jobSearchHitSchema.parse(hit)).toEqual(hit);
    }
    const rows = await storedImpressions();
    expect(rows.map((row) => row.itemRef)).toEqual([newer, older]);
    expect(rows.map((row) => row.rank)).toEqual([0, 1]);
    expect(new Set(rows.map((row) => row.setHash)).size).toBe(1);
    for (const row of rows) {
      expect(row.rankerVersion).toBe(RANKER);
      expect(row.context).toEqual({ lane: JOB_SEARCH_COMPANY_NAME_LANE });
      expect(row.score).toBe(1);
    }
  });

  it("a declared-name hit carries matchedName and that name as snippet; an official-name hit never does, even when a declared name also matches", async () => {
    const mac = await seedCompany("Golden Arches", "Mac");
    const macJob = await seedCompanyJob(mac, posting("Crew role."), jan);
    const hoge = await seedCompany("株式会社Hoge", "Hoge Labs");
    const hogeJob = await seedCompanyJob(hoge, posting("Hoge role."), jan);

    const viaKnown = await searchJobsForViewer(
      t.db,
      { query: "Mac", viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );
    expect(viaKnown).toHaveLength(1);
    expect(viaKnown[0]).toMatchObject({
      jobId: macJob,
      score: 1,
      snippet: "Mac",
      matchedName: "Mac",
    });

    const viaOfficial = await searchJobsForViewer(
      t.db,
      { query: "Hoge", viewerToken: VIEWER },
      { embed: fakeEmbedder.embed },
    );
    expect(viaOfficial.map((hit) => hit.jobId)).toEqual([hogeJob]);
    expect(viaOfficial[0]?.snippet).toBe("株式会社Hoge");
    expect(viaOfficial[0]?.matchedName).toBeUndefined();
  });

  it("a job both lanes reach appears once, in the lane partition; the dense partition keeps its own order after it and logs no lane context", async () => {
    const hoge = await seedCompany("株式会社Hoge");
    const descA = "Hoge platform role.";
    const descC = "Other employer platform role.";
    const descD = "Another employer platform role.";
    const jobA = await seedCompanyJob(hoge, posting(descA), jan);
    const jobB = await seedCompanyJob(hoge, posting("Hoge quiet role."), feb);
    const jobC = await seedJob(posting(descC));
    const jobD = await seedJob(posting(descD));
    const weights = { [descA]: 0.9, [descC]: 0.5, [descD]: 0.3 };

    const hits = await searchJobsForViewer(
      t.db,
      { query: "Hoge", viewerToken: VIEWER },
      { embed: mixtureEmbedder(weights).embed },
    );

    // Lane: B (newer) then A; dense would rank A first, but A already sits
    // in the lane, so the dense partition is C then D in cosine order.
    expect(hits.map((hit) => hit.jobId)).toEqual([jobB, jobA, jobC.id, jobD.id]);
    expect(hits.slice(0, 2).map((hit) => hit.score)).toEqual([1, 1]);
    expect(hits[2]?.score).toBeCloseTo(0.5 / norm(weights), 5);
    expect(hits[2]?.snippet).toBe(descC);
    expect(hits[3]?.score).toBeCloseTo(0.3 / norm(weights), 5);
    const rows = await storedImpressions();
    expect(rows.map((row) => row.rank)).toEqual([0, 1, 2, 3]);
    expect(new Set(rows.map((row) => row.setHash)).size).toBe(1);
    expect(rows.map((row) => row.context)).toEqual([
      { lane: JOB_SEARCH_COMPANY_NAME_LANE },
      { lane: JOB_SEARCH_COMPANY_NAME_LANE },
      null,
      null,
    ]);
  });

  it("facets narrow the lane partition before the cut and the log", async () => {
    const hoge = await seedCompany("株式会社Hoge");
    const fullTime = await seedCompanyJob(
      hoge,
      posting("Hoge full time.", { employmentType: "FULL_TIME" }),
      jan,
    );
    await seedCompanyJob(hoge, posting("Hoge contractor.", { employmentType: "CONTRACTOR" }), feb);

    const hits = await searchJobsForViewer(
      t.db,
      { query: "Hoge", viewerToken: VIEWER, facets: { employmentType: ["FULL_TIME"] } },
      { embed: fakeEmbedder.embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([fullTime]);
    expect((await storedImpressions()).map((row) => row.itemRef)).toEqual([fullTime]);
  });

  it("a query naming no company is the dense-only result — same set, same order, no lane marks — under the new ranker id", async () => {
    await seedCompany("株式会社Hoge");
    const dA = "Lane-silent subject A.";
    const dB = "Lane-silent subject B.";
    const jobA = await seedJob(posting(dA));
    const jobB = await seedJob(posting(dB));

    const hits = await searchJobsForViewer(
      t.db,
      { query: "lane silent", viewerToken: VIEWER },
      { embed: mixtureEmbedder({ [dA]: 0.9, [dB]: 0.6 }).embed },
    );

    expect(hits.map((hit) => hit.jobId)).toEqual([jobA.id, jobB.id]);
    for (const hit of hits) {
      expect(hit.score).toBeLessThan(1);
      expect(hit.matchedName).toBeUndefined();
    }
    const rows = await storedImpressions();
    expect(rows.map((row) => row.context)).toEqual([null, null]);
    expect(rows.map((row) => row.rankerVersion)).toEqual([RANKER, RANKER]);
    expect(JOB_SEARCH_RANKER_VERSION).toBe(RANKER);
  });

  describe("the lane fires only on a certain match of the whole query", () => {
    it("a bare legal form is the dense-only result — same set, same order, no lane marks — while companies carrying the word hold newer postings", async () => {
      const tokyo = await seedCompany("東京株式会社");
      const hoge = await seedCompany("株式会社Hoge");
      await seedCompanyJob(tokyo, posting("Tokyo newest role."), mar);
      await seedCompanyJob(hoge, posting("Hoge newest role."), mar);
      const dA = "Legal-form-only subject A.";
      const dB = "Legal-form-only subject B.";
      const jobA = await seedJob(posting(dA));
      const jobB = await seedJob(posting(dB));

      const hits = await searchJobsForViewer(
        t.db,
        { query: "株式会社", viewerToken: VIEWER },
        { embed: mixtureEmbedder({ [dA]: 0.9, [dB]: 0.6 }).embed },
      );

      expect(hits.map((hit) => hit.jobId)).toEqual([jobA.id, jobB.id]);
      for (const hit of hits) {
        expect(hit.score).toBeLessThan(1);
        expect(hit.matchedName).toBeUndefined();
      }
      const rows = await storedImpressions();
      expect(rows.map((row) => row.context)).toEqual([null, null]);
      expect(rows.map((row) => row.rankerVersion)).toEqual([RANKER, RANKER]);
    });
  });
});
