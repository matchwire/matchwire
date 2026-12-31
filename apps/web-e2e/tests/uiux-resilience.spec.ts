import { randomUUID } from "node:crypto";
import {
  type Browser,
  type BrowserContext,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import { seedApplicationGrant, surfaceCandidate, withDb } from "../helpers/db";
import { createDraft } from "../helpers/job-editor";
import { collectPageMetrics, pageOverflowPx, TEXT_SPACING_CSS } from "../helpers/reflow-geometry";
import { personByEmail, signIn, signInBoth } from "../helpers/session";
import { boxesIntersect } from "../helpers/target-size";
import { expectTypedValuesFold } from "../helpers/typed-value-fold";
import { holdPosts } from "../helpers/held-posts";
import { expectHydrated } from "../helpers/hydration";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "@matchwire/schema";
import enAvailability from "../../web/app/locales/en/availability.json" with { type: "json" };

test("A 500 offers reload and home links and reload restores the same URL", async ({ page }) => {
  await signInBoth(page, `reload-staff-${randomUUID().slice(0, 8)}@example.com`, "Reload Staff");
  await page.goto("/org");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

  // The report's data fetch answers 500 with no app body — the shape a dead
  // server or a proxy gives — until the line comes back.
  let failing = true;
  await page.route("**/report.data*", async (route) => {
    if (failing) await route.fulfill({ status: 500, contentType: "text/plain", body: "" });
    else await route.continue();
  });
  await page.getByTestId("shell-nav").getByRole("link", { name: "Reports" }).click();

  const reload = page.getByRole("link", { name: "Reload" });
  await expect(reload).toBeVisible();
  await expect(page.getByRole("link", { name: "Back to home" })).toBeVisible();
  await expect(
    page.getByText("The page could not be loaded. Check your connection and try again."),
  ).toBeVisible();
  await expect(page).toHaveURL(/\/report$/);
  await expect(reload).toHaveAttribute("href", "/report");

  failing = false;
  await reload.click();
  await expect(page).toHaveURL(/\/report$/);
  await expect(page.getByRole("heading", { level: 1, name: "Report" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Reload" })).toHaveCount(0);
});

// At 320 pixels, extra letter spacing can make controls unreachable even when their actions
// work.
test("Profile content fits at 320px with extra text spacing", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await signIn(page);
  await page.addStyleTag({ content: TEXT_SPACING_CSS });

  await expect(page.getByRole("heading", { name: "Profile", level: 1 })).toBeVisible();
  await expect(page.getByTestId("basics-save")).toBeVisible();
  // The scrollport (`offsetWidth`), never `clientWidth`: the root's stable
  // scrollbar gutter hid an overflow up to 15px behind the latter.
  const overflow = pageOverflowPx(await page.evaluate(collectPageMetrics));
  expect(overflow).toBeLessThanOrEqual(1);
});

// On a coarse pointer the ledger switch's wordless label is the
// 44×44 finger target while the track stays 36×20 in its middle; a tap in the
// label's margin (outside the track) flips and saves the setting exactly once,
// and the flip survives a reload.
test("Tapping the edge of a 44px delegation label saves the new mode", async ({
  browser,
}, testInfo) => {
  const context = await browser.newContext({
    locale: "en-US",
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  try {
    await signIn(page);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

    await page.goto("/profile?settings=coordinator");
    const target = page.getByTestId("ledger-toggle-slots-target");
    const toggle = page.getByTestId("ledger-toggle-slots");
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expect(page.getByTestId("ledger-state-slots")).toHaveText("You answer");

    const targetBox = await target.boundingBox();
    const trackBox = await toggle.boundingBox();
    expect(targetBox).not.toBeNull();
    expect(trackBox).not.toBeNull();
    if (!targetBox || !trackBox) throw new Error("unreachable");
    expect(targetBox.width).toBeGreaterThanOrEqual(44);
    expect(targetBox.height).toBeGreaterThanOrEqual(44);
    expect(Math.round(trackBox.width)).toBe(36);
    expect(Math.round(trackBox.height)).toBe(20);
    // The tap lands 1px inside the label's top-left corner: inside the label,
    // and by the geometry above (12px vertical margin) outside the track.
    const tapX = targetBox.x + 1;
    const tapY = targetBox.y + 1;
    expect(tapY).toBeLessThan(trackBox.y);

    const saves: string[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && (request.postData() ?? "").includes("save-delegation")) {
        saves.push(request.url());
      }
    });
    await page.touchscreen.tap(tapX, tapY);
    await expect(page.getByTestId("toast").first()).toContainText("Saved.");
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await expect(page.getByTestId("ledger-state-slots")).toHaveText("Automatic");
    expect(saves).toHaveLength(1);
    await testInfo.attach("delegation-coarse-pointer-label-tap.png", {
      body: await page.screenshot({ fullPage: false }),
      contentType: "image/png",
    });

    await page.reload();
    await expect(page.getByTestId("ledger-toggle-slots")).toHaveAttribute("aria-checked", "true");
  } finally {
    await context.close();
  }
});

type BoundingBox = { x: number; y: number; width: number; height: number };

async function expectCoarseSwitchTarget(
  page: Page,
  target: Locator,
  toggle: Locator,
  neighbours: Locator[],
): Promise<void> {
  await expect(toggle).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const targetBox = await target.boundingBox();
  const trackBox = await toggle.boundingBox();
  expect(targetBox).not.toBeNull();
  expect(trackBox).not.toBeNull();
  if (!targetBox || !trackBox) throw new Error("unreachable");
  expect(targetBox.width).toBeGreaterThanOrEqual(44);
  expect(targetBox.height).toBeGreaterThanOrEqual(44);
  expect(Math.round(trackBox.width)).toBe(36);
  expect(Math.round(trackBox.height)).toBe(20);
  // A tap 1px inside the label's top-left corner is outside the track.
  expect(targetBox.y + 1).toBeLessThan(trackBox.y);
  for (const neighbour of neighbours) {
    await expect(neighbour).toBeVisible();
    const box = await neighbour.boundingBox();
    expect(box).not.toBeNull();
    if (!box) throw new Error("unreachable");
    expect(boxesIntersect(targetBox, box, 0)).toBe(false);
  }
}

/**
 * Tap 1px inside the label's top-left corner — inside the label, outside the
 * track by the geometry above. `Locator.tap` scrolls the label into view and
 * waits for it to hold still before touching, so a page longer than the
 * 844px viewport (the conditions page) and a late layout shift both resolve
 * to the corner of the label as it stands at the moment of the tap.
 */
async function tapLabelCorner(target: Locator): Promise<void> {
  await target.tap({ position: { x: 1, y: 1 } });
}

async function coarsePage(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({
    locale: "en-US",
    hasTouch: true,
    viewport: { width: 390, height: 844 },
  });
  const page = await context.newPage();
  return { context, page };
}

// Required field (staff document review settings): the new-aspect
// editor card's Switch, beside the save and cancel Buttons. The flip is local
// state (saved with the aspect), so the tap is judged on `aria-checked` alone.
test("The 44px required field toggle clears save and cancel and responds at its edge", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    const email = `coarse-required-${suffix}@example.com`;
    await signInBoth(page, email, "Coarse Required");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const person = await personByEmail(email);
    const jobId = randomUUID();
    const posting = JSON.stringify({
      schemaVersion: JOB_POSTING_VERSION,
      title: `Coarse Required ${suffix}`,
      description: "Judge the finger target.",
      hiringOrganization: { name: "matchwire" },
    });
    await withDb(async (client) => {
      await client.query(
        `INSERT INTO jobs (id, organization_id, title, posting, published_at)
         VALUES ($1, $2, $3, $4, now())`,
        [jobId, person.organizationId, `Coarse Required ${suffix}`, posting],
      );
      await client.query(
        `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
        [person.organizationId, jobId, posting],
      );
    });

    await page.goto(`/jobs/${jobId}/settings?panel=doc-eval`);
    await page.getByTestId("doc-aspects-add").click();
    const toggle = page.getByTestId("doc-aspects-required");
    const target = page.getByTestId("doc-aspects-required-target");
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await expectCoarseSwitchTarget(page, target, toggle, [
      page.getByTestId("doc-aspects-save"),
      page.getByTestId("doc-aspects-cancel"),
    ]);
    await tapLabelCorner(target);
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    // The editor card is still open: the tap reached the label, not the cancel Button.
    await expect(page.getByTestId("doc-aspects-cancel")).toBeVisible();
  } finally {
    await context.close();
  }
});

// Use SMS for contact (candidate phone entry, D-013 default on):
// the Switch under the country Select, the number Input and the send Button.
test("The 44px SMS contact toggle clears phone controls and responds at its edge", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    const email = `coarse-contact-${suffix}@example.com`;
    await signIn(page, email, "Coarse Contact", { onboarded: false });
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

    await page.goto("/security-setup");
    await expect(page).toHaveURL(/\/security-setup$/);
    // Signed in a moment ago: the start draws no password field.
    await page.getByTestId("security-setup-2fa-start").click();
    await expect(page.getByTestId("security-setup-2fa-input-stage")).toBeVisible();
    const toggle = page.getByTestId("security-setup-2fa-contact-use");
    const target = page.getByTestId("security-setup-2fa-contact-use-target");
    await expect(toggle).toBeChecked();
    await expectCoarseSwitchTarget(page, target, toggle, [
      page.getByTestId("security-setup-2fa-country"),
      page.getByTestId("security-setup-2fa-number-input"),
      page.getByTestId("security-setup-2fa-send-code"),
    ]);
    await tapLabelCorner(target);
    await expect(toggle).not.toBeChecked();
    // Still the input stage: the tap reached the label, not the send Button.
    await expect(page.getByTestId("security-setup-2fa-input-stage")).toBeVisible();
  } finally {
    await context.close();
  }
});

// Private conditions (candidate, /conditions): two auto rows, so the first row's
// label is judged against its own delete Button AND the next row's label. The
// flip is a fetcher save; `aria-checked` reads the revalidated server state.
test("Tapping the edge of the first 44px condition toggle leaves its neighbor unchanged", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    const email = `coarse-private-${suffix}@example.com`;
    await signIn(page, email, "Coarse Private");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

    await page.goto("/conditions");
    // The single-line input splits conditions at the Japanese full stop (。).
    // Both sentences classify as `auto` under the e2e stub, so both rows carry a Switch.
    await page
      .getByTestId("private-conditions-input")
      .fill(
        "Reject jobs that are not fully remote。For engineering roles I would accept JPY 8 million a year。",
      );
    await page.getByTestId("private-conditions-add").click();
    const rows = page.getByTestId("private-condition-row");
    await expect(rows).toHaveCount(2);
    const switches = page.getByTestId("private-condition-switch");
    const targets = page.getByTestId("private-condition-switch-target");
    await expect(switches).toHaveCount(2);
    await expect(switches.nth(0)).toHaveAttribute("aria-checked", "true");
    await expect(switches.nth(1)).toHaveAttribute("aria-checked", "true");
    await expectCoarseSwitchTarget(page, targets.nth(0), switches.nth(0), [
      rows.nth(0).getByTestId("private-condition-delete"),
      targets.nth(1),
      rows.nth(1).getByTestId("private-condition-delete"),
    ]);
    // An Add pressed before the page's code has loaded sends the form as a new
    // document, whose switches flip only once that document is ready.
    await expectHydrated(page);
    await tapLabelCorner(targets.nth(0));
    await expect(switches.nth(0)).toHaveAttribute("aria-checked", "false");
    await expect(switches.nth(1)).toHaveAttribute("aria-checked", "true");
    await expect(rows).toHaveCount(2);
  } finally {
    await context.close();
  }
});

async function expectCoarseBox(
  page: Page,
  target: Locator,
  neighbours: Locator[],
): Promise<BoundingBox> {
  await expect(target).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const box = await target.boundingBox();
  expect(box).not.toBeNull();
  if (!box) throw new Error("unreachable");
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  for (const neighbour of neighbours) {
    await expect(neighbour).toBeVisible();
    const other = await neighbour.boundingBox();
    expect(other).not.toBeNull();
    if (!other) throw new Error("unreachable");
    expect(boxesIntersect(box, other, 0)).toBe(false);
  }
  return box;
}

/**
 * A published job owned by nobody in particular — the five tabs render for any
 * staff. `extra` lands on the posting as stored (schema keys, not the editor's
 * draft names): the chip faces below seed their locations and skills with it.
 */
async function seedCoarseJob(
  organizationId: string,
  title: string,
  extra: Record<string, unknown> = {},
): Promise<string> {
  const jobId = randomUUID();
  const posting = JSON.stringify({
    schemaVersion: JOB_POSTING_VERSION,
    title,
    description: "Judge the finger target.",
    hiringOrganization: { name: "matchwire" },
    ...extra,
  });
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO jobs (id, organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, $4, now())`,
      [jobId, organizationId, title, posting],
    );
    await client.query(
      `INSERT INTO job_versions (organization_id, job_id, version, posting) VALUES ($1, $2, 1, $3)`,
      [organizationId, jobId, posting],
    );
  });
  return jobId;
}

async function seedCoarsePerson(name: string, email: string): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO persons (name, email, resume) VALUES ($1, $2, $3) RETURNING id`,
      [name, email, JSON.stringify({ schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name } })],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("person seed failed");
    return id;
  });
}

// Decision cards (staff, /org/decisions): an `applied` candidacy on a
// job the viewer owns supplies one advance decision whose card names the
// candidate with a PersonRefChip. The chip's button is the 44×44 target; the
// pill inside stays its 29px self; the corner tap opens the candidate panel.
test("Tapping a 44px target around a 29px decision chip opens the candidate", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    const email = `coarse-refchip-${suffix}@example.com`;
    await signInBoth(page, email, "Coarse RefChip");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const viewer = await personByEmail(email);
    const jobId = await seedCoarseJob(viewer.organizationId, `Coarse RefChip ${suffix}`);
    const candidateId = await seedCoarsePerson(
      "Decision Candidate",
      `coarse-refchip-cand-${suffix}@example.com`,
    );
    const candidacyId = await withDb(async (client) => {
      const requisition = await client.query<{ id: string }>(
        `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
           ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
        [viewer.organizationId, jobId],
      );
      const candidacy = await client.query<{ id: string }>(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', now(), now()) RETURNING id`,
        [viewer.organizationId, requisition.rows[0]?.id, candidateId],
      );
      await seedApplicationGrant(client, viewer.organizationId, candidateId);
      await client.query(
        `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
         VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
        [viewer.organizationId, jobId, viewer.id],
      );
      return candidacy.rows[0]?.id as string;
    });
    // A selection record follows a match: one of the organization's jobs drew the candidate, whose panel opens.
    await surfaceCandidate(viewer.organizationId, candidateId);

    await page.goto("/org/decisions");
    const card = page.getByTestId(`decision-card-advance-${candidacyId}`);
    await expect(card).toBeVisible();
    const chip = card.getByTestId("person-ref-chip");
    const chipBox = await expectCoarseBox(page, chip, [
      card.getByTestId("job-ref-chip"),
      card.getByTestId("decision-open"),
    ]);
    // The pill keeps the fine-pointer density inside the taller button.
    const pill = chip.locator("> span").first();
    const pillBox = await pill.boundingBox();
    expect(pillBox).not.toBeNull();
    if (!pillBox) throw new Error("unreachable");
    expect(pillBox.height).toBeLessThan(31);
    expect(pillBox.height).toBeGreaterThan(27);
    expect(chipBox.y + 1).toBeLessThan(pillBox.y);

    // The button is a pill (`rounded-full`), and Chromium hit-tests the
    // rounded shape: its square corner is outside it. The tap lands on the
    // top edge at the first round end's centre column — inside the button,
    // 6px above the pill the fine pointer sees.
    await chip.tap({ position: { x: 22, y: 1 } });
    await expect(page.getByTestId("list-detail-panel")).toBeVisible();
    await expect(page).toHaveURL(new RegExp(`\\?panel=${candidateId}$`));
  } finally {
    await context.close();
  }
});

// Five job tabs (staff, /jobs/:jobId): the MPA rail's links share the Radix
// trigger's constant, so every tab is 44 tall under a coarse pointer and the
// tabs never cross each other; the corner tap navigates like the link it is.
test("Five 44px job tabs stay separate and respond at the corner", async ({ browser }) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    const email = `coarse-tabs-${suffix}@example.com`;
    await signInBoth(page, email, "Coarse Tabs");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const viewer = await personByEmail(email);
    const jobId = await seedCoarseJob(viewer.organizationId, `Coarse Tabs ${suffix}`);

    await page.goto(`/jobs/${jobId}`);
    const tabs = ["overview", "pipeline", "brief", "tell", "settings"].map((tab) =>
      page.getByTestId(`job-tab-${tab}`),
    );
    for (const [index, tab] of tabs.entries()) {
      await expectCoarseBox(
        page,
        tab,
        tabs.filter((_, other) => other !== index),
      );
    }
    await (tabs[1] as Locator).tap({ position: { x: 1, y: 1 } });
    await expect(page).toHaveURL(new RegExp(`/jobs/${jobId}/pipeline$`));
    await expect(page.getByTestId("job-tab-pipeline")).toHaveAttribute("aria-current", "page");
  } finally {
    await context.close();
  }
});

// Settings dialog (staff, /company?settings=security): the rail
// variant's triggers and the one shared close button, both their own target.
test("Settings tabs and close button reach 44px and a corner tap closes the dialog", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    await signInBoth(page, `coarse-modal-${suffix}@example.com`, "Coarse Modal");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

    await page.goto("/company?settings=security");
    const modal = page.getByTestId("settings-modal");
    await expect(modal).toBeVisible();
    const security = modal.getByTestId("settings-tab-security");
    const account = modal.getByTestId("settings-tab-account");
    const close = modal.getByTestId("dialog-close");
    await expectCoarseBox(page, security, [account, close]);
    const closeBox = await expectCoarseBox(page, close, [security, account]);
    // “× Close” (D-237): the word sets the width, the coarse minimum the height.
    expect(Math.round(closeBox.height)).toBe(44);
    expect(closeBox.width).toBeGreaterThanOrEqual(44);
    await expect(close).toHaveText("Close");
    // The rail tab's corner tap switches the tab.
    await account.tap({ position: { x: 1, y: 1 } });
    await expect(page).toHaveURL(/settings=account/);
    await expect(account).toHaveAttribute("data-state", "active");
    // The close is a rounded rectangle; its corner is inside the 44px box and
    // outside the face a fine pointer sees.
    await close.tap({ position: { x: 1, y: 1 } });
    await expect(page.getByTestId("settings-modal")).toHaveCount(0);
    await expect(page).not.toHaveURL(/settings=/);
  } finally {
    await context.close();
  }
});

// A pool row checkbox and a quick evaluation
// radio (/candidates/:personId): the wordless label around the bare toggle
// and the worded label around a radio are the targets; the inputs stay 16×16.
test("Pool checkboxes and evaluation radios respond at the edge of their 44px labels", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    const email = `coarse-toggle-${suffix}@example.com`;
    await signInBoth(page, email, "Coarse Toggle");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const viewer = await personByEmail(email);
    const memberId = await seedCoarsePerson(
      "Selection Candidate",
      `coarse-toggle-cand-${suffix}@example.com`,
    );
    const poolId = await withDb(async (client) => {
      const pool = await client.query<{ id: string }>(
        `INSERT INTO talent_pools (organization_id, kind, name) VALUES ($1, 'pool', $2) RETURNING id`,
        [viewer.organizationId, `Coarse Pool ${suffix}`],
      );
      await client.query(
        `INSERT INTO talent_pool_members (organization_id, pool_id, person_id, source)
         VALUES ($1, $2, $3, 'manual')`,
        [viewer.organizationId, pool.rows[0]?.id, memberId],
      );
      return pool.rows[0]?.id as string;
    });
    // A pool member is a candidate one of the organization's jobs drew: the room opens.
    await surfaceCandidate(viewer.organizationId, memberId);

    await page.goto(`/pools/${poolId}`);
    const row = page.getByTestId(`member-${memberId}`);
    await expect(row).toBeVisible();
    const select = page.getByTestId(`member-select-${memberId}`);
    const selectTarget = page.getByTestId(`member-select-${memberId}-target`);
    const targetBox = await expectCoarseBox(page, selectTarget, [row.getByRole("link").first()]);
    const inputBox = await select.boundingBox();
    expect(inputBox).not.toBeNull();
    if (!inputBox) throw new Error("unreachable");
    expect(Math.round(inputBox.width)).toBe(16);
    expect(Math.round(inputBox.height)).toBe(16);
    // The input sits at the label's top-left (items-start): the tap lands
    // below and right of it, inside the label, outside the input.
    expect(targetBox.x + targetBox.width - 1).toBeGreaterThan(inputBox.x + inputBox.width);
    await expect(select).not.toBeChecked();
    await selectTarget.tap({ position: { x: targetBox.width - 1, y: targetBox.height - 1 } });
    await expect(select).toBeChecked();

    await page.goto(`/candidates/${memberId}`);
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    const grade = page.getByTestId("evaluation-grade-b");
    await expect(grade).toBeVisible();
    const gradeLabel = grade.locator("xpath=ancestor::label[1]");
    const gradeBox = await expectCoarseBox(page, gradeLabel, [
      page.getByTestId("evaluation-grade-a").locator("xpath=ancestor::label[1]"),
      page.getByTestId("evaluation-save"),
    ]);
    const radioBox = await grade.boundingBox();
    expect(radioBox).not.toBeNull();
    if (!radioBox) throw new Error("unreachable");
    expect(Math.round(radioBox.width)).toBe(16);
    expect(gradeBox.y + 1).toBeLessThan(radioBox.y);
    await expect(grade).not.toBeChecked();
    await gradeLabel.tap({ position: { x: 1, y: 1 } });
    await expect(grade).toBeChecked();
  } finally {
    await context.close();
  }
});

/**
 * The org roster's role for a staff already on it (the sign-in helpers seed a
 * `member`; this is the upgrade). The organization is the suite's ONE
 * organization and the `org` journey, which runs after this project, opens on
 * "no admin exists yet" — so a test that takes the admin seat gives it back
 * (`"member"`) before it ends, the way the org-settings journey demotes
 * itself in-suite.
 */
async function seedMembershipRole(
  organizationId: string,
  personId: string,
  role: "admin" | "member",
): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, $3, now())
       ON CONFLICT (organization_id, person_id) DO UPDATE SET role = EXCLUDED.role`,
      [organizationId, personId, role],
    );
  });
}

