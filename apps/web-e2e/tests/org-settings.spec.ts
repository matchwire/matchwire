import { randomUUID } from "node:crypto";
import { expect, type Page, type Route, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { collectPageMetrics, pageOverflowPx } from "../helpers/reflow-geometry";
import { personByEmail, signInBoth } from "../helpers/session";
import { expectOpenedFormFits } from "../helpers/typed-value-fold";

test.describe.configure({ mode: "serial" });

const suffix = randomUUID().slice(0, 8);
const adminEmail = `org-settings-admin-${suffix}@example.com`;

/** Serial-state carried across tests (fresh contexts per test). */
let organizationId = "";
let adminPersonId = "";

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

async function signInAdmin(page: Page): Promise<void> {
  await signInBoth(page, adminEmail, "Settings Admin");
  const person = await personByEmail(adminEmail);
  organizationId = person.organizationId;
  adminPersonId = person.id;
  await withDb((client) =>
    client.query(
      `INSERT INTO org_memberships (organization_id, person_id, role, onboarded_at)
         VALUES ($1, $2, 'admin', now())
       ON CONFLICT (organization_id, person_id) DO UPDATE SET role = 'admin'`,
      [person.organizationId, person.id],
    ),
  );
}

test("the retired /org/connections and /org/sso land on their new homes; /org/webhooks is gone", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInAdmin(page);

  const webhooks = await page.goto("/org/webhooks");
  expect(webhooks?.status()).toBe(404);

  // Document navigation: /org/connections lands on the settings modal's
  // connections tab over staff home.
  await page.goto("/org/connections");
  await expect(page).toHaveURL("/org?settings=connections");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("settings-tab-connections")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-modal")).toBeHidden();

  // The retired /org/sso rides the same stub shape into the authentication
  // tab that absorbed it.
  await page.goto("/org/sso");
  await expect(page).toHaveURL("/org/auth");
  await expect(page.getByTestId("org-2fa-policy-switch")).toBeVisible();
});

test("calendar: the old URL lands in the grid, a slot registers through the grid card, and the team view opens with its note", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInAdmin(page);

  // The retired /org/availability lands in the week grid.
  await page.goto("/org/availability");
  await expect(page).toHaveURL("/org/calendar");

  // The grid mounts post-hydration; every write rides the fetcher rail.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("availability-calendar")).toBeVisible();
  await armScrimCounter(page);
  const settledUrl = page.url();

  // No lead surface: a candidate concept, so no hatch legend pill on this realm.
  await expect(page.getByTestId("availability-legend-lead")).toHaveCount(0);

  // Register a slot through the grid card (the quick-add button is the
  // keyboard path to the same card the drag opens).
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  const dateValue = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  await page.getByTestId("availability-add-button").click();
  await page.getByTestId("availability-card-date").fill(dateValue);
  // The card defaults both times to the wall clock's next slot on the
  // full-day axis, and a time change leaving end ≤ start is rejected with a
  // toast — raise end beyond any possible default start first so every
  // intermediate pair stays valid at any time of day.
  await page.getByTestId("availability-card-end").fill("23:45");
  await page.getByTestId("availability-card-start").fill("10:00");
  await page.getByTestId("availability-card-end").fill("12:00");
  await page.getByTestId("availability-card-confirm").click();
  // The save completes on the fetcher rail: completion toast, no navigation.
  await expect(page.getByTestId("toast")).toContainText("Added.");
  const added = await withDb(
    async (client) =>
      (
        await client.query<{ id: string; is_two_hours: boolean }>(
          `SELECT id, ends_at - starts_at = interval '2 hours' AS is_two_hours
             FROM availability_slots
            WHERE person_id = $1 AND source = 'manual' AND starts_at > now()
            ORDER BY created_at DESC LIMIT 1`,
          [adminPersonId],
        )
      ).rows[0],
  );
  // A rejected start fill would leave the default start in place and land a
  // longer slot — pin the exact 2-hour length the fills describe.
  expect(added?.is_two_hours).toBe(true);
  const addedId = added?.id as string;
  await expect(page.getByTestId(`availability-block-slot-${addedId}`)).toBeVisible();

  // The block's popover deletes it on the same rail.
  await page.getByTestId(`availability-block-slot-${addedId}`).click();
  await page.getByTestId("availability-slot-popover-delete").click();
  await expect(page.getByTestId("toast")).toContainText("Deleted.");
  await expect(page.getByTestId(`availability-block-slot-${addedId}`)).toHaveCount(0);

  // The team view opens with the note that it shows confirmed interviews
  // only, and the toggle round-trip stays on the page. Which interviews it
  // lists is held by `org-calendar.integration.test.ts` in apps/web.
  await page.getByTestId("org-calendar-view-team").click();
  await expect(page.getByTestId("org-calendar-team-table")).toBeVisible();
  await expect(page.getByTestId("org-calendar-note")).toContainText(
    "Only confirmed interviews are shown.",
  );
  await expect(page.getByTestId(`org-calendar-team-row-${adminPersonId}`)).toBeVisible();
  await page.getByTestId("org-calendar-view-mine").click();
  await expect(page.getByTestId("availability-calendar")).toBeVisible();

  // The whole walk stayed on the fetcher rail: byte-identical URL and the
  // full-screen scrim never mounted.
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);
});

