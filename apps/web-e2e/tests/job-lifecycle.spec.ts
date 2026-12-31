import { randomUUID } from "node:crypto";
import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import { seedApplicationGrant, withDb } from "../helpers/db";
import { holdPosts } from "../helpers/held-posts";
import { createDraft, fillStatutorySections } from "../helpers/job-editor";
import { jobPublishedAt, jobVersions, reindexJobPayloads } from "../helpers/jobs";
import { seedSreOccupation } from "../helpers/occupations";
import { signInBoth, signInStaff } from "../helpers/session";
import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";

test.describe.configure({ mode: "serial" });

/** Serial-state carried across tests (fresh contexts per test). */
let publishedJobId = "";
let memberEmail = "";

async function signInMemberStaff(page: Page): Promise<string> {
  return await signInBoth(page);
}

/** Page-scoped scrim counter — a true navigation would reset it to undefined. */
async function armScrimCounter(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __scrimCount?: number }).__scrimCount = 0;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          const hasScrim =
            node instanceof HTMLElement &&
            (node.matches('[data-testid="navigation-progress"]') ||
              node.querySelector('[data-testid="navigation-progress"]') !== null);
          if (hasScrim) {
            (window as { __scrimCount?: number }).__scrimCount =
              ((window as { __scrimCount?: number }).__scrimCount ?? 0) + 1;
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
  });
}

test("signed in, an empty list renders with New job", async ({ page }) => {
  // This truncation races every fully parallel spec that seeds jobs, so the
  // suite runs job-lifecycle.spec in its own project after `chromium`.
  await withDb((client) => client.query("TRUNCATE jobs CASCADE"));
  await signInMemberStaff(page);
  await page.goto("/jobs");
  await expect(page.getByTestId("jobs-empty")).toBeVisible();
  await expect(page.getByTestId("job-create-link")).toBeVisible();
});

function expectIdsOnlyPayloads(
  payloads: Record<string, unknown>[],
  organizationId: string,
  jobId: string,
) {
  for (const payload of payloads) {
    expect(Object.keys(payload).sort()).toEqual(["jobId", "organizationId"]);
    expect(payload).toEqual({ organizationId, jobId });
  }
}

