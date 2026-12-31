import { randomBytes, randomUUID } from "node:crypto";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import enJobs from "../../web/app/locales/en/jobs.json" with { type: "json" };
import { XMLParser } from "fast-xml-parser";
import { E2E_ORG_SIGNUP_DATABASE_URL, withDbAt } from "../helpers/db";
import { seedMagicToken, seedWelcomeClaim, verifyUrlWithClaim } from "../helpers/magic-link";
import { isolateRateLimitBucket } from "../helpers/rate-limit";
import { E2E_STAFF_PASSWORD_HASH, staffSignInWalk } from "../helpers/session";

/**
 * The public job listing's acceptance walk, on synthetic jobs: an
 * anonymous reader finds three listed jobs — on site, fully remote with the
 * countries it accepts applicants from, and multi-site — each with its
 * JobPosting markup, on the index and in the sitemap; registers through the
 * magic link the page's one hand leads to; finishes onboarding by hand; sends
 * interest on the same job; the employer closes the seat in the settings tab;
 * and the job is a 410 for the anonymous reader on the very next GET, off the
 * index and the sitemap, with the search engines' `removed` event in the
 * outbox. A deadline that passed is the same 410; a withdrawn permission is
 * the 404 an unknown id gets.
 *
 * It rides the org-signup lane's server: its mailer is configured, which is
 * what makes the magic-link entrance exist, and it asks for no legal consent
 * on the way. That lane's
 * other specs run beside this one, so every read here is scoped to the jobs
 * and the person this walk made, never to a table's whole count.
 *
 * The world is seeded by SQL. One difference from the product's own grant is
 * stated on purpose: the grant choke writes the outbox's first `updated`
 * event, and a `removed` is only ever written over a standing `updated`, so
 * the seed carries that first event beside the permission row.
 */

test.describe.configure({ mode: "serial" });

test.beforeEach(async ({ page }) => {
  await isolateRateLimitBucket(page);
});

const READER_CONTEXT = {
  locale: "en-US",
  extraHTTPHeaders: { "accept-language": "en-US" },
} as const;
const BODY = "We are hiring an engineer to build our platform.";

/** The three work-place shapes the markup has to carry. */
const PLACES = {
  onsite: { jobLocations: ["JP-13"], remote: "none" },
  remote: {
    jobLocations: ["JP"],
    remote: "full",
    applicantLocation: { type: "countries", countries: ["JP"] },
  },
  multi: { jobLocations: ["JP-13", "JP-27"], remote: "hybrid" },
} as const;

type Shape = keyof typeof PLACES;

interface World {
  organizationName: string;
  adminEmail: string;
  jobs: Record<Shape, { id: string; title: string }>;
}

function inLaneDb<T>(fn: Parameters<typeof withDbAt<T>>[1]): Promise<T> {
  return withDbAt(E2E_ORG_SIGNUP_DATABASE_URL, fn);
}

