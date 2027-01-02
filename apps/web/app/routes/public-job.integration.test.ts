import { closeDb, organizations, renameOrganization } from "@matchwire/db";
import { createTestDb, first, type TestDb, truncateAll } from "@matchwire/db/testing";
import { sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { i18nextMiddleware } from "../i18n/i18next.server";
import { loadPausedOrganizations, restoreCommunityEdition } from "../testing/paused-organizations";
import { headers, loader } from "./public-job";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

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

async function seedJob(seat: "closed" | "on_hold" | "open"): Promise<string> {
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
    (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
    VALUES (${jobId}, ${org}, 'indexable', 1, 1, statement_timestamp() - interval '7 days', statement_timestamp() + interval '30 days')`);
  await t.db.execute(
    sql`INSERT INTO requisitions (organization_id, job_id, state) VALUES (${org}, ${jobId}, ${seat})`,
  );
  return jobId;
}

/** The loader through the i18n middleware, the way the framework composes it (English by header). */
async function load(jobId: string) {
  const request = new Request(`http://localhost/public/jobs/${jobId}`, {
    headers: { "accept-language": "en" },
  });
  const context = new RouterContextProvider();
  let result: unknown;
  await (
    i18nextMiddleware as unknown as (
      args: { request: Request; context: RouterContextProvider; params: Record<string, string> },
      next: () => Promise<unknown>,
    ) => Promise<unknown>
  )({ request, context, params: { jobId } }, async () => {
    result = await loader({ request, params: { jobId }, context } as never);
    return undefined;
  });
  return result as { type?: string; data?: unknown; init?: ResponseInit };
}

it("updates the page, document title and structured data at the same URL after a rename", async () => {
  const jobId = await seedJob("open");
  const expected = (name: string) => ({
    canonicalUrl: expect.stringContaining(`/public/jobs/${jobId}`),
    model: {
      jobId,
      view: { hiringOrganization: { name, address: READY.hiringOrganization.address } },
    },
    head: {
      title: `${READY.title} — ${name} — matchwire`,
      jsonLd: { hiringOrganization: { name } },
    },
  });
  const before = await load(jobId);
  expect(before).toMatchObject(expected("owner"));
  await renameOrganization(t.db, { organizationId: org }, { name: "River Works" });
  const after = await load(jobId);
  expect(after).toMatchObject(expected("River Works"));
});

describe("public-job loader — the stated arms (AC4, server half)", () => {
  it("a closed seat throws the 410 with the two names and the localized document title", async () => {
    const jobId = await seedJob("closed");
    await expect(load(jobId)).rejects.toMatchObject({
      init: { status: 410 },
      data: {
        face: "closed",
        title: READY.title,
        organizationName: "owner",
        documentTitle: "Recruitment for this job has ended | matchwire",
      },
    });
  });

  it("an on-hold seat returns the paused body with X-Robots-Tag: noindex, which headers() carries beside no-store", async () => {
    const jobId = await seedJob("on_hold");
    const result = await load(jobId);
    expect(result.data).toEqual({
      face: "paused",
      title: READY.title,
      organizationName: "owner",
      documentTitle: "This job is not recruiting right now | matchwire",
    });
    const loaderHeaders = new Headers(result.init?.headers);
    expect(loaderHeaders.get("X-Robots-Tag")).toBe("noindex");
    expect(
      headers({
        loaderHeaders,
        parentHeaders: new Headers(),
        actionHeaders: new Headers(),
      } as never),
    ).toEqual({ "Cache-Control": "no-store", "X-Robots-Tag": "noindex" });
    // The stated body carries nothing of the posting beyond the two names.
    const json = JSON.stringify(result.data);
    for (const absent of [READY.contact.email, READY.hiringOrganization.address, "validThrough"]) {
      expect(json, absent).not.toContain(absent);
    }
  });

  it("an unknown id is the bare 404", async () => {
    await expect(load("00000000-0000-4000-8000-000000000000")).rejects.toMatchObject({
      init: { status: 404 },
      data: null,
    });
  });
});

describe("public-job loader — an organization not taking new relationships keeps its public page", () => {
  afterEach(async () => {
    await restoreCommunityEdition();
  });

  it("the open seat's page at zero equals the page with balance, carries no X-Robots-Tag, and asks no gate", async () => {
    const jobId = await seedJob("open");
    const withBalance = await load(jobId);
    const { asked } = await loadPausedOrganizations(() => true);
    const atZero = await load(jobId);
    expect(atZero).toEqual(withBalance);
    // The public arm returns the page body itself — the model, the canonical
    // URL and the head — never a stated face and never a `data()` envelope.
    expect(atZero).toMatchObject({ model: { view: { title: READY.title } } });
    expect(atZero.init).toBeUndefined();
    expect(asked).toEqual([]);
  });
});
