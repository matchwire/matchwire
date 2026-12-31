import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { seedScenePublishedJob } from "../helpers/candidate-seed";
import { withDb } from "../helpers/db";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import { personByEmail, signInBoth } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

/**
 * Covers employer-report empty state, market and per-job sections, URL-driven
 * windows, funnel counts, non-empty job selection, and persisted next-action
 * responses. Reports scope every count to selected jobs; the empty-state test
 * truncates jobs and therefore runs serially.
 */

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);

/** Serial-state carried across tests (fresh contexts per test). */
let organizationId = "";
let jobA = "";
let jobB = "";

async function signInReportStaff(page: Page): Promise<void> {
  const email = await signInBoth(page, `report-staff-${suffix}@example.com`, "Report Staff");
  const person = await personByEmail(email);
  organizationId = person.organizationId;
}

async function seedJob(title: string): Promise<string> {
  return await seedScenePublishedJob({ organizationId, title, description: "E2E report posting." });
}

/**
 * The employer expresses interest in a new person — the funnel's first stage's
 * supply (ADR-0135) — backdated relative to insertion time.
 */
async function seedEmployerInterest(jobId: string, daysAgo: number): Promise<void> {
  await withDb(async (client) => {
    const person = await client.query<{ subject_token: string }>(
      `INSERT INTO persons (name, email, resume)
       VALUES ($1, $2, $3) RETURNING subject_token`,
      [
        "Morgan Candidate",
        `report-person-${randomUUID().slice(0, 8)}@example.com`,
        JSON.stringify({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Morgan Candidate" },
        }),
      ],
    );
    await client.query(
      `INSERT INTO interests
         (organization_id, provenance, occurred_at, actor_token, direction, person_token, job_id, kind)
       VALUES ($1, 'provided', now() - make_interval(days => $2), gen_random_uuid(),
               'job_to_person', $3, $4, 'interested')`,
      [organizationId, daysAgo, person.rows[0]?.subject_token, jobId],
    );
  });
}

async function askResponse(jobId: string): Promise<string | undefined> {
  return await withDb(
    async (client) =>
      (
        await client.query<{ response: string }>(
          `SELECT response FROM employer_ask_responses
            WHERE job_id = $1 AND rule = 'tell_unwritten'`,
          [jobId],
        )
      ).rows[0]?.response,
  );
}

test("with zero published jobs, /report renders the day1 empty state", async ({ page }) => {
  test.setTimeout(240_000);
  // Organization-wide TRUNCATE requires this test to run in its own serial project.
  await withDb((client) => client.query("TRUNCATE jobs CASCADE"));
  await signInReportStaff(page);
  await page.goto("/report");
  await expect(page.getByTestId("report-day1")).toBeVisible();
  await expect(page.getByTestId("report-day1-link")).toBeVisible();
});

test("with 2 published jobs and backdated capture, market and per-job sections render under the default window", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInReportStaff(page);
  jobA = await seedJob(`Report Alpha ${suffix}`);
  // A realistic long title: the 320 assertion below also covers the
  // job-name chips of the events feed and the ask cards.
  jobB = await seedJob(
    `Report Beta ${suffix} Frontend Engineer (TypeScript / Ruby on Rails) (Lead Candidate)`,
  );
  await seedEmployerInterest(jobA, 3); // This row is inside the one-month window.

  await page.goto("/report");
  // The bare URL selects the one-month default window.
  await expect(page.getByTestId("report-window-picker")).toBeVisible();
  await expect(page.getByTestId("report-window-range")).toBeVisible();
  await expect(page.getByTestId("report-market")).toBeVisible();
  await expect(page.getByTestId(`report-market-row-${jobA}`)).toBeVisible();
  await expect(page.getByTestId(`report-market-row-${jobB}`)).toBeVisible();
  // Selecting both jobs exposes per-job sections.
  await expect(page.getByTestId("report-byjob")).toBeVisible();
  await expect(page.getByTestId(`report-byjob-${jobA}`)).toBeVisible();
  await expect(page.getByTestId(`report-byjob-${jobB}`)).toBeVisible();
  // The one-month funnel includes only the three-day-old interested verb.
  await expect(page.getByTestId("report-funnel-total-count-interested")).toHaveText("1");
});