/** An organization of this walk's own, its admin, and three externally listed jobs. */
async function seedWorld(suffix: string): Promise<World> {
  const organizationName = `Acceptance Inc. ${suffix}`;
  const adminEmail = `public-job-admin-${suffix}@example.test`;
  const adminName = "Alex Staff";
  return await inLaneDb(async (client) => {
    const one = async (text: string, values: unknown[]) => {
      const row = (await client.query<{ id: string }>(text, values)).rows[0];
      if (row === undefined) throw new Error(`seed returned no row: ${text}`);
      return row.id;
    };
    const organizationId = await one(
      `INSERT INTO organizations (name, require_staff_two_factor) VALUES ($1, false) RETURNING id`,
      [organizationName],
    );
    const personId = await one(
      `INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id`,
      [
        adminName,
        adminEmail,
        JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: adminName } }),
      ],
    );
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
       VALUES ($1, $2, 'admin', now())`,
      [organizationId, personId],
    );
    const userId = await one(
      `INSERT INTO staff_auth_users (organization_id, person_id, name, email, email_verified)
       VALUES ($1, $2, $3, $4, true) RETURNING id`,
      [organizationId, personId, adminName, adminEmail],
    );
    await client.query(
      `INSERT INTO staff_auth_accounts (user_id, account_id, provider_id, password)
       VALUES ($1, $2, 'credential', $3)`,
      [userId, userId, E2E_STAFF_PASSWORD_HASH],
    );
    const jobs = {} as World["jobs"];
    for (const shape of Object.keys(PLACES) as Shape[]) {
      const title = `Platform Engineer ${shape} ${suffix}`;
      const posting = JSON.stringify({
        schemaVersion: JOB_POSTING_VERSION,
        title,
        description: BODY,
        hiringOrganization: { name: organizationName, address: "1-1-1 Roppongi, Minato, Tokyo" },
        contact: { email: "careers@public-job.example" },
        employmentType: "FULL_TIME",
        baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
        laborConditions: { placeOfWork: "1-1-1 Roppongi, Minato, Tokyo" },
        ...PLACES[shape],
      });
      const id = await one(
        `INSERT INTO jobs (organization_id, title, posting, published_at)
         VALUES ($1, $2, $3::jsonb, now() - interval '7 days') RETURNING id`,
        [organizationId, title, posting],
      );
      await client.query(
        `INSERT INTO job_versions (organization_id, job_id, version, posting)
         VALUES ($1, $2, 1, $3::jsonb)`,
        [organizationId, id, posting],
      );
      await client.query(
        `INSERT INTO job_external_publications
           (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
         VALUES ($1, $2, 'indexable', 1, 1, now() - interval '7 days', now() + interval '30 days')`,
        [id, organizationId],
      );
      // The grant choke's own first event (see the file note).
      await client.query(
        `INSERT INTO job_publication_outbox
           (job_id, organization_id, public_version, kind)
         VALUES ($1, $2, 1, 'updated')`,
        [id, organizationId],
      );
      jobs[shape] = { id, title };
    }
    return { organizationName, adminEmail, jobs };
  });
}

/** One anonymous GET, as an HTTP client sees it. */
async function fetchPublic(context: BrowserContext, path: string) {
  const response = await context.request.get(path, { maxRedirects: 0 });
  return {
    status: response.status(),
    body: await response.text(),
    robots: response.headers()["x-robots-tag"],
  };
}

interface Markup {
  "@type": string;
  jobLocation?: { address: { addressCountry: string; addressRegion?: string } }[];
  jobLocationType?: string;
  applicantLocationRequirements?: { name: string }[];
}

/** The one JSON-LD script of a page, parsed. */
function jsonLdOf(html: string): Markup {
  const scripts = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)];
  expect(scripts).toHaveLength(1);
  return JSON.parse((scripts[0] as RegExpMatchArray)[1] as string) as Markup;
}

const sitemapParser = new XMLParser({ isArray: (name) => name === "sitemap" || name === "url" });

/** Whether a page of the jobs sitemap lists the job right now (the XML read by its parser). */
async function sitemapLists(context: BrowserContext, jobId: string): Promise<boolean> {
  const index = await fetchPublic(context, "/sitemap-jobs.xml");
  expect(index.status).toBe(200);
  const pages = (sitemapParser.parse(index.body).sitemapindex as { sitemap?: { loc: string }[] })
    .sitemap;
  for (const { loc } of pages ?? []) {
    const page = await fetchPublic(context, new URL(loc).pathname);
    expect(page.status).toBe(200);
    const urls = (sitemapParser.parse(page.body).urlset as { url?: { loc: string }[] }).url;
    if ((urls ?? []).some((url) => new URL(url.loc).pathname === `/public/jobs/${jobId}`)) {
      return true;
    }
  }
  return false;
}

/** Whether the anonymous index lists the job right now, its pages read one by one by their number. */
async function indexLists(context: BrowserContext, jobId: string): Promise<boolean> {
  for (let pageNumber = 1; ; pageNumber += 1) {
    const page = await fetchPublic(
      context,
      pageNumber === 1 ? "/public/jobs" : `/public/jobs?page=${pageNumber}`,
    );
    expect(page.status).toBe(200);
    if (page.body.includes(`href="/public/jobs/${jobId}"`)) return true;
    if (!page.body.includes(`href="/public/jobs?page=${pageNumber + 1}"`)) return false;
  }
}

async function expectListed(context: BrowserContext, jobId: string, listed: boolean) {
  expect(await indexLists(context, jobId), "index").toBe(listed);
  expect(await sitemapLists(context, jobId), "sitemap").toBe(listed);
}

/** The stated 410 of a recruitment that ended: the two names, and nothing else of the posting. */
async function expectGone(context: BrowserContext, world: World, shape: Shape) {
  const { id, title } = world.jobs[shape];
  const gone = await fetchPublic(context, `/public/jobs/${id}`);
  expect(gone.status).toBe(410);
  expect(gone.robots).toContain("noindex");
  expect(gone.body).not.toContain("ld+json");
  expect(gone.body).not.toContain('data-testid="posting-body"');
  expect(gone.body).not.toContain('data-testid="public-job-cta"');
  // copy-free: the body this walk seeded — the face must not leak it
  expect(gone.body).not.toContain(BODY);
  // copy-free: the title and the company this walk seeded
  expect(gone.body).toContain(title);
  expect(gone.body).toContain(world.organizationName);
  await expectListed(context, id, false);
}

/** This person's interest records on this job, oldest first. */
async function interestKinds(email: string, jobId: string): Promise<string[]> {
  const result = await inLaneDb((client) =>
    client.query<{ kind: string }>(
      `SELECT i.kind FROM interests i
         JOIN persons p ON p.subject_token = i.person_token
        WHERE p.email = $1 AND i.job_id = $2
        ORDER BY i.occurred_at`,
      [email, jobId],
    ),
  );
  return result.rows.map((row) => row.kind);
}

async function attachShot(page: Page, name: string) {
  await test.info().attach(name, {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
}

async function staffClosesTheSeat(browser: Browser, world: World) {
  const [b, c, d] = randomBytes(3);
  const staff = await browser.newContext({
    extraHTTPHeaders: { "x-forwarded-for": `10.${b}.${c}.${d}` },
    locale: "en-US",
  });
  try {
    const page = await staff.newPage();
    await staffSignInWalk(page, world.adminEmail);
    await page.goto(`/jobs/${world.jobs.onsite.id}/settings?panel=seat`);
    await expect(page.getByTestId("settings-seat-state")).toContainText("Open");
    await page.getByTestId("room-seat-to-closed").click();
    await expect(page.getByTestId("room-seat-question-closed")).toContainText(
      "Recruitment for this job has ended",
    );
    await expect(page.getByTestId("settings-seat-state")).toContainText("Open");
    await page.getByTestId("room-seat-confirm-closed").click();
    await expect(page.getByTestId("toast")).toContainText(
      enJobs.settingsTab.seatDone.replace("{state}", "Closed"),
    );
    await expect(page.getByTestId("toast")).toContainText("Closed");
    await expect(page.getByTestId("settings-seat-state")).toContainText("Closed");
  } finally {
    await staff.close();
  }
}

test("Public listing from registration and interest to closure, expiry and withdrawal", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  const world = await seedWorld(suffix);
  const { onsite, remote, multi } = world.jobs;
  const email = `public-job-candidate-${suffix}@example.test`;
  const returnTo = `/search/${onsite.id}`;
  const anonymous = await browser.newContext(READER_CONTEXT);
  try {
    await test.step("AC1 Anonymous readers find all three jobs in the index and sitemap with JobPosting JSON-LD", async () => {
      const markup = {} as Record<Shape, Markup>;
      for (const shape of Object.keys(PLACES) as Shape[]) {
        const listed = await fetchPublic(anonymous, `/public/jobs/${world.jobs[shape].id}`);
        expect(listed.status, shape).toBe(200);
        expect(listed.robots, shape).toBeUndefined();
        expect(listed.body, shape).toContain(BODY);
        markup[shape] = jsonLdOf(listed.body);
        expect(markup[shape]["@type"], shape).toBe("JobPosting");
        await expectListed(anonymous, world.jobs[shape].id, true);
      }
      const reader = await anonymous.newPage();
      await reader.goto(`/public/jobs/${onsite.id}`);
      await expect(reader.getByTestId("public-job-title")).toHaveText(onsite.title);
      await attachShot(reader, "ac1-anonymous-200");
      await reader.close();
    });

    await test.step("AC2 Register by email, complete onboarding and return to the same job", async () => {
      await page.goto(`/public/jobs/${onsite.id}`);
      await expect(page.getByTestId("public-chrome")).toHaveAttribute("data-hydrated", "true");
      await expect(page.getByTestId("public-job-cta")).toHaveAttribute(
        "href",
        `/signin?returnTo=${encodeURIComponent(returnTo)}`,
      );
      await page.evaluate(() => {
        performance.mark("public-job");
      });
      await page.getByTestId("public-job-cta").click();
      await expect(page).toHaveURL(`/signin?returnTo=${encodeURIComponent(returnTo)}`);
      expect(await page.evaluate(() => performance.getEntriesByName("public-job"))).toEqual([]);
      expect(await page.evaluate(() => document.referrer)).toBe("");
      // copy-free: the title this walk seeded (not catalog copy)
      await expect(page.getByTestId("job-continuation-title")).toHaveText(onsite.title);

      const token = await seedMagicToken(E2E_ORG_SIGNUP_DATABASE_URL, email);
      const claim = await seedWelcomeClaim(E2E_ORG_SIGNUP_DATABASE_URL);
      await page.goto(verifyUrlWithClaim(token, claim, returnTo));
      await expect(page).toHaveURL(/\/welcome\?claim=/);
      await expect(page.getByTestId("welcome-created")).toContainText(email);
      await expect(page.getByTestId("welcome-lead")).toHaveText(
        "Pick up this job at your own pace.",
      );
      await expect(page.getByTestId("welcome-continue")).toHaveAttribute("href", returnTo);
      await page.getByTestId("welcome-continue").click();

      // A first-time person meets the onboarding walk before any other page.
      // It is finished by hand, the way a person would — never by writing
      // `onboarded_at` — and every step carries the job the person came for.
      const carried = `returnTo=${encodeURIComponent(returnTo)}`;
      await expect(page).toHaveURL(`/profile?${carried}`);
      await page.getByTestId("onboarding-profile-skip").click();
      await expect(page).toHaveURL(`/conditions?${carried}`);
      await page.getByTestId("onboarding-conditions-skip").click();
      await expect(page).toHaveURL(`/ready?${carried}`);
      // The completion says it goes on, not home (the /welcome primary's verb).
      await expect(page.getByTestId("onboarding-ready-home")).toHaveText("Continue");
      await attachShot(page, "ac2-ready-continue");
      await page.getByTestId("onboarding-ready-home").click();

      // The product's own landing: the job, inside the ordinary shell.
      await expect(page).toHaveURL(returnTo);
      await expect(page.getByTestId("shell-nav")).toBeVisible();
      await expect(page.getByTestId("shell-steps")).toHaveCount(0);
      await expect(page.getByTestId("posting-body")).toContainText(BODY);
      await expect(page.getByTestId("verb-interested")).toBeVisible();
      expect(await interestKinds(email, onsite.id)).toEqual([]);
    });

    await test.step("AC3 Interest creates one row without changing the public page or opening mutual interest", async () => {
      const before = await fetchPublic(anonymous, `/public/jobs/${onsite.id}`);
      await page.getByTestId("verb-interested").click();
      await expect(page.getByTestId("my-verb")).toBeVisible();
      await attachShot(page, "ac3-interested");
      expect(await interestKinds(email, onsite.id)).toEqual(["interested"]);
      const after = await fetchPublic(anonymous, `/public/jobs/${onsite.id}`);
      expect(after.status).toBe(200);
      expect(after.body).toBe(before.body);
      expect(after.body).not.toContain(email);
      // One-sided interest opens no chat: the billing event (mutual interest)
      // has not happened for this job.
      const mutual = await inLaneDb((client) =>
        client.query(
          `SELECT 1 FROM match_outcomes WHERE job_id = $1 AND kind = 'mutual_interest'`,
          [onsite.id],
        ),
      );
      expect(mutual.rows).toHaveLength(0);
    });

    await test.step("AC4 Staff close the job, readers get 410, the index drops it and the outbox records removal", async () => {
      await staffClosesTheSeat(browser, world);
      await expectGone(anonymous, world, "onsite");
      const reader = await anonymous.newPage();
      await reader.goto(`/public/jobs/${onsite.id}`);
      await expect(reader.getByTestId("public-job-face-title")).toBeVisible();
      await attachShot(reader, "ac4-anonymous-410");
      await reader.close();
      const latest = await inLaneDb((client) =>
        client.query<{ kind: string }>(
          `SELECT kind FROM job_publication_outbox
            WHERE job_id = $1 ORDER BY public_version DESC LIMIT 1`,
          [onsite.id],
        ),
      );
      expect(latest.rows).toEqual([{ kind: "removed" }]);

      // The candidate's own page is the same stated end, with no interest form.
      await page.goto(returnTo);
      await expect(page.getByTestId("search-job-closed")).toBeVisible();
      await expect(page.getByTestId("verb-interested")).toHaveCount(0);
      await expect(page.getByTestId("posting-body")).toHaveCount(0);
      // A tab left open from before the close: its POST is refused, typed.
      const stale = await page.request.post(returnTo, {
        form: { _action: "record-interest", kind: "interested" },
        maxRedirects: 0,
      });
      expect(stale.status()).toBe(400);
      expect(await interestKinds(email, onsite.id)).toEqual(["interested"]);
    });

    await test.step("AC5 Expiry returns 410 and removes the job from the index", async () => {
      // Read on the database's clock at request time: no worker in between.
      await inLaneDb((client) =>
        client.query(
          `UPDATE job_external_publications
              SET valid_through = now() - interval '1 minute' WHERE job_id = $1`,
          [remote.id],
        ),
      );
      await expectGone(anonymous, world, "remote");
    });

    await test.step("AC6 A withdrawn job returns the same 404 as an unknown job", async () => {
      await inLaneDb((client) =>
        client.query(
          `UPDATE job_external_publications SET stop_reason = 'withdrawn' WHERE job_id = $1`,
          [multi.id],
        ),
      );
      const unknownId = randomUUID();
      const own = await fetchPublic(anonymous, `/public/jobs/${multi.id}`);
      const unknown = await fetchPublic(anonymous, `/public/jobs/${unknownId}`);
      expect(own.status).toBe(404);
      expect(unknown.status).toBe(404);
      expect(own.robots).toContain("noindex");
      expect(own.body.replaceAll(multi.id, "<id>")).toBe(
        unknown.body.replaceAll(unknownId, "<id>"),
      );
      // copy-free: the title this walk seeded — the 404 must not leak it
      expect(own.body).not.toContain(multi.title);
      await expectListed(anonymous, multi.id, false);
    });
  } finally {
    await anonymous.close();
  }
});
