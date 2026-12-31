import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { PUBLIC_JOBS_INDEX_PAGE_SIZE, type PublicJobsIndexBody } from "../public-jobs.server";
import { loader } from "./public-jobs";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The index's loader against a real database: forty-one listed jobs page as
 * twenty, twenty and one by `?page=N`, newest listing first, each page
 * carrying the total and its own canonical; a page that is not a number or
 * is below 1 is the first page, a page past the end the last one, and an old
 * `?cursor=` URL the first page — never a 404 or a redirect; a set the
 * judgement emptied is the empty body with a total of zero.
 */

let t: TestDb;
let previousUrl: string | undefined;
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

beforeAll(async () => {
  t = await createTestDb();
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
  org = first(await t.db.insert(organizations).values({ name: "owner" }).returning()).id;
});

/**
 * A listed job whose listing day is `daysAgo` days back — distinct days, so
 * the order is the days'. `absent` seeds a job the SQL prelude lets through
 * but the judgement drops (no address: short of the readiness items).
 */
async function seedListed(
  daysAgo: number,
  title = READY.title,
  shape: "public" | "absent" = "public",
): Promise<string> {
  const posting = JSON.stringify(
    shape === "absent"
      ? { ...READY, title, hiringOrganization: { name: READY.hiringOrganization.name } }
      : { ...READY, title },
  );
  const [row] = (
    await t.db.execute<{
      id: string;
    }>(sql`INSERT INTO jobs (organization_id, title, posting, published_at)
      VALUES (${org}, ${title}, ${posting}::jsonb, statement_timestamp() - interval '400 days') RETURNING id`)
  ).rows;
  const jobId = (row as { id: string }).id;
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${org}, ${jobId}, 1, ${posting}::jsonb)`);
  await t.db.execute(sql`INSERT INTO job_external_publications
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
    VALUES (${jobId}, ${org}, 'indexable', 1, 1,
      '2026-09-01T00:00:00+09:00'::timestamptz - make_interval(days => ${daysAgo}::int),
      statement_timestamp() + interval '30 days')`);
  return jobId;
}

/** The loader through the i18n middleware, the way the framework composes it (English by header). */
async function load(search = ""): Promise<PublicJobsIndexBody> {
  const request = new Request(`http://localhost/public/jobs${search}`, {
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await (
    i18nextMiddleware as unknown as (
      args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
  )({ request, context, params: {} }, async () => {
    result = await loader({ request, params: {}, context } as never);
    return undefined;
  });
  return result as PublicJobsIndexBody;
}

function expectNothingElseOfPosting(page3: PublicJobsIndexBody) {
  const json = JSON.stringify(page3.items[0]);
  expect(page3.items[0]?.organizationName).toBe(READY.hiringOrganization.name);
  for (const absent of [READY.contact.email, READY.hiringOrganization.address, "validThrough"]) {
    expect(json, absent).not.toContain(absent);
  }
}