test("account tab: the time zone saves on the modal wire, confirms in-face, and persists across reloads", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInAdmin(page);

  await page.goto("/org?settings=account");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("account-email")).toBeVisible();
  await page.getByTestId("account-time-zone-select").selectOption("America/Los_Angeles");
  await page.getByTestId("account-time-zone-save").click();
  // Success confirms in the tab face (Banner), not a toast (the candidate face).
  await expect(page.getByTestId("settings-tab-panel-account")).toContainText("Time zone saved.");
  // Reopening reads fresh: the saved zone is the select's initial value.
  await page.reload();
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("account-time-zone-select")).toHaveValue("America/Los_Angeles");
  // Restore the device zone for neighbours that window over the saved zone.
  await withDb(async (client) => {
    await client.query("UPDATE persons SET time_zone = NULL WHERE id = $1", [adminPersonId]);
  });
});

test("account tab: the name row saves ONE display name, confirms in-face, and the header pill carries the new name", async ({
  page,
}) => {
  test.setTimeout(240_000);
  await signInAdmin(page);

  // The staff-only name row (ADR-0188): one input prefilled with the seeded
  // display name, right under the identity row. The seeded name is restored
  // in `finally` so a mid-walk failure cannot leak the new name into the
  // neighbours that read the admin's name.
  try {
    await walkNameSave(page);
  } finally {
    await withDb(async (client) => {
      await client.query("UPDATE persons SET name = 'Settings Admin' WHERE id = $1", [
        adminPersonId,
      ]);
    });
  }
});

async function walkNameSave(page: Page): Promise<void> {
  await page.goto("/org?settings=account");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("account-name-input")).toHaveValue("Settings Admin");

  await page.getByTestId("account-name-input").fill("Morgan Admin");
  await page.getByTestId("account-name-save").click();
  await expect(page.getByTestId("settings-tab-panel-account")).toContainText("Name saved.");
  // The shell identity revalidates on the fetcher save: the pill's accessible
  // name is the saved display name, and its initial is that name's first character.
  // copy-free: the display name entered above
  const savedName = "Morgan Admin";
  await expect(page.getByTestId("shell-context-trigger")).toHaveAttribute("aria-label", savedName);
  // copy-free: the initial comes from the new display name
  await expect(page.getByTestId("shell-context-trigger")).toContainText("M");
  const row = await withDb(async (client) => {
    const result = await client.query<{
      name: string;
    }>("SELECT name FROM persons WHERE id = $1", [adminPersonId]);
    return result.rows[0];
  });
  expect(row).toEqual({ name: savedName });
  // A reload prefills the row from the stored name.
  await page.reload();
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("account-name-input")).toHaveValue(savedName);
}