test("create → edit journey: /jobs/new redirects to the brief, statutory fill meets every publish item, versions [1,2]", async ({
  page,
}) => {
  await signInMemberStaff(page);
  const jobId = await createDraft(page, "Founding Engineer");
  expect(await jobVersions(jobId)).toEqual([1]);
  const enqueuedAfterCreate = (await reindexJobPayloads(jobId)).length;
  expect(enqueuedAfterCreate).toBe(1);

  // The publish panel lists the unmet statutory items on a fresh draft.
  await expect(page.getByTestId("publish-item-work_content")).toHaveAttribute("data-met", "true");
  await expect(page.getByTestId("publish-item-wage")).toHaveAttribute("data-met", "false");
  await expect(page.getByTestId("publish-item-smoking_policy")).toHaveAttribute(
    "data-met",
    "false",
  );

  await fillStatutorySections(page);
  await armScrimCounter(page);
  const briefUrl = page.url();
  // The in-flight face: hold the save rail's POST at
  // the network until the face has been read — the pressed Save spins
  // and is disabled, the publish trigger is disabled without spinning, and
  // exactly one POST leaves.
  const heldSave = await holdPosts(page, "**/brief.data*");
  await page.getByTestId("posting-save").click();
  await expect(page.getByTestId("posting-save")).toHaveAttribute("aria-busy", "true");
  await expect(page.getByTestId("posting-save")).toBeDisabled();
  await expect(page.getByTestId("posting-publish")).toBeDisabled();
  await expect(page.getByTestId("posting-publish")).not.toHaveAttribute("aria-busy", "true");
  await expect.poll(() => heldSave.count()).toBe(1);
  await heldSave.release();
  // The save completes on the fetcher rail: completion toast,
  // byte-identical URL, and the scrim never mounted.
  await expect(page.getByTestId("toast")).toContainText("Saved.");
  expect(page.url()).toBe(briefUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  await page.reload();
  await expect(page.getByTestId("posting-title")).toHaveValue("Founding Engineer");
  // The multi-entry list survives the reload as chips, insertion-ordered.
  await expect(page.getByTestId("posting-job-locations-chip-JP-13")).toHaveText(/Tokyo/);
  await expect(page.getByTestId("posting-job-locations-chip-JP-27")).toHaveText(/Osaka/);
  await expect(page.getByTestId(/^posting-job-locations-chip-/)).toHaveText([/Tokyo/, /Osaka/]);
  await expect(page.getByTestId("posting-place-of-work")).toHaveValue(
    "Head office, 1-1-1 Marunouchi, Chiyoda, Tokyo",
  );
  await expect(page.getByTestId("posting-work-start")).toHaveValue("09:00");
  await expect(page.getByTestId("posting-break-minutes")).toHaveValue("60");
  await expect(page.getByTestId("posting-insurance-employees_pension")).toBeChecked();
  await expect(page.getByTestId("posting-smoking-measures")).toHaveValue("no_smoking_indoors");
  // Every statutory item becomes met after the complete save.
  const items = page.locator('[data-testid^="publish-item-"]');
  const itemCount = await items.count();
  expect(itemCount).toBeGreaterThan(0);
  for (let index = 0; index < itemCount; index += 1) {
    await expect(items.nth(index)).toHaveAttribute("data-met", "true");
  }

  expect(await jobVersions(jobId)).toEqual([1, 2]);

  // Reindex pairing: the save enqueued EXACTLY ONE more ids-only job.
  const payloads = await reindexJobPayloads(jobId);
  expect(payloads.length).toBe(enqueuedAfterCreate + 1);
  const organizationId = (
    await withDb((client) =>
      client.query("SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1"),
    )
  ).rows[0].id as string;
  expectIdsOnlyPayloads(payloads, organizationId, jobId);
});

test("publish is the delegation: the room turns full at once", async ({ page }) => {
  test.setTimeout(300_000);
  const suffix = randomUUID().slice(0, 8);
  await signInMemberStaff(page);
  const jobId = await createDraft(page, `Platform Engineer ${suffix}`);

  // Publication stays disabled while the panel names unmet statutory items.
  await expect(page.getByTestId("posting-publish")).toBeDisabled();
  await expect(page.getByTestId("publish-unmet")).toContainText(
    "Passive-smoking prevention measures",
  );
  expect(await jobPublishedAt(jobId)).toBeNull();

  await fillStatutorySections(page);
  await armScrimCounter(page);
  const savedBriefUrl = page.url();
  await page.getByTestId("posting-save").click();
  // The save completes on the fetcher rail: completion toast, no navigation.
  await expect(page.getByTestId("toast")).toContainText("Saved.");
  expect(page.url()).toBe(savedBriefUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  await page.getByTestId("posting-publish").click();
  await expect(page.getByTestId("posting-publish-question")).toContainText(
    `Platform Engineer ${suffix}`,
  );
  await expect(page.getByTestId("job-head-state")).toHaveText("Draft");
  expect(await jobPublishedAt(jobId)).toBeNull();
  // Cancel closes the question and returns focus to the trigger.
  await page.locator("[data-confirm-cancel='true']").click();
  await expect(page.getByTestId("posting-publish-question")).toHaveCount(0);
  await expect(page.getByTestId("posting-publish")).toBeFocused();
  // Publishing lands in the room; the published state IS the delegation.
  await page.getByTestId("posting-publish").click();
  await page.getByTestId("posting-publish-confirm").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}$`));
  // The save's own toast (four seconds) may still be open beside this one:
  // two completed actions stack, so the walk names the one it means.
  await expect(
    page
      .getByTestId("toast")
      .filter({ hasText: "Published. Each candidate's agent starts considering it." }),
  ).toBeVisible();
  await expect(page.getByTestId("job-head-state")).toHaveText("Published");
  expect(await jobPublishedAt(jobId)).not.toBeNull();

  await expect(page.getByTestId("room-decisions")).toBeVisible();
  await expect(page.getByTestId("rail-pipeline-summary")).toBeVisible();
  await expect(page.getByTestId("job-tab-pipeline")).toBeVisible();

  // The room carries the match section (empty here — nothing indexed for this job).
  await expect(page.getByTestId("room-matches")).toBeVisible();

  // The remaining serial tests sign in as a second member.
  memberEmail = `job-member-${suffix}@example.com`;
  await signInStaff(page, memberEmail, "Member Two");

  publishedJobId = jobId;
});

test("tell: the 4 fields save on the fetcher rail beside the job highlights rail", async ({
  page,
}) => {
  expect(publishedJobId).not.toBe("");
  await signInStaff(page, memberEmail, "Member Two");

  await page.goto(`/jobs/${publishedJobId}/tell`);
  // The job highlights rail keeps the posting in view while writing (R5).
  await expect(page.getByTestId("tell-essentials")).toBeVisible();
  await expect(page.getByTestId("tell-essentials-brief-link")).toHaveAttribute(
    "href",
    `/jobs/${publishedJobId}/brief`,
  );
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const tellUrl = page.url();
  await page
    .getByTestId("tell-field-meetCriteria")
    .fill("Meet people who can explain their design decisions.");
  await page
    .getByTestId("tell-field-declineCriteria")
    .fill("Decline applicants with less than three years of implementation experience.");
  await page
    .getByTestId("tell-field-salaryLatitude")
    .fill("Offer up to JPY 16 million for someone who can contribute immediately.");
  await page
    .getByTestId("tell-field-talkingPoints")
    .fill("Highlight our AI-native engineering culture.");
  await page.getByTestId("tell-save").click();
  // The save completes on the fetcher rail: completion toast, no navigation,
  // and the full-screen scrim never mounted.
  // The toast's words live in its body; the close at the row's end carries
  // its own visible word (D-237).
  await expect(page.getByTestId("toast").getByTestId("toast-body")).toHaveText("Saved.");
  expect(page.url()).toBe(tellUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
});

/** No element may overflow the viewport horizontally (375px discipline). */
async function worstHorizontalOverflow(page: Page): Promise<number> {
  return await page.evaluate(() => {
    const limit = document.documentElement.offsetWidth + 1;
    const main = document.querySelector("main");
    if (main === null) return Number.POSITIVE_INFINITY;
    let worst = 0;
    for (const el of [main, ...Array.from(main.querySelectorAll("*"))]) {
      const rect = el.getBoundingClientRect();
      if (rect.right > limit) worst = Math.max(worst, rect.right - limit);
    }
    return worst;
  });
}

test("tell: prefill all four saved fields at 375px", async ({ page }) => {
  expect(publishedJobId).not.toBe("");
  await signInStaff(page, memberEmail, "Member Two");

  // A revisit prefills every field the previous journey saved.
  await page.goto(`/jobs/${publishedJobId}/tell`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("tell-field-meetCriteria")).toHaveValue(
    "Meet people who can explain their design decisions.",
  );
  await expect(page.getByTestId("tell-field-declineCriteria")).toHaveValue(
    "Decline applicants with less than three years of implementation experience.",
  );
  await expect(page.getByTestId("tell-field-salaryLatitude")).toHaveValue(
    "Offer up to JPY 16 million for someone who can contribute immediately.",
  );
  await expect(page.getByTestId("tell-field-talkingPoints")).toHaveValue(
    "Highlight our AI-native engineering culture.",
  );

  // 375px: the field stack does not widen the surface.
  await page.setViewportSize({ width: 375, height: 812 });
  await expect(page.getByTestId("tell-save")).toBeVisible();
  expect(await worstHorizontalOverflow(page)).toBe(0);
});

test("Unpublishing updates the card without moving the URL or scroll position", async ({
  page,
}) => {
  test.setTimeout(240_000);
  expect(publishedJobId).not.toBe("");
  await signInStaff(page, memberEmail, "Member Two");

  await page.goto(`/jobs/${publishedJobId}/brief`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("job-head-state")).toHaveText("Published");
  await armScrimCounter(page);
  // A fixed offset well clear of the page end (the clamp discipline); the
  // click below is a DOM click so the driver never moves the baseline.
  await page.evaluate(() => window.scrollTo(0, 120));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  const briefUrl = page.url();

  await page.getByTestId("posting-unpublish").evaluate((el) => (el as HTMLElement).click());
  // copy-free: the seeded job title precedes a random suffix
  await expect(page.getByTestId("posting-unpublish-question")).toContainText("Platform Engineer");
  await expect(page.getByTestId("posting-unpublish-question")).toContainText("No longer published");
  await expect(page.getByTestId("job-head-state")).toHaveText("Published");
  expect(await jobPublishedAt(publishedJobId)).not.toBeNull();
  await expect(page.locator("[data-confirm-cancel='true']")).toBeFocused();
  const baseline = await page.evaluate(() => window.scrollY);
  await page.getByTestId("posting-unpublish-confirm").evaluate((el) => (el as HTMLElement).click());
  // The publish card flips through revalidation alone — no redirect render.
  await expect(page.getByTestId("toast").filter({ hasText: "Unpublished." })).toBeVisible();
  await expect(page.getByTestId("posting-publish")).toBeVisible();
  await expect(page.getByTestId("posting-unpublish")).toHaveCount(0);
  await expect(page.getByTestId("job-head-state")).toHaveText("Draft");
  expect(await jobPublishedAt(publishedJobId)).toBeNull();
  expect(page.url()).toBe(briefUrl);
  expect(await page.evaluate(() => window.scrollY)).toBe(baseline);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // Republish so the later derivation-closure walk starts from published.
  await page.getByTestId("posting-publish").click();
  await page.getByTestId("posting-publish-confirm").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${publishedJobId}$`));
  expect(await jobPublishedAt(publishedJobId)).not.toBeNull();
});

