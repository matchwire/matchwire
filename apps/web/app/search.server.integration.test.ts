import {
  closeDb,
  countPublishedJobsInFrame,
  getDb,
  impressions,
  JOB_BROWSE_RANKER_VERSION,
  jobs,
  occupations,
  organizations,
  persons,
  recordInterest,
  saveCompanyProfile,
  upsertOccupationVocabulary,
} from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { reindexJob, reindexPerson } from "@matchwire/rag";
import { eq } from "drizzle-orm";
import {
  candidateProfileSchema,
  COMPANY_PROFILE_VERSION,
  SUPPORTED_LOCALES,
  frameFromProfile,
  jobPostingSchema,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryEmbeddingMemo, queryEmbeddingMemo } from "./query-embedding-memo.server";
import { effectiveConditions, parseSearchOverlay, type SavedConditions } from "./search-params";
import { loadPausedOrganizations, restoreCommunityEdition } from "./testing/paused-organizations";
import { loadCandidatePostingView, loadDiscovery, resolveBandOccupations } from "./search.server";

/**
 * With a real database (ADR-0056): the default view and
 * conditions rail count through the same frame and choke point, and the browse
 * page logs exactly the rows it exposes under the frame-recency ranker.
 */

/** The default view's effective conditions for a saved resume (no URL overlay). */
function defaultEffective(resume: Parameters<typeof frameFromProfile>[0]) {
  const frame = frameFromProfile(resume);
  const saved: SavedConditions = {
    occupationIds: frame.occupations,
    locations: frame.locations,
    salaryRows: frame.salaryRows,
    officeFrequency: undefined,
    employmentTypes: [],
  };
  const overlay = parseSearchOverlay(new URLSearchParams());
  if (overlay === null) throw new Error("unreachable");
  return effectiveConditions(saved, overlay);
}

const SHARED_TEXT = "Builds resilient data platforms with TypeScript.";

const resumeDoc = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Candidate", summary: SHARED_TEXT },
  skills: [{ name: "TypeScript" }],
  // Work experience satisfies the readiness check.
  work: [{ name: "Acme", position: "Engineer" }],
  // The eligibility seam gates on desired locations too.
  desiredLocations: ["JP"],
});

const postingDoc = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Platform Engineer",
  description: SHARED_TEXT,
  hiringOrganization: { name: "matchwire" },
  jobLocation: "JP-13",
  skills: ["TypeScript"],
});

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

let t: TestDb;
let previousUrl: string | undefined;
let organizationId: string;

const context = () => ({ organizationId });

/** The number a seeded ESCO occupation received — what a stored reference carries. */
const idOf = async (escoUri: string) =>
  first(
    await t.db
      .select({ id: occupations.id })
      .from(occupations)
      .where(eq(occupations.escoUri, escoUri)),
  ).id;