test("company: admin renames (pre-profile), saves the intro, and adds a fact", async ({ page }) => {
  test.setTimeout(240_000);
  await signInAdmin(page);

  await page.goto("/company");
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await armScrimCounter(page);
  const companyUrl = page.url();

  // Organization-name recovery is editable only by an admin while no profile exists.
  // A candidate for what is typed keeps the suggestion box open under the
  // field's row: the button beside the field takes the one press and saves the
  // name as typed, not the candidate.
  // copy-free: company name seeded by this test
  const candidateName = `Acme Hiring ${suffix} Holdings`;
  await withDb((client) =>
    client.query(
      `INSERT INTO company_terms (normalized, display, person_count)
         VALUES (mw_normalize_skill_term($1), $1, 99)`,
      [candidateName],
    ),
  );
  await page.getByTestId("company-name-input").fill(`Acme Hiring ${suffix}`);
  await expect(page.getByTestId("company-name-option-0")).toHaveText(candidateName);
  // No candidate is chosen until ↓: Enter keeps the name as typed, closes the
  // box and sends nothing. ↓ opens the box again for the press on the button.
  const companyName = page.getByTestId("company-name-input");
  let companySaves = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.startsWith("/company")) {
      companySaves += 1;
    }
  });
  await expect(page.getByTestId("company-name-option-0")).toHaveAttribute("aria-selected", "false");
  await companyName.press("Enter");
  await expect(page.getByTestId("company-name-listbox")).toHaveCount(0);
  await expect(companyName).toHaveValue(`Acme Hiring ${suffix}`);
  await companyName.press("ArrowDown");
  await expect(page.getByTestId("company-name-option-0")).toHaveText(candidateName);
  expect(companySaves).toBe(0);
  await page.getByTestId("company-name-submit").click();
  // The save completes on the fetcher rail: the shipped completion copy as a toast.
  await expect(page.getByTestId("toast")).toContainText("Saved");
  await withDb((client) =>
    client.query("DELETE FROM company_terms WHERE display = $1", [candidateName]),
  );
  // The recovery input remains until a profile exists, so confirm both UI and database.
  await expect(page.getByTestId("company-name-input")).toHaveValue(`Acme Hiring ${suffix}`);
  await expect
    .poll(
      async () =>
        await withDb(
          async (client) =>
            (
              await client.query<{ name: string }>("SELECT name FROM organizations WHERE id = $1", [
                organizationId,
              ])
            ).rows[0]?.name,
        ),
      { timeout: 10_000 },
    )
    .toBe(`Acme Hiring ${suffix}`);

  // Saving the introduction confirms with its verb toast and renders the
  // canonical body through revalidation alone.
  await page.getByTestId("company-intro-edit").click();
  // The open editor at 320: the tabs and the polish button stay inside the
  // form, the tabs on the rule and each word on one line, as drawn and with
  // the English strings planted, with and without text spacing (D-326).
  await expectOpenedFormFits(page, ["company-intro-form"]);
  await page.getByTestId("md-editor-textarea").fill("We are an AI-native hiring team.");
  await page.getByTestId("company-intro-save").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Saved." })).toBeVisible();
  await expect(page.getByTestId("company-intro-body")).toContainText(
    // copy-free: the intro was entered by this test
    "We are an AI-native hiring team.",
  );

  // Adding a fact renders its canonical row and its verb toast.
  await page.getByTestId("company-fact-add").click();
  await page.getByTestId("company-fact-label").fill("Employees");
  await page.getByTestId("company-fact-value").fill("120 people");
  await page.getByTestId("company-add-fact-form").getByRole("button", { name: /Save/ }).click();
  await expect(page.getByTestId("toast").filter({ hasText: "Added." })).toBeVisible();
  // copy-free: the label was entered above
  await expect(page.getByTestId("company-fact-row")).toContainText("Employees");
  // copy-free: the value was entered above
  await expect(page.getByTestId("company-fact-row")).toContainText("120 people");

  // Enter in a field while its form's save is still out. The link's field
  // stays typable for the length of the send, so the browser hands each Enter
  // to the form's button: the button spins, cannot be pressed, and sends
  // nothing more. One link is added, and the walk takes it back out.
  let letLinkGo = (): void => {};
  const holdLink = async (route: Route): Promise<void> => {
    if (route.request().method() === "POST") {
      await new Promise<void>((resolve) => {
        letLinkGo = resolve;
      });
    }
    await route.continue();
  };
  await page.route("**/company.data*", holdLink);
  const savesBefore = companySaves;
  const linkUrl = page.getByTestId("company-link-url");
  const linkAdd = page.getByTestId("company-link-add");
  await linkUrl.fill(`https://example.com/held-${suffix}`);
  await linkUrl.press("Enter");
  await expect.poll(() => companySaves).toBe(savesBefore + 1);
  await expect(linkAdd).toHaveAttribute("aria-busy", "true");
  await expect(linkAdd).toBeDisabled();
  await expect(linkUrl).toBeEnabled();
  await expect(linkUrl).toBeFocused();
  for (let press = 0; press < 3; press += 1) await linkUrl.press("Enter");
  expect(companySaves).toBe(savesBefore + 1);
  letLinkGo();
  await expect(page.getByTestId("company-link-row")).toHaveCount(1);
  expect(companySaves).toBe(savesBefore + 1);
  await page.unroute("**/company.data*", holdLink);
  await page.getByTestId("company-link-delete").click();
  await expect(page.getByTestId("company-link-row")).toHaveCount(0);
  // The whole walk stayed on the fetcher rail: byte-identical URL and the
  // full-screen scrim never mounted.
  expect(page.url()).toBe(companyUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // Demote this fixture's admin so later suites see their expected organization-wide admin set.
  await withDb((client) =>
    client.query(
      "UPDATE org_memberships SET role = 'member' WHERE organization_id = $1 AND person_id = $2",
      [organizationId, adminPersonId],
    ),
  );
});