test("derivation closure: converted hire + unpublish shows the closed room; republish restores it", async ({
  page,
}) => {
  test.setTimeout(240_000);
  expect(publishedJobId).not.toBe("");
  const suffix = randomUUID().slice(0, 8);
  await signInStaff(page, memberEmail, "Member Two");

  // Seed a converted candidate while leaving the raw seat open to test derived closure.
  await withDb(async (client) => {
    const organizationId = (
      await client.query<{ id: string }>(
        "SELECT id FROM organizations ORDER BY created_at ASC LIMIT 1",
      )
    ).rows[0]?.id as string;
    const person = await client.query<{ id: string }>(
      `INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id`,
      [
        "Taylor Hire",
        `hired-${suffix}@example.com`,
        JSON.stringify({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Taylor Hire" },
        }),
      ],
    );
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
         ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [organizationId, publishedJobId],
    );
    await client.query(
      `INSERT INTO candidacies
         (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
       VALUES ($1, $2, $3, 'converted', now(), now())`,
      [organizationId, requisition.rows[0]?.id, person.rows[0]?.id],
    );
    await seedApplicationGrant(client, organizationId, person.rows[0]?.id as string);
  });

  await page.goto(`/jobs/${publishedJobId}/brief`);
  await page.getByTestId("posting-unpublish").click();
  await page.getByTestId("posting-unpublish-confirm").click();
  await expect(page.getByTestId("brief-closed")).toBeVisible();
  expect(await jobPublishedAt(publishedJobId)).toBeNull();

  // An unpublished job with a conversion renders the satisfied closed state.
  await page.goto(`/jobs/${publishedJobId}`);
  await expect(page.getByTestId("room-closed")).toBeVisible();
  await expect(page.getByTestId("room-converted-chip")).toBeVisible();
  // copy-free: the hire is named in the seed
  await expect(page.getByTestId("room-closed")).toContainText("Taylor Hire");
  await expect(page.getByTestId("job-head-state")).toHaveText("Filled");

  // Republishing exits derived closure and restores the full room.
  await page.getByTestId("room-republish").click();
  await expect(page.getByTestId("room-closed")).toHaveCount(0);
  await expect(page.getByTestId("job-head-state")).toHaveText("Published");
  await expect(page.getByTestId("room-decisions")).toBeVisible();
  expect(await jobPublishedAt(publishedJobId)).not.toBeNull();

  // Unpublish again so this fixture cannot disturb later recency pagination.
  await page.goto(`/jobs/${publishedJobId}/brief`);
  await page.getByTestId("posting-unpublish").click();
  await page.getByTestId("posting-unpublish-confirm").click();
  await expect(page.getByTestId("brief-closed")).toBeVisible();
  expect(await jobPublishedAt(publishedJobId)).toBeNull();
});