beforeAll(async () => {
  t = await createTestDb();
  // Point the web tier's getDb() at the cloned test database.
  previousUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = t.url;
  await closeDb();
});
afterAll(async () => {
  await closeDb();
  if (previousUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = previousUrl;
  await t.drop();
});
beforeEach(async () => {
  await truncateAll(t.db);
  organizationId = first(
    await t.db.insert(organizations).values({ name: "Organization" }).returning(),
  ).id;
});

async function seedPerson(options: { index?: boolean } = {}) {
  const person = first(
    await t.db.insert(persons).values({ name: "Candidate", resume: resumeDoc }).returning(),
  );
  if (options.index ?? true) {
    await reindexPerson(t.db, { personId: person.id }, fakeEmbedder);
  }
  return person;
}

async function seedPublishedJob(options: { index?: boolean } = {}) {
  const job = first(
    await t.db
      .insert(jobs)
      .values({
        organizationId: organizationId,
        title: postingDoc.title,
        posting: postingDoc,
        publishedAt: new Date(),
      })
      .returning(),
  );
  if (options.index ?? true) {
    await reindexJob(t.db, { organizationId, jobId: job.id }, fakeEmbedder);
  }
  return job;
}

describe("loadDiscovery count consistency and one-to-one exposure", () => {
  it("default-view count === conditions-rail count (same choke, same frame), and the browse page logs exactly its rows under browse:frame-recency:1", async () => {
    // A profile with a real frame: location JP-13 + JPY 5,000,000 or more.
    const framedResume = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Candidate", summary: SHARED_TEXT },
      desiredLocations: ["JP-13"],
      desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
    });
    const person = first(
      await t.db.insert(persons).values({ name: "Candidate", resume: framedResume }).returning(),
    );
    // In frame: Tokyo, well paid. Out of frame: Osaka. Draft: never.
    const inFrame = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: "In Frame",
          posting: jobPostingSchema.parse({
            ...postingDoc,
            title: "In Frame",
            jobLocation: "JP-13",
            baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" },
          }),
          publishedAt: new Date(),
        })
        .returning(),
    );
    await t.db.insert(jobs).values({
      organizationId: organizationId,
      title: "Out of Frame",
      posting: jobPostingSchema.parse({
        ...postingDoc,
        title: "Out of Frame",
        jobLocation: "JP-27",
        baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" },
      }),
      publishedAt: new Date(Date.now() - 60_000),
    });
    await t.db.insert(jobs).values({
      organizationId: organizationId,
      title: "Draft",
      posting: jobPostingSchema.parse({ ...postingDoc, title: "Draft" }),
      publishedAt: null,
    });

    const effective = defaultEffective(framedResume);
    const data = await loadDiscovery({
      personId: person.id,
      query: "",
      effective,
      lens: "browse",
    });
    // Cross-check the conditions rail count: the SAME choke over the SAME frame.
    const railCount = await countPublishedJobsInFrame(getDb(), frameFromProfile(framedResume));
    expect(data?.count.total).toBe(railCount.total);
    expect(data?.count.total).toBe(1);
    expect(data?.browse?.rows.map((row) => row.jobId)).toEqual([inFrame.id]);
    expect(data?.browse?.total).toBe(1);

    // Exposure 1:1: exactly the page's rows, frame-recency ranker (ADR-0072).
    const browseRows = (await t.db.select().from(impressions)).filter(
      (row) => row.surface === "web:job-browse",
    );
    expect(browseRows.map((row) => row.itemRef)).toEqual([inFrame.id]);
    expect(browseRows.map((row) => row.rankerVersion)).toEqual([JOB_BROWSE_RANKER_VERSION]);
  });
});

describe("loadDiscovery numbered pagination", () => {
  it("page 2 of 12 in-frame postings shows rows 11–12 and logs exactly those; past the end is the last page, below 1 the first", async () => {
    const framedResume = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Candidate", summary: SHARED_TEXT },
      desiredLocations: ["JP-13"],
      desiredSalaries: [{ currency: "JPY", min: 5_000_000, unit: "YEAR" }],
    });
    const person = first(
      await t.db.insert(persons).values({ name: "Candidate", resume: framedResume }).returning(),
    );
    const base = Date.now();
    const ids: string[] = [];
    for (let i = 0; i < 12; i += 1) {
      const job = first(
        await t.db
          .insert(jobs)
          .values({
            organizationId: organizationId,
            title: `In Frame ${i}`,
            posting: jobPostingSchema.parse({
              ...postingDoc,
              title: `In Frame ${i}`,
              jobLocation: "JP-13",
              baseSalary: { currency: "JPY", min: 6_000_000, unit: "YEAR" },
            }),
            publishedAt: new Date(base - i * 60_000),
          })
          .returning(),
      );
      ids.push(job.id);
    }
    const effective = defaultEffective(framedResume);
    const loggedRefs = async () =>
      (await t.db.select().from(impressions))
        .filter((row) => row.surface === "web:job-browse")
        .map((row) => row.itemRef)
        .sort();
    const load = (page: number) =>
      loadDiscovery({ personId: person.id, query: "", effective, page, lens: "browse" });

    const second = await load(2);
    expect(second?.page).toBe(2);
    expect(second?.browse?.total).toBe(12);
    expect(second?.browse?.rows.map((row) => row.jobId)).toEqual(ids.slice(10, 12));
    expect(await loggedRefs()).toEqual([...ids.slice(10, 12)].sort());

    const beyond = await load(99);
    expect(beyond?.page).toBe(2);
    expect(beyond?.browse?.rows.map((row) => row.jobId)).toEqual(ids.slice(10, 12));
    expect(await loggedRefs()).toEqual([...ids.slice(10, 12), ...ids.slice(10, 12)].sort());

    const below = await load(0);
    expect(below?.page).toBe(1);
    expect(below?.browse?.rows.map((row) => row.jobId)).toEqual(ids.slice(0, 10));
  });
});

