import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import {
  scenePersonByEmail,
  seedApplicationWithSlot,
  seedReportState,
  seedScenePublishedJob,
} from "../helpers/candidate-seed";
import { signIn } from "../helpers/session";

test("The default month shows report sections and event links, and switching to three or six months updates the report", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `report-normal-${suffix}@example.com`;
  await signIn(page, email, "Report Normal");
  const candidate = await scenePersonByEmail(email);
  await seedReportState({ candidate, state: "normal" });
  const jobId = await seedScenePublishedJob({
    organizationId: candidate.organizationId,
    title: `Report Normal ${suffix}`,
  });
  // An in-window application → flow > 0 → status normal, with the applied
  // event carrying its candidacy (the linkable event shape).
  await seedApplicationWithSlot({ candidate, jobId, appliedDaysAgo: 3 });

  await page.goto("/reports");
  // Default window is m1 without a query param.
  await expect(page).toHaveURL(/\/reports$/);
  await expect(page.getByTestId("reports-window-m1")).toHaveAttribute("aria-current", "page");
  // The normal face: the events block present, no status face rendered.
  await expect(page.getByTestId("reports-events")).toBeVisible();
  await expect(page.getByTestId("reports-paused")).toHaveCount(0);
  await expect(page.getByTestId("reports-quiet")).toHaveCount(0);

  // The events row links STRAIGHT to the engagement ledger (no redirect hop).
  const eventLink = page
    .getByTestId("reports-events")
    .locator(`a[href="/engagements/${jobId}"]`)
    .first();
  await expect(eventLink).toBeVisible();
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await eventLink.click();
  await expect(page).toHaveURL(new RegExp(`/engagements/${jobId}$`));

  // Window switching: URL query and the rendered window follow.
  await page.goto("/reports");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  // The first link must stay within half a pixel as the selected label
  // changes weight. Compare within this run (ADR-0140).
  const tabAtM1 = await page.getByTestId("reports-window-m1").boundingBox();
  await page.getByTestId("reports-window-m3").click();
  await expect(page).toHaveURL(/\/reports\?window=m3$/);
  await expect(page.getByTestId("reports-window-m3")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("reports-window-m1")).not.toHaveAttribute("aria-current", "page");
  const tabAtM3 = await page.getByTestId("reports-window-m1").boundingBox();
  expect(tabAtM3?.x).toBeCloseTo(tabAtM1?.x ?? Number.NaN, 0);
  await page.getByTestId("reports-window-m6").click();
  await expect(page).toHaveURL(/\/reports\?window=m6$/);
  await expect(page.getByTestId("reports-window-m6")).toHaveAttribute("aria-current", "page");
  const tabAtM6 = await page.getByTestId("reports-window-m1").boundingBox();
  expect(tabAtM6?.x).toBeCloseTo(tabAtM1?.x ?? Number.NaN, 0);
});

test("A paused report links to settings", async ({ page }) => {
  const suffix = randomUUID().slice(0, 8);
  const email = `report-paused-${suffix}@example.com`;
  await signIn(page, email, "Report Paused");
  const candidate = await scenePersonByEmail(email);
  await seedReportState({ candidate, state: "paused" });

  await page.goto("/reports");
  const paused = page.getByTestId("reports-paused");
  await expect(paused).toBeVisible();
  await expect(page.getByTestId("reports-paused-settings")).toHaveAttribute("href", "/conditions");
});

test("Turning interest off and back on keeps the same paragraph counts for activity and market", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `report-reopen-${suffix}@example.com`;
  await signIn(page, email, "Report Reopen");
  const candidate = await scenePersonByEmail(email);
  await seedReportState({ candidate, state: "normal" });
  const jobId = await seedScenePublishedJob({
    organizationId: candidate.organizationId,
    title: `Report Reopen ${suffix}`,
  });
  // In-window movement AND one executed decision (the accepted slot).
  await seedApplicationWithSlot({
    candidate,
    jobId,
    appliedDaysAgo: 3,
    slots: [{ inDays: 9, startHour: 12, lengthHours: 1 }],
    respond: "accepted",
  });

  await page.goto("/reports");
  await expect(page.getByTestId("reports-events")).toBeVisible();
  const eventRows = page.getByTestId("reports-events").locator("li");
  const eventsBefore = await eventRows.count();
  expect(eventsBefore).toBeGreaterThan(0);
  const moveBefore = await page.getByTestId("reports-move").locator("p").count();
  const marketBefore = await page.getByTestId("reports-market").locator("p").count();

  // The walk /conditions performs: the same `saveIntent` choke, closed then open.
  await seedReportState({ candidate, state: "paused" });
  await page.goto("/reports");
  await expect(page.getByTestId("reports-paused")).toBeVisible();
  await seedReportState({ candidate, state: "normal" });

  await page.goto("/reports");
  await expect(page.getByTestId("reports-events")).toBeVisible();
  await expect(page.getByTestId("reports-paused")).toHaveCount(0);
  await expect(page.getByTestId("reports-quiet")).toHaveCount(0);
  // The walk added no paragraph to either section (no note of any kind); the
  // events it keeps counting are the report's integration test's.
  await expect(page.getByTestId("reports-move").locator("p")).toHaveCount(moveBefore);
  await expect(page.getByTestId("reports-market").locator("p")).toHaveCount(marketBefore);
});