test("switching the window updates the URL, the range line, and the funnel counts", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInReportStaff(page);
  await seedEmployerInterest(jobA, 45); // This row is outside one month but inside three.

  await page.goto("/report");
  await expect(page.getByTestId("report-funnel-total-count-interested")).toHaveText("1");
  const rangeM1 = await page.getByTestId("report-window-range").textContent();
  // The first link must stay within half a pixel as the selected label
  // changes weight and the dates change width. Compare within this run (ADR-0140).
  const tabAtM1 = await page.getByTestId("report-window-m1").boundingBox();

  await page.getByTestId("report-window-m3").click();
  await expect(page).toHaveURL(/\/report\?w=m3$/);
  await expect(page.getByTestId("report-funnel-total-count-interested")).toHaveText("2");
  const rangeM3 = await page.getByTestId("report-window-range").textContent();
  expect(rangeM3).not.toBe(rangeM1);
  const tabAtM3 = await page.getByTestId("report-window-m1").boundingBox();
  expect(tabAtM3?.x).toBeCloseTo(tabAtM1?.x ?? Number.NaN, 0);

  await page.getByTestId("report-window-m6").click();
  await expect(page).toHaveURL(/\/report\?w=m6$/);
  await expect(page.getByTestId("report-funnel-total-count-interested")).toHaveText("2");
  const tabAtM6 = await page.getByTestId("report-window-m1").boundingBox();
  expect(tabAtM6?.x).toBeCloseTo(tabAtM1?.x ?? Number.NaN, 0);
});

test("job chips filter the sections; the last selected chip cannot be removed", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInReportStaff(page);

  await page.goto("/report");
  // Removing B writes a single-job URL and collapses the multi-job section.
  await page.getByTestId(`report-job-chip-${jobB}`).click();
  await expect(page).toHaveURL(new RegExp(`/report\\?job=${jobA}$`));
  await expect(page.getByTestId(`report-market-row-${jobB}`)).toHaveCount(0);
  await expect(page.getByTestId("report-byjob")).toHaveCount(0);
  // The final chip is inert so zero selection is structurally impossible.
  const tagName = await page
    .getByTestId(`report-job-chip-${jobA}`)
    .evaluate((element) => element.tagName);
  expect(tagName).toBe("SPAN");
  // The all control restores the full selection.
  await page.getByTestId("report-job-chip-all").click();
  await expect(page).toHaveURL(/\/report$/);
  await expect(page.getByTestId(`report-market-row-${jobB}`)).toBeVisible();
});

test("At 320×844 the report fits all three windows and four job filter states", async ({
  page,
}, testInfo) => {
  test.setTimeout(240_000);
  await signInReportStaff(page);
  const viewport = page.viewportSize();
  try {
    await page.setViewportSize({ width: 320, height: 844 });
    const measured: string[] = [];
    for (const window of ["m1", "m3", "m6"]) {
      for (const [label, job] of [
        ["all", null],
        ["A", jobA],
        ["B", jobB],
        ["A,B", `${jobA},${jobB}`],
      ] as const) {
        const params = new URLSearchParams({ w: window });
        if (job !== null) params.set("job", job);
        await page.goto(`/report?${params.toString()}`);
        await expect(page.getByTestId("report-window-range")).toBeVisible();
        await expect(page.getByTestId("report-market")).toBeVisible();
        if (label === "all" || label === "A,B") {
          // The per-job funnels (the widest fixed-minimum grid) are on the page.
          await expect(page.getByTestId("report-byjob")).toBeVisible();
        }
        const widths = await page.evaluate(collectPageMetrics);
        measured.push(`${window}/${label}: ${widths.scrollWidth}/${widths.offsetWidth}`);
        expect(pageOverflowPx(widths), `w=${window} job=${label}`).toBeLessThanOrEqual(0);
      }
    }
    testInfo.annotations.push({ type: "measured", description: measured.join("; ") });
  } finally {
    if (viewport !== null) await page.setViewportSize(viewport);
  }
});

test("The tell_unwritten prompt remembers later, redirects yes to the form and hides the card for no", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInReportStaff(page);
  // Fill job B's brief so only job A emits this rule and its rule-keyed test ID is unique.
  await withDb((client) =>
    client.query(
      `INSERT INTO job_briefs (organization_id, job_id, meet_criteria, talking_points)
       VALUES ($1, $2, 'Meeting criteria provided', 'Pitch provided')
       ON CONFLICT (job_id) DO UPDATE SET meet_criteria = EXCLUDED.meet_criteria,
         talking_points = EXCLUDED.talking_points`,
      [organizationId, jobB],
    ),
  );

  await page.goto("/report");
  await expect(page.getByTestId("report-next")).toBeVisible();
  await expect(page.getByTestId("report-ask-tell_unwritten")).toBeVisible();

  await page.getByTestId("report-ask-later-tell_unwritten").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Recorded as “later.”" })).toBeVisible();
  await expect.poll(async () => await askResponse(jobA), { timeout: 10_000 }).toBe("later");
  await page.goto("/report");
  await expect(page.getByTestId("report-ask-tell_unwritten")).toBeVisible();

  // Yes overwrites the response and redirects to private job notes.
  await page.getByTestId("report-ask-have-tell_unwritten").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobA}/tell$`));
  expect(await askResponse(jobA)).toBe("have");

  // No persists and suppresses the same job-rule pair: verb toast, then the
  // revalidated page removes the answered card with no navigation.
  await page.goto("/report");
  await page.getByTestId("report-ask-none-tell_unwritten").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Recorded as “no.”" })).toBeVisible();
  await expect(page.getByTestId("report-ask-tell_unwritten")).toHaveCount(0);
  expect(await askResponse(jobA)).toBe("none");
});