test("draft room: the continue link opens the brief", async ({ page }) => {
  await signInMemberStaff(page);
  const jobId = await createDraft(page, "Draft Room Engineer");

  await page.goto(`/jobs/${jobId}`);
  await page.getByTestId("room-continue").click();
  await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/brief$`));
});

/** The job's registered-condition rows, straight from the table (the e2e stub keeps the lane key-free). */
async function jobConditionCount(jobId: string): Promise<number> {
  return await withDb(async (client) =>
    Number(
      (
        await client.query<{ count: string }>(
          "SELECT count(*) AS count FROM job_conditions WHERE job_id = $1",
          [jobId],
        )
      ).rows[0]?.count,
    ),
  );
}

test("Split two conditions, classify each, undo deletion and refuse age criteria before saving", async ({
  page,
}) => {
  await signInMemberStaff(page);
  const jobId = await createDraft(page, "Conditions Engineer");
  const toast = page.getByTestId("toast");
  await expect(page.getByTestId("job-conditions-section")).toBeVisible();
  await expect(page.getByTestId("job-conditions-privacy-note")).toHaveText(
    "Never shown to candidates.",
  );
  await armScrimCounter(page);
  const settledUrl = page.url();

  // The single-line input splits on Japanese full stops, even in English.
  // Two sentences → two rows: the stub compiles the first to a reject rule, the second is subjective.
  await page
    .getByTestId("job-conditions-input")
    .fill("Reject candidates who prefer fully remote work。I prefer a good team fit。");
  await page.getByTestId("job-conditions-add").click();
  await expect(toast.getByTestId("toast-body")).toHaveText("Saved.");
  await expect.poll(async () => await jobConditionCount(jobId), { timeout: 15_000 }).toBe(2);
  const rows = page.getByTestId("job-condition-row");
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).getByRole("switch")).toHaveAttribute("aria-checked", "true");
  await expect(rows.nth(1).getByTestId("job-condition-excluded-tag")).toHaveText("Not automated");
  await expect(rows.nth(1).getByTestId("job-condition-note")).toContainText(
    "This is a matter of taste, so it cannot be automated.",
  );

  // Delete the subjective row, then Undo restores it — the signed snapshot, no re-classification.
  await rows.nth(1).getByTestId("job-condition-delete").click();
  // The saved toast (four seconds) and the undo toast (`UNDO_TOAST_MS`) stack by
  // design (ui/toast: keyless entries never replace each other), so the undo
  // toast is addressed by its text. With a section below this one
  // the delete click lands while the saved toast is still open.
  await expect(toast.filter({ hasText: "Deleted:" })).toContainText(
    // copy-free: the toast includes the entered condition
    "Deleted: I prefer a good team fit",
  );
  await expect.poll(async () => await jobConditionCount(jobId), { timeout: 15_000 }).toBe(1);
  await expect(page.getByTestId("toast-action")).toHaveText("Undo");
  await page.getByTestId("toast-action").click();
  await expect.poll(async () => await jobConditionCount(jobId), { timeout: 15_000 }).toBe(2);
  await expect(page.getByTestId("job-condition-row")).toHaveCount(2);

  // Exercise the Japanese age expression that the lexicon rejects.
  await page.getByTestId("job-conditions-input").fill("35歳以下の方");
  await page.getByTestId("job-conditions-add").click();
  await expect(page.getByTestId("job-conditions-error")).toContainText(
    "This cannot be saved because it contains criteria that must not be used",
  );
  // copy-free: the error quotes the exact phrase matched by the Japanese lexicon
  await expect(page.getByTestId("job-conditions-error")).toContainText("“35歳以下”");
  expect(await jobConditionCount(jobId)).toBe(2);
  await expect(page.getByTestId("job-condition-row")).toHaveCount(2);
  // Every write rode a fetcher: the URL never moved and the scrim never mounted.
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
});

test("Saving as occupation suggestions load shows a toast without manifest requests or an error boundary", async ({
  page,
}) => {
  // Every route-manifest request is counted, and one for the
  // occupation-suggestions resource is answered 400 ms late. On a
  // lazy-discovery tree that holds the editor's mount-time read (armed
  // +300 ms after mount) mid-discovery while the save's revalidation
  // re-matches it against the catch-all and reads the 404 into the route's
  // ErrorBoundary; with the whole manifest in the document there is nothing
  // to discover, so the count stays 0 on any machine and a return to lazy
  // discovery is red regardless of timing.
  let manifestRequestCount = 0;
  await page.route("**/__manifest*", async (route) => {
    manifestRequestCount += 1;
    if (route.request().url().includes("occupation-suggestions")) {
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    await route.continue();
  });
  await signInMemberStaff(page);
  const jobId = await createDraft(page, "Mount Save Engineer");

  // A fresh document, the way a person opens the tab and saves at once. The
  // read is armed the moment its first request is on the wire — the resource
  // itself, or the manifest discovery in front of it — so the save lands
  // inside the window on either tree instead of on a sleep. The wait is
  // registered BEFORE the document loads: the request fires once, ~300 ms
  // after hydration, and a wait armed after the hydration poll could miss it.
  // It may instead resolve on the previous document's read (the /jobs/new
  // editor's timer is alive until the navigation commits); the verdict does
  // not depend on it — the request count below carries it on either tree.
  const firstRead = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return (
      url.pathname === "/api/occupation-suggestions.data" ||
      (url.pathname === "/__manifest" && url.search.includes("occupation-suggestions"))
    );
  });
  await page.goto(`/jobs/${jobId}/brief`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await firstRead;
  // The deterministic half first: a lazy-discovery tree has already asked for
  // a manifest by now and is red here, whatever the timing of what follows.
  expect(manifestRequestCount).toBe(0);
  await page.getByTestId("posting-save").click();
  await expect(page.getByTestId("toast")).toContainText("Saved.");
  await expect(page.getByRole("heading", { name: "Error" })).toHaveCount(0);
  expect(manifestRequestCount).toBe(0);
});

test("server-side validation shows a localized inline error for malformed HH:MM without writing a version", async ({
  page,
}) => {
  await signInMemberStaff(page);
  const jobId = await createDraft(page, "Backend Engineer");

  await page.getByTestId("posting-has-working-hours").check();
  await page.getByTestId("posting-work-start").fill("25:00");
  await page.getByTestId("posting-work-end").fill("18:00");
  await page.getByTestId("posting-save").click();

  await expect(page.getByTestId("posting-work-start-error")).toHaveText(
    "This value can't be saved. Check the input.",
  );
  await expect(page.getByTestId("posting-work-start")).toHaveAttribute("aria-invalid", "true");
  // The summary at the head of the form names the field, takes focus on
  // arrival, and its item is the link to the field (D-215).
  const summary = page.getByTestId("field-errors");
  await expect(summary).toBeVisible();
  // copy-free: the error summary includes the count of invalid fields
  await expect(summary).toContainText("1 field needs a correction");
  await expect(summary).toContainText("Start time");
  await expect(summary).toContainText("This value can't be saved. Check the input.");
  await expect(summary).toBeFocused();
  await summary.getByRole("link").click();
  await expect(page.getByTestId("posting-work-start")).toBeFocused();
  // The error wiring is valid ARIA: the field is named, described, and no
  // attribute lands on a role that forbids it.
  const formAxe = await new AxeBuilder({ page })
    .withRules(["label", "aria-valid-attr", "aria-valid-attr-value", "aria-allowed-attr"])
    .analyze();
  expect(formAxe.violations).toEqual([]);
  expect(await jobVersions(jobId)).toEqual([1]);
});

test("version conflict: a stale expectedVersion renders the reload error and writes nothing", async ({
  page,
}) => {
  await signInMemberStaff(page);
  const jobId = await createDraft(page, "Data Engineer");

  // Another writer bumps the version while our page holds expectedVersion 1.
  await withDb(async (client) => {
    const job = await client.query("SELECT organization_id, posting FROM jobs WHERE id = $1", [
      jobId,
    ]);
    await client.query(
      "INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 2, $3)",
      [job.rows[0].organization_id, jobId, JSON.stringify(job.rows[0].posting)],
    );
  });

  await page.getByTestId("posting-title").fill("Data Engineer (stale)");
  await page.getByTestId("posting-save").click();

  await expect(page.getByTestId("save-error")).toContainText("was changed somewhere else");
  expect(await jobVersions(jobId)).toEqual([1, 2]);
});

test("JSON-LD export: application/ld+json with @type JobPosting and the stored title", async ({
  page,
}) => {
  await signInMemberStaff(page);
  const jobId = await createDraft(page, "Search Engineer");

  const response = await page.request.get(`/jobs/${jobId}/jsonld`);
  expect(response.status()).toBe(200);
  expect(response.headers()["content-type"]).toContain("application/ld+json");
  const document = (await response.json()) as Record<string, unknown>;
  expect(document["@context"]).toBe("https://schema.org");
  expect(document["@type"]).toBe("JobPosting");
  expect(document.title).toBe("Search Engineer");
  expect(Array.isArray(document.additionalProperty)).toBe(true);
});

test("Only selecting a suggested occupation removes the prompt", async ({ page }) => {
  // The same seeded URI as the combobox spec (idempotent seed), embedded as the
  // text "sre" by the suite's stub: a title of that very text is its meaning
  // neighbour through the one choke, so ONE occupation answers and
  // pressing it empties the row.
  await seedSreOccupation("http://data.europa.eu/esco/occupation/e2e-sre");
  await signInMemberStaff(page);
  await createDraft(page, "sre");
  // The first save pressed nothing: no occupation stored, the nudge stays.
  await expect(page.getByTestId("occupations-hint")).toBeVisible();
  const row = page.getByTestId("posting-occupations-suggestions");
  await expect(row).toContainText("Suggested from the title");
  const suggestion = page.getByTestId("posting-occupations-suggestion-0");
  // copy-free: seeded vocabulary label (data), not catalog copy
  await expect(suggestion).toContainText("site reliability engineer");

  // Selecting the suggestion moves it from the row to the list of chips.
  await suggestion.click();
  const chip = page.getByTestId("posting-occupations-chip-0");
  // copy-free: seeded vocabulary label (data), not catalog copy
  await expect(chip).toContainText("site reliability engineer");
  await expect(row).toHaveCount(0);
  await page.getByTestId("posting-save").click();
  await expect(page.getByTestId("toast")).toContainText("Saved.");

  await page.reload();
  // copy-free: seeded vocabulary label (data), not catalog copy
  await expect(chip).toContainText("site reliability engineer");
  await expect(page.getByTestId("posting-occupations-suggestions")).toHaveCount(0);
  await expect(page.getByTestId("occupations-hint")).toHaveCount(0);
});

test("duplicate: the source starts empty, the copy lands on its brief with a toast, and the undo removes the draft", async ({
  page,
}) => {
  test.setTimeout(240_000);
  const suffix = randomUUID().slice(0, 8);
  await signInMemberStaff(page);
  const sourceTitle = `Duplicate Source ${suffix}`;
  await createDraft(page, sourceTitle);

  // The source select has no job chosen, so the hand is disabled.
  await page.goto("/jobs/new");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("duplicate-source")).toHaveValue("");
  await expect(page.getByTestId("duplicate-submit")).toBeDisabled();
  await page.getByTestId("duplicate-source").selectOption({ label: sourceTitle });
  await expect(page.getByTestId("duplicate-submit")).toBeEnabled();

  // The copy lands on its own brief; the toast names the copy and offers the undo.
  await page.getByTestId("duplicate-submit").click();
  await expect(page).toHaveURL(/\/jobs\/[0-9a-f-]{36}\/brief$/);
  const copyId = new URL(page.url()).pathname.split("/").at(-2) as string;
  await expect(page.getByTestId("toast")).toContainText(sourceTitle);
  await expect(page.getByTestId("toast")).toContainText("Copy of");
  // copy-free: the confirmation names the copied posting.
  await expect(page.getByTestId("toast")).toContainText(
    `Created “Copy of ${sourceTitle}” as a draft.`,
  );
  await expect(page.getByTestId("job-head-state")).toHaveText("Draft");

  // The undo deletes the draft and lands on the draft list, where it is gone.
  await page.getByTestId("toast-action").click();
  await expect(page.getByTestId("toast")).toContainText("Draft discarded.");
  await expect(page).toHaveURL(/\/jobs\?tab=draft$/);
  await expect(page.getByTestId("jobs-tab-draft")).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId(`job-${copyId}`)).toHaveCount(0);
  // The row is gone: its brief is the list's redirect.
  await page.goto(`/jobs/${copyId}/brief`);
  await expect(page).toHaveURL(/\/jobs$/);
});
