import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { expectHydrated } from "../helpers/hydration";
import { signInStaff } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";

/**
 * The job switcher end to end: from a page unrelated to jobs, Cmd/Ctrl+K
 * opens the overlay; the default face lists only the job with a waiting
 * decision, wearing the countless marker; typing a title and pressing Enter
 * is ONE navigation into the job room (a draft included — the ledger's full
 * set); Escape closes the overlay and returns focus to the header trigger
 * (Radix's restore — assertable only in a real browser, per the repo's
 * jsdom/e2e division).
 */

interface SwitcherSeed {
  pendingId: string;
  draftId: string;
  pendingTitle: string;
  draftTitle: string;
}

function posting(title: string): string {
  return JSON.stringify({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "A job for the switcher test.",
    hiringOrganization: { name: "Acme Inc." },
  });
}

/** One published job with an open advance decision + one draft, in the sole seeded org. */
async function seedSwitcherJobs(suffix: string): Promise<SwitcherSeed> {
  return await withDb(async (client) => {
    const organization = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0];
    if (organization === undefined) throw new Error("no organization seeded");
    const person = (
      await client.query<{ id: string }>(
        `INSERT INTO persons (name, resume)
           VALUES ($1, $2) RETURNING id`,
        [
          `Candidate ${suffix}`,
          JSON.stringify({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: `Candidate ${suffix}` },
          }),
        ],
      )
    ).rows[0];
    const pendingTitle = `Switcher SRE ${suffix}`;
    const draftTitle = `Switcher draft ${suffix}`;
    const pending = (
      await client.query<{ id: string }>(
        `INSERT INTO jobs (organization_id, title, posting, published_at)
           VALUES ($1, $2, $3, now()) RETURNING id`,
        [organization.id, pendingTitle, posting(pendingTitle)],
      )
    ).rows[0];
    const draft = (
      await client.query<{ id: string }>(
        `INSERT INTO jobs (organization_id, title, posting)
           VALUES ($1, $2, $3) RETURNING id`,
        [organization.id, draftTitle, posting(draftTitle)],
      )
    ).rows[0];
    const requisition = (
      await client.query<{ id: string }>(
        `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2) RETURNING id`,
        [organization.id, pending?.id],
      )
    ).rows[0];
    await client.query(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'applied', now(), now())`,
      [organization.id, requisition?.id, person?.id],
    );
    await seedApplicationGrant(client, organization.id, person?.id as string);
    return {
      pendingId: pending?.id as string,
      draftId: draft?.id as string,
      pendingTitle,
      draftTitle,
    };
  });
}

test("Cmd+K shows pending decisions globally, Enter navigates once after search and Escape restores focus", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const seeded = await seedSwitcherJobs(suffix);
  await signInStaff(page, `switcher-${suffix}@example.com`, "Switcher Staff");

  // A page unrelated to jobs: the report. The chord must reach it globally.
  await page.goto("/report");
  await expectHydrated(page);
  await page.keyboard.press("ControlOrMeta+k");
  const input = page.getByTestId("job-switcher-input");
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();

  // Default face: the pending job wears the countless registry word; the
  // draft (no waiting decision) stays off this face.
  await expect(page.getByTestId(`job-switcher-decision-pending-${seeded.pendingId}`)).toHaveText(
    "Awaiting decision",
  );
  await expect(page.getByTestId(`job-switcher-option-${seeded.draftId}`)).toHaveCount(0);
  await expect(page.getByTestId("job-switcher-all-jobs")).toBeVisible();

  // Search face: the draft joins by title with the existing publication word,
  // and Enter lands in its room in one navigation.
  await input.fill(seeded.draftTitle);
  await expect(page.getByTestId(`job-switcher-option-${seeded.draftId}`)).toContainText("Draft");
  const navigations: string[] = [];
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(new URL(frame.url()).pathname);
  });
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/jobs/${seeded.draftId}$`));
  await expect(page.getByTestId("job-switcher-input")).toHaveCount(0);

  // Trigger click reopens; Escape closes and focus returns to the trigger.
  const trigger = page.getByTestId("job-switcher-trigger");
  await trigger.click();
  await expect(page.getByTestId("job-switcher-input")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("job-switcher-input")).toHaveCount(0);
  await expect(trigger).toBeFocused();
  // The whole walk after Enter made that one navigation.
  expect(navigations).toEqual([`/jobs/${seeded.draftId}`]);
});