describe("public-jobs loader — numbered pages over a real set", () => {
  it("forty-one listed jobs are three pages of 20, 20 and 1, newest listing first, each page its own canonical", async () => {
    expect(PUBLIC_JOBS_INDEX_PAGE_SIZE).toBe(20);
    const ids: string[] = [];
    for (let n = 0; n < 41; n += 1) ids.push(await seedListed(n, `Job ${n}`));
    const page1 = await load();
    expect(page1).toMatchObject({ page: 1, total: 41, pageSize: 20 });
    expect(page1.items.map((item) => item.jobId)).toEqual(ids.slice(0, 20));
    expect(page1.items[0]?.title).toBe("Job 0");
    expect(page1.canonicalUrl).toBe("http://localhost/public/jobs");
    expect(page1.head).toEqual({
      title: "Jobs currently listed — matchwire",
      description: "The jobs now recruiting that companies chose to list on the internet.",
    });

    const page2 = await load("?page=2");
    expect(page2).toMatchObject({ page: 2, total: 41, pageSize: 20 });
    expect(page2.items.map((item) => item.jobId)).toEqual(ids.slice(20, 40));
    expect(page2.items[0]?.title).toBe("Job 20");
    expect(page2.canonicalUrl).toBe("http://localhost/public/jobs?page=2");

    const page3 = await load("?page=3");
    expect(page3).toMatchObject({ page: 3, total: 41, pageSize: 20 });
    expect(page3.items.map((item) => item.jobId)).toEqual(ids.slice(40));
    expect(page3.canonicalUrl).toBe("http://localhost/public/jobs?page=3");
    // The card carries the two names and the four facts, nothing else of the posting.
    expectNothingElseOfPosting(page3);
  });

  it("a page that is not a number, is below 1 or is 1 is the first page under the bare canonical; any other parameter beside it is not carried", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 41; n += 1) ids.push(await seedListed(n));
    const bare = await load();
    for (const search of [
      "?page=abc",
      "?page=0",
      "?page=-3",
      "?page=1",
      "?page=",
      "?utm_source=x",
      "?page=1&utm_source=x",
    ]) {
      const page = await load(search);
      expect(page, search).toEqual(bare);
      expect(page.canonicalUrl, search).toBe("http://localhost/public/jobs");
    }
    const second = await load("?page=2&utm_source=x");
    expect(second.canonicalUrl).toBe("http://localhost/public/jobs?page=2");
    expect(second.items.map((item) => item.jobId)).toEqual(ids.slice(20, 40));
  });

  it("a page past the end is the last page, under the last page's canonical — never a 404, a redirect or an empty list", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 41; n += 1) ids.push(await seedListed(n));
    const last = await load("?page=3");
    for (const search of ["?page=4", "?page=99", "?page=99999999999999999999"]) {
      const page = await load(search);
      expect(page, search).toEqual(last);
      expect(page.page, search).toBe(3);
      expect(page.canonicalUrl, search).toBe("http://localhost/public/jobs?page=3");
      expect(page.items.map((item) => item.jobId)).toEqual(ids.slice(40));
    }
  });

  it("an old cursor URL is the first page: the parameter is not read, so no value of it is a 404 or a 302", async () => {
    await seedListed(0);
    const bare = await load();
    const minted = Buffer.from(
      JSON.stringify({
        originalPublishedAt: "2000-01-01 00:00:00+00",
        id: "00000000-0000-4000-8000-000000000000",
      }),
      "utf8",
    ).toString("base64url");
    for (const cursor of ["bogus", "", "e30", minted]) {
      const page = await load(`?cursor=${cursor}`);
      expect(page, cursor).toEqual(bare);
      expect(page.canonicalUrl, cursor).toBe("http://localhost/public/jobs");
    }
  });

  it("exactly twenty jobs are one page: the total is twenty and page 2 is page 1", async () => {
    for (let n = 0; n < 20; n += 1) await seedListed(n);
    const page = await load();
    expect(page.items).toHaveLength(20);
    expect(page).toMatchObject({ page: 1, total: 20, pageSize: 20 });
    expect(await load("?page=2")).toEqual(page);
  });

  it("a set of only absent rows is the empty body with a total of zero, on every page asked for", async () => {
    for (let n = 0; n < 21; n += 1) await seedListed(n, `Missing ${n}`, "absent");
    const empty = await load();
    expect(empty).toMatchObject({ items: [], page: 1, total: 0, pageSize: 20 });
    expect(empty.canonicalUrl).toBe("http://localhost/public/jobs");
    expect(await load("?page=2")).toEqual(empty);
    await truncateAll(t.db);
    expect(await load()).toEqual(empty);
  });

  it("the same HTML body regardless of cookies: a cookie-bearing request reads no session and gets the same page", async () => {
    await seedListed(0);
    const bare = await load();
    const request = new Request("http://localhost/public/jobs", {
      headers: { "accept-language": "en", cookie: "mw_session=forged; other=1" },
    });
    const context = new RouterContextProvider();
    let result: unknown;
    await (
      i18nextMiddleware as unknown as (
        args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
        next: () => Promise<unknown>,
      ) => Promise<unknown>
    )({ request, context, params: {} }, async () => {
      result = await loader({ request, params: {}, context } as never);
      return undefined;
    });
    expect(result).toEqual(bare);
  });
});
