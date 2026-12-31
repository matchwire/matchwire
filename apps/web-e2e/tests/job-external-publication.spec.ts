import { randomUUID } from "node:crypto";
import { type Browser, type BrowserContext, expect, type Page, test } from "@playwright/test";
import { XMLParser } from "fast-xml-parser";
import { withDb } from "../helpers/db";
import enJobs from "../../web/app/locales/en/jobs.json" with { type: "json" };
import { createDraft, fillStatutorySections } from "../helpers/job-editor";
import { jobPublishedAt } from "../helpers/jobs";
import { signIn, signInBoth } from "../helpers/session";

const CONTACT_EMAIL = "careers@example.com";

// Explicit headers also reach context.request. The four-language check overrides them.
const READER_CONTEXT = {
  locale: "en-US",
  extraHTTPHeaders: { "accept-language": "en-US" },
} as const;

/** The public page as an anonymous HTTP client sees it. */
async function fetchPublic(
  context: BrowserContext,
  path: string,
  headers: Record<string, string> = {},
): Promise<{
  status: number;
  body: string;
  cacheControl: string | undefined;
  robots: string | undefined;
}> {
  const response = await context.request.get(path, { headers, maxRedirects: 0 });
  return {
    status: response.status(),
    body: await response.text(),
    cacheControl: response.headers()["cache-control"],
    robots: response.headers()["x-robots-tag"],
  };
}

/** The one JSON-LD script of a page, parsed. */
function jsonLdOf(html: string): Record<string, unknown> {
  const scripts = [...html.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)];
  expect(scripts).toHaveLength(1);
  return JSON.parse((scripts[0] as RegExpMatchArray)[1] as string) as Record<string, unknown>;
}

function expectInitialHtml(html: string) {
  expect(html).toMatch(/data-testid="public-job-title">Listed Engineer \d+<\/h1>/);
  // copy-free: the body this walk typed into the editor
  expect(html).toContain("Build an AI-native talent marketplace.");
  // copy-free: the address this walk typed into the editor
  expect(html).toContain("10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo");
  expect(html).toContain(CONTACT_EMAIL);
  // copy-free: the listing date this walk typed (2026-09-01) as an English date in Tokyo
  expect(html).toContain('data-testid="public-job-original-published-at">September 1, 2026</dd>');
  expect(html).toContain('data-testid="public-job-valid-through"');
}

function expectCanonicalHead(html: string, publicUrl: string) {
  expect(html.match(/rel="canonical"/g)).toHaveLength(1);
  expect(html).toContain(`<link rel="canonical" href="${publicUrl}"/>`);
  expect(html.match(/property="og:title"/g)).toHaveLength(1);
  expect(html.match(/property="og:description"/g)).toHaveLength(1);
  expect(html.match(/name="description"/g)).toHaveLength(1);
}

function expectMarkupWageOnChip(jsonLd: Record<string, unknown>, html: string) {
  const salary = jsonLd.baseSalary as {
    "@type": string;
    currency: string;
    value: { minValue: number; maxValue: number; unitText: string };
  };
  expect(salary["@type"]).toBe("MonetaryAmount");
  expect(salary.currency).toBe("JPY");
  expect(salary.value.unitText).toBe("YEAR");
  expect(salary.value.minValue).toBeGreaterThan(0);
  expect(salary.value.maxValue).toBeGreaterThan(salary.value.minValue);
  for (const value of [salary.value.minValue, salary.value.maxValue]) {
    expect(html).toContain(enJobs.salary.amount.replace("{amount}", value.toLocaleString("en-US")));
  }
}