// Four shell controls (staff, /org): the lockup Link, the job switcher (a full
// staff, not an evaluator, so it is there), the context trigger and the
// drawer trigger each wear `.coarse-hit-target` themselves; the header row
// grows with its tallest child to 68 and no further (69 with the rule).
test("Four 44px shell controls fit a 68px header and edge taps activate logo and menu", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const suffix = randomUUID().slice(0, 8);
    await signInBoth(page, `coarse-shell-${suffix}@example.com`, "Coarse Shell");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);

    await page.goto("/org");
    await expect(page).toHaveURL(/\/org$/);
    const header = page.getByTestId("shell-header");
    const lockup = header.getByRole("link", { name: "matchwire home" });
    const switcher = page.getByTestId("job-switcher-trigger");
    const contextTrigger = page.getByTestId("shell-context-trigger");
    const menu = page.getByTestId("shell-menu-open");
    const triggers = [lockup, switcher, contextTrigger, menu];
    for (const [index, trigger] of triggers.entries()) {
      await expectCoarseBox(
        page,
        trigger,
        triggers.filter((_, other) => other !== index),
      );
    }
    // The row (`py-3` around the tallest child, 44) is 68; the header's own
    // box adds its 1px bottom rule.
    const rowBox = await header.locator("> div").first().boundingBox();
    expect(rowBox).not.toBeNull();
    if (!rowBox) throw new Error("unreachable");
    expect(rowBox.height).toBeLessThanOrEqual(68);
    const headerBox = await header.boundingBox();
    expect(headerBox).not.toBeNull();
    if (!headerBox) throw new Error("unreachable");
    expect(headerBox.height).toBeLessThanOrEqual(69);

    // The lockup is a rounded rectangle: its left edge, on the centre row,
    // is inside the 44 box and outside the 18px lockup a fine pointer sees.
    // The tap starts on another staff page, so it has somewhere to go.
    await page.goto("/jobs");
    await expect(header).toHaveAttribute("data-hydrated", "true");
    const lockupBox = await lockup.boundingBox();
    if (!lockupBox) throw new Error("unreachable");
    await lockup.tap({ position: { x: 1, y: lockupBox.height / 2 } });
    await expect(page).toHaveURL(/\/org$/);
    // The drawer trigger is a circle (`rounded-full`), and Chromium hit-tests
    // the round shape: the top edge on the centre column is inside the 44px
    // circle and 4px outside the 36px icon circle a fine pointer sees.
    await menu.tap({ position: { x: 22, y: 1 } });
    await expect(page.getByTestId("shell-drawer")).toBeVisible();
  } finally {
    await context.close();
  }
});

// Role help (admin, /org/members): the Popover trigger is a
// 44 box under a coarse pointer and opens on keyboard focus as well as on a
// press, keeping focus on itself; moving on by keyboard closes it, Escape
// closes it in place, and neither reopens it.
test("Tab opens the role hint on a 44px target and Escape restores focus without reopening", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  let adminSeat: { organizationId: string; id: string } | null = null;
  try {
    const suffix = randomUUID().slice(0, 8);
    const email = `coarse-role-help-${suffix}@example.com`;
    await signInBoth(page, email, "Coarse Role Help");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const admin = await personByEmail(email);
    await seedMembershipRole(admin.organizationId, admin.id, "admin");
    adminSeat = { organizationId: admin.organizationId, id: admin.id };

    await page.goto("/org/members");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    const toggle = page.getByTestId("org-role-help-toggle");
    await expectCoarseBox(page, toggle, [page.getByTestId("org-invite-open")]);
    await expect(page.getByTestId("org-role-help")).toHaveCount(0);

    // Focus the tabbable just before "(?)" in document order, then Tab onto it.
    await page.evaluate(() => {
      const tabbable = Array.from(
        document.querySelectorAll<HTMLElement>(
          'a[href], button, input, select, textarea, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter(
        (el) => !el.hasAttribute("disabled") && el.tabIndex >= 0 && el.offsetParent !== null,
      );
      const at = tabbable.findIndex((el) => el.dataset.testid === "org-role-help-toggle");
      tabbable[at - 1]?.focus();
    });
    await page.keyboard.press("Tab");
    await expect(page.getByTestId("org-role-help")).toBeVisible();
    await expect(toggle).toHaveAttribute("data-state", "open");
    // Focus stays on "(?)" (the face is prose), so moving on by keyboard
    // closes the face instead of being swallowed inside it. The step goes
    // BACK (Shift+Tab) because the tabbable before "(?)" always exists,
    // while the one after depends on the roster (a one-row roster, the sole
    // admin's own row, has no enabled control after the header; a Tab would
    // then leave the document and the close would return focus to "(?)").
    await expect(toggle).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(page.getByTestId("org-role-help")).toHaveCount(0);
    await expect(toggle).not.toBeFocused();
    await page.keyboard.press("Tab");
    await expect(toggle).toBeFocused();
    await expect(page.getByTestId("org-role-help")).toBeVisible();

    await page.keyboard.press("Escape");
    await expect(page.getByTestId("org-role-help")).toHaveCount(0);
    await expect(toggle).toBeFocused();
    await expect(toggle).toHaveAttribute("data-state", "closed");
    // Stays closed: the returned focus is not a person's focus.
    await page.waitForTimeout(200);
    await expect(page.getByTestId("org-role-help")).toHaveCount(0);

    // One tap (touch: pointerleave precedes the focus) opens once and the
    // face stays; the next tap closes it.
    await toggle.tap();
    await expect(page.getByTestId("org-role-help")).toBeVisible();
    await page.waitForTimeout(200);
    await expect(page.getByTestId("org-role-help")).toBeVisible();
    await toggle.tap();
    await expect(page.getByTestId("org-role-help")).toHaveCount(0);
  } finally {
    await context.close();
    if (adminSeat !== null) {
      await seedMembershipRole(adminSeat.organizationId, adminSeat.id, "member");
    }
  }
});

