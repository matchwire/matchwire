import { randomUUID } from "node:crypto";
import { type Browser, type Page, expect, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { personByEmail, signInBoth } from "../helpers/session";
import { JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The job settings tab's rail, over a job this spec seeds for its own
 * organization. The rail's fold (D-260): below 981px of window width the rail is a row
 * of chips, from 981 a column, and the chip's shape switches at that same
 * width — read at 979, 980 and 981 off the real page, because a class name
 * can say "the same number" and only a browser can say the chip at 980 is a
 * chip.
 */

const suffix = randomUUID().slice(0, 8);

/** A published job of the signed-in staff member's own organization. */
async function seedJob(email: string, title: string): Promise<string> {
  const person = await personByEmail(email);
  const jobId = randomUUID();
  const posting = JSON.stringify({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "Run the platform.",
    hiringOrganization: { name: "matchwire" },
  });
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO jobs (id, organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, $4, now())`,
      [jobId, person.organizationId, title, posting],
    );
    await client.query(
      `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
      [person.organizationId, jobId, posting],
    );
  });
  return jobId;
}

const TRANSPARENT = "rgba(0, 0, 0, 0)";

/**
 * The rail and one link that is not the current page, as drawn in a window
 * `width` wide. A page opened at the width, never one resized to it: a narrow
 * window shrunk on the way reads the layout it had before.
 */
async function railAt(browser: Browser, signedIn: Page, path: string, width: number) {
  const context = await browser.newContext({
    locale: "en-US",
    storageState: await signedIn.context().storageState(),
    viewport: { width, height: 800 },
  });
  try {
    const page = await context.newPage();
    await page.goto(path);
    await expect(page.getByTestId("settings-rail")).toBeVisible();
    await expect(page.getByTestId("settings-panel-link-seat")).not.toHaveAttribute(
      "aria-current",
      "page",
    );
    return await page.evaluate(() => {
      const rail = document.querySelector('[data-testid="settings-rail"]');
      const link = document.querySelector('[data-testid="settings-panel-link-seat"]');
      if (rail === null || link === null) throw new Error("the rail was not drawn");
      const style = getComputedStyle(link);
      return {
        window: window.innerWidth,
        direction: getComputedStyle(rail).flexDirection,
        border: style.borderTopColor,
        radius: style.borderTopLeftRadius,
        paddingTop: style.paddingTop,
        paddingBottom: style.paddingBottom,
        height: link.getBoundingClientRect().height,
      };
    });
  } finally {
    await context.close();
  }
}

test("settings: a window 980px wide draws the same chip row as one 979px wide, and the column starts at 981", async ({
  page,
  browser,
}) => {
  const email = `job-settings-fold-${suffix}@example.com`;
  await signInBoth(page, email, "Settings Fold");
  const path = `/jobs/${await seedJob(email, `Fold ${suffix}`)}/settings`;

  const at979 = await railAt(browser, page, path, 979);
  const at980 = await railAt(browser, page, path, 980);
  const at981 = await railAt(browser, page, path, 981);
  expect([at979.window, at980.window, at981.window]).toEqual([979, 980, 981]);

  // 979: the chip row this page has always drawn below the fold.
  expect(at979.direction).toBe("row");
  expect(at979.border).not.toBe(TRANSPARENT);
  // 980: the same row and the same chip — its border, corners, padding and
  // height — not a row of the column's borderless links.
  expect(at980.direction).toBe("row");
  expect(at980.border).not.toBe(TRANSPARENT);
  expect({ ...at980, window: 979 }).toEqual(at979);
  // 981: the column, whose links carry no visible border.
  expect(at981.direction).toBe("column");
  expect(at981.border).toBe(TRANSPARENT);
  expect(at981.radius).not.toBe(at979.radius);
});