/** The anonymous reader's whole walk around one listed job. */
async function anonymousReads(browser: Browser, jobId: string, publicUrl: string): Promise<void> {
  const anonymous = await browser.newContext(READER_CONTEXT);
  const path = `/public/jobs/${jobId}`;
  try {
    const listed = await fetchPublic(anonymous, path);
    expect(listed.status).toBe(200);
    expect(listed.robots).toBeUndefined();
    expect(listed.cacheControl).toBe("no-store");
    const html = listed.body;
    // The initial HTML: the h1 is the title this walk typed, the body and the
    // conditions with the address and the contact are there, the three dates
    // and the CTA too — no JavaScript needed (the same HTML is asserted in a
    // JS-disabled browser below).
    expectInitialHtml(html);
    // The head: ONE canonical equal to the string the section shows, one
    // og:title / og:description / description, one JSON-LD.
    expectCanonicalHead(html, publicUrl);
    const jsonLd = jsonLdOf(html);
    expect(jsonLd["@type"]).toBe("JobPosting");
    expect(jsonLd.title).toMatch(/^Listed Engineer \d+$/);
    expect(jsonLd.url).toBe(publicUrl);
    // datePosted is the employer's stated listing day (2026-09-01, typed into
    // the form in the staff browser's own zone), so it is pinned as the
    // Japanese calendar day the model states — the same day the rail prints.
    expect(
      new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(
        new Date(jsonLd.datePosted as string),
      ),
    ).toBe("2026-09-01");
    // The body's chip prints the same wage the markup carries: the two are
    // read from one model, so the chip's yen amounts are the markup's values.
    expectMarkupWageOnChip(jsonLd, html);
    expect(
      (jsonLd.jobLocation as { address: { addressRegion: string } }[]).map(
        (p) => p.address.addressRegion,
      ),
    ).toEqual(["JP-13", "JP-27"]);
    expect(JSON.stringify(jsonLd)).not.toContain("additionalProperty");
    // The CTA is built from the verified id and carries no session.
    const ctaHref = `/signin?returnTo=${encodeURIComponent(`/search/${jobId}`)}`;
    expect(html).toContain(`data-testid="public-job-cta" href="${ctaHref}"`);

    // Four locales: the chrome's words follow Accept-Language; the body and the canonical do not.
    const words = { en: "Sign in", ja: "ログイン", "zh-Hans": "登录", "zh-Hant": "登入" };
    for (const [locale, word] of Object.entries(words)) {
      const localized = await fetchPublic(anonymous, path, { "accept-language": locale });
      expect(localized.status, locale).toBe(200);
      expect(localized.body, locale).toMatch(
        new RegExp(
          `data-testid="public-chrome-signin" href="${ctaHref.replace(/[?]/g, "\\$&")}"[^>]*>${word}<`,
        ),
      );
      // copy-free: the body this walk typed into the editor — identical in every locale
      expect(localized.body, locale).toContain("Build an AI-native talent marketplace.");
      expect(localized.body, locale).toContain(`<link rel="canonical" href="${publicUrl}"/>`);
      expect(localized.body.match(/rel="canonical"/g), locale).toHaveLength(1);
    }

    // Without JavaScript the same body, JSON-LD and CTA are in the initial HTML.
    const noScript = await browser.newContext({ ...READER_CONTEXT, javaScriptEnabled: false });
    try {
      const page = await noScript.newPage();
      await page.goto(path);
      await expect(page.getByTestId("public-job-title")).toHaveText(/^Listed Engineer \d+$/);
      await expect(page.getByTestId("public-job-condition-employer_contact")).toContainText(
        CONTACT_EMAIL,
      );
      await expect(page.locator('script[type="application/ld+json"]')).toHaveCount(1);
      await expect(page.getByTestId("public-job-cta")).toHaveAttribute("href", ctaHref);
      // No market hand on the rendered page (the catalog rides the hydration
      // payload on every route, so the DOM's text is what is asserted).
      const visible = await page.locator("body").innerText();
      expect(visible).not.toMatch(/interested/i);
      expect(visible).not.toContain("Save");
    } finally {
      await noScript.close();
    }

    // A candidate session changes nothing: the HTML is byte-identical to the anonymous one.
    const candidate = await browser.newContext(READER_CONTEXT);
    try {
      await signIn(
        await candidate.newPage(),
        `public-reader-${randomUUID().slice(0, 8)}@example.com`,
      );
      const signedIn = await fetchPublic(candidate, path);
      expect(signedIn.status).toBe(200);
      expect(signedIn.robots).toBeUndefined();
      expect(await indexLists(candidate, jobId)).toBe(true);
      expect(signedIn.body).toBe(html);
    } finally {
      await candidate.close();
    }

    // The CTA leads to the candidate entrance with the returnTo the page built (the realm-gates shape).
    const page = await anonymous.newPage();
    await page.goto(path);
    await expect(page.getByTestId("public-chrome")).toHaveAttribute("data-hydrated", "true");
    await expect(page.locator('head meta[name="robots"]')).toHaveCount(0);
    await page.getByTestId("public-job-cta").click();
    await expect(page).toHaveURL(ctaHref);
    await expect(page.locator('head meta[name="robots"]')).toHaveAttribute("content", "noindex");
    await page.goBack();
    await expect(page.locator('head meta[name="robots"]')).toHaveCount(0);
  } finally {
    await anonymous.close();
  }
}