/** True when `inner` lies inside `outer` to within a rounding hairline. */
function contains(outer: BoundingBox, inner: BoundingBox): boolean {
  const slack = 0.5;
  return (
    inner.x + slack >= outer.x &&
    inner.y + slack >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width + slack &&
    inner.y + inner.height <= outer.y + outer.height + slack
  );
}

// Location and skill chips (staff, /jobs/:jobId/brief): two locations
// and two required skills, each chip ending in the one shared ×.
const CHIP_POSTING = {
  jobLocations: ["JP-13", "JP-27"],
  skillRequirements: [
    { name: "TypeScript", necessity: "required" },
    { name: "React", necessity: "required" },
  ],
};
const CHIP_FACES = [
  { chip: "posting-job-locations-chip-JP-13", remove: "posting-job-locations-remove-JP-13" },
  { chip: "posting-job-locations-chip-JP-27", remove: "posting-job-locations-remove-JP-27" },
  { chip: "posting-skills-required-chip-0", remove: "posting-skills-required-remove-0" },
  { chip: "posting-skills-required-chip-1", remove: "posting-skills-required-remove-1" },
] as const;

async function openCoarseChipBrief(page: Page, label: string): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const email = `coarse-chip-${label}-${suffix}@example.com`;
  await signInBoth(page, email, "Coarse Chip");
  const viewer = await personByEmail(email);
  const jobId = await seedCoarseJob(viewer.organizationId, `Coarse Chip ${suffix}`, CHIP_POSTING);
  await page.goto(`/jobs/${jobId}/brief`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
}

// The chip's × is the one ChipRemoveButton, wearing the coarse hit box itself
// (D-209): the box sits in the flow, so the chip grows to hold it and the
// row's gap keeps the four ×s apart; the tap on the top edge's centre column
// (the rounded 44 box's corners are outside its hit test) removes that chip.
test("Each 44px touch target removes only its own location or skill", async ({ browser }) => {
  const { context, page } = await coarsePage(browser);
  try {
    await openCoarseChipBrief(page, "coarse");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const removes = CHIP_FACES.map((face) => page.getByTestId(face.remove));
    for (const [index, face] of CHIP_FACES.entries()) {
      const removeBox = await expectCoarseBox(
        page,
        removes[index] as Locator,
        removes.filter((_, other) => other !== index),
      );
      const chipBox = await page.getByTestId(face.chip).boundingBox();
      expect(chipBox).not.toBeNull();
      if (!chipBox) throw new Error("unreachable");
      expect(contains(chipBox, removeBox)).toBe(true);
      expect(chipBox.height).toBeGreaterThanOrEqual(44);
    }
    await page.getByTestId("posting-job-locations-remove-JP-27").tap({ position: { x: 22, y: 1 } });
    await expect(page.getByTestId("posting-job-locations-chip-JP-27")).toHaveCount(0);
    await expect(page.getByTestId("posting-job-locations-chip-JP-13")).toBeVisible();
    await expect(page.getByTestId("posting-skills-required-chip-1")).toBeVisible();
  } finally {
    await context.close();
  }
});

// The same face under a fine pointer: the × is its 16px-high self — wider than
// 16 because the word “Remove” rides beside the glyph (D-234) — and the chip
// never grows — the census's fine walk compares only the outer-box kinds, so
// the chip's fine invariance is measured here.
test("Fine pointers keep compact chips with a 16px Remove control", async ({ page }) => {
  await openCoarseChipBrief(page, "fine");
  expect(await page.evaluate(() => matchMedia("(pointer: fine)").matches)).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  for (const face of CHIP_FACES) {
    const remove = page.getByTestId(face.remove);
    await expect(remove).toBeVisible();
    const removeBox = await remove.boundingBox();
    const chipBox = await page.getByTestId(face.chip).boundingBox();
    expect(removeBox).not.toBeNull();
    expect(chipBox).not.toBeNull();
    if (!removeBox || !chipBox) throw new Error("unreachable");
    expect(Math.round(removeBox.width)).toBeGreaterThan(16);
    expect(Math.round(removeBox.height)).toBe(16);
    expect(chipBox.height).toBeLessThan(44);
    expect(contains(chipBox, removeBox)).toBe(true);
    // The glyph never carries the meaning alone (§12): the visible word is the
    // verb, and the accessible name “Remove {name}” contains it (WCAG 2.5.3).
    await expect(remove).toHaveText("Remove");
    await expect(remove).toHaveAccessibleName(/^Remove /);
  }
  // A removable tag folds a name its row cannot hold (D-355).
  await expectTypedValuesFold(page, ["posting-skill-tag"]);
});

// Drag handles (staff, /jobs/:jobId/settings?panel=doc-eval): two
// text aspects seat two handles. The handle's seat is the button itself
// (D-210): 24×24 under a fine pointer, 44×44 under a coarse one, never
// crossing the row's edit button; a landed arrow-key move speaks through the
// standing sr-only live region. The handle's wrapper is opacity-0 until the
// row is hovered or holds focus, so each measurement focuses the handle first.
const HANDLE_ASPECTS = [
  { type: "text", label: "Design rationale", required: false },
  { type: "text", label: "Interview notes", required: false },
];

