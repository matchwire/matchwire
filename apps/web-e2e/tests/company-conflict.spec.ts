import { randomUUID } from "node:crypto";
import { type BrowserContext, expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { signInStaff } from "../helpers/session";

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
const staffEmail = `company-conflict-staff-${suffix}@example.com`;
const CONFLICT_COPY =
  "The company information was changed somewhere else. Reload the page and try again.";

async function signInMember(page: Page): Promise<void> {
  await signInStaff(page, staffEmail, "Conflict Staff");
}

async function openCompany(page: Page): Promise<void> {
  await page.goto("/company");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
}

/** Open the intro editor, replace its text, press save. */
async function saveIntro(page: Page, text: string): Promise<void> {
  await page.getByTestId("company-intro-edit").click();
  await page.getByTestId("md-editor-textarea").fill(text);
  await page.getByTestId("company-intro-save").click();
}

test("two tabs: the later save over a moved document is refused with the conflict Banner, the first save stays, the refused text is kept, and a repeat press is refused again — before and after the page reads again", async ({
  page,
  browser,
}) => {
  test.setTimeout(240_000);
  await signInMember(page);
  await openCompany(page);

  // Tab B: the same account, its own context, opened on the same document.
  const contextB: BrowserContext = await browser.newContext({ locale: "en-US" });
  const pageB = await contextB.newPage();
  try {
    // The staff cookie lives in A's context; sign B in through the same walk
    // (the account exists, so this is a sign-in; the roster row is idempotent).
    await signInMember(pageB);
    await openCompany(pageB);

    // A saves first.
    const textA = `Introduction A ${suffix}.`;
    await saveIntro(page, textA);
    await expect(page.getByTestId("toast").filter({ hasText: "Saved." })).toBeVisible();
    await expect(page.getByTestId("company-intro-body")).toContainText(textA);

    // B, still on the older document, saves a different sentence.
    const textB = `Introduction B ${suffix}.`;
    await saveIntro(pageB, textB);
    const banner = pageB.getByTestId("company-intro-error");
    await expect(banner).toHaveText(CONFLICT_COPY);
    await expect(banner).toHaveAttribute("role", "alert");
    // No completion toast on the refused side; the editor stays open with B's text.
    await expect(pageB.getByTestId("toast").filter({ hasText: "Saved." })).toHaveCount(0);
    await expect(pageB.getByTestId("md-editor-textarea")).toHaveValue(textB);

    // Pressing save again from the same open editor is refused the same way
    // (AC8): the router revalidated nothing after the 409, so the page still
    // carries the refused version. The second POST's own 409 is the proof —
    // the banner and the text already read the same before it lands.
    const secondPost = pageB.waitForResponse(
      (response) => response.request().method() === "POST" && response.url().includes("/company"),
      // A swallowed press (the rail ignores a submit while one is in flight)
      // must fail here, not hang until the test timeout.
      { timeout: 30_000 },
    );
    await pageB.getByTestId("company-intro-save").click();
    expect((await secondPost).status()).toBe(409);
    await expect(banner).toHaveText(CONFLICT_COPY);
    await expect(pageB.getByTestId("md-editor-textarea")).toHaveValue(textB);

    // B adds a known name: a write with no version, so it passes and the page
    // reads again. The open form now holds the version A's save moved to,
    // under text B typed without ever seeing A's sentence.
    const knownName = `Alias ${suffix}`;
    await pageB.getByTestId("company-known-name-input").fill(knownName);
    await pageB.getByTestId("company-known-name-add").click();
    const knownNameRow = pageB.getByTestId("company-known-name-row").filter({ hasText: knownName });
    await expect(knownNameRow).toHaveCount(1);
    // That answer lowers the section's banner; the next refusal raises it again.
    await expect(banner).toHaveCount(0);
    await expect(pageB.getByTestId("md-editor-textarea")).toHaveValue(textB);
    const thirdPost = pageB.waitForResponse(
      (response) => response.request().method() === "POST" && response.url().includes("/company"),
      { timeout: 30_000 },
    );
    await pageB.getByTestId("company-intro-save").click();
    expect((await thirdPost).status()).toBe(409);
    await expect(banner).toHaveText(CONFLICT_COPY);
    await expect(pageB.getByTestId("md-editor-textarea")).toHaveValue(textB);
    // The known name goes back out: the organization is the suites' shared one.
    await knownNameRow.getByTestId("company-known-name-delete").click();
    await expect(knownNameRow).toHaveCount(0);

    // The stored document is A's: B's reload shows A's sentence alone.
    await pageB.reload();
    await expect(pageB.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    await expect(pageB.getByTestId("company-intro-body")).toContainText(textA);
    await expect(pageB.getByTestId("company-intro-body")).not.toContainText(textB);
    const stored = await withDb(async (client) => {
      const result = await client.query<{ intro: string | null; version: number }>(
        `SELECT profile->>'intro' AS intro, version FROM organization_profiles
           WHERE organization_id = (SELECT organization_id FROM org_memberships
             WHERE person_id = (SELECT id FROM persons WHERE email = $1) LIMIT 1)`,
        [staffEmail],
      );
      return result.rows[0];
    });
    expect(stored?.intro).toBe(textA);
  } finally {
    await contextB.close();
  }
});