/** The sitemap documents read by the XML parser (never a regex over the writer's spelling); one entry and many parse alike. */
const sitemapParser = new XMLParser({
  isArray: (name) => name === "sitemap" || name === "url",
});

/**
 * Whether the jobs sitemap lists the job's canonical right now, and the
 * `<lastmod>` beside it: the index's pages, read one by one until one
 * carries the URL.
 */
async function sitemapEntry(
  context: BrowserContext,
  publicUrl: string,
): Promise<{ listed: boolean; lastmod: string | null }> {
  const index = await fetchPublic(context, "/sitemap-jobs.xml");
  expect(index.status).toBe(200);
  expect(index.cacheControl).toBe("no-store");
  const pages = (sitemapParser.parse(index.body).sitemapindex as { sitemap?: { loc: string }[] })
    .sitemap;
  for (const { loc } of pages ?? []) {
    const page = await fetchPublic(context, new URL(loc).pathname);
    expect(page.status).toBe(200);
    expect(page.cacheControl).toBe("no-store");
    expect(page.robots).toBeUndefined();
    const urls = (
      sitemapParser.parse(page.body).urlset as { url?: { loc: string; lastmod?: string }[] }
    ).url;
    // The sitemap lists job pages only — never the index's bare path.
    expect((urls ?? []).filter((url) => /\/public\/jobs\/?$/.test(url.loc))).toEqual([]);
    const entry = (urls ?? []).find((url) => url.loc === publicUrl);
    if (entry !== undefined) return { listed: true, lastmod: entry.lastmod ?? null };
  }
  return { listed: false, lastmod: null };
}

/** The sitemap's answer on the very next GET: listed with a millisecond `<lastmod>`, or absent. */
async function expectSitemapLists(
  browser: Browser,
  publicUrl: string,
  listed: boolean,
): Promise<void> {
  const anonymous = await browser.newContext(READER_CONTEXT);
  try {
    const entry = await sitemapEntry(anonymous, publicUrl);
    expect(entry.listed).toBe(listed);
    if (listed) expect(entry.lastmod).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  } finally {
    await anonymous.close();
  }
}

/** The index's page length — the product's twenty, restated here so the walk's arithmetic is the reader's own. */
const INDEX_PAGE_SIZE = 20;

/**
 * Whether the anonymous index lists the job right now: the total read from
 * the range line above the list, then the pages read one by one by their
 * number (`?page=N`, plain anchors, no JavaScript) until one carries the
 * card whose link is the job's page. Every page is 200, `no-store`, with no
 * JSON-LD; a page with a card states the range line in its `<main>`, and the
 * pager's numbers are anchors to the very paths this walk reads.
 *
 * Each page is its own read of a set other walks move, so the walk states
 * only what holds under that: a page the server clamped (the set shrank
 * under the walk) ends the walk, and a card that crossed a page boundary
 * between two reads is outside what an offset walk can see.
 */