async function openHandleSettings(page: Page, label: string): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  const email = `coarse-handle-${label}-${suffix}@example.com`;
  await signInBoth(page, email, "Coarse Handle");
  const viewer = await personByEmail(email);
  const jobId = await seedCoarseJob(viewer.organizationId, `Coarse Handle ${suffix}`);
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO job_evaluation_forms (job_id, organization_id, aspects)
       VALUES ($1, $2, $3::jsonb)`,
      [jobId, viewer.organizationId, JSON.stringify({ doc: HANDLE_ASPECTS, interview: [] })],
    );
  });
  await page.goto(`/jobs/${jobId}/settings?panel=doc-eval`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
}

test("ArrowDown on a 24px handle reorders aspects and announces the new order", async ({
  page,
}) => {
  await openHandleSettings(page, "fine");
  expect(await page.evaluate(() => matchMedia("(pointer: fine)").matches)).toBe(true);
  await page.evaluate(() => document.fonts.ready);
  const handle = page.getByTestId("doc-aspects-handle-0");
  await handle.focus();
  const box = await handle.boundingBox();
  expect(box).not.toBeNull();
  if (!box) throw new Error("unreachable");
  expect(Math.abs(box.width - 24)).toBeLessThanOrEqual(0.5);
  expect(Math.abs(box.height - 24)).toBeLessThanOrEqual(0.5);
  const live = page.getByTestId("doc-aspects-live");
  await expect(live).toHaveAttribute("role", "status");
  await expect(live).toHaveAttribute("aria-live", "polite");
  await expect(live).toHaveText("");
  // The in-flight face: hold the move's POST at the network
  // until the face has been read — the moved row's ⠿ spins inside its seat
  // and is disabled, the row's edit entrance and the add button are held, and
  // exactly one POST leaves; the answer then lands the existing pins.
  const heldMove = await holdPosts(page, "**/jobs/*/settings.data*");
  await handle.press("ArrowDown");
  await expect(handle).toHaveAttribute("aria-busy", "true");
  await expect(handle).toBeDisabled();
  await expect(page.getByTestId("doc-aspects-edit-0")).toBeDisabled();
  await expect(page.getByTestId("doc-aspects-add")).toBeDisabled();
  await expect.poll(() => heldMove.count()).toBe(1);
  await heldMove.release();
  // copy-free: The announcement includes a seeded aspect name and its new position.
  await expect(live).toHaveText("Moved the aspect “Design rationale” to position 2.");
  // copy-free: Seeded aspect name.
  await expect(page.getByTestId("doc-aspects-edit-0")).toContainText("Interview notes");
  // copy-free: Seeded aspect name.
  await expect(page.getByTestId("doc-aspects-edit-1")).toContainText("Design rationale");
  // The moved row's handle took focus back, so the arrows can walk on.
  await expect(page.getByTestId("doc-aspects-handle-1")).toBeFocused();
});

// Brief fields (/jobs/new) and owner filter (/jobs): the
// shared `Input`, `Select` and `ComboboxInput` wear `.coarse-hit-target`
// themselves (D-211), so under a coarse pointer each field is a 44 box in
// the flow — `min-height` wins over `h-control` — and under a fine pointer
// the control height is the one `--spacing-control` has always drawn.
const FIELD_IDS = [
  "posting-title",
  "posting-employment-type",
  "posting-occupations-input",
] as const;

async function openFieldFace(page: Page, label: string, path: string): Promise<void> {
  const suffix = randomUUID().slice(0, 8);
  await signInBoth(page, `coarse-fields-${label}-${suffix}@example.com`, "Coarse Fields");
  await page.goto(path);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.evaluate(() => document.fonts.ready);
}

test("Job fields and owner filter reach 44px and a tap at the edge focuses the title", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    await openFieldFace(page, "coarse", "/jobs/new");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const fields = FIELD_IDS.map((id) => page.getByTestId(id));
    for (const [index, field] of fields.entries()) {
      await expectCoarseBox(
        page,
        field,
        fields.filter((_, other) => other !== index),
      );
    }
    // The field's own box is the hit box: a tap 1px inside its top-left
    // corner — above where the 41.5 control's top edge used to be, on the
    // centre line of nothing but the grown field — lands the caret in it.
    const title = fields[0] as Locator;
    await title.tap({ position: { x: 1, y: 1 } });
    await expect(title).toBeFocused();

    await page.goto("/jobs");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    await expectCoarseBox(page, page.getByTestId("jobs-owner-select"), [
      page.getByTestId("jobs-owner-mine"),
    ]);
  } finally {
    await context.close();
  }
});

// Standalone staff links: the `PageHeader` crumb on /jobs/new (a
// flex item in its `li`), and on the brief of a saved job the hand-made
// `tell-link` (a flex item beside its chip) and `jsonld-link` (an inline link
// alone in a right-aligned `<p>`). Every standalone text link wears
// `.coarse-hit-target` itself (D-212): under a coarse pointer each is a 44 box
// in the flow, the inline one as `inline-flex`; under a fine pointer the crumb
// and the tell link keep their line boxes, and the jsonld link's box is the
// line box its `inline-flex` now draws — the same line the inline box sat on,
// the text, underline and baseline unmoved.
async function openRowLinkFaces(page: Page, label: string): Promise<{ jobId: string }> {
  const suffix = randomUUID().slice(0, 8);
  const email = `coarse-links-${label}-${suffix}@example.com`;
  await signInBoth(page, email, "Coarse Links");
  const viewer = await personByEmail(email);
  const jobId = await seedCoarseJob(viewer.organizationId, `Coarse Links ${suffix}`);
  await page.goto("/jobs/new");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.evaluate(() => document.fonts.ready);
  return { jobId };
}

/** The crumb that walks back to the jobs list: the one link inside the page header's breadcrumb list. */
function jobsCrumb(page: Page): Locator {
  return page.locator('main nav ol a[href="/jobs"]');
}

async function openBrief(page: Page, jobId: string): Promise<void> {
  await page.goto(`/jobs/${jobId}/brief`);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.evaluate(() => document.fonts.ready);
}

test("Tapping the Jobs breadcrumb returns to the list and brief links have separate 44px targets", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const { jobId } = await openRowLinkFaces(page, "coarse");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const crumb = jobsCrumb(page);
    await expectCoarseBox(page, crumb, [page.getByTestId("posting-title")]);
    // The crumb's own box is the hit box: a tap 1px inside its top-left
    // corner — above the text's line — lands on the link.
    await crumb.tap({ position: { x: 1, y: 1 } });
    await expect(page).toHaveURL(/\/jobs$/);

    await openBrief(page, jobId);
    const tell = page.getByTestId("tell-link");
    const jsonld = page.getByTestId("jsonld-link");
    await expectCoarseBox(page, tell, [jsonld]);
    await expectCoarseBox(page, jsonld, [tell]);
  } finally {
    await context.close();
  }
});

// On /security-setup, a coarse pointer increases the height of each code
// cell to at least 44px (D-230). Making all six cells 44px wide too would
// take 294px with the five 6px gaps. Keep 36px cells and 6px gaps so the
// row fits without horizontal scrolling or overlap with nearby controls.
// The tap near the bottom of the first cell must focus it. The code stage
// opens after the send response. candidate-two-factor.spec.ts checks acceptance.
const OTP_FINE = { width: 36, gap: 6 } as const;

async function openOtpCodeStage(page: Page, label: string): Promise<Locator> {
  const suffix = randomUUID().slice(0, 8);
  const email = `coarse-otp-${label}-${suffix}@example.com`;
  await signIn(page, email, "Coarse Otp", { onboarded: false });
  await page.goto("/security-setup");
  await expect(page).toHaveURL(/\/security-setup$/);
  // Signed in a moment ago: the start draws no password field.
  await page.getByTestId("security-setup-2fa-start").click();
  await expect(page.getByTestId("security-setup-2fa-input-stage")).toBeVisible();
  await page.getByTestId("security-setup-2fa-number-input").fill("9012345678");
  await page.getByTestId("security-setup-2fa-send-code").click();
  const row = page.getByTestId("security-setup-2fa-code");
  await expect(row).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  return row;
}

async function otpBoxes(row: Locator): Promise<BoundingBox[]> {
  const cells = row.locator("input");
  await expect(cells).toHaveCount(6);
  const boxes: BoundingBox[] = [];
  for (let index = 0; index < 6; index += 1) {
    const box = await cells.nth(index).boundingBox();
    expect(box).not.toBeNull();
    if (!box) throw new Error("unreachable");
    boxes.push(box);
  }
  return boxes;
}

/** Width 36 and gap 6 for every pointer (D-230 keeps the row's fine-pointer geometry). */
function expectOtpRowGeometry(boxes: BoundingBox[]): void {
  for (const [index, box] of boxes.entries()) {
    expect(Math.abs(box.width - OTP_FINE.width)).toBeLessThanOrEqual(0.5);
    const previous = boxes[index - 1];
    if (previous !== undefined) {
      expect(Math.abs(box.x - (previous.x + previous.width) - OTP_FINE.gap)).toBeLessThanOrEqual(
        0.5,
      );
      expect(boxesIntersect(previous, box, 0)).toBe(false);
    }
  }
}

test("Six 36 by 44px code cells fit with 6px gaps and respond near the bottom", async ({
  browser,
}) => {
  const { context, page } = await coarsePage(browser);
  try {
    const row = await openOtpCodeStage(page, "coarse");
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    const boxes = await otpBoxes(row);
    for (const box of boxes) expect(box.height).toBeGreaterThanOrEqual(44);
    expectOtpRowGeometry(boxes);

    // The row fits its column: its right edge stays inside the parent's, and
    // the document grew no horizontal scroll.
    const rowBox = await row.boundingBox();
    const columnBox = await row.locator("xpath=..").boundingBox();
    expect(rowBox).not.toBeNull();
    expect(columnBox).not.toBeNull();
    if (!rowBox || !columnBox) throw new Error("unreachable");
    expect(rowBox.x + rowBox.width).toBeLessThanOrEqual(columnBox.x + columnBox.width + 0.5);
    expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(0);

    for (const neighbour of [
      page.getByTestId("security-setup-2fa-code-remaining"),
      page.getByTestId("security-setup-2fa-activate"),
    ]) {
      await expect(neighbour).toBeVisible();
      const other = await neighbour.boundingBox();
      expect(other).not.toBeNull();
      if (!other) throw new Error("unreachable");
      for (const box of boxes) expect(boxesIntersect(box, other, 0)).toBe(false);
    }

    // The grown height is pressable: `min-height` grows the box downward
    // from its top edge, so a tap 1px above the cell's bottom edge — below
    // where the 41.5 control used to end — focuses that cell. `position` is
    // measured from the padding box, so with the 1px border y=42 is 43px
    // under the border-box top; y=43 would be the edge itself, outside.
    const first = row.locator("input").first();
    await first.tap({ position: { x: 18, y: 42 } });
    await expect(first).toBeFocused();
  } finally {
    await context.close();
  }
});

// The window-step toolbar at 390 (D-234 (3)): the steps carry their words
// Previous and Next, which with the 200px range reservation cannot
// share the card's ≈285px line. The row wraps instead of squeezing — each step
// keeps its word on one line, the range keeps its full reservation on one
// line as the first row, and the two steps sit together on the row under it.
// Measured on the employer's own grid and its team table, which share the
// classes (`TOOLBAR_STEP_CLASSES` / `TOOLBAR_RANGE_CLASSES`).
async function expectNarrowStepToolbar(
  page: Page,
  ids: { prev: string; range: string; next: string },
): Promise<void> {
  const read = (testId: string) =>
    page.getByTestId(testId).evaluate((element) => {
      const box = element.getBoundingClientRect();
      // Every text node inside the element on ONE line box: the word did not
      // break (a CJK word breaks per character when its box is squeezed).
      // Line boxes are grouped by top edge within 1px, so two glyph runs on
      // one line never split on a rounding boundary.
      const tops: number[] = [];
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if ((node.textContent ?? "").trim() === "") continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of Array.from(range.getClientRects())) {
          if (!tops.some((top) => Math.abs(top - rect.top) <= 1)) tops.push(rect.top);
        }
      }
      return { top: box.top, bottom: box.bottom, width: box.width, lines: tops.length };
    });
  const prev = await read(ids.prev);
  const range = await read(ids.range);
  const next = await read(ids.next);
  // The step words come from the canonical keys (`availability:toolbar.prev`
  // / `.next`), so the message names the word the screen shows.
  expect(prev.lines, `${enAvailability.toolbar.prev} stays on one line`).toBe(1);
  expect(next.lines, `${enAvailability.toolbar.next} stays on one line`).toBe(1);
  expect(range.lines, "the range stays on one line").toBe(1);
  // The range is not squeezed below its 200px reservation (--spacing-availability-range).
  expect(range.width).toBeGreaterThanOrEqual(200);
  // The range is the first row; the two steps share the row under it.
  expect(prev.top).toBeGreaterThanOrEqual(range.bottom - 1);
  expect(Math.abs(prev.top - next.top)).toBeLessThanOrEqual(1);
}

test("At 390px the week range keeps 200px and both unwrapped controls sit below it (D-234)", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const suffix = randomUUID().slice(0, 8);
  await signInBoth(page, `narrow-steps-${suffix}@example.com`, "Narrow Steps");
  await page.goto("/org/calendar");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.evaluate(() => document.fonts.ready);
  await expectNarrowStepToolbar(page, {
    prev: "availability-prev",
    range: "availability-week-range",
    next: "availability-next",
  });
  await page.getByTestId("org-calendar-view-team").click();
  await expect(page.getByTestId("org-calendar-team")).toBeVisible();
  await expectNarrowStepToolbar(page, {
    prev: "org-calendar-team-prev",
    range: "org-calendar-team-range",
    next: "org-calendar-team-next",
  });
});

// The slot card and the grid's blocks open only after an action, so no
// stable-face walk reads them (D-282). One candidate walks all of it: the
// weekday circles' wordless outer boxes and the repeat row at 390 and at 320,
// the blocks whose height is their length, and the fine face that must not move.
const WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const;

async function openRepeatingCard(page: Page): Promise<void> {
  await page.goto("/calendar");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.evaluate(() => document.fonts.ready);
  await page.getByTestId("availability-add-button").click();
  await page.getByTestId("availability-card-repeat").check();
  await expect(page.getByTestId("availability-card-weekday-1")).toBeVisible();
}

async function weekdayBoxes(page: Page): Promise<BoundingBox[]> {
  const boxes: BoundingBox[] = [];
  for (const day of WEEKDAYS) {
    const box = await page.getByTestId(`availability-card-weekday-${day}`).boundingBox();
    if (!box) throw new Error(`weekday ${day} is not drawn`);
    boxes.push(box);
  }
  return boxes;
}

/** Neighbours may share an edge; a shared strip wider than layout rounding is an overlap. */
function expectNoSharedArea(boxes: readonly BoundingBox[]): void {
  for (const [index, a] of boxes.entries()) {
    for (const b of boxes.slice(index + 1)) {
      const sharedX = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const sharedY = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      expect(sharedX > 0.01 && sharedY > 0.01).toBe(false);
    }
  }
}

const cardScrollsSideways = (page: Page) =>
  page.getByTestId("availability-add-card").evaluate((card) => card.scrollWidth > card.clientWidth);

test("Weekday targets adapt to width and pointer type and short slots widen for touch", async ({
  browser,
}) => {
  const email = `calendar-targets-${randomUUID().slice(0, 8)}@example.com`;
  const { context, page } = await coarsePage(browser);
  try {
    await signIn(page, email);
    expect(await page.evaluate(() => matchMedia("(pointer: coarse)").matches)).toBe(true);
    await openRepeatingCard(page);

    // --- 390: every outer box (the locked weekday too) is a full target. ---
    const wide = await weekdayBoxes(page);
    for (const box of wide) {
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
    }
    expectNoSharedArea(wide);
    expect(await cardScrollsSideways(page)).toBe(false);

    const repeatRow = page.getByTestId("availability-card-repeat").locator("xpath=..");
    const repeatBox = await repeatRow.boundingBox();
    const dateBox = await page.getByTestId("availability-card-date").boundingBox();
    if (!repeatBox || !dateBox) throw new Error("unreachable");
    expect(repeatBox.height).toBeGreaterThanOrEqual(44);
    expect(boxesIntersect(repeatBox, dateBox, 0)).toBe(false);
    for (const box of wide) expect(boxesIntersect(repeatBox, box, 0)).toBe(false);

    // The outer box is pressable outside the 32px circle: 2px in from its
    // left edge, at mid-height, is 6px and more left of the circle.
    const free = page.locator(
      "[data-testid^='availability-card-weekday-'][aria-pressed='false']:not([aria-disabled='true'])",
    );
    const freeId = await free.first().getAttribute("data-testid");
    if (freeId === null) throw new Error("no free weekday");
    const target = page.getByTestId(freeId);
    const targetBox = await target.boundingBox();
    if (!targetBox) throw new Error("unreachable");
    const circleBox = await target.locator("span").boundingBox();
    expect(circleBox?.width).toBe(32);
    expect(circleBox?.height).toBe(32);
    expect((circleBox?.x ?? 0) - targetBox.x).toBeGreaterThan(4);
    await target.tap({ position: { x: 2, y: targetBox.height / 2 } });
    await expect(target).toHaveAttribute("aria-pressed", "true");

    // --- 320: the row narrows to sevenths under 44 wide; the height holds. ---
    await page.setViewportSize({ width: 320, height: 568 });
    const narrow = await weekdayBoxes(page);
    const rowBox = await target.locator("xpath=..").boundingBox();
    if (!rowBox) throw new Error("unreachable");
    for (const box of narrow) {
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(36);
      expect(box.width).toBeLessThan(44);
      expect(Math.abs(box.width - rowBox.width / 7)).toBeLessThanOrEqual(0.5);
    }
    expectNoSharedArea(narrow);
    expect(await cardScrollsSideways(page)).toBe(false);
    await page.setViewportSize({ width: 390, height: 844 });

    // The grown row is pressable: 2px above its bottom edge, right of the
    // word, is under where the 22.9px line used to end.
    const grown = await repeatRow.boundingBox();
    if (!grown) throw new Error("unreachable");
    await repeatRow.tap({ position: { x: grown.width - 8, y: grown.height - 2 } });
    await expect(page.getByTestId("availability-card-repeat")).not.toBeChecked();

    // --- the blocks: height is the slot's length, so only the width is held. ---
    const day = new Date(Date.now() + 9 * 86_400_000).toISOString().slice(0, 10);
    const person = await personByEmail(email);
    const addSlot = async (start: string, end: string, count: number): Promise<void> => {
      if (count > 1) await page.getByTestId("availability-add-button").click();
      await page.getByTestId("availability-card-date").fill(day);
      // End first to its ceiling, so no intermediate pair is end ≤ start.
      await page.getByTestId("availability-card-end").fill("23:45");
      await page.getByTestId("availability-card-start").fill(start);
      await page.getByTestId("availability-card-end").fill(end);
      await page.getByTestId("availability-card-confirm").click();
      await expect
        .poll(() =>
          withDb(async (client) =>
            Number(
              (
                await client.query<{ count: string }>(
                  "SELECT count(*) AS count FROM availability_slots WHERE person_id = $1",
                  [person.id],
                )
              ).rows[0]?.count,
            ),
          ),
        )
        .toBe(count);
      await expect(page.getByTestId("availability-add-card")).toHaveCount(0);
      // The success toast lies over the sheet's corner for four seconds:
      // close it before the next press instead of waiting it out.
      await expect(page.getByTestId("toast")).toBeVisible();
      await page.getByTestId("toast-close").click();
      await expect(page.getByTestId("toast")).toHaveCount(0);
    };
    await addSlot("10:00", "10:15", 1);
    await addSlot("13:00", "14:00", 2);
    const slots = await withDb(
      async (client) =>
        (
          await client.query<{ id: string; minutes: number }>(
            `SELECT id, (extract(epoch FROM ends_at - starts_at) / 60)::int AS minutes
               FROM availability_slots WHERE person_id = $1`,
            [person.id],
          )
        ).rows,
    );
    const short = slots.find((slot) => slot.minutes === 15);
    const hour = slots.find((slot) => slot.minutes === 60);
    if (!short || !hour) throw new Error(`unexpected slots: ${JSON.stringify(slots)}`);

    const hourBox = await page.getByTestId(`availability-block-slot-${hour.id}`).boundingBox();
    expect(hourBox?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(hourBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    const shortBlock = page.getByTestId(`availability-block-slot-${short.id}`);
    const shortBox = await shortBlock.boundingBox();
    expect(shortBox?.width ?? 0).toBeGreaterThanOrEqual(44);
    expect(shortBox?.height ?? 44).toBeLessThan(44);
    await shortBlock.tap();
    await expect(page.getByTestId("availability-slot-popover")).toBeVisible();
    for (const control of ["availability-slot-popover-close", "availability-slot-popover-delete"]) {
      const box = await page.getByTestId(control).boundingBox();
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
    }

    // --- fine: the outer box IS the circle's box, 6px apart, as before. ---
    const fineContext = await browser.newContext({
      locale: "en-US",
      storageState: await context.storageState(),
      viewport: { width: 1280, height: 720 },
    });
    try {
      const finePage = await fineContext.newPage();
      await openRepeatingCard(finePage);
      expect(await finePage.evaluate(() => matchMedia("(pointer: fine)").matches)).toBe(true);
      const fine = await weekdayBoxes(finePage);
      for (const [index, box] of fine.entries()) {
        expect(box.width).toBe(32);
        expect(box.height).toBe(32);
        const next = fine[index + 1];
        if (next) expect(Math.abs(next.x - (box.x + box.width) - 6)).toBeLessThanOrEqual(0.01);
      }
      const outer = finePage.getByTestId("availability-card-weekday-1");
      expect(await outer.locator("span").boundingBox()).toEqual(await outer.boundingBox());
    } finally {
      await fineContext.close();
    }
  } finally {
    await context.close();
  }
});

async function expectNoErrorFace(page: Page): Promise<void> {
  await expect(page.getByRole("link", { name: "Back to home" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Reload" })).toHaveCount(0);
  await expect(page.getByText("The page could not be loaded")).toHaveCount(0);
}

test("A failed name save preserves settings and company details and succeeds on retry", async ({
  page,
}) => {
  await signInBoth(page);
  await page.goto("/company?settings=account");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const modal = page.getByTestId("settings-modal");
  await expect(modal).toBeVisible();
  const name = `Network Failure${randomUUID().slice(0, 4)}`;
  await page.getByTestId("account-name-input").fill(name);

  let failing = true;
  await page.route("**/api/org-settings-account*", async (route) => {
    if (failing && route.request().method() === "POST") await route.abort("failed");
    else await route.continue();
  });
  await page.getByTestId("account-name-save").click();

  const banner = page.getByTestId("account-name").getByTestId("send-failed");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText("Could not send");
  await expect(modal).toBeVisible();
  await expect(page.getByTestId("settings-tab-account")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("account-name-input")).toHaveValue(name);
  await expectNoErrorFace(page);

  failing = false;
  await page.getByTestId("account-name-save").click();
  await expect(page.getByTestId("account-name")).toContainText("Name saved");
  await expect(banner).toHaveCount(0);

  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(page).toHaveURL(/\/company$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectNoErrorFace(page);
});

test("A failed instruction save preserves candidate settings and profile and succeeds on retry", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  await signIn(page, `send-failed-drafting-${suffix}@example.com`, "Network Failure");
  await page.goto("/profile?settings=coordinator");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const modal = page.getByTestId("settings-modal");
  await expect(modal).toBeVisible();
  const match = page.getByTestId("drafting-match");
  await expect(match).toBeVisible();
  const instruction = `Before disconnection ${suffix}`;
  await match.fill(instruction);

  let failing = true;
  await page.route("**/api/settings-drafting*", async (route) => {
    if (failing && route.request().method() === "POST") await route.abort("failed");
    else await route.continue();
  });
  await page.getByTestId("drafting-save-match").click();

  const banner = page.getByTestId("drafting-section-match").getByTestId("send-failed");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText("Could not send");
  await expect(modal).toBeVisible();
  await expect(page.getByTestId("settings-tab-coordinator")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(match).toHaveValue(instruction);
  await expect(page.getByTestId("toast")).toHaveCount(0);
  await expectNoErrorFace(page);

  failing = false;
  await page.getByTestId("drafting-save-match").click();
  await expect(page.getByTestId("toast").first()).toContainText("Saved.");
  await expect(banner).toHaveCount(0);
  await expect(match).toHaveValue(instruction);

  // The saved toast is still standing: the one Escape is the modal's, and
  // the toast stays for its own time.
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId("toast").first()).toContainText("Saved.");
  await expect(page).toHaveURL(/\/profile$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expectNoErrorFace(page);
});

test("Returning by history or link clears a failed company save banner", async ({ page }) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `left-page-admin-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Left Page Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembershipRole(admin.organizationId, admin.id, "admin");
  try {
    let failing = false;
    /** Every save's body in the order it was sent, the cut-off ones included. */
    const posted: string[] = [];
    await page.route("**/org/profile.data*", async (route) => {
      if (route.request().method() === "POST") posted.push(route.request().postData() ?? "");
      if (failing && route.request().method() === "POST") await route.abort("failed");
      else await route.continue();
    });
    const banner = page.getByTestId("send-failed");
    const name = page.getByTestId("org-rename-input");
    const storedName = () =>
      withDb(async (client) => {
        const { rows } = await client.query<{ name: string }>(
          "SELECT name FROM organizations WHERE id = $1",
          [admin.organizationId],
        );
        return rows[0]?.name;
      });
    const sameDocument = () =>
      page.evaluate(() => (window as { __renameDocument?: boolean }).__renameDocument === true);
    const jobsHeading = page.getByRole("heading", { level: 1, name: "Jobs" });

    await page.goto("/org/profile");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    await page.evaluate(() => {
      (window as { __renameDocument?: boolean }).__renameDocument = true;
    });
    const saved = await name.inputValue();
    expect(await storedName()).toBe(saved);

    /** Cut the save off; the page says so and offers the same send again. */
    const cutOff = async (typed: string) => {
      await name.fill(typed);
      failing = true;
      await page.getByTestId("org-rename-submit").click();
      await expect(banner).toContainText("Could not send");
      await expect(page.getByTestId("send-failed-retry")).toBeVisible();
      failing = false;
    };
    /** Leave by the shell's nav for the job list, a page with no Banner of its own. */
    const leaveForJobs = async () => {
      await page
        .getByTestId("shell-nav")
        .getByRole("link", { name: "Job postings", exact: true })
        .click();
      await expect(page).toHaveURL(/\/jobs$/);
      await expect(jobsHeading).toBeVisible();
      await expect(banner).toHaveCount(0);
      expect(await sameDocument()).toBe(true);
    };
    /** Back on the page: the saved name, and nothing of the earlier visit. */
    const expectFreshVisit = async () => {
      await expect(page).toHaveURL(/\/org\/profile$/);
      await expect(name).toHaveValue(saved);
      await expect(page.getByTestId("navigation-progress")).toHaveCount(0);
      expect(await sameDocument()).toBe(true);
      await expect(banner).toHaveCount(0);
    };

    // The browser's Back.
    await cutOff(`Failed name ${suffix}`);
    await leaveForJobs();
    await page.goBack();
    await expectFreshVisit();

    // A link in the screen: the user menu's door to the same page.
    await cutOff(`Failed name ${suffix} 2`);
    await leaveForJobs();
    await page.getByTestId("shell-context-trigger").click();
    await page.getByTestId("shell-org-settings").click();
    await expectFreshVisit();

    // Staying on the page is unchanged: the Banner's hand sends the same body again.
    // The organization's name is the suite's, and a neighbour running beside this
    // one reads it — so the save that does reach the server carries the name
    // already saved, and what was sent is read off the bodies.
    await cutOff(saved);
    const sentBefore = posted.length;
    await page.getByTestId("send-failed-retry").click();
    await expect(page.getByTestId("toast")).toContainText("Saved");
    await expect(banner).toHaveCount(0);
    await expect(name).toHaveValue(saved);
    expect(posted.length).toBe(sentBefore + 1);
    expect(posted[sentBefore]).toBe(posted[sentBefore - 1]);
    expect(new URLSearchParams(posted[sentBefore]).get("name")).toBe(saved);
    expect(await storedName()).toBe(saved);
  } finally {
    // The suite's one organization goes back to "no admin yet" (the `org` journey opens on it).
    await seedMembershipRole(admin.organizationId, admin.id, "member");
  }
});