describe("loadDiscovery employment type override", () => {
  /** The loader's exact composition: saved conditions ⊕ a URL overlay string. */
  function effectiveWith(resume: Parameters<typeof frameFromProfile>[0], search: string) {
    const frame = frameFromProfile(resume);
    const saved: SavedConditions = {
      occupationIds: frame.occupations,
      locations: frame.locations,
      salaryRows: frame.salaryRows,
      officeFrequency: undefined,
      employmentTypes: [],
    };
    const overlay = parseSearchOverlay(new URLSearchParams(search));
    if (overlay === null) throw new Error("unreachable");
    return effectiveConditions(saved, overlay);
  }

  it("emp=<type> filters browsing, the frame count and logged rows together, with no restriction when omitted or cleared", async () => {
    const person = await seedPerson({ index: false });
    const fullTime = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Full-time job",
          posting: jobPostingSchema.parse({
            ...postingDoc,
            title: "Full-time job",
            employmentType: "FULL_TIME",
          }),
          publishedAt: new Date(),
        })
        .returning(),
    );
    const contractor = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: "Contract job",
          posting: jobPostingSchema.parse({
            ...postingDoc,
            title: "Contract job",
            employmentType: "CONTRACTOR",
          }),
          publishedAt: new Date(Date.now() - 60_000),
        })
        .returning(),
    );
    const browseRefs = async () =>
      (await t.db.select().from(impressions))
        .filter((row) => row.surface === "web:job-browse")
        .map((row) => row.itemRef);

    // emp absent: no employment filter — both types, newest first.
    const absent = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: effectiveWith(resumeDoc, ""),
      lens: "browse",
    });
    expect(absent?.browse?.rows.map((row) => row.jobId)).toEqual([fullTime.id, contractor.id]);
    expect(await browseRefs()).toEqual([fullTime.id, contractor.id]);

    // Explicit clear `emp=` answers the SAME unrestricted result as absent.
    const cleared = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: effectiveWith(resumeDoc, "emp="),
      lens: "browse",
    });
    expect(cleared?.browse?.rows.map((row) => row.jobId)).toEqual(
      absent?.browse?.rows.map((row) => row.jobId),
    );

    // emp override: only that type is returned, and ONLY that row is logged
    // (exposure 1:1 — the page's rows and the impression set are the same).
    const before = await browseRefs();
    const narrowed = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: effectiveWith(resumeDoc, "emp=CONTRACTOR"),
      lens: "browse",
    });
    expect(narrowed?.browse?.rows.map((row) => row.jobId)).toEqual([contractor.id]);
    expect(narrowed?.browse?.total).toBe(1);
    expect((await browseRefs()).slice(before.length)).toEqual([contractor.id]);
    // The frame counts employment: the rail's number and the list's total are one number.
    expect(absent?.count.total).toBe(2);
    expect(narrowed?.count.total).toBe(1);
    expect(narrowed?.count.total).toBe(narrowed?.browse?.total);
    // The chip options stay the corpus GROUP BY — count annotations only.
    expect(narrowed?.employmentOptions).toEqual([
      { value: "FULL_TIME", count: 1 },
      { value: "CONTRACTOR", count: 1 },
    ]);
  });
});