async function indexLists(context: BrowserContext, jobId: string): Promise<boolean> {
  let pageCount = 1;
  for (let pageNumber = 1; pageNumber <= pageCount; pageNumber += 1) {
    const path = pageNumber === 1 ? "/public/jobs" : `/public/jobs?page=${pageNumber}`;
    const page = await fetchPublic(context, path);
    expect(page.status).toBe(200);
    expect(page.cacheControl).toBe("no-store");
    expect(page.robots).toBeUndefined();
    expect(page.body).not.toContain("ld+json");
    expect(page.body).toContain('data-testid="public-jobs-title"');
    // What a person reads is the `<main>` alone — the hydration `<script>`
    // outside it carries catalogs and route data.
    const main = page.body.match(/<main[^>]*>(.*)<\/main>/s)?.[1] ?? "";
    expect(main).not.toBe("");
    const range = main.match(/data-testid="pagination-range">(\d+)–(\d+) of (\d+)</);
    const cardCount = main.split('data-testid="public-jobs-item"').length - 1;
    if (cardCount === 0) {
      // No card: the empty face, which states no range line and no pager.
      expect(range).toBeNull();
      expect(main).toContain('data-testid="public-jobs-empty"');
      return false;
    }
    expect(range).not.toBeNull();
    const [from, to, total] = (range ?? []).slice(1).map(Number) as [number, number, number];
    // The first page is never a clamped one.
    if (pageNumber === 1) expect(from).toBe(1);
    expect(to - from + 1).toBe(cardCount);
    expect(to).toBeLessThanOrEqual(total);
    pageCount = Math.ceil(total / INDEX_PAGE_SIZE);
    if (pageNumber < pageCount) {
      // The next page is reachable by a plain anchor in the pager.
      expect(main).toContain(`href="/public/jobs?page=${pageNumber + 1}"`);
    }
    if (main.includes(`data-testid="public-jobs-item-link" href="/public/jobs/${jobId}"`)) {
      return true;
    }
    // The server showed an earlier page than the one asked for: the set ended.
    const askedPageFrom = (pageNumber - 1) * INDEX_PAGE_SIZE + 1;
    if (from !== askedPageFrom) return false;
  }
  return false;
}

/** The index's answer on the very next GET: the job's card present, or absent from every page. */
async function expectIndexLists(browser: Browser, jobId: string, listed: boolean): Promise<void> {
  const anonymous = await browser.newContext(READER_CONTEXT);
  try {
    expect(await indexLists(anonymous, jobId)).toBe(listed);
  } finally {
    await anonymous.close();
  }
}

