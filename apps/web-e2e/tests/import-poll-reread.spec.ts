import enCommon from "../../web/app/locales/en/common.json" with { type: "json" };
import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import {
  processQueuedImportSources,
  processQueuedOrgImportSources,
} from "../helpers/import-worker";
import { createDraft } from "../helpers/job-editor";
import { holdPageClock, IMPORT_BEAT_MS, walkLostPageRereads } from "../helpers/page-reread-failed";
import { personByEmail, signIn, signInBoth, signInStaff } from "../helpers/session";

/**
 * A page that was handed a source re-reads itself every five seconds while
 * the source is waiting or being read (design ledger D-295). Somebody is
 * typing on that page while they wait: a re-read that never reaches the
 * server leaves the page, the navigation above it, the open form and what
 * was typed into it as they are — no error screen, no sentence — and the
 * next beat that arrives turns the row to Loaded, with what was typed
 * still there.
 *
 * Each walk owns its account and the one URL it registers, and runs the
 * worker through the scripted seams of `helpers/import-worker.ts` while the
 * page cannot read. The company's rail is one per organization, so those
 * walks remove their row at the end.
 */

async function registerUrl(page: Page, url: string): Promise<void> {
  await expect(async () => {
    await page.getByTestId("import-url-input").fill(url);
    await expect(page.getByTestId("import-url-add")).toBeEnabled({ timeout: 1500 });
  }).toPass();
  await page.getByTestId("import-url-add").click();
  await page.getByTestId("import-submit").click();
  await expect(page.getByTestId("import-row").filter({ hasText: url })).toContainText("Waiting");
}

async function organizationOf(email: string): Promise<string> {
  const id = await withDb(
    async (client) =>
      (
        await client.query<{ id: string }>(
          "SELECT organization_id AS id FROM staff_auth_users WHERE email = $1",
          [email],
        )
      ).rows[0]?.id,
  );
  if (id === undefined) throw new Error("staff account has no organization");
  return id;
}

const removeOrgSource = (organizationId: string, url: string) =>
  withDb((client) =>
    client.query(
      "DELETE FROM organization_import_sources WHERE organization_id = $1 AND ref = $2",
      [organizationId, url],
    ),
  );

/** What every walk looks for while the page cannot read, and after it can: the row's chip, the field, the navigation. */
function standing(page: Page, url: string, field: string, typed: string) {
  const row = page.getByTestId("import-row").filter({ hasText: url });
  const pageStands = async () => {
    await expect(page.getByTestId("shell-nav")).toBeVisible();
    await expect(page.getByTestId(field)).toHaveValue(typed);
  };
  return {
    kept: async () => {
      await pageStands();
      await expect(row).toContainText("Waiting");
    },
    refreshed: async () => {
      await expect(row).toContainText("Loaded");
      await expect(row).not.toContainText("Waiting");
      await pageStands();
    },
  };
}

/** The candidate's profile with one queued URL and an achievement half typed into an open work form. */
async function openProfile(page: Page) {
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  await holdPageClock(page);
  await page.goto("/profile");
  await expectHydrated(page);
  const url = `https://import-e2e.example.com/reread/${randomUUID().slice(0, 8)}`;
  await registerUrl(page, url);
  await page.getByTestId("work-add").click();
  await page.getByTestId("work-form-summary").fill("Unfinished achievement");
  return {
    process: async () => {
      expect(await processQueuedImportSources(person.id)).toBe(1);
    },
    ...standing(page, url, "work-form-summary", "Unfinished achievement"),
  };
}

/** A job's brief with one queued URL and a probation note half typed into the editor. */
async function openBrief(page: Page) {
  const email = await signInBoth(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const organizationId = await organizationOf(email);
  const jobId = await createDraft(page, `Refresh ${randomUUID().slice(0, 6)}`);
  await holdPageClock(page);
  await page.goto(`/jobs/${jobId}/brief`);
  await expectHydrated(page);
  const url = `https://import-e2e.example.com/reread/${randomUUID().slice(0, 8)}`;
  await registerUrl(page, url);
  await page.getByTestId("posting-probation").selectOption("exists");
  await page.getByTestId("posting-probation-detail").fill("Draft probation terms");
  return {
    readPath: `/jobs/${jobId}/brief.data`,
    process: async () => {
      expect(await processQueuedOrgImportSources(organizationId, [url])).toBe(1);
    },
    cleanup: () => removeOrgSource(organizationId, url),
    ...standing(page, url, "posting-probation-detail", "Draft probation terms"),
  };
}

test("profile keeps unfinished work through two missed reads and shows the loaded source on recovery", async ({
  page,
}) => {
  const seat = await openProfile(page);
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: IMPORT_BEAT_MS,
    readPath: "/profile.data",
    readsPerBeat: 1,
    cut: "read",
    change: seat.process,
    kept: seat.kept,
    refreshed: seat.refreshed,
  });
});