// A URL change alone does not establish that the destination rendered.
test("Going back immediately after navigation clears a failed company save banner", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `back-after-link-admin-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Back After Link Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembershipRole(admin.organizationId, admin.id, "admin");
  try {
    let failing = false;
    await page.route("**/org/profile.data*", async (route) => {
      if (failing && route.request().method() === "POST") await route.abort("failed");
      else await route.continue();
    });
    const banner = page.getByTestId("send-failed");
    const name = page.getByTestId("org-rename-input");
    type Walk = { pushed: number; jobsDrawn: boolean };
    const walk = () => page.evaluate(() => (window as { __backWalk?: Walk }).__backWalk);

    await page.goto("/org/profile");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    const saved = await name.inputValue();
    // Wrapped once for the document: every push to the job list counts, and
    // fires Back after the delay the walk set (`null` leaves the push alone).
    await page.evaluate(() => {
      const w = window as { __backWalk?: Walk; __backWalkDelay?: number | null };
      w.__backWalk = { pushed: 0, jobsDrawn: false };
      w.__backWalkDelay = null;
      const push = history.pushState.bind(history);
      history.pushState = (...args: Parameters<History["pushState"]>) => {
        push(...args);
        const delay = w.__backWalkDelay;
        if (delay === null || delay === undefined || !String(args[2] ?? "").endsWith("/jobs"))
          return;
        if (w.__backWalk) w.__backWalk.pushed += 1;
        if (delay < 0) history.back();
        else setTimeout(() => history.back(), delay);
      };
      new MutationObserver(() => {
        if (document.querySelector("h1")?.textContent === "Jobs" && w.__backWalk)
          w.__backWalk.jobsDrawn = true;
      }).observe(document.body, { childList: true, subtree: true, characterData: true });
    });

    // -1 is Back from inside the router's own push.
    for (const [round, delay] of [-1, 0, 1, 4].entries()) {
      await name.fill(`Failed name ${suffix} ${round}`);
      failing = true;
      await page.getByTestId("org-rename-submit").click();
      await expect(banner).toContainText("Could not send");
      await expect(page.getByTestId("send-failed-retry")).toBeVisible();
      failing = false;

      await page.evaluate((d) => {
        (window as { __backWalkDelay?: number | null }).__backWalkDelay = d;
      }, delay);
      await page
        .getByTestId("shell-nav")
        .getByRole("link", { name: "Job postings", exact: true })
        .click();
      await expect.poll(async () => (await walk())?.pushed).toBe(round + 1);

      // Back on the page it was cut off on: read afresh, and nothing of the earlier visit.
      await expect(page).toHaveURL(/\/org\/profile$/);
      await expect(name).toHaveValue(saved);
      await expect(page.getByTestId("navigation-progress")).toHaveCount(0);
      // The job list did come up: the page was left, not merely asked to leave.
      expect((await walk())?.jobsDrawn).toBe(true);
      await expect(banner).toHaveCount(0);
      await page.evaluate(() => {
        const w = window as { __backWalk?: Walk; __backWalkDelay?: number | null };
        w.__backWalkDelay = null;
        if (w.__backWalk) w.__backWalk.jobsDrawn = false;
      });
    }
  } finally {
    // The suite's one organization goes back to "no admin yet" (the `org` journey opens on it).
    await seedMembershipRole(admin.organizationId, admin.id, "member");
  }
});

/**
 * A cut-off send does not outlive the face it was typed in (D-248): when the
 * same page is asked for again and its read fails, the route's error screen
 * takes the face's place though the path never changed, and the face mounted
 * afresh once the read comes back says nothing of the earlier send — whether
 * the send was cut off before the screen came up or under it. One document
 * throughout, by the mark on `window`: a document load would drop the record
 * by itself. No save here reaches the server: the organization's name is the
 * suite's, and a neighbour running beside this one reads it.
 */
test("Recovering from a load failure on the same path clears a failed company save banner", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `lost-face-admin-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Lost Face Admin");
  const admin = await personByEmail(adminEmail);
  await seedMembershipRole(admin.organizationId, admin.id, "admin");
  try {
    let sendFailing = false;
    let readFailing = false;
    /** `cut` is set while a save is held in the air; calling it cuts that save off. */
    const held: { cut: (() => void) | null } = { cut: null };
    let holdSave = false;
    await page.route("**/org/profile.data*", async (route) => {
      const method = route.request().method();
      if (method === "POST" && holdSave) {
        await new Promise<void>((resolve) => {
          held.cut = resolve;
        });
        await route.abort("failed");
      } else if ((method === "POST" && sendFailing) || (method === "GET" && readFailing)) {
        await route.abort("failed");
      } else await route.continue();
    });
    const banner = page.getByTestId("send-failed");
    const name = page.getByTestId("org-rename-input");
    const loadFailed = page.getByText("The page could not be loaded");
    const sameDocument = () =>
      page.evaluate(() => (window as { __reloadDocument?: boolean }).__reloadDocument === true);
    const pageRead = () =>
      page.waitForResponse(
        (response) =>
          response.request().method() === "GET" && response.url().includes("/org/profile.data"),
      );

    await page.goto("/org/profile");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    await page.evaluate(() => {
      (window as { __reloadDocument?: boolean }).__reloadDocument = true;
    });

    /** The page's own item in the settings rail, pressed while its read fails. */
    const loseTheFace = async () => {
      readFailing = true;
      await page.getByTestId("org-nav-profile").click();
      await expect(loadFailed).toBeVisible();
      await expect(page).toHaveURL(/\/org\/profile$/);
      await expect(name).toHaveCount(0);
      await expect(banner).toHaveCount(0);
      expect(await sameDocument()).toBe(true);
      readFailing = false;
    };
    /** Back in by the user menu's door to the same path: a face read afresh, nothing of the send. */
    const expectFreshFace = async (typed: string) => {
      const read = pageRead();
      await page.getByTestId("shell-context-trigger").click();
      await page.getByTestId("shell-org-settings").click();
      await read;
      await expect(page).toHaveURL(/\/org\/profile$/);
      await expect(loadFailed).toHaveCount(0);
      await expect(name).toBeVisible();
      await expect(name).not.toHaveValue(typed);
      expect(await sameDocument()).toBe(true);
      await expect(banner).toHaveCount(0);
    };

    // Cut off first, then the read fails.
    const cut = `Failed name ${suffix}`;
    await name.fill(cut);
    sendFailing = true;
    await page.getByTestId("org-rename-submit").click();
    await expect(banner).toContainText("Could not send");
    await expect(page.getByTestId("send-failed-retry")).toBeVisible();
    sendFailing = false;
    await loseTheFace();
    await expectFreshFace(cut);

    // The save still in the air when the read fails, cut off under the error screen.
    const inTheAir = `Pending name ${suffix}`;
    await name.fill(inTheAir);
    holdSave = true;
    await page.getByTestId("org-rename-submit").click();
    await expect.poll(() => held.cut !== null).toBe(true);
    await loseTheFace();
    const cutOffUnderTheScreen = page.waitForEvent(
      "requestfailed",
      (request) => request.method() === "POST",
    );
    held.cut?.();
    await cutOffUnderTheScreen;
    holdSave = false;
    await expect(banner).toHaveCount(0);
    await expectFreshFace(inTheAir);

    // The same item pressed while the read works keeps the face, what was typed, the Banner and its hand.
    const kept = `Retained name ${suffix}`;
    await name.fill(kept);
    sendFailing = true;
    await page.getByTestId("org-rename-submit").click();
    await expect(page.getByTestId("send-failed-retry")).toBeVisible();
    const read = pageRead();
    await page.getByTestId("org-nav-profile").click();
    expect((await read).ok()).toBe(true);
    await expect(page.getByTestId("navigation-progress")).toHaveCount(0);
    await expect(banner).toContainText("Could not send");
    await expect(page.getByTestId("send-failed-retry")).toBeVisible();
    await expect(name).toHaveValue(kept);
    expect(await sameDocument()).toBe(true);
  } finally {
    // The suite's one organization goes back to "no admin yet" (the `org` journey opens on it).
    await seedMembershipRole(admin.organizationId, admin.id, "member");
  }
});

