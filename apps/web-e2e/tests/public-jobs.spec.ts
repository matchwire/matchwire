import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { withDb } from "../helpers/db";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";

const INDEX_PAGE_SIZE = 20;
/** Two pages of the index from this seed alone, whatever else is listed. */
const LISTED_JOB_COUNT = INDEX_PAGE_SIZE + 1;

/**
 * An externally ready posting (address, contact, wage, place of work, a
 * Japanese location). The location is Hokkaido, outside the JP-13 frame the
 * candidate walks (search.spec.ts) count their market by, so these listings
 * join the public index without moving any other walk's numbers.
 */
const listedPosting = (title: string, orgName: string) =>
  JSON.stringify({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "A job on the public listing.",
    hiringOrganization: {
      name: orgName,
      address: "3F Sapporo Building, 2-1-1 Kita 1 Nishi, Chuo, Sapporo, Hokkaido",
    },
    contact: { email: "careers@example.com" },
    employmentType: "FULL_TIME",
    jobLocations: ["JP-01"],
    remote: "hybrid",
    baseSalary: { currency: "JPY", min: 6_000_000, max: 10_000_000, unit: "YEAR" },
    laborConditions: { placeOfWork: "Sapporo Office, 2-1-1 Kita 1 Nishi, Chuo, Sapporo, Hokkaido" },
  });

/**
 * `count` listed jobs under the seeded organization, the way the shipped
 * system leaves a granted internet listing (the VRT seed's shape): the
 * published job, its one version, and the `indexable` permission with an
 * open-ended deadline. The company name on the cards is this walk's own (a
 * posting field, not an organizations row). Listing dates descend by index
 * so the index's order is fixed. The organization is the first one, the way
 * `personByEmail` resolves it — the setup seeds exactly one.
 */
async function seedListedJobs(suffix: string, count: number): Promise<string[]> {
  const orgName = `Public Index ${suffix}`;
  return await withDb(async (client) => {
    const organizationId = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0]?.id;
    if (organizationId === undefined) throw new Error("no organization seeded");
    const ids: string[] = [];
    for (let index = 0; index < count; index += 1) {
      const title = `Public job ${suffix} ${String(index).padStart(2, "0")}`;
      const posting = listedPosting(title, orgName);
      const jobId = (
        await client.query<{ id: string }>(
          `INSERT INTO jobs (organization_id, title, posting, published_at)
           VALUES ($1, $2, $3, now() - interval '7 days') RETURNING id`,
          [organizationId, title, posting],
        )
      ).rows[0]?.id;
      if (jobId === undefined) throw new Error("job seed failed");
      await client.query(
        "INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)",
        [organizationId, jobId, posting],
      );
      await client.query(
        `INSERT INTO job_external_publications
           (job_id, organization_id, mode, version, policy_version, original_published_at, valid_through)
         VALUES ($1, $2, 'indexable', 1, 1, now() - make_interval(hours => $3), now() + interval '10 years')`,
        [jobId, organizationId, index + 1],
      );
      ids.push(jobId);
    }
    return ids;
  });
}

/** The index pager's number link, read from the one pager the lens draws. */
function indexPageLink(page: Page, label: string) {
  return page
    .getByTestId("public-jobs-lens")
    .getByRole("navigation")
    .getByRole("link", { name: label, exact: true });
}

test("Anonymous readers page from 1 to 2 and back without navigation, retaining pending and accessibility states (AC9)", async ({
  browser,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const jobIds = await seedListedJobs(suffix, LISTED_JOB_COUNT);
  const anonymous = await browser.newContext({
    locale: "en-US",
    extraHTTPHeaders: { "accept-language": "en-US" },
  });
  try {
    const page = await anonymous.newPage();
    await page.goto("/public/jobs");
    await expect(page.getByTestId("public-chrome")).toHaveAttribute("data-hydrated", "true");
    const lens = page.getByTestId("public-jobs-lens");
    await expect(lens).toHaveAttribute("aria-busy", "false");
    await expect(page.getByTestId("public-jobs-item")).toHaveCount(INDEX_PAGE_SIZE);
    // This seed's newest listing is on page 1: the index orders newest first,
    // and a parallel walk's fresher listing can stand above it but not push it
    // off the page unless twenty such listings exist at once.
    await expect(page.locator(`a[href="/public/jobs/${jobIds[0]}"]`)).toHaveCount(1);
    await expect(indexPageLink(page, "2")).toBeVisible();
    await installTabMoveObservers(page, {
      busyTestId: "public-jobs-lens",
      triggerSelector: '[data-testid="public-jobs-lens"] nav a',
    });
    await delayTabReads(page);

    await indexPageLink(page, "2").click();
    await expect(page).toHaveURL(/\/public\/jobs\?page=2$/);
    await expect(indexPageLink(page, "2")).toHaveAttribute("aria-current", "page");
    await expect(lens).toHaveAttribute("aria-busy", "false");
    await indexPageLink(page, "1").click();
    // Page 1 is the bare path, the index's own canonical.
    await expect(page).toHaveURL(/\/public\/jobs$/);
    await expect(indexPageLink(page, "1")).toHaveAttribute("aria-current", "page");
    await expect(lens).toHaveAttribute("aria-busy", "false");
    await indexPageLink(page, "2").click();
    await expect(page).toHaveURL(/\/public\/jobs\?page=2$/);
    await expect(lens).toHaveAttribute("aria-busy", "false");
    // Every page move lands on the heading.
    await expect(page.getByTestId("public-jobs-title")).toBeFocused();

    const delayed = await readTabMoveCounts(page);
    expect(delayed).toBeDefined();
    expect(delayed?.scrims).toBe(0);
    expect(delayed?.busy).toBeGreaterThanOrEqual(3);
    expect(delayed?.pending).toBeGreaterThanOrEqual(1);
    expect(delayed?.disabledWhileBusy).toBe(0);
    await expect(page.getByTestId("tab-pending")).toHaveCount(0);

    // The control round: the same turns with no delay show neither the scrim
    // nor the pending face.
    await undelayTabReads(page);
    await resetTabMoveCounts(page);
    await indexPageLink(page, "1").click();
    await expect(page).toHaveURL(/\/public\/jobs$/);
    await expect(lens).toHaveAttribute("aria-busy", "false");
    await indexPageLink(page, "2").click();
    await expect(page).toHaveURL(/\/public\/jobs\?page=2$/);
    await expect(lens).toHaveAttribute("aria-busy", "false");
    const undelayed = await readTabMoveCounts(page);
    expect(undelayed).toBeDefined();
    expect(undelayed?.scrims).toBe(0);
    expectNoPendingUnderBudget(undelayed);
    expect(undelayed?.disabledWhileBusy).toBe(0);

    // The crawler's anchors are unchanged: a bare GET of page 2 spells `?page=N`
    // and carries no marker in the HTML.
    const response = await anonymous.request.get("/public/jobs?page=2");
    expect(response.status()).toBe(200);
    const main = (await response.text()).match(/<main[^>]*>(.*)<\/main>/s)?.[1] ?? "";
    expect(main).toContain('href="/public/jobs"');
    expect(main).not.toMatch(/<a [^>]*\sstate=/);
    expect(main).toContain('aria-busy="false"');
  } finally {
    await anonymous.close();
  }
});