describe("loadDiscovery reads the free-word query's embedding through the memo", () => {
  /** An embedder that answers like the index's and counts what it is asked. */
  function countingEmbedder() {
    const asked: string[][] = [];
    const embed = async (texts: string[]): Promise<number[][]> => {
      asked.push(texts);
      return texts.map(embeddingFor);
    };
    return { asked, embed };
  }
  const searchRows = async () =>
    (await t.db.select().from(impressions)).filter((row) => row.surface === "web:job-search")
      .length;
  const read = (personId: string, deps?: Parameters<typeof loadDiscovery>[1]) =>
    loadDiscovery(
      { personId, query: SHARED_TEXT, effective: defaultEffective(resumeDoc), lens: "browse" },
      deps,
    );

  it("two reads of one person's query ask the embedder once and both return the hit", async () => {
    const person = await seedPerson();
    const job = await seedPublishedJob();
    const { asked, embed } = countingEmbedder();
    const queryEmbeddings = new QueryEmbeddingMemo({ embed });

    const first = await read(person.id, { queryEmbeddings });
    const second = await read(person.id, { queryEmbeddings });

    expect(asked).toEqual([[SHARED_TEXT]]);
    expect(first?.search).toMatchObject({ hits: [{ jobId: job.id }] });
    expect(second?.search).toEqual(first?.search);
  });

  it("a read answered from the memo returns and logs what a read without the memo does", async () => {
    const person = await seedPerson();
    const job = await seedPublishedJob();
    const { embed } = countingEmbedder();

    // Without the memo: every read asks the embedder.
    const direct = { forPerson: () => embed };
    await read(person.id, { queryEmbeddings: direct });
    const rowsBefore = await searchRows();
    const withoutMemo = await read(person.id, { queryEmbeddings: direct });
    const loggedWithoutMemo = (await searchRows()) - rowsBefore;

    // Through the memo: the second read is answered from it.
    const queryEmbeddings = new QueryEmbeddingMemo({ embed });
    await read(person.id, { queryEmbeddings });
    const rowsBeforeHit = await searchRows();
    const fromMemo = await read(person.id, { queryEmbeddings });
    const loggedFromMemo = (await searchRows()) - rowsBeforeHit;

    // The read without the memo found the posting and logged it, so the two
    // comparisons below are not between two empty reads.
    expect(withoutMemo?.search).toMatchObject({ hits: [{ jobId: job.id }] });
    expect(loggedWithoutMemo).toBeGreaterThan(0);
    expect(fromMemo?.search).toEqual(withoutMemo?.search);
    expect(loggedFromMemo).toBe(loggedWithoutMemo);
  });

  it("with no memo handed in, the read goes through this process's memo for that person", async () => {
    const person = await seedPerson();
    const job = await seedPublishedJob();
    const { asked, embed } = countingEmbedder();
    const forPerson = vi.spyOn(queryEmbeddingMemo, "forPerson").mockReturnValue(embed);
    try {
      const data = await read(person.id);

      expect(forPerson).toHaveBeenCalledWith(person.id);
      expect(asked).toEqual([[SHARED_TEXT]]);
      expect(data?.search).toMatchObject({ hits: [{ jobId: job.id }] });
    } finally {
      forPerson.mockRestore();
    }
  });
});

describe("loadDiscovery interests lens", () => {
  it("loads interests once for the count, saved state and list, while lens=interests ignores the frame and skips search, browsing and impression logging", async () => {
    const person = await seedPerson({ index: false });
    const job = await seedPublishedJob({ index: false });
    await recordInterest(getDb(), context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "saved",
      personToken: person.subjectToken,
      jobId: job.id,
    });
    await recordInterest(getDb(), context(), {
      actorToken: person.subjectToken,
      direction: "person_to_job",
      kind: "interested",
      personToken: person.subjectToken,
      jobId: job.id,
    });

    // Browse lens: the SAME read rides along with the browse page.
    const browseData = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "browse",
    });
    expect(browseData?.interests.map((entry) => entry.jobId)).toEqual([job.id]);
    // The lens row adopts the stronger fact, but the save toggle still needs
    // the independently folded weak state to avoid appending a duplicate save.
    expect(browseData?.interests[0]?.kind).toBe("interested");
    expect(browseData?.savedJobIds).toEqual([job.id]);
    expect(browseData?.browse).toBeDefined();

    // Interests lens: record list only — no browse page, no free-word seam,
    // and NO browse exposure logged (1:1 — nothing shown, nothing logged).
    const before = (await t.db.select().from(impressions)).filter(
      (row) => row.surface === "web:job-browse",
    ).length;
    const lensData = await loadDiscovery({
      personId: person.id,
      query: "Ignored free text",
      effective: defaultEffective(resumeDoc),
      lens: "interests",
    });
    expect(lensData?.interests.map((entry) => entry.jobId)).toEqual([job.id]);
    expect(lensData?.browse).toBeUndefined();
    expect(lensData?.search).toBeUndefined();
    expect(lensData?.count).toBeDefined(); // The count card remains visible in this lens.
    const after = (await t.db.select().from(impressions)).filter(
      (row) => row.surface === "web:job-browse",
    ).length;
    expect(after).toBe(before);

    // The interest read model is independent of the search frame by construction.
    const narrowResume = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Candidate", summary: SHARED_TEXT },
      desiredLocations: ["JP-47"],
      desiredSalaries: [{ currency: "JPY", min: 99_000_000, unit: "YEAR" }],
    });
    const narrowed = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(narrowResume),
      lens: "interests",
    });
    expect(narrowed?.interests).toEqual(lensData?.interests);
    expect(narrowed?.count.total).toBe(0);
  });
});