/** The seat's state, written the way `transitionRequisition` leaves it (the implicit seat row ensured). */
async function setSeatState(jobId: string, state: "open" | "closed" | "on_hold"): Promise<void> {
  await withDb((client) =>
    client.query(
      `INSERT INTO requisitions (organization_id, job_id, state)
       SELECT organization_id, id, $2 FROM jobs WHERE id = $1
       ON CONFLICT (organization_id, job_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
      [jobId, state],
    ),
  );
}

async function recruitmentStops(browser: Browser, jobId: string, publicUrl: string): Promise<void> {
  await setSeatState(jobId, "on_hold");
  const pausedReader = await browser.newContext(READER_CONTEXT);
  try {
    for (const suffix of ["", "?locale=en&intent=register"]) {
      const paused = await fetchPublic(pausedReader, `/public/jobs/${jobId}${suffix}`);
      expect(paused.status).toBe(200);
      expect(paused.robots).toContain("noindex");
      expect(paused.cacheControl).toBe("no-store");
      expect(paused.body).not.toContain("ld+json");
    }
  } finally {
    await pausedReader.close();
  }
  const path = `/public/jobs/${jobId}`;
  await setSeatState(jobId, "closed");
  // The sitemap and the index drop the job on the very next GET, no worker between.
  await expectSitemapLists(browser, publicUrl, false);
  await expectIndexLists(browser, jobId, false);
  const anonymous = await browser.newContext(READER_CONTEXT);
  try {
    const closed = await fetchPublic(anonymous, path);
    expect(closed.status).toBe(410);
    expect(closed.robots).toContain("noindex");
    expect(closed.cacheControl).toBe("no-store");
    const closedHeading = "Recruitment for this job has ended";
    expect(closed.body).toContain(closedHeading);
    expect(closed.body).toContain("You cannot express interest in this job at the moment.");
    // The two names, and nothing else of the posting: no body, address,
    // contact, dates, canonical, OG or JSON-LD, and no hand but the chrome's door.
    expect(closed.body).toMatch(/data-testid="public-job-face-meta">Listed Engineer \d+ · /);
    expect(closed.body).toContain(`<title>${closedHeading} | matchwire</title>`);
    // copy-free: the body this walk typed into the editor — the face must not leak it
    expect(closed.body).not.toContain("Build an AI-native talent marketplace.");
    // copy-free: the address this walk typed into the editor — the face must not leak it
    expect(closed.body).not.toContain("10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo");
    expect(closed.body).not.toContain(CONTACT_EMAIL);
    expect(closed.body).not.toContain('rel="canonical"');
    expect(closed.body).not.toContain("ld+json");
    expect(closed.body).not.toContain("og:title");
    expect(closed.body).not.toContain('data-testid="public-job-cta"');
    expect(closed.body).toContain('data-testid="public-chrome-signin" href="/signin"');
    // The face's one hand (D-083): the job search link opens the index, whose heading
    // takes focus, and the job that just closed is on none of its pages.
    const reader = await anonymous.newPage();
    await reader.goto(path);
    await expect(reader.getByTestId("public-job-face-title")).toBeFocused();
    await expect(reader.getByTestId("public-job-face-browse")).toHaveAttribute(
      "href",
      "/public/jobs",
    );
    await reader.getByTestId("public-job-face-browse").click();
    await expect(reader).toHaveURL(/\/public\/jobs$/);
    await expect(reader.getByTestId("public-jobs-title")).toHaveText("Jobs currently listed");
    await expect(reader.getByTestId("public-jobs-title")).toBeFocused();
    await expect(reader.locator(`a[href="/public/jobs/${jobId}"]`)).toHaveCount(0);
    expect(await indexLists(anonymous, jobId)).toBe(false);
  } finally {
    await anonymous.close();
  }

  // A candidate arriving from registration's returnTo lands on the same face
  // with the one hand, and no interest form to send.
  const candidate = await browser.newContext(READER_CONTEXT);
  try {
    const page = await candidate.newPage();
    await signIn(page, `stopped-reader-${randomUUID().slice(0, 8)}@example.com`);
    await page.goto(`/search/${jobId}`);
    await expect(page.getByTestId("search-job-closed")).toBeVisible();
    await expect(page.getByTestId("public-job-face-title")).toHaveText(
      "Recruitment for this job has ended",
    );
    await expect(page.getByTestId("public-job-face-title")).toBeFocused();
    await expect(page.getByTestId("public-job-face-meta")).toHaveText(/^Listed Engineer \d+ · /);
    await expect(page.getByTestId("search-job-face-browse")).toHaveAttribute("href", "/search");
    await expect(page.getByTestId("verb-interested")).toHaveCount(0);
    await expect(page.getByTestId("posting-body")).toHaveCount(0);
    // The stale tab: the public-time form's POST is refused typed, and nothing is written.
    const stale = await candidate.request.post(`/search/${jobId}`, {
      form: { _action: "record-interest", kind: "interested" },
      maxRedirects: 0,
    });
    expect(stale.status()).toBe(400);
    expect(await stale.text()).toContain("You cannot express interest in this job.");
    await page.getByTestId("search-job-face-browse").click();
    await expect(page).toHaveURL(/\/search$/);
  } finally {
    await candidate.close();
  }

  // Reopened: the body is back on the next GET, no worker between.
  await setSeatState(jobId, "open");
  const again = await browser.newContext(READER_CONTEXT);
  try {
    const reopened = await fetchPublic(again, path);
    expect(reopened.status).toBe(200);
    expect(reopened.body).toMatch(/data-testid="public-job-title">Listed Engineer \d+<\/h1>/);
    expect(reopened.body.match(/<script type="application\/ld\+json">/g)).toHaveLength(1);
  } finally {
    await again.close();
  }
  await expectSitemapLists(browser, publicUrl, true);
  await expectIndexLists(browser, jobId, true);
}

/**
 * Every OFF switch is the same 404: one body for the not-yet-listed job, a
 * foreign uuid and a malformed id. The framework echoes the requested path
 * itself into the document (the critical-CSS link and the hydration context
 * carry the URL), so the comparison folds each request's own id — after that
 * fold no byte may differ, which is exactly the claim: nothing about the job
 * behind an existing-but-unlisted id reaches the page.
 */
async function expectSameNotFound(browser: Browser, jobId: string): Promise<string> {
  const anonymous = await browser.newContext(READER_CONTEXT);
  const foreignId = randomUUID();
  const fold = (body: string, id: string) => body.replaceAll(id, "<id>");
  try {
    const own = await fetchPublic(anonymous, `/public/jobs/${jobId}`);
    const foreign = await fetchPublic(anonymous, `/public/jobs/${foreignId}`);
    const malformed = await fetchPublic(anonymous, "/public/jobs/not-a-uuid");
    const arms = {
      own: [own, jobId],
      foreign: [foreign, foreignId],
      malformed: [malformed, "not-a-uuid"],
    } as const;
    for (const [name, [one, id]] of Object.entries(arms)) {
      expect(one.status, name).toBe(404);
      expect(one.robots, name).toContain("noindex");
      expect(one.cacheControl, name).toBe("no-store");
      expect(fold(one.body, id), name).toBe(fold(own.body, jobId));
    }
    expect(own.body).toContain("This page could not be found");
    // copy-free: the title prefix this walk typed — the 404 must not leak it
    expect(own.body).not.toContain("Listed Engineer");
    expect(own.body).not.toContain(CONTACT_EMAIL);
    expect(own.body).not.toContain('rel="canonical"');
    expect(own.body).not.toContain("ld+json");
    // The 404 face's one hand is the index (D-083).
    expect(own.body).toMatch(/data-testid="public-job-not-found-browse" href="\/public\/jobs"/);
    return own.body;
  } finally {
    await anonymous.close();
  }
}

/** A calendar date `years` ahead in the machine's local `YYYY-MM-DD` form (the date input's value). */
function dateInputYearsFromNow(years: number): string {
  const date = new Date();
  date.setFullYear(date.getFullYear() + years);
  return date.toLocaleDateString("sv-SE");
}

async function publishDraft(page: Page): Promise<string> {
  const jobId = await createDraft(page, `Listed Engineer ${Date.now()}`);
  await fillStatutorySections(page);
  await page.getByTestId("posting-save").click();
  await expect(page.getByTestId("toast")).toContainText("Saved.");
  await page.getByTestId("posting-publish").click();
  await page.getByTestId("posting-publish-confirm").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}$`));
  expect(await jobPublishedAt(jobId)).not.toBeNull();
  return jobId;
}