test("company keeps the draft introduction through two missed reads and shows the loaded source on recovery", async ({
  page,
}) => {
  const email = `import-reread-${randomUUID().slice(0, 8)}@example.com`;
  await signInStaff(page, email, "Import Reread Staff");
  const organizationId = await organizationOf(email);
  const url = `https://import-e2e.example.com/reread/${randomUUID().slice(0, 8)}`;
  try {
    await holdPageClock(page);
    await page.goto("/company");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    await expectHydrated(page);
    await registerUrl(page, url);
    await page.getByTestId("company-intro-edit").click();
    await page.getByTestId("md-editor-textarea").fill("Unfinished introduction");
    const seat = standing(page, url, "md-editor-textarea", "Unfinished introduction");
    await walkLostPageRereads(page, {
      errors: enCommon.error,
      beatMs: IMPORT_BEAT_MS,
      readPath: "/company.data",
      readsPerBeat: 1,
      cut: "read",
      change: async () => {
        expect(await processQueuedOrgImportSources(organizationId, [url])).toBe(1);
      },
      kept: seat.kept,
      refreshed: seat.refreshed,
    });
  } finally {
    await removeOrgSource(organizationId, url);
  }
});

test("job keeps the count and conditions visible without errors offline and loads the source on recovery", async ({
  page,
}) => {
  const seat = await openBrief(page);
  // The count is re-read with the page. Nobody changed a criterion: the number on show is still the number for
  // the criteria the note names, so it stays and nothing is said.
  const countFailed = page.getByTestId("fit-count-read-failed");
  const countRetry = page.getByTestId("fit-count-read-failed-retry");
  const count = page.getByTestId("fit-count");
  const note = page.getByTestId("fit-note");
  try {
    await expect(count).toBeVisible();
    await expect(count).toHaveText(/\d/);
    await expect(countFailed).toHaveText("");
    const counted = await count.innerText();
    const noted = await note.innerText();
    const countSilent = async () => {
      await expect(note).toHaveText(noted);
      await expect(countFailed).toHaveText("");
      await expect(countRetry).toHaveCount(0);
      await expect(page.getByText(enCommon.error.readFailed)).toHaveCount(0);
    };
    await walkLostPageRereads(page, {
      errors: enCommon.error,
      beatMs: IMPORT_BEAT_MS,
      readPath: seat.readPath,
      readsPerBeat: 1,
      cut: "line",
      change: seat.process,
      kept: async () => {
        await seat.kept();
        // No read arrives with the line down: the number is the one that stood.
        await expect(count).toHaveText(counted);
        await countSilent();
      },
      refreshed: async () => {
        await seat.refreshed();
        // The beat that arrives counts again; other walks sign people up meanwhile, so only a number is looked for.
        await expect(count).toHaveText(/\d/);
        await countSilent();
      },
    });
  } finally {
    await seat.cleanup();
  }
});

test("open settings retain text offline without errors even in hidden tabs", async ({ page }) => {
  // The settings are opened over the profile by their own address; the queued source keeps the page's clock running.
  const email = await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  await holdPageClock(page);
  await page.goto("/profile");
  await expectHydrated(page);
  const url = `https://import-e2e.example.com/reread/${randomUUID().slice(0, 8)}`;
  await registerUrl(page, url);
  await page.goto("/profile?settings=account");
  await expectHydrated(page);
  const modal = page.getByTestId("settings-modal");
  await expect(modal).toBeVisible();
  const field = page.getByTestId("phone-number-input");
  await expect(field).toBeVisible();
  await field.fill("9012345");
  const settingsStand = async () => {
    await expect(modal).toBeVisible();
    await expect(field).toHaveValue("9012345");
    // Every tab's seat, the hidden ones among them: the walk holds the document to no new alert; this names them.
    await expect(page.locator('[data-testid^="settings-read-failed-"]')).toHaveCount(0);
    await expect(page.getByText(enCommon.error.readFailed)).toHaveCount(0);
  };
  await walkLostPageRereads(page, {
    errors: enCommon.error,
    beatMs: IMPORT_BEAT_MS,
    readPath: "/profile.data",
    readsPerBeat: 1,
    cut: "line",
    change: async () => {
      expect(await processQueuedImportSources(person.id)).toBe(1);
    },
    kept: settingsStand,
    refreshed: settingsStand,
  });
});