describe("loadCandidatePostingView companyIntro", () => {
  it("reads the organization's company intro through the choke point (intro only)", async () => {
    const person = await seedPerson({ index: false });
    const job = await seedPublishedJob({ index: false });
    await saveCompanyProfile(t.db, context(), {
      profile: {
        schemaVersion: COMPANY_PROFILE_VERSION,
        intro: "Our small team simplifies order processing.",
        facts: [{ label: "Founded", value: "2019" }],
      },
    });

    const view = await loadCandidatePostingView(context(), {
      personId: person.id,
      jobId: job.id,
      locale: "ja",
    });
    expect(view?.companyIntro).toBe("Our small team simplifies order processing.");
  });

  it("carries the preference frame and lists other published jobs from the same organization", async () => {
    const person = await seedPerson({ index: false });
    const job = await seedPublishedJob({ index: false });
    // Another published posting (in otherJobs) + an unpublished draft (never).
    const other = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: organizationId,
          title: "Data Engineer",
          posting: jobPostingSchema.parse({ ...postingDoc, title: "Data Engineer" }),
          publishedAt: new Date(Date.now() - 60_000),
        })
        .returning(),
    );
    await t.db.insert(jobs).values({
      organizationId: organizationId,
      title: "Draft",
      posting: jobPostingSchema.parse({ ...postingDoc, title: "Draft" }),
      publishedAt: null,
    });

    const view = await loadCandidatePostingView(context(), {
      personId: person.id,
      jobId: job.id,
      locale: "ja",
    });
    expect(view?.otherJobs.map((row) => row.jobId)).toEqual([other.id]);
    expect(view?.publishedAt).toBeInstanceOf(Date);
    // The desired slice reads the person's stored resume — only the one
    // required location condition is stored, the rest stays empty.
    expect(view?.frameProfile).toEqual({ desiredLocations: ["JP"] });

    const otherView = await loadCandidatePostingView(context(), {
      personId: person.id,
      jobId: other.id,
      locale: "ja",
    });
    expect(otherView?.otherJobs.map((row) => row.jobId)).toEqual([job.id]);
  });

  it("another employer's posting opens, and its company face comes from THAT employer", async () => {
    const person = await seedPerson({ index: false });
    // The reader's own employer, with its own intro — the wrong answer if the
    // company face were read from the reader's context.
    await saveCompanyProfile(t.db, context(), {
      profile: { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Reader company profile" },
    });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Beta Ltd." }).returning(),
    ).id;
    const otherContext = { organizationId: otherOrganizationId };
    await saveCompanyProfile(t.db, otherContext, {
      profile: { schemaVersion: COMPANY_PROFILE_VERSION, intro: "Posting company profile" },
    });
    const theirJob = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: otherOrganizationId,
          title: "Platform Engineer",
          posting: jobPostingSchema.parse({ ...postingDoc, title: "Platform Engineer" }),
          publishedAt: new Date(),
        })
        .returning(),
    );
    const theirOther = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: otherOrganizationId,
          title: "Platform Engineer II",
          posting: jobPostingSchema.parse({ ...postingDoc, title: "Platform Engineer II" }),
          publishedAt: new Date(Date.now() - 60_000),
        })
        .returning(),
    );
    // The reader's own published posting: must NOT leak into "other open jobs
    // at this company", which is about the posting's employer.
    await seedPublishedJob({ index: false });

    const view = await loadCandidatePostingView(context(), {
      personId: person.id,
      jobId: theirJob.id,
      locale: "ja",
    });
    expect(view).not.toBeNull();
    expect(view?.posting.hiringOrganization.name).toBe("Beta Ltd.");
    expect(view?.companyIntro).toBe("Posting company profile");
    expect(view?.otherJobs.map((row) => row.jobId)).toEqual([theirOther.id]);
  });

  it("another employer's UNPUBLISHED posting is still one indistinguishable not-found", async () => {
    const person = await seedPerson({ index: false });
    const otherOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Gamma Ltd." }).returning(),
    ).id;
    const draft = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: otherOrganizationId,
          title: "Draft elsewhere",
          posting: jobPostingSchema.parse({ ...postingDoc, title: "Draft elsewhere" }),
          publishedAt: null,
        })
        .returning(),
    );
    expect(
      await loadCandidatePostingView(context(), {
        personId: person.id,
        jobId: draft.id,
        locale: "ja",
      }),
    ).toBeNull();
    expect(
      await loadCandidatePostingView(context(), {
        personId: person.id,
        jobId: "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
        locale: "ja",
      }),
    ).toBeNull();
  });

  it("companyIntro is null when the organization has no profile, and when the profile has no intro", async () => {
    const person = await seedPerson({ index: false });
    const job = await seedPublishedJob({ index: false });

    const noProfile = await loadCandidatePostingView(context(), {
      personId: person.id,
      jobId: job.id,
      locale: "ja",
    });
    expect(noProfile?.companyIntro).toBeNull();

    await saveCompanyProfile(t.db, context(), {
      profile: {
        schemaVersion: COMPANY_PROFILE_VERSION,
        facts: [{ label: "Founded", value: "2019" }],
      },
    });
    const noIntro = await loadCandidatePostingView(context(), {
      personId: person.id,
      jobId: job.id,
      locale: "ja",
    });
    expect(noIntro?.companyIntro).toBeNull();
  });
});