const READ_FAILED = "Could not load. Check your connection and try again.";

async function markDocument(page: Page): Promise<void> {
  await page.evaluate(() => {
    (window as { __markedDocument?: boolean }).__markedDocument = true;
  });
}

async function expectMarkedDocument(page: Page): Promise<void> {
  expect(
    await page.evaluate(() => (window as { __markedDocument?: boolean }).__markedDocument === true),
  ).toBe(true);
}

/** The field's read of `dataPath`, answered or failed, as the wire saw it. */
function readOf(page: Page, dataPath: string, outcome: "answered" | "failed"): Promise<unknown> {
  const isRead = (url: string) => new URL(url).pathname === dataPath;
  return outcome === "answered"
    ? page.waitForResponse((response) => isRead(response.url()) && response.ok())
    : page.waitForEvent("requestfailed", (request) => isRead(request.url()));
}

test("A failed skill lookup keeps the typed query and shows an inline error without a leave prompt", async ({
  page,
}) => {
  await signIn(page, `read-failed-skills-${randomUUID().slice(0, 8)}@example.com`, "Read Failed");
  let failing = false;
  await page.route("**/api/skills.data*", async (route) => {
    if (failing) await route.abort("failed");
    else await route.continue();
  });
  // The profile guards unsaved edits on unload: a reload would ask first.
  let asked = 0;
  page.on("dialog", (dialog) => {
    asked += 1;
    void dialog.accept().catch(() => {});
  });
  await page.goto("/profile");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await markDocument(page);
  await page.getByTestId("skills-add").click();
  const input = page.getByTestId("skills-bulk-input");
  const note = page.getByTestId("skills-bulk-read-failed-note");
  await expect(input).toBeVisible();

  let read = readOf(page, "/api/skills.data", "answered");
  await input.fill("Ty");
  await read;
  await expect(note).toHaveCount(0);

  failing = true;
  read = readOf(page, "/api/skills.data", "failed");
  await input.fill("TypeScript");
  await read;

  await expect(note).toBeVisible();
  await expect(note).toHaveText(READ_FAILED);
  await expect(page.getByTestId("skills-bulk-read-failed-status")).toHaveText(READ_FAILED);
  await expect(input).toHaveValue("TypeScript");
  await expect(input).toBeFocused();
  // The typed word can still be added as it is: this field offers it without waiting for the list.
  await expect(page.getByTestId("skills-bulk-create")).toBeVisible();
  await expect(page.getByRole("heading", { level: 1, name: "Profile" })).toBeVisible();
  await expect(page.getByTestId("send-failed")).toHaveCount(0);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);
  expect(asked).toBe(0);
});

/**
 * A vessel whose read never reached the server's answer stays open and says
 * so where its content goes (D-295): the one sentence and the one
 * hand that reads again, in a Banner. The page behind, and what was typed
 * into it, are as they were — the document is the same one — and nothing is
 * saved.
 */

