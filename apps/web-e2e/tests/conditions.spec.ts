import { randomUUID } from "node:crypto";
import { JOB_POSTING_VERSION } from "@matchwire/schema";
import { expect, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { personByEmail, signIn } from "../helpers/session";

/**
 * Exercise condition settings through a real session and database because useFetcher expects the
 * single-fetch turbo-stream protocol and cannot decode a plain-JSON page.route fixture.
 */

/**
 * Seed an occupation with a run-specific label to isolate this test from the shared E2E database. The row
 * lands in the one-table shape: the label names it in all four locales and the tidied mark is set.
 * Returns the row's number — what a stored `{ id }` reference carries (ADR-0237).
 */
async function seedOccupation(uri: string, label: string): Promise<string> {
  return await withDb(async (client) => {
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO occupations (esco_uri, name_en, name_ja, name_zh_hans, name_zh_hant, normalized_at)
       VALUES ($1, $2, $2, $2, $2, now())
       ON CONFLICT (esco_uri) DO UPDATE SET normalized_at = excluded.normalized_at
       RETURNING id`,
      [uri, label],
    );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new Error("occupation seed returned no id");
    return id;
  });
}

/** Rows persisted for one candidate's private-condition list. */
async function privateConditionCount(personId: string): Promise<number> {
  return await withDb(async (client) =>
    Number(
      (
        await client.query<{ count: string }>(
          "SELECT count(*) AS count FROM candidate_private_conditions WHERE person_id = $1",
          [personId],
        )
      ).rows[0]?.count,
    ),
  );
}

/** The persisted mobility level, the server-side truth of a conditions save. */
async function persistedMobility(email: string): Promise<string | undefined> {
  return ((await personByEmail(email)).resume as { mobility?: string }).mobility;
}

/** Seed a published job with the occupation, location, and salary predicates used by the frame count. */
async function seedPublishedJob(
  organizationId: string,
  title: string,
  posting: Record<string, unknown>,
): Promise<string> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string }>(
      `INSERT INTO jobs (organization_id, title, posting, published_at)
       VALUES ($1, $2, $3, now()) RETURNING id`,
      [
        organizationId,
        title,
        JSON.stringify({
          schemaVersion: JOB_POSTING_VERSION,
          title,
          // The write-gate contract requires description and hiringOrganization; a
          // gate-bypassing raw seed without them makes every organization-wide posting
          // parse (the /report loader among them) throw — observed as a cross-spec
          // race with a parallel walk that lands on /report. Callers'
          // fields still win through the spread below.
          description: "Job for testing saved preferences.",
          hiringOrganization: { name: "matchwire" },
          ...posting,
        }),
      ],
    );
    const id = result.rows[0]?.id;
    if (id === undefined) throw new Error("job seed failed");
    return id;
  });
}

test("Adding Japan suggests USD, and adding the United States turns the suggestion into a salary row", async ({
  page,
}) => {
  test.setTimeout(180_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `conditions-${suffix}@example.com`;
  const occupationUri = `https://esco.example/occupation/cond-${suffix}`;
  const occupationLabel = `Test Engineer ${suffix}`;

  await signIn(page, email, "Conditions Candidate");
  const candidate = await personByEmail(email);
  const occupationId = await seedOccupation(occupationUri, occupationLabel);
  const occupation = { id: occupationId, name: occupationLabel };
  await seedPublishedJob(candidate.organizationId, `JPY Tokyo ${suffix}`, {
    occupations: [occupation],
    jobLocation: "JP-13",
    baseSalary: { currency: "JPY", min: 6000000, max: 8000000, unit: "YEAR" },
  });
  await seedPublishedJob(candidate.organizationId, `USD Remote ${suffix}`, {
    occupations: [occupation],
    remote: "full",
    applicantLocation: { type: "anywhere" },
    baseSalary: { currency: "USD", min: 150000, max: 200000, unit: "YEAR" },
  });
  await seedPublishedJob(candidate.organizationId, `Unclassified ${suffix}`, {
    description: "A job without an occupation drops out of the count when filtered by occupation.",
  });

  // The route SSRs the complete country and currency option sets. Any
  // engine-dependent name source therefore becomes a hydration error on the
  // initial document load or the reload below (ADR-0151).
  const hydrationErrors: string[] = [];
  const isHydrationError = (message: string) =>
    /hydration failed|hydration mismatch|minified react error #(418|423|425)/i.test(message);
  page.on("console", (message) => {
    if (message.type() === "error" && isHydrationError(message.text())) {
      hydrationErrors.push(message.text());
    }
  });
  page.on("pageerror", (error) => {
    if (isHydrationError(String(error))) hydrationErrors.push(String(error));
  });

  await page.goto("/conditions");
  await expect(page.getByTestId("conditions-rail")).toBeVisible();
  // Start this walk with all the page handlers attached.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  await expect(page.getByTestId("conditions-locations-country")).toHaveValue("");
  await expect(page.getByTestId("conditions-current-salary-currency")).toHaveValue("");
  await expect(
    page.getByTestId("conditions-locations-country").locator('option[value="TW"]'),
  ).toHaveText("Taiwan");
  await expect(
    page.getByTestId("conditions-current-salary-currency").locator('option[value="TWD"]'),
  ).toHaveText("TWD (New Taiwan Dollar)"); // copy-free: Currency code and English name combined.

  // Select the seeded occupation through the real database-backed typeahead to isolate the two seeded jobs;
  // the pick sends `{ id, name }`, the save keeps the number, and the frame count moves on it.
  await page.getByTestId("conditions-occupations-input").fill(occupationLabel);
  // Match the exact option: the list holds only settled vocabulary hits (no create row).
  const countResponse = page.waitForResponse(
    (response) => response.url().includes("/api/job-frame-count") && response.ok(),
  );
  await page
    .getByTestId("conditions-occupations-listbox")
    .getByRole("option", { name: occupationLabel, exact: true })
    .click();
  await countResponse;
  await expect(page.getByTestId("conditions-salary")).toHaveCount(0);
  await expect(page.getByTestId("conditions-salary-suggest-USD")).toHaveCount(0);
  await expect(page.getByTestId("conditions-current-salary")).toBeVisible();

  // Revalidation after saving the previous section can reset the picker's local country selection under load,
  // so retry each selection together with the appearance of its add button.
  await expect(async () => {
    await page.getByTestId("conditions-locations-country").selectOption("JP");
    await expect(page.getByTestId("conditions-locations-add-whole")).toBeVisible({
      timeout: 1500,
    });
  }).toPass();
  // The first location births the subsection (0→1) and re-dispatches the
  // count for the JP frame; the remote-anywhere USD posting stays in that
  // frame (job-frame.ts: `anywhere` always intersects), so its suggestion is
  // stable once the response lands, not a transient of the pre-location count.
  const jpCountResponse = page.waitForResponse(
    (response) => response.url().includes("/api/job-frame-count") && response.ok(),
  );
  await page.getByTestId("conditions-locations-add-whole").click();
  await expect(page.getByTestId("conditions-salary-row-JPY")).toBeVisible();
  await jpCountResponse;
  await expect(page.getByTestId("conditions-salary-suggest-USD")).toContainText(
    // copy-free: The salary suggestion interpolates the currency of a seeded job.
    "Jobs paid in USD are inside your current frame with no salary condition. You can set a lower bound.",
  );
  await expect(async () => {
    await page.getByTestId("conditions-locations-country").selectOption("US");
    await expect(page.getByTestId("conditions-locations-add-whole")).toBeVisible({
      timeout: 1500,
    });
  }).toPass();
  await page.getByTestId("conditions-locations-add-whole").click();
  await expect(page.getByTestId("conditions-salary-row-USD")).toBeVisible();

  // A location-derived currency is already visible as an unset row, so its
  // suggestion disappears rather than duplicating the surface.
  await expect(page.getByTestId("conditions-salary-suggest-USD")).toHaveCount(0);

  // Confirming a JPY lower bound keeps the row without resurfacing suggestions.
  // The desired-salary control is a numeric input on the currency's step grid.
  await page.getByTestId("conditions-salary-min-JPY").fill("5000000");

  // Wait for the section save to reach the database because an immediate reload can abort the in-flight POST.
  await expect
    .poll(async () => {
      const person = await personByEmail(email);
      const resume = person.resume as {
        desiredSalaries?: Array<{ currency: string; min: number }>;
      };
      return resume.desiredSalaries?.find((row) => row.currency === "JPY")?.min;
    })
    .toBe(5000000);
  await page.reload();
  await expect(page.getByTestId("conditions-locations-chip-JP")).toBeVisible();
  await expect(page.getByTestId("conditions-locations-chip-US")).toBeVisible();
  await expect(page.getByTestId("conditions-salary-min-JPY")).toHaveValue("5000000");
  expect(hydrationErrors).toEqual([]);
});

test("Intent controls disclosure and private conditions distinguish automatic rules from preferences", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const suffix = randomUUID().slice(0, 8);
  const email = `conditions-intent-${suffix}@example.com`;
  await signIn(page, email, "Intent Candidate");
  const candidate = await personByEmail(email);

  await page.goto("/conditions");
  // Start this walk with all the page handlers attached.
  await expect(page.getByTestId("shell-header")).toHaveAttribute("data-hydrated", "true");
  // Self-signup stores open_to_move at creation, so the radio, disclosure
  // and derived summary agree before any interaction.
  await expect(page.getByTestId("conditions-mobility-open_to_move")).toBeChecked();
  await expect(page.getByTestId("conditions-disclosure-note")).toBeVisible();
  await expect(page.getByTestId("conditions-derived-title")).toHaveText(
    "In matching, shown as “Open to good offers”",
  );
  await expect(page.getByTestId("conditions-rail-employment")).toBeVisible();
  await expect(page.getByTestId("conditions-rail-employment")).toHaveText("Full-time employee");
  await expect(page.getByTestId("conditions-rail-side-job")).toBeVisible();
  await expect(page.getByTestId("conditions-rail-side-job")).toHaveText("Not open to side work");

  /** Page-scoped scrim counter — a true navigation would reset it to undefined. */
  const armScrimCounter = () =>
    page.evaluate(() => {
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
  await armScrimCounter();
  const settledUrl = page.url();

  const toast = page.getByTestId("toast");

  // Every save below is sequenced on the SERVER's truth, never on a toast:
  // the saves carry identical copy under one dedupe key, so a visible toast
  // cannot say which of them finished. Each poll states its own budget —
  // `expect.poll` inherits the 5s `expect` timeout the prod lane runs with.
  await page.getByTestId("conditions-mobility-not_looking").check();
  await expect
    .poll(async () => await persistedMobility(email), { timeout: 15_000 })
    .toBe("not_looking");
  await expect(page.getByTestId("conditions-disclosure-note")).toHaveCount(0);
  await expect(page.getByTestId("conditions-derived-title")).toHaveText("Outside matching");
  // The mobility save itself completed on the fetcher rail: byte-identical
  // URL, and the full-screen scrim never mounted.
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // Raising the level back re-derives the note.
  await page.getByTestId("conditions-mobility-open_to_move").check();
  await expect
    .poll(async () => await persistedMobility(email), { timeout: 15_000 })
    .toBe("open_to_move");
  await expect(page.getByTestId("conditions-disclosure-note")).toBeVisible();

  await page.getByTestId("shell-context-trigger").click();
  await page.getByTestId("shell-settings").click();
  await expect(page).toHaveURL(/\/conditions\?settings=account$/);
  await page.getByTestId("settings-tab-coordinator").click();
  await expect(page).toHaveURL(/\/conditions\?settings=coordinator$/);
  await expect(page.getByTestId("settings-modal")).toBeVisible();
  await expect(page.getByTestId("delegation-ledger")).toBeVisible();
  await expect(page.getByTestId("ledger-item-slots")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("settings-modal")).not.toBeVisible();

  // Adding two private conditions at once creates two classified rows
  // (the stub answers the classify lane deterministically — reject rule + subjective).
  // Empty the viewport by DISMISSING what is on it, instead of waiting out the
  // 4s real clock: that timer stops on window blur and can leave a toast up
  // for good. Only with the viewport provably empty does the assertion after
  // the save belong to that save — both saves render byte-identical copy
  // under one dedupe key, so a leftover toast would satisfy it just as well.
  await expect(async () => {
    for (const close of await toast.getByRole("button", { name: "Close" }).all()) {
      await close.click({ timeout: 1_000 });
    }
    await expect(toast).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 15_000 });

  // The single-line field splits on Japanese full stops (。), not English periods.
  await page
    .getByTestId("private-conditions-input")
    .fill("Reject jobs that are not fully remote。I prefer a company with a good culture。");
  await page.getByTestId("private-conditions-add").click();
  // THIS save's completion toast, attributable because the
  // viewport was empty a moment ago. It stays evidence, not the barrier: the
  // row assertions below wait on the persisted rows instead.
  await expect(toast).toContainText("Saved.");
  await expect
    .poll(async () => await privateConditionCount(candidate.id), { timeout: 15_000 })
    .toBe(2);
  const conditionRows = page.getByTestId("private-condition-row");
  await expect(conditionRows).toHaveCount(2);
  // The rule gets a switch. The excluded preference gets a tag and explanation.
  await expect(conditionRows.nth(0).getByRole("switch")).toHaveAttribute("aria-checked", "true");
  await expect(conditionRows.nth(1).getByTestId("private-condition-excluded-tag")).toHaveText(
    "Not automated",
  );
  await expect(conditionRows.nth(1).getByTestId("private-condition-note")).toContainText(
    "This is a matter of taste",
  );
  expect(page.url()).toBe(settledUrl);
  expect(await page.evaluate(() => (window as { __scrimCount?: number }).__scrimCount)).toBe(0);

  // The saved rule gives us a real switch in the server document. Block
  // scripts so even a fast machine sees what a slow connection allows.
  const saves: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/conditions.data") {
      saves.push(request.url());
    }
  });
  let release: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() === "script") await promise;
    await route.continue();
  });
  const notLooking = page.getByTestId("conditions-mobility-not_looking");
  const side = page.getByTestId("conditions-side-job");
  const employment = page.getByTestId("conditions-employment").getByRole("checkbox").first();
  try {
    await page.reload({ waitUntil: "commit" });
    await expect(page.getByTestId("conditions-mobility-open_to_move")).toBeChecked();
    // A locator click would wait for the disabled radio to become enabled.
    const label = notLooking.locator("..").locator("span").first();
    await label.scrollIntoViewIfNeeded();
    const box = await label.boundingBox();
    if (!box) throw new Error("missing mobility label");
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    expect(await notLooking.isChecked()).toBe(false);
    for (const field of [notLooking, employment, side]) {
      await expect(field).toHaveAttribute("autocomplete", "off");
    }
    for (const choice of [
      notLooking,
      employment,
      side,
      page.getByTestId("conditions-current-salary-currency"),
      page.getByTestId("conditions-occupations-input"),
      page.getByTestId("conditions-locations-country"),
      conditionRows.first().getByRole("switch"),
    ]) {
      await expect(choice).toBeDisabled();
    }
  } finally {
    release();
  }
  await expect(notLooking).toBeEnabled();
  await expect(employment).toBeEnabled();
  expect(saves).toHaveLength(0);
  await notLooking.check();
  await expect.poll(() => persistedMobility(email)).toBe("not_looking");
  await expect(employment).toBeDisabled();
  await side.selectOption("open");
  await expect
    .poll(async () => (await personByEmail(email)).resume)
    .toMatchObject({
      sideJobDesire: "open",
    });
  expect(saves).toHaveLength(2);
  await page.goto("/profile");
  await page.goBack();
  await expect(side).toBeEnabled();
  expect(saves).toHaveLength(2);
  await page.reload();
  await expect(notLooking).toBeChecked();
  await expect(side).toHaveValue("open");
});