describe("loadDiscovery at zero — the stopped employer's postings leave the page and the count together", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  async function seedTwoEmployers(): Promise<{
    stoppedOrganizationId: string;
    own: string;
    stopped: string;
  }> {
    const stoppedOrganizationId = first(
      await t.db.insert(organizations).values({ name: "Paused Organization" }).returning(),
    ).id;
    const own = (await seedPublishedJob({ index: false })).id;
    const stopped = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId: stoppedOrganizationId,
          title: postingDoc.title,
          posting: postingDoc,
          publishedAt: new Date(Date.now() - 60_000),
        })
        .returning(),
    ).id;
    return { stoppedOrganizationId, own, stopped };
  }

  it("keeps a sibling in browse and text search, with one answer per request and only displayed impressions", async () => {
    const person = await seedPerson({ index: false });
    const open = await seedPublishedJob();
    const stopped = await seedPublishedJob();
    await t.db
      .update(jobs)
      .set({ posting: { ...postingDoc, employmentType: "FULL_TIME" } })
      .where(eq(jobs.organizationId, organizationId));
    const { asked } = await loadPausedOrganizations(() => false, [stopped.id]);
    const input = {
      personId: person.id,
      effective: defaultEffective(resumeDoc),
      lens: "browse" as const,
    };
    const browse = await loadDiscovery({ ...input, query: "" });
    expect(browse?.count.total).toBe(1);
    // The chips describe the published market before the frame and pause checks.
    expect(browse?.employmentOptions).toEqual([{ value: "FULL_TIME", count: 2 }]);
    expect(browse?.browse?.rows.map((row) => row.jobId)).toEqual([open.id]);
    expect(asked).toEqual([organizationId]);
    const search = await loadDiscovery(
      { ...input, query: SHARED_TEXT },
      { queryEmbeddings: { forPerson: () => fakeEmbedder.embed } },
    );
    expect(search?.count.total).toBe(1);
    expect(search?.search).toMatchObject({ hits: [{ jobId: open.id }] });
    expect(asked).toEqual([organizationId, organizationId]);
    expect((await t.db.select().from(impressions)).map((row) => row.itemRef)).toEqual([
      open.id,
      open.id,
    ]);
  });

  it("AC1: the page and the count drop the stopped employer's posting, the request asks the gate once per organization, the rows shown are the rows logged; with balance the next read is today's", async () => {
    const person = await seedPerson({ index: false });
    const { stoppedOrganizationId, own, stopped } = await seedTwoEmployers();
    const { asked } = await loadPausedOrganizations((id) => id === stoppedOrganizationId);

    const data = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "browse",
    });
    expect(data?.count.total).toBe(1);
    expect(data?.browse?.total).toBe(1);
    expect(data?.browse?.rows.map((row) => row.jobId)).toEqual([own]);
    expect(new Set(asked)).toEqual(new Set([organizationId, stoppedOrganizationId]));
    expect(asked).toHaveLength(2);
    const logged = (await t.db.select().from(impressions)).filter(
      (row) => row.surface === "web:job-browse",
    );
    expect(logged.map((row) => row.itemRef)).toEqual([own]);

    await loadPausedOrganizations(() => false);
    const back = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "browse",
    });
    expect(back?.count.total).toBe(2);
    expect(new Set(back?.browse?.rows.map((row) => row.jobId))).toEqual(new Set([own, stopped]));
  });

  it("AC3: the saved-interest lens keeps the stopped employer's row while the page and the count leave it out", async () => {
    const person = await seedPerson({ index: false });
    const { stoppedOrganizationId, stopped } = await seedTwoEmployers();
    await recordInterest(
      getDb(),
      { organizationId: stoppedOrganizationId },
      {
        actorToken: person.subjectToken,
        direction: "person_to_job",
        kind: "saved",
        personToken: person.subjectToken,
        jobId: stopped,
      },
    );
    const before = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "interests",
    });
    await loadPausedOrganizations((id) => id === stoppedOrganizationId);
    const lens = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "interests",
    });
    expect(lens?.interests).toEqual(before?.interests);
    expect(lens?.interests.map((entry) => entry.jobId)).toEqual([stopped]);
    expect(lens?.savedJobIds).toEqual([stopped]);
    expect(lens?.count.total).toBe(1);
    const browse = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "browse",
    });
    expect(browse?.interests).toEqual(before?.interests);
    expect(browse?.browse?.rows.map((row) => row.jobId)).not.toContain(stopped);
  });

  it("AC12: the community edition and a registered gate that accepts everyone read every row as with balance; the request still asks once per organization", async () => {
    const person = await seedPerson({ index: false });
    const { stoppedOrganizationId, own, stopped } = await seedTwoEmployers();
    const read = async () =>
      (
        await loadDiscovery({
          personId: person.id,
          query: "",
          effective: defaultEffective(resumeDoc),
          lens: "browse",
        })
      )?.browse?.rows.map((row) => row.jobId);
    // `edition-setup.ts` decided the community edition: no gate registered at all.
    expect(new Set(await read())).toEqual(new Set([own, stopped]));
    // A registered gate is asked — once per organization — and its "accept"
    // reads the same rows. Whether a real module skips its own derivation
    // while it has nothing to refuse for is pinned on its side.
    const { asked } = await loadPausedOrganizations(() => false);
    expect(new Set(await read())).toEqual(new Set([own, stopped]));
    expect(new Set(asked)).toEqual(new Set([organizationId, stoppedOrganizationId]));
    expect(asked).toHaveLength(2);
  });
});

