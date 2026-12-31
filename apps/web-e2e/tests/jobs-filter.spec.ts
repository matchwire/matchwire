import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import { personByEmail, signInStaff } from "../helpers/session";
import {
  delayTabReads,
  expectNoPendingUnderBudget,
  installTabMoveObservers,
  readTabMoveCounts,
  resetTabMoveCounts,
  undelayTabReads,
} from "../helpers/tab-moves";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

function posting(title: string): string {
  return JSON.stringify({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "A job for the owner filter test.",
    hiringOrganization: { name: "Acme Inc." },
  });
}

/** Two published jobs; the viewer owns exactly one of them. */
async function seedOwnedJobs(
  suffix: string,
  ownerPersonId: string,
): Promise<{ mineId: string; othersId: string }> {
  return await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const insertJob = async (title: string): Promise<string> =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO jobs (organization_id, title, posting, published_at)
             VALUES ($1, $2, $3, now()) RETURNING id`,
          [organization.id, title, posting(title)],
        )
      ).rows[0]?.id as string;
    const mineId = await insertJob(`My job ${suffix}`);
    const othersId = await insertJob(`Other job ${suffix}`);
    const other = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume) VALUES ($1, $2) RETURNING id`,
        [
          `Other owner ${suffix}`,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: `Other owner ${suffix}` },
          }),
        ],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'owner'), ($1, $4, $5, 'owner')`,
      [organization.id, mineId, ownerPersonId, othersId, other?.id],
    );
    return { mineId, othersId };
  });
}

/**
 * Three rows for the three tabs: a published job (Published), an unpublished
 * one (Draft) and a closed requisition (Ended), all owned by the viewer so the
 * rows carry the owners line too.
 */
async function seedTabRows(
  suffix: string,
  ownerPersonId: string,
): Promise<{ openId: string; draftId: string; closedId: string }> {
  return await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const insertJob = async (title: string, published: boolean): Promise<string> =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO jobs (organization_id, title, posting, published_at)
             VALUES ($1, $2, $3, CASE WHEN $4 THEN now() ELSE NULL END) RETURNING id`,
          [organization.id, title, posting(title), published],
        )
      ).rows[0]?.id as string;
    const openId = await insertJob(`Width check Published ${suffix}`, true);
    const draftId = await insertJob(`Width check Draft ${suffix}`, false);
    const closedId = await insertJob(`Width check Ended ${suffix}`, true);
    await client.query(
      `INSERT INTO requisitions (organization_id, job_id, state) VALUES ($1, $2, 'closed')`,
      [organization.id, closedId],
    );
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $5, 'owner'), ($1, $3, $5, 'owner'), ($1, $4, $5, 'owner')`,
      [organization.id, openId, draftId, closedId, ownerPersonId],
    );
    return { openId, draftId, closedId };
  });
}

/**
 * One draft more than a page of the ledger holds. They are dated a month back:
 * the ledger lists the newest first, so they stand behind every draft that
 * another walk of the lane makes.
 */
async function seedPageOfDrafts(suffix: string, organizationId: string): Promise<void> {
  const title = `Paged draft ${suffix}`;
  await withDb((client) =>
    client.query(
      `INSERT INTO jobs (organization_id, title, posting, created_at)
         SELECT $1, $2, $3, now() - interval '30 days' FROM generate_series(1, 21)`,
      [organizationId, title, posting(title)],
    ),
  );
}

/** The ledger pager's number link. */
function pageLink(page: Page, label: string) {
  return page
    .getByRole("navigation", { name: "Pagination" })
    .getByRole("link", { name: label, exact: true });
}

/**
 * The ledger at a viewport: the document never scrolls sideways and every
 * row's Last activity ends inside its own row link. Returns the measured
 * widths per tab for the test's evidence.
 */
async function expectLedgerFits(
  page: Page,
  viewport: { width: number; height: number },
  expectedRows: Record<string, string>,
): Promise<string[]> {
  await page.setViewportSize(viewport);
  const measured: string[] = [];
  for (const [query, rowId] of Object.entries(expectedRows)) {
    await page.goto(`/jobs${query}`);
    await expectHydrated(page);
    await expect(page.getByTestId(`job-${rowId}`)).toBeVisible();
    const widths = await page.evaluate(collectPageMetrics);
    measured.push(
      `${viewport.width}×${viewport.height} /jobs${query}: ${widths.scrollWidth}/${widths.offsetWidth}`,
    );
    expect(pageOverflowPx(widths), `${viewport.width} /jobs${query}`).toBeLessThanOrEqual(0);
    const links = page.locator('[data-testid^="job-link-"]');
    const count = await links.count();
    expect(count, `${viewport.width} /jobs${query} rows`).toBeGreaterThan(0);
    for (let index = 0; index < count; index += 1) {
      const link = links.nth(index);
      const linkBox = await link.boundingBox();
      const moveBox = await link.locator('[data-testid^="job-last-move-"]').boundingBox();
      if (linkBox === null || moveBox === null) throw new Error("no box");
      expect(
        moveBox.x + moveBox.width,
        `${viewport.width} /jobs${query} row ${index} last move`,
      ).toBeLessThanOrEqual(linkBox.x + linkBox.width);
    }
  }
  return measured;
}

test("All three tabs keep Last activity inside the row without overflow at 768×1024 and 1024×768", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `jobs-width-${suffix}@example.com`;
  await signInStaff(page, email, "Width Staff");
  const person = await personByEmail(email);
  const seeded = await seedTabRows(suffix, person.id);
  const tabs = {
    "": seeded.openId,
    "?tab=draft": seeded.draftId,
    "?tab=closed": seeded.closedId,
  };
  const viewport = page.viewportSize();
  try {
    // 768 is where Tailwind's `md` switches the row onto the two-tier grid;
    // 1024 is where `lg` switches it onto the ledger's columns (B-4).
    const measured = [
      ...(await expectLedgerFits(page, { width: 768, height: 1024 }, tabs)),
      ...(await expectLedgerFits(page, { width: 1024, height: 768 }, tabs)),
    ];
    testInfo.annotations.push({ type: "measured", description: measured.join("; ") });
  } finally {
    if (viewport !== null) await page.setViewportSize(viewport);
  }
});

test("Tabs, owner filter and paging stay interactive during 300 ms reads with pending feedback and no scrim", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `jobs-lens-${suffix}@example.com`;
  await signInStaff(page, email, "Lens Staff");
  const person = await personByEmail(email);
  const seeded = await seedOwnedJobs(suffix, person.id);
  await seedPageOfDrafts(suffix, person.organizationId);

  await page.goto("/jobs");
  await expectHydrated(page);
  await expect(page.getByTestId("jobs-tab-open")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId(`job-${seeded.mineId}`)).toBeVisible();
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  await installTabMoveObservers(page, {
    busyTestId: "jobs-lens",
    triggerSelector: '[data-testid^="jobs-tab-"]',
  });
  await delayTabReads(page);

  // The pressed tab's underline moves before the read returns; the previous
  // list stays drawn until the draft lens (the organization's drafts, never
  // the viewer's published job) replaces it.
  await page.getByTestId("jobs-tab-draft").click();
  await expect(page.getByTestId("jobs-tab-draft")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/jobs\?tab=draft$/);
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`job-${seeded.mineId}`)).toHaveCount(0);
  await page.getByTestId("jobs-tab-open").click();
  await expect(page.getByTestId("jobs-tab-open")).toHaveAttribute("aria-current", "page");
  await expect(page).toHaveURL(/\/jobs$/);
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`job-${seeded.mineId}`)).toBeVisible();
  await page.getByTestId("jobs-tab-draft").click();
  await expect(page).toHaveURL(/\/jobs\?tab=draft$/);
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  // The pager is the same move: page 2 and back, each read 300 ms late.
  await pageLink(page, "2").click();
  await expect(page).toHaveURL(/\/jobs\?tab=draft&page=2$/);
  await expect(pageLink(page, "2")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  await pageLink(page, "1").click();
  await expect(page).toHaveURL(/\/jobs\?tab=draft$/);
  await expect(pageLink(page, "1")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  // The owner lens is the same move on the same ledger (Gate 1 Q2).
  await page.getByTestId("jobs-owner-mine").click();
  await expect(page).toHaveURL(/\/jobs\?tab=draft&owner=me$/);
  await expect(page.getByTestId("jobs-owner-mine")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");

  const delayed = await readTabMoveCounts(page);
  expect(delayed).toBeDefined();
  expect(delayed?.scrims).toBe(0);
  expect(delayed?.busy).toBeGreaterThanOrEqual(6);
  expect(delayed?.pending).toBeGreaterThanOrEqual(1);
  expect(delayed?.underlineFirst).toBeGreaterThanOrEqual(3);
  expect(delayed?.disabledWhileBusy).toBe(0);
  await expect(page.getByTestId("tab-pending")).toHaveCount(0);
  await expect(page.locator('[data-testid^="jobs-tab-"][aria-busy]')).toHaveCount(0);

  // The control round: the same moves with no delay show neither the scrim
  // nor the pending face.
  await undelayTabReads(page);
  await resetTabMoveCounts(page);
  await page.getByTestId("jobs-tab-open").click();
  await expect(page).toHaveURL(/\/jobs\?owner=me$/);
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId(`job-${seeded.mineId}`)).toBeVisible();
  await page.getByTestId("jobs-tab-draft").click();
  await expect(page).toHaveURL(/\/jobs\?tab=draft&owner=me$/);
  await expect(page.getByTestId("jobs-lens")).toHaveAttribute("aria-busy", "false");
  const undelayed = await readTabMoveCounts(page);
  expect(undelayed).toBeDefined();
  expect(undelayed?.scrims).toBe(0);
  expectNoPendingUnderBudget(undelayed);
  expect(undelayed?.disabledWhileBusy).toBe(0);
});