/** Whether `inner` lies inside `outer`, and `outer` scrolls nowhere sideways — at the width the page is at. */
async function expectHeldInside(inner: Locator, outer: Locator): Promise<void> {
  const innerBox = await inner.boundingBox();
  const outerBox = await outer.boundingBox();
  if (innerBox === null || outerBox === null) throw new Error("a box to measure is not drawn");
  expect(innerBox.x).toBeGreaterThanOrEqual(outerBox.x - 0.5);
  expect(innerBox.x + innerBox.width).toBeLessThanOrEqual(outerBox.x + outerBox.width + 0.5);
  expect(await outer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(
    1,
  );
}

test("The offline job switcher keeps edits and fits at 320px and retry focuses search", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `switcher-read-failed-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Switcher Read Failed");
  const admin = await personByEmail(adminEmail);
  await seedMembershipRole(admin.organizationId, admin.id, "admin");
  try {
    let failing = false;
    let reads = 0;
    let saves = 0;
    await page.route("**/org/profile.data*", async (route) => {
      if (route.request().method() === "POST") saves += 1;
      await route.continue();
    });
    await page.route("**/api/job-switcher.data*", async (route) => {
      reads += 1;
      if (failing) await route.abort("failed");
      else await route.continue();
    });
    const name = page.getByTestId("org-rename-input");
    const dialog = page.getByRole("dialog");
    const search = page.getByTestId("job-switcher-input");
    const banner = page.getByTestId("job-switcher-read-failed");
    const retry = page.getByTestId("job-switcher-read-failed-retry");

    await page.goto("/org/profile");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    await markDocument(page);
    const typed = `Offline name ${suffix}`;
    await name.fill(typed);

    // The line drops; the person opens the switcher.
    failing = true;
    let read = readOf(page, "/api/job-switcher.data", "failed");
    await page.getByTestId("job-switcher-trigger").click();
    await read;

    await expect(dialog).toBeVisible();
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute("role", "alert");
    await expect(banner).toContainText(READ_FAILED);
    await expect(retry).toHaveText("Reload");
    await expect(page.getByTestId("job-switcher-pending-heading")).toHaveCount(0);
    await expect(page.getByTestId("job-switcher-pending-empty")).toHaveCount(0);
    await expect(page.getByText("No jobs are awaiting decisions.")).toHaveCount(0);
    await expect(page.getByTestId("job-switcher-all-jobs")).toBeVisible();
    await expect(search).toBeFocused();
    await expect(name).toHaveValue(typed);
    await expect(page.getByTestId("send-failed")).toHaveCount(0);
    await expectNoErrorFace(page);
    await expectMarkedDocument(page);
    expect(reads).toBe(1);

    // At the 320 floor the sentence and the button wrap inside the dialog's card.
    const wide = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 720 });
    await expect(banner).toBeVisible();
    await expectHeldInside(banner, dialog);
    await expectHeldInside(retry, banner);
    expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
    await page.setViewportSize(wide ?? { width: 1280, height: 720 });

    // The line is back: the Banner's one hand reads again.
    failing = false;
    read = readOf(page, "/api/job-switcher.data", "answered");
    await retry.click();
    await read;
    await expect(banner).toHaveCount(0);
    await expect(page.getByTestId("job-switcher-listbox")).toBeAttached();
    await expect(search).toBeFocused();
    await expect(dialog).toBeVisible();
    expect(reads).toBe(2);

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(name).toHaveValue(typed);
    await expectNoErrorFace(page);
    await expectMarkedDocument(page);
    expect(saves).toBe(0);
  } finally {
    // The suite's one organization goes back to "no admin yet" (the `org` journey opens on it).
    await seedMembershipRole(admin.organizationId, admin.id, "member");
  }
});

/** Counts every GET of the settings wires under `pattern`, and cuts them while `cut()` says so. */
async function gripSettingsReads(
  page: Page,
  pattern: string,
  cut: () => boolean,
): Promise<Record<string, number>> {
  const reads: Record<string, number> = {};
  await page.route(pattern, async (route) => {
    if (route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    const wire = new URL(route.request().url()).pathname;
    reads[wire] = (reads[wire] ?? 0) + 1;
    if (cut()) await route.abort("failed");
    else await route.continue();
  });
  return reads;
}

const STAFF_SETTINGS_TABS = [
  "account",
  "notifications",
  "connections",
  "ai",
  "security",
  "data",
] as const;

test("Offline settings keep edits and retry only the account tab while a failed refresh retains content", async ({
  page,
}) => {
  const suffix = randomUUID().slice(0, 8);
  const adminEmail = `settings-read-failed-${suffix}@example.com`;
  await signInBoth(page, adminEmail, "Settings Read Failed");
  const admin = await personByEmail(adminEmail);
  await seedMembershipRole(admin.organizationId, admin.id, "admin");
  try {
    await walk();
  } finally {
    // The suite's one organization goes back to "no admin yet" (the `org` journey opens on it).
    await seedMembershipRole(admin.organizationId, admin.id, "member");
  }

  async function walk(): Promise<void> {
    let failing = false;
    let saves = 0;
    await page.route("**/org/profile.data*", async (route) => {
      if (route.request().method() === "POST") saves += 1;
      await route.continue();
    });
    const reads = await gripSettingsReads(page, "**/api/org-settings-*.data*", () => failing);
    const wireOf = (tab: string) => `/api/org-settings-${tab}.data`;
    const modal = page.getByTestId("settings-modal");
    const bannerOf = (tab: string) => page.getByTestId(`settings-read-failed-${tab}`);
    const retryOf = (tab: string) => page.getByTestId(`settings-read-failed-${tab}-retry`);

    // The organization's name field: typed, never saved here, and under no unsaved-edit guard.
    await page.goto("/org/profile");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
    await markDocument(page);
    const field = page.getByTestId("org-rename-input");
    const typed = `Offline name ${suffix}`;
    await field.fill(typed);

    // The line drops; the person opens the settings.
    failing = true;
    await page.getByTestId("shell-context-trigger").click();
    await page.getByTestId("shell-settings").click();
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("settings-tab-account")).toHaveAttribute("aria-selected", "true");
    await expect(bannerOf("account")).toBeVisible();
    await expect(bannerOf("account")).toHaveAttribute("role", "alert");
    await expect(bannerOf("account")).toContainText(READ_FAILED);
    await expect(retryOf("account")).toHaveText("Reload");
    await expect(page.getByTestId("settings-skeleton-account")).toHaveCount(0);
    await expect(page.getByTestId("send-failed")).toHaveCount(0);
    await expectNoErrorFace(page);
    await expectMarkedDocument(page);
    // Every wire is read once as the modal opens, and nothing reads again by itself.
    await expect
      .poll(() => reads)
      .toEqual(Object.fromEntries(STAFF_SETTINGS_TABS.map((tab) => [wireOf(tab), 1])));

    // At the 320 floor the sentence and the button wrap inside the tab's panel.
    const wide = page.viewportSize();
    await page.setViewportSize({ width: 320, height: 720 });
    await expect(bannerOf("account")).toBeVisible();
    const panel = page.getByRole("tabpanel");
    await expectHeldInside(bannerOf("account"), panel);
    await expectHeldInside(retryOf("account"), bannerOf("account"));
    await expectHeldInside(panel, modal);
    expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
    await page.setViewportSize(wide ?? { width: 1280, height: 720 });

    // The line is back: the account tab's hand reads the account wire, and only it.
    failing = false;
    const read = readOf(page, wireOf("account"), "answered");
    await retryOf("account").click();
    await read;
    await expect(bannerOf("account")).toHaveCount(0);
    const name = page.getByTestId("account-name-input");
    await expect(name).toBeVisible();
    expect(reads).toEqual(
      Object.fromEntries(
        STAFF_SETTINGS_TABS.map((tab) => [wireOf(tab), tab === "account" ? 2 : 1]),
      ),
    );
    await page.getByTestId("settings-tab-security").click();
    await expect(bannerOf("security")).toBeVisible();
    await page.getByTestId("settings-tab-account").click();

    // The save goes through (this walk's own staff, the same name written back);
    // the settings wires' reads after it are cut. The tab keeps what it shows.
    const saved = await name.inputValue();
    const before = { ...reads };
    failing = true;
    await page.getByTestId("account-name-save").click();
    await expect(page.getByTestId("account-name")).toContainText("Name saved");
    await expect(bannerOf("account")).toBeVisible();
    await expect(bannerOf("account")).toContainText(READ_FAILED);
    await expect(name).toBeVisible();
    await expect(name).toHaveValue(saved);
    await expect(modal).toBeVisible();
    await expect(page.getByTestId("settings-tab-account")).toHaveAttribute("aria-selected", "true");
    await expect(page.getByTestId("send-failed")).toHaveCount(0);
    await expectNoErrorFace(page);
    await expectMarkedDocument(page);
    for (const tab of STAFF_SETTINGS_TABS) {
      expect((reads[wireOf(tab)] ?? 0) - (before[wireOf(tab)] ?? 0)).toBeLessThanOrEqual(2);
    }

    failing = false;
    await retryOf("account").click();
    await expect(bannerOf("account")).toHaveCount(0);
    await expect(name).toHaveValue(saved);

    await page.keyboard.press("Escape");
    await expect(modal).toHaveCount(0);
    await expect(field).toHaveValue(typed);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await expectNoErrorFace(page);
    await expectMarkedDocument(page);
    expect(saves).toBe(0);
  }
});

/** The candidate tabs, each with the wires it reads (the coordinator tab reads two; one is the AI tab's). */
const CANDIDATE_SETTINGS_TABS = [
  ["account", ["account"]],
  ["notifications", ["notifications"]],
  ["connections", ["connections"]],
  ["ai", ["ai"]],
  ["coordinator", ["ai", "drafting"]],
  ["security", ["security"]],
  ["data", ["data"]],
] as const;

test("Offline candidate settings keep the search and retry just the two coordinator requests", async ({
  page,
}) => {
  await signIn(page, `settings-read-failed-${randomUUID().slice(0, 8)}@example.com`, "Read Failed");
  let failing = false;
  const reads = await gripSettingsReads(page, "**/api/settings-*.data*", () => failing);
  const wireOf = (wire: string) => `/api/settings-${wire}.data`;
  const wires = [...new Set(CANDIDATE_SETTINGS_TABS.flatMap(([, read]) => read))];
  const modal = page.getByTestId("settings-modal");
  const bannerOf = (tab: string) => page.getByTestId(`settings-read-failed-${tab}`);

  // The search page's free-word field: typed, not sent, and under no unsaved-edit guard.
  await page.goto("/search");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await markDocument(page);
  const input = page.getByTestId("search-query");
  await input.fill("TypeScript");

  // The line drops; the person opens the settings.
  failing = true;
  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-settings").click();
  await expect(modal).toBeVisible();
  await page.getByTestId("settings-tab-coordinator").click();
  await expect(page.getByTestId("settings-tab-coordinator")).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await expect(bannerOf("coordinator")).toBeVisible();
  await expect(bannerOf("coordinator")).toHaveAttribute("role", "alert");
  await expect(bannerOf("coordinator")).toContainText(READ_FAILED);
  await expect(page.getByTestId("settings-read-failed-coordinator-retry")).toHaveText("Reload");
  // The tab reads two wires and says so once.
  await expect(page.getByRole("tabpanel").getByRole("alert")).toHaveCount(1);
  await expect(page.getByTestId("settings-skeleton-coordinator")).toHaveCount(0);
  await expect(page.getByTestId("send-failed")).toHaveCount(0);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);
  // Every wire is read once as the modal opens, and nothing reads again by itself.
  expect(wires).toHaveLength(7);
  await expect
    .poll(() => reads)
    .toEqual(Object.fromEntries(wires.map((wire) => [wireOf(wire), 1])));

  // The line is back: the coordinator tab's one hand reads its two wires, and only them.
  failing = false;
  const read = Promise.all([
    readOf(page, wireOf("ai"), "answered"),
    readOf(page, wireOf("drafting"), "answered"),
  ]);
  await page.getByTestId("settings-read-failed-coordinator-retry").click();
  await read;
  await expect(bannerOf("coordinator")).toHaveCount(0);
  await expect(page.getByTestId("delegation-ledger")).toBeVisible();
  await expect(page.getByTestId("drafting-settings")).toBeVisible();
  expect(reads).toEqual(
    Object.fromEntries(
      wires.map((wire) => [wireOf(wire), wire === "ai" || wire === "drafting" ? 2 : 1]),
    ),
  );
  // The AI tab reads the same wire: it arrived there too. The others still say theirs.
  await page.getByTestId("settings-tab-ai").click();
  await expect(bannerOf("ai")).toHaveCount(0);
  await page.getByTestId("settings-tab-security").click();
  await expect(bannerOf("security")).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await expect(input).toHaveValue("TypeScript");
  await expect(page).toHaveURL(/\/search$/);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);
});

/**
 * The list panel (D-295): a panel whose read never reached the server's answer
 * stays open over the list, says so where its content goes and reads again
 * from there; a neighbour's failed prefetch says nothing; and moving to the
 * page the panel reads still fails into the error screen. Only the panel's
 * own reads are gripped — the `_panel=1` reads of the candidate page — and
 * counted per person. Nothing is sent: the reply stays a draft.
 */

/**
 * A staff member of this walk's own, with a job they own: three applied
 * candidates (three advance cards on the home, each a door to that
 * candidate's panel) and a thread the first of them spoke last on (the reply
 * card, whose field holds the draft).
 */
async function seedPanelHome(
  page: Page,
  suffix: string,
): Promise<{ names: Record<string, string> }> {
  const email = `panel-read-failed-${suffix}@example.com`;
  await signInBoth(page, email, "Panel Read Failed");
  const viewer = await personByEmail(email);
  const jobId = await seedCoarseJob(viewer.organizationId, `Panel Read Failed ${suffix}`);
  const names: Record<string, string> = {};
  for (const [index, name] of ["Reader One", "Reader Two", "Reader Three"].entries()) {
    const id = await seedCoarsePerson(name, `panel-read-failed-${index}-${suffix}@example.com`);
    names[id] = name;
  }
  const [speaker] = Object.keys(names);
  // A selection record follows a match: one of the organization's jobs drew each of them.
  for (const personId of Object.keys(names)) {
    await surfaceCandidate(viewer.organizationId, personId);
  }
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO job_staff_assignments (organization_id, job_id, person_id, role)
       VALUES ($1, $2, $3, 'owner') ON CONFLICT DO NOTHING`,
      [viewer.organizationId, jobId, viewer.id],
    );
    const requisition = await client.query<{ id: string }>(
      `INSERT INTO requisitions (organization_id, job_id) VALUES ($1, $2)
         ON CONFLICT (organization_id, job_id) DO UPDATE SET updated_at = now() RETURNING id`,
      [viewer.organizationId, jobId],
    );
    for (const [index, personId] of Object.keys(names).entries()) {
      await client.query(
        `INSERT INTO candidacies
           (organization_id, requisition_id, person_id, state, applied_at, state_changed_at)
         VALUES ($1, $2, $3, 'applied', now() - $4 * interval '1 hour', now() - $4 * interval '1 hour')`,
        [viewer.organizationId, requisition.rows[0]?.id, personId, 3 - index],
      );
      await seedApplicationGrant(client, viewer.organizationId, personId);
    }
    const thread = await client.query<{ id: string }>(
      `INSERT INTO threads (organization_id, subject_kind, subject_ref) VALUES ($1, 'job', $2) RETURNING id`,
      [viewer.organizationId, jobId],
    );
    const threadId = thread.rows[0]?.id;
    await client.query(
      `INSERT INTO thread_topics (organization_id, thread_id, kind, ref, opened_at)
       SELECT organization_id, id, 'job', subject_ref, created_at FROM threads WHERE id = $1`,
      [threadId],
    );
    await client.query(
      `INSERT INTO thread_participants (organization_id, thread_id, person_id, role)
       VALUES ($1, $2, $3, 'candidate'), ($1, $2, $4, 'employer')`,
      [viewer.organizationId, threadId, speaker, viewer.id],
    );
    await client.query(
      `INSERT INTO messages (organization_id, thread_id, sender_person_id, origin, body)
       VALUES ($1, $2, $3, 'human', 'When are you available next week?')`,
      [viewer.organizationId, threadId, speaker],
    );
  });
  return { names };
}

const CANDIDATE_READ = /^\/candidates\/([0-9a-f-]{36})\.data$/;

/** The person a request reads as a candidate panel does (`_panel=1`), or as the page does. */
function candidateReadOf(url: string): { personId: string; panel: boolean } | null {
  const parsed = new URL(url);
  const personId = CANDIDATE_READ.exec(parsed.pathname)?.[1];
  if (personId === undefined) return null;
  return { personId, panel: parsed.searchParams.get("_panel") === "1" };
}

test("An offline candidate panel keeps replies and retries in place while full navigation uses the error page", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const { names } = await seedPanelHome(page, suffix);

  /** Which panel reads are cut, and whether the page's own reads are. */
  let cutPanel: (personId: string) => boolean = () => false;
  let cutPage = false;
  const panelReads: Record<string, number> = {};
  const panelCuts: Record<string, number> = {};
  let sends = 0;
  await page.route("**/candidates/*.data*", async (route) => {
    const read = candidateReadOf(route.request().url());
    if (read === null || route.request().method() !== "GET") {
      await route.continue();
      return;
    }
    if (read.panel) panelReads[read.personId] = (panelReads[read.personId] ?? 0) + 1;
    if (read.panel ? cutPanel(read.personId) : cutPage) {
      if (read.panel) panelCuts[read.personId] = (panelCuts[read.personId] ?? 0) + 1;
      await route.abort("failed");
    } else await route.continue();
  });
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.endsWith(".data")) sends += 1;
  });
  const panelRead = (personId: string, outcome: "answered" | "failed") => {
    const mine = (url: string) => {
      const read = candidateReadOf(url);
      return read?.panel === true && read.personId === personId;
    };
    return outcome === "answered"
      ? page.waitForResponse((response) => mine(response.url()) && response.ok())
      : page.waitForEvent("requestfailed", (request) => mine(request.url()));
  };
  const panel = page.getByTestId("list-detail-panel");
  const body = page.getByTestId("panel-body");
  const title = page.getByTestId("panel-title");
  const banner = page.getByTestId("panel-read-failed");
  const retry = page.getByTestId("panel-read-failed-retry");
  const cards = page.getByTestId("home-decisions").locator("[data-testid^='decision-card-']");
  const doorOf = (personId: string) => page.locator(`a[href$="panel=${personId}"]`).first();
  const shown = () => new URL(page.url()).searchParams.get("panel") ?? "";

  await page.goto("/org");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await markDocument(page);
  await expect(cards).toHaveCount(4);
  const reply = page.getByTestId("decision-reply-body").first();
  const typed = `Offline reply ${suffix}`;
  await reply.fill(typed);

  // The line is up but for the reads ahead: one candidate is opened — the
  // panel's first read is the opened one's — and the prefetch of every
  // neighbour is dropped.
  let first = "";
  cutPanel = (personId) => {
    if (first === "") first = personId;
    return personId !== first;
  };
  await page.getByTestId("home-kind-advance").getByTestId("decision-open").first().click();
  await expect(panel).toBeVisible();
  // The content arrived (the name alone no longer says so: the panel is named from the start).
  await expect(body).toHaveAttribute("aria-busy", "false");
  expect(shown()).toBe(first);
  await expect(title).toHaveText(names[first] ?? "");
  await expect(body).toHaveAttribute("data-walk-warm", "true");
  const neighbours = Object.keys(names).filter((id) => id !== first && (panelReads[id] ?? 0) > 0);
  expect(neighbours.length).toBeGreaterThan(0);
  // Each neighbour was read once, that read was dropped, and nothing reads it again while standing.
  for (const id of neighbours) expect([panelReads[id], panelCuts[id]]).toEqual([1, 1]);
  await expect(banner).toHaveCount(0);
  await expect(page.getByTestId("panel-pending")).toHaveCount(0);
  await expect(reply).toHaveValue(typed);
  await expect(cards).toHaveCount(4);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);
  // Stepping to a neighbour reads it again, once, and the line carries that read alone.
  const step = (await page.getByTestId("panel-next").isEnabled()) ? "panel-next" : "panel-prev";
  let second = "";
  cutPanel = (personId) => {
    if (personId === first) return false;
    if (second === "") second = personId;
    return personId !== second;
  };
  await page.getByTestId(step).click();
  await expect(title).not.toHaveText(names[first] ?? "");
  await expect(body).toHaveAttribute("aria-busy", "false");
  expect(shown()).toBe(second);
  await expect(title).toHaveText(names[second] ?? "");
  await expect(banner).toHaveCount(0);
  await expect(body).toHaveAttribute("data-walk-warm", "true");
  expect([panelReads[second], panelCuts[second]]).toEqual([2, 1]);
  await page.getByTestId("slide-over-close").click();
  await expect(panel).toHaveCount(0);

  // The line drops; the person opens the candidate no read has reached yet.
  const third = Object.keys(names).find((id) => id !== first && id !== second) ?? "";
  cutPanel = () => true;
  const before = panelReads[third] ?? 0;
  let read = panelRead(third, "failed");
  await doorOf(third).click();
  await read;

  await expect(panel).toBeVisible();
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText(READ_FAILED);
  await expect(retry).toHaveText("Reload");
  await expect(body).toHaveAttribute("aria-busy", "false");
  await expect(page.getByTestId("panel-pending")).toHaveCount(0);
  // Not read: the panel is named by the kind it opened.
  await expect(title).toHaveText("Profile");
  await expect(panel).toHaveAccessibleName("Profile");
  await expect(page.getByTestId("panel-position")).toHaveText(/^[1-3]\/3$/);
  await expect(page.getByTestId("slide-over-close")).toBeVisible();
  await expect(page.getByTestId("slide-over-expand")).toBeVisible();
  await expect(reply).toHaveValue(typed);
  await expect(cards).toHaveCount(4);
  await expect(page.getByTestId("send-failed")).toHaveCount(0);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);
  expect(panelReads[third]).toBe(before + 1);

  // At the 320 floor the sentence and the button wrap inside the panel.
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(banner).toBeVisible();
  await expectHeldInside(banner, panel);
  await expectHeldInside(retry, banner);
  expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
  await page.setViewportSize(wide ?? { width: 1280, height: 720 });

  // The line is back: the Banner's one hand reads again, once, and the focus
  // goes where an opening puts it.
  cutPanel = () => false;
  read = panelRead(third, "answered");
  await retry.click();
  await read;
  await expect(banner).toHaveCount(0);
  await expect(title).toHaveText(names[third] ?? "");
  await expect(body).toHaveAttribute("aria-busy", "false");
  const landing = (await page.getByTestId("panel-prev").isEnabled()) ? "panel-prev" : "panel-next";
  await expect(page.getByTestId(landing)).toBeFocused();
  expect(panelReads[third]).toBe(before + 2);
  await expect(reply).toHaveValue(typed);
  await expectNoErrorFace(page);
  expect(sends).toBe(0);

  // Moving to the page the panel reads is a move: its failed load is still the error screen.
  cutPage = true;
  const moved = page.waitForEvent("requestfailed", (request) => {
    const failed = candidateReadOf(request.url());
    return failed !== null && !failed.panel && failed.personId === third;
  });
  await page.getByTestId("slide-over-expand").click();
  await moved;
  await expect(page.getByText("The page could not be loaded")).toBeVisible();
  await expect(panel).toHaveCount(0);
  await expectMarkedDocument(page);
});