describe("empty organization table", () => {
  it("returns empty discovery results on /search without errors when there are no organizations", async () => {
    // An install with no employers is an empty market, not a broken setup
    // (ADR-0070/ADR-0120): the reader carries no organization at all.
    await t.db.delete(organizations);
    const person = await seedPerson();

    const data = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "browse",
    });

    expect(data).not.toBeNull();
    expect(data?.count.total).toBe(0);
    expect(data?.browse?.rows).toEqual([]);
    // Nothing was shown, so nothing was logged — and no impression was filed
    // under a reader who owns nothing.
    expect(await t.db.select().from(impressions)).toEqual([]);
  });

  it("shows a new organization's jobs without further action from the candidate", async () => {
    await t.db.delete(organizations);
    const person = await seedPerson();
    const before = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "browse",
    });
    expect(before?.browse?.rows).toEqual([]);

    // A company arrives and publishes. The candidate's session, profile, and
    // conditions are untouched — nothing re-anchors, because nothing anchored.
    organizationId = first(
      await t.db.insert(organizations).values({ name: "Company added later" }).returning(),
    ).id;
    const job = await seedPublishedJob();

    const after = await loadDiscovery({
      personId: person.id,
      query: "",
      effective: defaultEffective(resumeDoc),
      lens: "browse",
    });
    expect(after?.count.total).toBe(1);
    expect(after?.browse?.rows.map((row) => row.jobId)).toEqual([job.id]);
    // Every browse exposure is attributed to the JOB's owner,
    // never to the reader — who owns nothing.
    const logged = await t.db.select().from(impressions);
    expect(logged.length).toBeGreaterThan(0);
    expect([...new Set(logged.map((row) => row.organizationId))]).toEqual([organizationId]);
  });
});

/**
 * The band's occupation names (AC-7): an overridden `occ` carries bare
 * numbers, and the loader resolves each viewer locale to its OWN vocabulary
 * column — zh-Hans and zh-Hant read their columns, never English.
 */
