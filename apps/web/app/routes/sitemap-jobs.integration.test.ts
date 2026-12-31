import { closeDb, organizations } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { publicJobUrl } from "../job-external-publication.server";
import { loader as indexLoader } from "./sitemap-jobs";
import { loader as pageLoader } from "./sitemap-jobs-page";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The two sitemap routes against a real database (AC8): the index's `<loc>`s
 * are the pages under the public origin — the request's own, or
 * `MW_PUBLIC_WEB_URL` when stated — and a page's `<loc>` is the public
 * page's canonical string for string with the truthful `<lastmod>`; every
 * ineligible arm is absent; a malformed key is one bodiless 404; POST is a
 * 405; no cookie is ever set; an empty set is an empty index and an empty
 * page.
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

const REQUEST_ORIGIN = "http://localhost:5173";
const STATED_ORIGIN = "https://app.example.test";
const CONTENT_UPDATED_AT = "2026-09-01T01:02:03.456Z";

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
  vi.stubEnv("MW_PUBLIC_WEB_URL", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
});

/** A permitted, market-published job with the given seat (`none` = no seat row) and delivery instant. */
async function seedJob(
  seat: "open" | "closed" | "on_hold" | "none",
  contentUpdatedAt: string | null,
): Promise<string> {
  const [row] = (
    await t.db.execute<{
      id: string;
    }>(sql`INSERT INTO jobs (organization_id, title, posting, published_at)
      VALUES (${org}, 'job', ${JSON.stringify(READY)}::jsonb, statement_timestamp() - interval '7 days') RETURNING id`)
  ).rows;
  const jobId = (row as { id: string }).id;
  await t.db.execute(sql`INSERT INTO job_versions (organization_id, job_id, version, posting)
    VALUES (${org}, ${jobId}, 1, ${JSON.stringify(READY)}::jsonb)`);
  await t.db.execute(sql`INSERT INTO job_external_publications
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through, content_updated_at)
    VALUES (${jobId}, ${org}, 'indexable', 1, 1, statement_timestamp() - interval '7 days', statement_timestamp() + interval '30 days', ${contentUpdatedAt}::timestamptz)`);
  if (seat !== "none") {
    await t.db.execute(
      sql`INSERT INTO requisitions (organization_id, job_id, state) VALUES (${org}, ${jobId}, ${seat})`,
    );
  }
  return jobId;
}

const parser = new XMLParser({
  ignoreAttributes: false,
  isArray: (name) => name === "sitemap" || name === "url",
});

async function readIndex(): Promise<{ response: Response; locs: string[] }> {
  const request = new Request(`${REQUEST_ORIGIN}/sitemap-jobs.xml`);
  const response = (await indexLoader({ request, params: {} } as never)) as Response;
  const xml = await response.text();
  expect(XMLValidator.validate(xml)).toBe(true);
  const root = parser.parse(xml).sitemapindex as { sitemap?: { loc: string }[] };
  return { response, locs: (root.sitemap ?? []).map((entry) => entry.loc) };
}

async function readPage(
  splat: string,
): Promise<{ response: Response; urls: Record<string, unknown>[] }> {
  const request = new Request(`${REQUEST_ORIGIN}/sitemap-jobs/${splat}`);
  const response = (await pageLoader({ request, params: { "*": splat } } as never)) as Response;
  const xml = await response.text();
  expect(XMLValidator.validate(xml)).toBe(true);
  const root = parser.parse(xml).urlset as { url?: Record<string, unknown>[] };
  return { response, urls: root.url ?? [] };
}

function expectXmlHeaders(response: Response): void {
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Type")).toBe("application/xml; charset=utf-8");
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Set-Cookie")).toBeNull();
}

describe("sitemap routes — the index and one page over a real set (AC8)", () => {
  it("the index lists one page per boundary under the request origin, or under MW_PUBLIC_WEB_URL when stated", async () => {
    const withInstant = await seedJob("open", CONTENT_UPDATED_AT);
    const withoutSeat = await seedJob("none", null);
    await seedJob("closed", CONTENT_UPDATED_AT);
    await seedJob("on_hold", CONTENT_UPDATED_AT);
    const [firstKey] = [withInstant, withoutSeat].sort();

    const unset = await readIndex();
    expectXmlHeaders(unset.response);
    expect(unset.locs).toEqual([`${REQUEST_ORIGIN}/sitemap-jobs/${firstKey}.xml`]);

    vi.stubEnv("MW_PUBLIC_WEB_URL", STATED_ORIGIN);
    const stated = await readIndex();
    expectXmlHeaders(stated.response);
    expect(stated.locs).toEqual([`${STATED_ORIGIN}/sitemap-jobs/${firstKey}.xml`]);
  });

  it("a page's <loc> is the public page's canonical string for string, <lastmod> is content_updated_at, and the closed and paused arms are absent", async () => {
    const withInstant = await seedJob("open", CONTENT_UPDATED_AT);
    const withoutSeat = await seedJob("none", null);
    await seedJob("closed", CONTENT_UPDATED_AT);
    await seedJob("on_hold", CONTENT_UPDATED_AT);
    const listed = [withInstant, withoutSeat].sort();
    const [firstKey] = listed;

    const page = await readPage(`${firstKey}.xml`);
    expectXmlHeaders(page.response);
    expect(page.urls).toEqual(
      listed.map((jobId) =>
        jobId === withInstant
          ? { loc: publicJobUrl(REQUEST_ORIGIN, jobId), lastmod: CONTENT_UPDATED_AT }
          : { loc: publicJobUrl(REQUEST_ORIGIN, jobId) },
      ),
    );

    vi.stubEnv("MW_PUBLIC_WEB_URL", STATED_ORIGIN);
    const stated = await readPage(`${firstKey}.xml`);
    expect(stated.urls.map((url) => url.loc)).toEqual(
      listed.map((jobId) => publicJobUrl(STATED_ORIGIN, jobId)),
    );
  });

  it("an empty set is an index with no <sitemap>, and a page from any key with no <url>", async () => {
    await seedJob("closed", CONTENT_UPDATED_AT);
    const index = await readIndex();
    expectXmlHeaders(index.response);
    expect(index.locs).toEqual([]);
    const page = await readPage("00000000-0000-4000-8000-000000000000.xml");
    expectXmlHeaders(page.response);
    expect(page.urls).toEqual([]);
  });

  it("a key past the set's tail is an empty page, not an error", async () => {
    await seedJob("open", CONTENT_UPDATED_AT);
    const page = await readPage("ffffffff-ffff-4fff-8fff-ffffffffffff.xml");
    expectXmlHeaders(page.response);
    expect(page.urls).toEqual([]);
  });

  it.each([["a malformed key", "not-a-uuid.xml"]])(
    "is one bodiless 404 before any read: %s",
    async (_name, splat) => {
      const request = new Request(`${REQUEST_ORIGIN}/sitemap-jobs/${splat}`);
      let thrown: unknown;
      try {
        await pageLoader({ request, params: { "*": splat } } as never);
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Response);
      const response = thrown as Response;
      expect(response.status).toBe(404);
      expect(await response.text()).toBe("");
      expect(response.headers.get("Set-Cookie")).toBeNull();
    },
  );
});