/**
 * The name field keeps its save button beside it at every width, and the
 * suggestion box opens under the two (D-339): a box lying over the
 * button turned a press on "Save" into a pick, and the next press saved a
 * name nobody typed. Width 320 is where the button used to fold under the
 * field. The walk seeds its own ten company names — a box that scrolls is
 * the one a browser would make a Tab stop. It lands real renames, so it lives
 * in this serial journey, which runs after the parallel walks that read the
 * organization's name, and puts the name and the admin seat back.
 */
test("At 320px one press saves the typed name with suggestions open or failed and one Tab skips ten suggestions", async ({
  page,
}) => {
  await signInAdmin(page);
  const nameSuffix = randomUUID().slice(0, 8);
  // copy-free: company name seeded by this test
  const stem = `Acme${nameSuffix}`;
  const seeded = Array.from({ length: 10 }, (_, index) => `${stem}Trading${index + 1}`);
  const storedName = () =>
    withDb(async (client) => {
      const result = await client.query<{ name: string }>(
        "SELECT name FROM organizations WHERE id = $1",
        [organizationId],
      );
      return result.rows[0]?.name;
    });
  const nameBefore = await storedName();
  await withDb(async (client) => {
    for (const display of seeded) {
      await client.query(
        `INSERT INTO company_terms (normalized, display, person_count)
           VALUES (mw_normalize_skill_term($1), $1, 99)`,
        [display],
      );
    }
  });
  try {
    let failing = false;
    let saves = 0;
    await page.route("**/org/profile.data*", async (route) => {
      if (route.request().method() === "POST") saves += 1;
      await route.continue();
    });
    await page.route("**/api/companies.data*", async (route) => {
      if (failing) await route.abort("failed");
      else await route.continue();
    });
    const name = page.getByTestId("org-rename-input");
    const save = page.getByTestId("org-rename-submit");
    const box = page.getByTestId("org-rename-listbox");
    /** What a press on the middle of the button would land on. */
    const underTheButtonCentre = () =>
      save.evaluate((button) => {
        const rect = button.getBoundingClientRect();
        const top = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return top !== null && button.contains(top);
      });

    await page.setViewportSize({ width: 320, height: 720 });
    await page.goto("/org/profile");
    await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");

    // Ten candidates: the box scrolls, and Tab still goes on to the button.
    const isRead = (url: string) => new URL(url).pathname === "/api/companies.data";
    const answered = () =>
      page.waitForResponse((response) => isRead(response.url()) && response.ok());
    let read: Promise<unknown> = answered();
    await name.fill(stem);
    await read;
    await expect(box.getByRole("option")).toHaveCount(10);
    expect(await underTheButtonCentre()).toBe(true);
    expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
    await name.press("Tab");
    await expect(save).toBeFocused();
    await expect(box).toHaveCount(0);
    await expect(save).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(storedName).toBe(stem);
    expect(saves).toBe(1);

    // The box open over ten candidates: one press saves what was typed.
    const typed = `${stem}Trad`;
    read = answered();
    await name.fill(typed);
    await read;
    await expect(box.getByRole("option")).toHaveCount(10);
    expect(await underTheButtonCentre()).toBe(true);
    await save.click();
    await expect.poll(storedName).toBe(typed);
    await expect(name).toHaveValue(typed);
    expect(saves).toBe(2);
    // The press took focus off the field, and the box closes behind it. The
    // box is also gone for a moment while the save's re-reads are in flight;
    // that gap is not the close. The field is typable again once they are in.
    await expect(name).toBeEnabled();
    await expect(box).toHaveCount(0);

    // Enter with ten candidates up and none chosen: the typed name stays, the
    // box closes and nothing is sent. ↓ then Enter is how a candidate is taken.
    const kept = `${stem}Trading`;
    read = answered();
    await name.fill(kept);
    await read;
    await expect(box.getByRole("option")).toHaveCount(10);
    await expect(box.locator("[aria-selected='true']")).toHaveCount(0);

    // Ten rows overflow the box. A press on the box's own edge — the
    // path a press on its scrollbar takes — leaves focus in the field and the
    // box open; the row ↑↓ lands on is always inside the box.
    /** How far the chosen row reaches outside the box's inner edges, in px. */
    const chosenRowOutsideBox = () =>
      box.evaluate((list) => {
        const row = list.querySelector("[aria-selected='true']");
        if (row === null) return Number.NaN;
        const rowRect = row.getBoundingClientRect();
        const top = list.getBoundingClientRect().top + list.clientTop;
        return Math.max(top - rowRect.top, rowRect.bottom - (top + list.clientHeight), 0);
      });
    expect(
      await box.evaluate((list) => list.scrollHeight - list.clientHeight),
      "ten rows overflow the box",
    ).toBeGreaterThan(40);
    await box.click({ position: { x: 2, y: 2 } });
    await expect(name).toBeFocused();
    await expect(box.getByRole("option")).toHaveCount(10);
    await expect(name).toHaveValue(kept);
    for (let press = 1; press <= 10; press += 1) {
      await name.press("ArrowDown");
      await expect(box.getByRole("option").nth(press - 1)).toHaveAttribute("aria-selected", "true");
      expect(await chosenRowOutsideBox(), `↓ ${press}`).toBeLessThanOrEqual(1);
    }
    // ↓ stops on the last row.
    await name.press("ArrowDown");
    await expect(box.getByRole("option").nth(9)).toHaveAttribute("aria-selected", "true");
    for (let press = 1; press <= 9; press += 1) {
      await name.press("ArrowUp");
      await expect(box.getByRole("option").nth(9 - press)).toHaveAttribute("aria-selected", "true");
      expect(await chosenRowOutsideBox(), `↑ ${press}`).toBeLessThanOrEqual(1);
    }
    // Back on the first row the box is scrolled all the way to its top.
    expect(await box.evaluate((list) => list.scrollTop)).toBe(0);
    // One more ↑ returns to the typed name: nothing chosen, as the box opened.
    await name.press("ArrowUp");
    await expect(box.locator("[aria-selected='true']")).toHaveCount(0);
    await name.press("Enter");
    await expect(box).toHaveCount(0);
    await expect(name).toHaveValue(kept);
    await expect(name).toBeFocused();
    await name.press("ArrowDown");
    await name.press("ArrowDown");
    await expect(box.locator("[aria-selected='true']")).toHaveText(seeded[0] ?? "");
    await name.press("Enter");
    await expect(name).toHaveValue(seeded[0] ?? "");
    expect(saves).toBe(2);

    // The read fails: the one line is up, and one press still saves what was typed.
    const unread = `Name while suggestions fail ${nameSuffix}`;
    failing = true;
    read = page.waitForEvent("requestfailed", (request) => isRead(request.url()));
    await name.fill(unread);
    await read;
    await expect(page.getByTestId("org-rename-read-failed-note")).toBeVisible();
    expect(await underTheButtonCentre()).toBe(true);
    expect(pageOverflowPx(await page.evaluate(collectPageMetrics))).toBeLessThanOrEqual(1);
    await save.click();
    await expect.poll(storedName).toBe(unread);
    await expect(name).toHaveValue(unread);
    expect(saves).toBe(3);
  } finally {
    await withDb(async (client) => {
      await client.query("DELETE FROM company_terms WHERE display = ANY($1)", [seeded]);
      await client.query("UPDATE organizations SET name = $1 WHERE id = $2", [
        nameBefore,
        organizationId,
      ]);
      // The admin seat taken for this walk goes back, like the company walk's:
      // the `org` journey opens on an organization with no admin.
      await client.query(
        "UPDATE org_memberships SET role = 'member' WHERE organization_id = $1 AND person_id = $2",
        [organizationId, adminPersonId],
      );
    });
  }
});