describe("resolveBandOccupations — the viewer's locale column", () => {
  const NAMES = {
    en: "site reliability engineer",
    ja: "サイト信頼性エンジニア",
    zhHans: "网站可靠性工程师",
    zhHant: "網站可靠性工程師",
  } as const;
  const COLUMN_OF = { en: "en", ja: "ja", "zh-Hans": "zhHans", "zh-Hant": "zhHant" } as const;

  async function seedSre(): Promise<string> {
    const escoUri = "http://data.europa.eu/esco/occupation/test-band-sre";
    await upsertOccupationVocabulary(t.db, {
      entries: [
        {
          escoUri,
          names: NAMES,
        },
      ],
    });
    return idOf(escoUri);
  }

  /** An overridden view whose `occ` names exactly `ids` over an empty saved frame. */
  function overriddenBy(ids: readonly string[]) {
    const overlay = parseSearchOverlay(new URLSearchParams(ids.map((id) => ["occ", id])));
    if (overlay === null) throw new Error("unreachable");
    return effectiveConditions(
      {
        occupationIds: [],
        locations: [],
        salaryRows: [],
        officeFrequency: undefined,
        employmentTypes: [],
      },
      overlay,
    );
  }

  it("each of the four locales gets its own column (zh-Hans / zh-Hant never fall to en)", async () => {
    const id = await seedSre();
    const effective = overriddenBy([id]);
    for (const locale of SUPPORTED_LOCALES) {
      const band = await resolveBandOccupations({ saved: [], effective, locale });
      expect(band, locale).toEqual([{ id, name: NAMES[COLUMN_OF[locale]] }]);
    }
  });

  it("the viewer's column outranks a saved entry's own name (D-119); a number the vocabulary does not know keeps the saved name, and one nothing names degrades to itself", async () => {
    const id = await seedSre();
    const unknownNamed = "00000000-0000-4000-8000-00000000fffe";
    const unknown = "00000000-0000-4000-8000-00000000ffff";
    const band = await resolveBandOccupations({
      saved: [
        { id, name: "Name when selected" },
        { id: unknownNamed, name: "Unknown occupation" },
      ],
      effective: overriddenBy([id, unknownNamed, unknown]),
      locale: "zh-Hant",
    });
    expect(band).toEqual([
      { id, name: NAMES.zhHant },
      { id: unknownNamed, name: "Unknown occupation" },
      { id: unknown, name: unknown },
    ]);
  });

  it("the default view (no override) shows the saved entries in the viewer's language", async () => {
    const id = await seedSre();
    const saved = [{ id, name: "Saved name" }];
    const overlay = parseSearchOverlay(new URLSearchParams());
    if (overlay === null) throw new Error("unreachable");
    const effective = effectiveConditions(
      {
        occupationIds: [id],
        locations: [],
        salaryRows: [],
        officeFrequency: undefined,
        employmentTypes: [],
      },
      overlay,
    );
    expect(await resolveBandOccupations({ saved, effective, locale: "zh-Hans" })).toEqual([
      { id, name: NAMES.zhHans },
    ]);
  });
});

/**
 * The posting view's two occupation sides (AC-5, AC-6): the posting's and the
 * person's references arrive with the VIEWER's column, whatever name either
 * document stored. A Traditional Chinese reader sees Traditional Chinese labels even on a Japanese posting.
 */
describe("loadCandidatePostingView — occupation names in the viewer's language", () => {
  it("fills posting.occupations and frameProfile.desiredOccupations with the zh-Hant column over the stored names", async () => {
    await upsertOccupationVocabulary(t.db, {
      entries: [
        {
          escoUri: "http://data.europa.eu/esco/occupation/test-view-sre",
          names: {
            en: "site reliability engineer",
            ja: "サイト信頼性エンジニア",
            zhHans: "网站可靠性工程师",
            zhHant: "網站可靠性工程師",
          },
        },
      ],
    });
    const sreId = await idOf("http://data.europa.eu/esco/occupation/test-view-sre");
    const ghost = "00000000-0000-4000-8000-00000000ffff";
    const person = first(
      await t.db
        .insert(persons)
        .values({
          name: "Candidate",
          resume: candidateProfileSchema.parse({
            ...resumeDoc,
            desiredOccupations: [{ id: sreId, name: "sre" }],
          }),
        })
        .returning(),
    );
    const job = first(
      await t.db
        .insert(jobs)
        .values({
          organizationId,
          title: postingDoc.title,
          posting: jobPostingSchema.parse({
            ...postingDoc,
            occupations: [
              { id: sreId, name: "ＳＲＥ" },
              { id: ghost, name: "Unknown occupation" },
            ],
          }),
          publishedAt: new Date(),
        })
        .returning(),
    );
    const view = await loadCandidatePostingView(context(), {
      personId: person.id,
      jobId: job.id,
      locale: "zh-Hant",
    });
    expect(view?.posting.occupations).toEqual([
      { id: sreId, name: "網站可靠性工程師" },
      { id: ghost, name: "Unknown occupation" },
    ]);
    expect(view?.frameProfile.desiredOccupations).toEqual([
      { id: sreId, name: "網站可靠性工程師" },
    ]);
  });
});