test("address → preview → listing → withdrawal, the market publication untouched", async ({
  page,
  browser,
}) => {
  // Usually 12–13 s on CI, but in a slow runner's hours this walk reaches 30 s
  // with no step stuck, so it alone gets three times the lane budget.
  test.slow();
  await signInBoth(page);
  const jobId = await publishDraft(page);
  // Market-published, not yet permitted: the anonymous page is the one 404.
  const notFoundBody = await expectSameNotFound(browser, jobId);
  await page.goto(`/jobs/${jobId}/brief`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  // unlisted, blocked: the address and the contact are the missing items, the
  // primary is disabled, and the address link lands focus in the editor.
  const section = page.getByTestId("job-external-publication-section");
  await expect(section).toHaveAttribute("data-face", "unlisted");
  await expect(page.getByTestId("external-publication-status")).toHaveText("− Not listed");
  await expect(page.getByTestId("external-publish")).toBeDisabled();
  await expect(page.getByTestId("external-publication-missing-employer_address")).toBeVisible();
  await expect(page.getByTestId("external-publication-missing-employer_contact")).toBeVisible();
  await page.getByTestId("external-publication-address-link").click();
  await expect(page.getByTestId("posting-hiring-organization-address")).toBeFocused();

  // The address and the contact saved through the editor's own rail.
  await page
    .getByTestId("posting-hiring-organization-address")
    .fill("10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo");
  await page.getByTestId("posting-contact-email").fill(CONTACT_EMAIL);
  await page.getByTestId("posting-save").click();
  await expect(page.getByTestId("toast")).toContainText("Saved.");
  await expect(page.getByTestId("external-publication-blockers")).toHaveCount(0);
  await expect(page.getByTestId("external-publish")).toBeEnabled();

  // The preview shows what was written — the address row included — and
  // its one hand returns to the brief.
  await page.getByTestId("external-preview-link").click();
  await expect(page).toHaveURL(`/jobs/${jobId}/public-preview`);
  // copy-free: the title, the body and the address are the posting data this walk typed, not catalog copy
  await expect(page.getByTestId("public-job-title")).toHaveText(/Listed Engineer/);
  await expect(page.getByTestId("public-job-description")).toContainText(
    // copy-free: the body this walk typed into the editor
    "Build an AI-native talent marketplace.",
  );
  await expect(page.getByTestId("public-job-condition-employer_address")).toHaveText(
    // copy-free: the address this walk typed into the editor
    "10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  );
  await expect(page.getByTestId("public-job-condition-employer_contact")).toContainText(
    CONTACT_EMAIL,
  );
  await expect(page.getByTestId("public-preview-missing")).toHaveCount(0);
  await page.getByTestId("public-preview-back").click();
  await expect(page).toHaveURL(`/jobs/${jobId}/brief`);

  // Listing: the deadline and the original listing date, then Enter on the
  // primary — a fetcher post, the Toast, focus on the heading.
  await page.getByTestId("external-valid-through").fill(dateInputYearsFromNow(1));
  await page.getByTestId("external-original-published-at").fill("2026-09-01");
  await page.getByTestId("external-publish").focus();
  await page.keyboard.press("Enter");
  // The editor's own Saved toast may still be open: pick the listing toast by its text.
  await expect(
    page.getByTestId("toast").filter({ hasText: "Listed on the internet." }),
  ).toBeVisible();
  await expect(page.locator("#publication-status")).toBeFocused();
  await expect(section).toHaveAttribute("data-face", "listed");
  await expect(page.getByTestId("external-publication-status")).toHaveText("○ Listed");
  await expect(page.getByTestId("external-public-url")).toHaveText(
    new RegExp(`/public/jobs/${jobId}$`),
  );
  await expect(page.getByTestId("external-open-public")).toHaveAttribute(
    "href",
    new RegExp(`/public/jobs/${jobId}$`),
  );
  const publishedAtBefore = await jobPublishedAt(jobId);

  // The anonymous reader, on the very next request after the grant.
  const publicUrl = (await page.getByTestId("external-public-url").textContent())?.trim() ?? "";
  expect(publicUrl).toMatch(new RegExp(`^https?://.+/public/jobs/${jobId}$`));
  await anonymousReads(browser, jobId, publicUrl);
  // The sitemap lists the canonical with a lastmod on the very next GET; the index lists the card.
  await expectSitemapLists(browser, publicUrl, true);
  await expectIndexLists(browser, jobId, true);

  // The recruitment stops and restarts: 410, the candidate's face, 200 again.
  await recruitmentStops(browser, jobId, publicUrl);

  // Withdrawal, keyboard only: Space opens, focus lands on cancel, Escape
  // returns it to the trigger; Enter opens again, Shift+Tab reaches the danger
  // button, which stands before cancel, and Enter confirms.
  const withdrawStart = page.getByTestId("external-withdraw-start");
  await withdrawStart.focus();
  await page.keyboard.press("Space");
  const armed = page.locator("[data-confirm-armed='true']");
  await expect(armed).toContainText(
    "This withdraws the internet listing. The market publication continues. Copies held by search engines and external sites are not removed at once.",
  );
  await expect(armed.locator("[data-confirm-cancel='true']")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(armed).toHaveCount(0);
  await expect(withdrawStart).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(armed.locator("[data-confirm-cancel='true']")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.getByTestId("external-withdraw-submit")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(
    page
      .getByTestId("toast")
      .filter({ hasText: "The listing was withdrawn. The market publication continues." }),
  ).toBeVisible();
  await expect(page.locator("#publication-status")).toBeFocused();
  await expect(section).toHaveAttribute("data-face", "unlisted");
  // The original listing date is retained for the next listing and no longer asked.
  await expect(page.getByTestId("external-original-published-at-stored")).toBeVisible();
  await expect(page.getByTestId("external-original-published-at")).toHaveCount(0);
  expect(await jobPublishedAt(jobId)).toBe(publishedAtBefore);
  // Withdrawn: the anonymous page is the same 404 again, with no worker between.
  expect(await expectSameNotFound(browser, jobId)).toBe(notFoundBody);
  // And neither the sitemap nor the index lists it.
  await expectSitemapLists(browser, publicUrl, false);
  await expectIndexLists(browser, jobId, false);
});