const COUNT_READ = "/candidates/count.data";
const SUGGESTIONS_READ = "/api/occupation-suggestions.data";
const RECOUNT_READ = "/api/job-frame-count.data";

/**
 * The one read of `dataPath` that carries what the person just typed (`carries`
 * reads its query and, for a POST, its body), cut off on the wire. A read that
 * answered earlier can still report its cancelled stream as a failed request,
 * and that one never carries it.
 */
function cutReadOf(
  page: Page,
  dataPath: string,
  carries: (query: URLSearchParams, body: string) => boolean,
): Promise<unknown> {
  return page.waitForEvent("requestfailed", (request) => {
    const url = new URL(request.url());
    return url.pathname === dataPath && carries(url.searchParams, request.postData() ?? "");
  });
}

test("At 320px a failed match count keeps job edits and retry shows the latest criteria", async ({
  page,
  context,
}) => {
  await signInBoth(page);
  const title = `Offline posting ${randomUUID().slice(0, 8)}`;
  await createDraft(page, title);
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const card = page.getByTestId("fit-count-card");
  const count = page.getByTestId("fit-count");
  const note = page.getByTestId("fit-note");
  const sentence = page.getByTestId("fit-count-read-failed");
  const retry = page.getByTestId("fit-count-read-failed-retry");
  const titleField = page.getByTestId("posting-title");
  const description = page.getByTestId("md-editor-textarea");
  const salaryMin = page.getByTestId("posting-salary-min");

  await expect(count).toHaveText(/ \(now\)$/);
  await expect(sentence).toHaveText("");
  await markDocument(page);
  /** Every submission the router carries from here on (a save, a publish) — none may be. */
  let sends = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.endsWith(".data")) {
      sends += 1;
    }
  });

  // The line is up: the title's read answers, and both routes' code is in the browser.
  let read = readOf(page, SUGGESTIONS_READ, "answered");
  await titleField.fill(`${title} Accounting`);
  await read;
  const written = `${await description.inputValue()}\nAdded before disconnection.`;
  await description.fill(written);

  // The line drops; the person types a lower bound.
  await context.setOffline(true);
  let cut = cutReadOf(page, COUNT_READ, (query) => query.has("desiredSalary"));
  await salaryMin.fill("800");
  await cut;

  await expect(sentence).toHaveText(READ_FAILED);
  await expect(sentence).toHaveAttribute("role", "status");
  await expect(retry).toHaveText("Reload");
  await expect(retry).toBeEnabled();
  await expect(count).toHaveCount(0);
  await expect(note).toHaveCount(0);
  await expect(card).toContainText("Candidates matching these conditions");
  await expect(card).not.toContainText(" (now)");
  // copy-free: A failed calculation must not expose the JavaScript numeric sentinel.
  await expect(card).not.toContainText("NaN");
  await expect(card).not.toContainText("—");
  await expect(description).toHaveValue(written);
  await expect(salaryMin).toHaveValue("800");
  await expect(salaryMin).toBeFocused();
  await expect(page.getByTestId("posting-save")).toBeEnabled();
  await expect(page.getByTestId("send-failed")).toHaveCount(0);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);

  // Still down; the person rewrites the title. Its candidates do not arrive, and nothing is added for that.
  const retitled = `${title} Accounting (closing)`;
  cut = cutReadOf(page, SUGGESTIONS_READ, (query) => query.get("title") === retitled);
  await titleField.fill(retitled);
  await cut;
  await expect(titleField).toHaveValue(retitled);
  await expect(page.getByTestId("posting-occupations-suggestions")).toHaveCount(0);
  await expect(page.getByText(READ_FAILED)).toHaveCount(1);
  await expect(description).toHaveValue(written);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);

  // At the 320 floor the sentence and the button wrap inside the card.
  const wide = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 720 });
  await expect(sentence).toBeVisible();
  await expectHeldInside(sentence, card);
  await expectHeldInside(retry, card);
  expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
  await page.setViewportSize(wide ?? { width: 1280, height: 720 });

  // The line is back: the card's one hand reads again, for the criteria as they are now.
  await context.setOffline(false);
  read = readOf(page, COUNT_READ, "answered");
  await retry.click();
  await read;
  await expect(count).toHaveText(/ \(now\)$/);
  // The note names what was counted for the criteria as they are now.
  await expect(note).toContainText("salary");
  await expect(sentence).toHaveText("");
  await expect(retry).toHaveCount(0);
  await expect(count).toBeFocused();
  await expect(titleField).toHaveValue(retitled);
  await expect(description).toHaveValue(written);
  await expect(salaryMin).toHaveValue("800");
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);
  expect(sends).toBe(0);
});

/** A fresh candidate on /conditions with one location saved, so the desired-salary row is drawn and a recount has answered. */
async function openConditionsWithLocation(page: Page, label: string): Promise<void> {
  const email = `recount-${label}-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page, email, `Recount ${label}`);
  await page.goto("/conditions");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const recounted = readOf(page, RECOUNT_READ, "answered");
  await page.getByTestId("conditions-locations-country").selectOption("JP");
  await page.getByTestId("conditions-locations-region").selectOption("JP-13");
  await expect(page.getByTestId("conditions-locations-chip-JP-13")).toBeVisible();
  await recounted;
  await expect(page.getByTestId("conditions-salary-min-JPY")).toBeVisible();
  // The location's own toast is closed, so a later one is the later save's.
  const toasts = page.getByTestId("toast");
  await expect(toasts.filter({ hasText: "Saved." }).first()).toBeVisible();
  for (const close of await page.getByTestId("toast-close").all()) await close.click();
  await expect(toasts).toHaveCount(0);
}

/** The conditions page's own save, answered by the server. */
function conditionsSaved(page: Page): Promise<unknown> {
  return page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === "/conditions.data" &&
      response.request().method() === "POST" &&
      response.ok(),
  );
}

const PRIVATE_DRAFT = "Unsubmitted private condition";

test("An offline salary change keeps the private draft and saves on retry", async ({
  page,
  context,
}) => {
  await openConditionsWithLocation(page, "offline");
  await markDocument(page);
  const salary = page.getByTestId("conditions-salary-min-JPY");
  const draft = page.getByTestId("private-conditions-input");
  const banner = page.getByTestId("send-failed");
  await draft.fill(PRIVATE_DRAFT);

  // The line drops: the save is cut off, and so is the recount behind it.
  await context.setOffline(true);
  const recount = cutReadOf(page, RECOUNT_READ, (_query, body) => body.includes("6000000"));
  await salary.fill("6000000");
  await expect(banner).toBeVisible();
  await recount;

  await expect(banner).toHaveCount(1);
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toContainText("Could not send");
  await expect(page.getByTestId("send-failed-retry")).toHaveText("Try again");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(salary).toHaveValue("6000000");
  await expect(draft).toHaveValue(PRIVATE_DRAFT);
  await expect(page.getByText(READ_FAILED)).toHaveCount(0);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);

  // The line is back: the Banner's hand sends the same save again.
  await context.setOffline(false);
  const saved = conditionsSaved(page);
  await page.getByTestId("send-failed-retry").click();
  await saved;
  await expect(banner).toHaveCount(0);
  await expect(draft).toHaveValue(PRIVATE_DRAFT);
  await expectNoErrorFace(page);
  await expectMarkedDocument(page);
  await page.reload();
  await expect(page.getByTestId("conditions-salary-min-JPY")).toHaveValue("6000000");
});

const SEND_TOO_LARGE = "What you sent was too large to accept. Reduce it and try again.";

test("A 413 preserves company text without retry and a shorter submission saves", async ({
  page,
}) => {
  await signInBoth(page);
  await page.goto("/company/tell");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  const title = await page.title();
  const heading = await page.getByRole("heading", { level: 1 }).textContent();

  // The production server's gate answers the real 413 (ADR-0253); the dev
  // server has no gate, so the same refusal — 413 with no body — is played
  // for a body over the default ceiling.
  const DEFAULT_CEILING = 1024 * 1024;
  if (process.env.MW_E2E_WEB_SERVER !== "prod") {
    await page.route("**/company/tell.data*", async (route) => {
      const request = route.request();
      const bytes = request.postDataBuffer()?.byteLength ?? 0;
      if (request.method() === "POST" && bytes > DEFAULT_CEILING) {
        await route.fulfill({ status: 413, body: "" });
      } else await route.continue();
    });
  }
  const marker = `Oversized submission ${randomUUID().slice(0, 8)}`;
  const oversized = `${marker} ${"a".repeat(DEFAULT_CEILING + 1024)}`;
  const field = page.getByTestId("company-tell-add-meet");
  await field.fill(oversized);
  await page.getByTestId("company-tell-add-submit-meet").click();

  const banner = page.getByTestId("send-failed");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toHaveText(SEND_TOO_LARGE);
  await expect(page.getByTestId("send-failed-retry")).toHaveCount(0);
  expect(await page.title()).toBe(title);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading ?? "");
  expect(await field.inputValue()).toBe(oversized);
  await expectNoErrorFace(page);
  await expect(page.getByText("An unexpected error occurred.")).toHaveCount(0);

  await field.fill(marker);
  await page.getByTestId("company-tell-add-submit-meet").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Saved." })).toBeVisible();
  await expect(banner).toHaveCount(0);
  await expect(page.locator("[data-testid^='company-tell-row-']", { hasText: marker })).toHaveCount(
    1,
  );
});

test("An empty 413 response keeps queued imports and shows an inline size error", async ({
  page,
}) => {
  await signIn(page, `send-too-large-${randomUUID().slice(0, 8)}@example.com`, "Too Large");
  await page.goto("/profile");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await page.getByTestId("import-file").setInputFiles({
    name: "resume-too-large.json",
    mimeType: "application/json",
    buffer: Buffer.from("{}"),
  });
  const staged = page.getByTestId("import-staged");
  // copy-free: The fixture supplies the queued filename.
  await expect(staged).toContainText("resume-too-large.json");
  const submit = page.getByTestId("import-submit");
  const label = await submit.textContent();

  // What a tab opened before a ceiling change gets back: 413, no body.
  await page.route("**/profile.data*", async (route) => {
    if (route.request().method() === "POST") await route.fulfill({ status: 413, body: "" });
    else await route.continue();
  });
  await submit.click();

  const banner = page.getByTestId("send-failed");
  await expect(banner).toBeVisible();
  await expect(banner).toHaveAttribute("role", "alert");
  await expect(banner).toHaveText(SEND_TOO_LARGE);
  await expect(page.getByTestId("send-failed-retry")).toHaveCount(0);
  // copy-free: The fixture supplies the queued filename.
  await expect(staged).toContainText("resume-too-large.json");
  await expect(submit).toHaveText(label ?? "");
  await expectNoErrorFace(page);
  await expect(page.getByText("An unexpected error occurred.")).toHaveCount(0);
});
