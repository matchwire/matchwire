import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { personByEmail, signIn } from "../helpers/session";

const TOLERANCE = 1;

/** A material name longer than ①'s 150px label column: no line of that column holds it. */
const LONG_MATERIAL_NAME = "Portfolio_2026_final_submission_color.pdf";

/** A material with no share — ①'s row exists for it and nothing else moves. */
async function seedMaterial(personId: string, label: string): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `INSERT INTO profile_import_sources (person_id, kind, ref, label, status)
       VALUES ($1, 'file_document', 'imports/e2e/privacy-layout.pdf', $2, 'drafted')`,
      [personId, label],
    );
  });
}

/** A contact-use verified number — the phone number row's existence condition (D-014). */
async function seedContactPhone(personId: string): Promise<void> {
  await withDb(async (client) => {
    await client.query(
      `UPDATE persons SET phone = '+819055556666',
         phone_contact_use = true
       WHERE id = $1`,
      [personId],
    );
  });
}

async function xOf(page: Page, selector: string): Promise<number[]> {
  return await page
    .locator(selector)
    .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().x));
}

async function heightsOf(page: Page, selector: string): Promise<number[]> {
  return await page
    .locator(selector)
    .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
}

function expectAllEqual(values: number[], count: number): void {
  expect(values).toHaveLength(count);
  const first = values[0];
  if (first === undefined) throw new Error("no values");
  for (const value of values) expect(Math.abs(value - first)).toBeLessThanOrEqual(TOLERANCE);
}

async function box(page: Page, selector: string): Promise<{ top: number; bottom: number }> {
  const rect = await page.locator(selector).first().boundingBox();
  if (rect === null) throw new Error(`${selector} has no box`);
  return { top: rect.y, bottom: rect.y + rect.height };
}

test("privacy cards align with the rail and preserve spacing and heading size", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page, `privacy-layout-${randomUUID().slice(0, 8)}@example.com`, "Privacy Layout");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.goto("/privacy");
  await expect(page.getByTestId("privacy-section-materials")).toBeVisible();

  // AC1 — the rail's first card and ① share their top edge at both
  // two-column widths (the grid row's items-start, the same card).
  for (const width of [1280, 981]) {
    await test.step(`${width}px: the first rail card aligns with section one`, async () => {
      await page.setViewportSize({ width, height: 900 });
      const rail = await box(page, '[data-testid="privacy-rail-auto-shared"]');
      const materials = await box(page, '[data-testid="privacy-section-materials"]');
      expect(Math.abs(rail.top - materials.top)).toBeLessThanOrEqual(TOLERANCE);
    });
  }

  // AC2 — the written gaps at 1280px, none of them 0px.
  await page.setViewportSize({ width: 1280, height: 900 });
  await test.step("section one leaves 10px between heading and first row", async () => {
    const heading = await box(page, '[data-testid="privacy-section-materials"] > h2');
    const row = await box(page, '[data-testid="privacy-identity-row"]');
    expect(Math.abs(row.top - heading.bottom - 10)).toBeLessThanOrEqual(TOLERANCE);
  });
  await test.step("section three leaves 12px around the list and 10px below the form heading", async () => {
    const lead = await box(page, '[data-testid="refusals"] > p');
    // A fresh person has no refusal: the list's seat is the empty state.
    const list = await box(page, '[data-testid="refusals-empty"], [data-testid="refusals-rows"]');
    const heading = await box(page, '[data-testid="refusals"] h3');
    const form = await box(page, '[data-testid="refusals"] h3 + form');
    expect(Math.abs(list.top - lead.bottom - 12)).toBeLessThanOrEqual(TOLERANCE);
    expect(Math.abs(heading.top - list.bottom - 12)).toBeLessThanOrEqual(TOLERANCE);
    expect(Math.abs(form.top - heading.bottom - 10)).toBeLessThanOrEqual(TOLERANCE);
  });
});

test("selects align at both desktop widths, long names wrap, mobile stacks and four locales fit", async ({
  page,
}, testInfo) => {
  test.setTimeout(120_000);
  const baseURL = testInfo.project.use.baseURL;
  if (typeof baseURL !== "string") throw new Error("e2e baseURL is required");
  const email = `privacy-align-${randomUUID().slice(0, 8)}@example.com`;
  await signIn(page, email, "Privacy Align");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  const person = await personByEmail(email);
  // The second filename exceeds the 150px column and must wrap
  // without changing the column width.
  await seedMaterial(person.id, "Resume.pdf");
  await seedMaterial(person.id, LONG_MATERIAL_NAME);
  await seedContactPhone(person.id);
  await page.goto("/privacy");
  await expect(page.getByTestId("privacy-phone-row")).toBeVisible();
  const SELECTS = '[data-testid="privacy-materials-rows"] select[name="policy"]';
  // Measure the padded control rows, excluding the instructions in their list items.
  const ROWS = '[data-testid="privacy-materials-rows"] > li > [data-policy-row]';

  // AC4 — the two-column widths: one left edge; one row height for every
  // label that fits its line; the long name folds inside its column and only
  // its row grows; no row drops its control under its label.
  for (const width of [1280, 981]) {
    await test.step(`${width}px: all five selects align and only the long row grows`, async () => {
      await page.setViewportSize({ width, height: 900 });
      expectAllEqual(await xOf(page, SELECTS), 5);
      const shapes = await page.locator(ROWS).evaluateAll(
        (nodes, longName) =>
          nodes.map((node) => {
            const row = node.getBoundingClientRect();
            const select = node.querySelector("select")?.getBoundingClientRect();
            const label = [...node.querySelectorAll("span")].find(
              (span) => span.textContent === longName,
            );
            const range = document.createRange();
            if (label !== undefined) range.selectNodeContents(label);
            const lines = [...range.getClientRects()].filter((rect) => rect.width > 0);
            return {
              height: row.height,
              // The select's vertical middle against the row's: 0 in a two-column row.
              offMiddle:
                select === undefined
                  ? null
                  : select.y + select.height / 2 - (row.y + row.height / 2),
              long:
                label === undefined || select === undefined
                  ? null
                  : {
                      lines: new Set(lines.map((rect) => Math.round(rect.top))).size,
                      cut: label.scrollWidth - label.clientWidth,
                      // The folded name's right edge against the select's left: negative inside its column.
                      pastColumn: Math.max(...lines.map((rect) => rect.right)) - select.x,
                    },
            };
          }),
        LONG_MATERIAL_NAME,
      );
      expect(shapes).toHaveLength(5);
      for (const shape of shapes) {
        expect(shape.offMiddle, "every row holds its select").not.toBeNull();
        expect(Math.abs(shape.offMiddle ?? 0)).toBeLessThanOrEqual(TOLERANCE);
      }
      const oneLine = shapes.filter((shape) => shape.long === null);
      const folded = shapes.filter((shape) => shape.long !== null);
      expectAllEqual(
        oneLine.map((shape) => shape.height),
        4,
      );
      expect(folded).toHaveLength(1);
      const [longRow] = folded;
      const [shortRow] = oneLine;
      if (longRow?.long == null || shortRow === undefined) throw new Error("rows missing");
      // Whole, on more than one line, inside its own column — and only this row is taller.
      expect(longRow.long.lines).toBeGreaterThan(1);
      expect(longRow.long.cut).toBeLessThanOrEqual(TOLERANCE);
      expect(longRow.long.pastColumn).toBeLessThan(0);
      expect(longRow.height).toBeGreaterThan(shortRow.height + TOLERANCE);
      const rows = await page
        .locator(ROWS)
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().x));
      const selects = await xOf(page, SELECTS);
      // The select column starts one label column + gap in from the row.
      for (const [index, x] of selects.entries()) {
        const row = rows[index];
        if (row === undefined) throw new Error("row missing");
        expect(x - row).toBeGreaterThanOrEqual(150 + 12 - TOLERANCE);
      }
    });
  }

  // AC4 — 390px: one column, the control under its label.
  await test.step("390px: selects align with the left edge of their labels", async () => {
    await page.setViewportSize({ width: 390, height: 900 });
    for (const subject of ["identity", "email", "phone"]) {
      const row = `[data-testid="privacy-${subject}-row"]`;
      const [labelLeft] = await xOf(page, `${row} form > span`);
      const [selectLeft] = await xOf(page, `${row} select`);
      const [labelBottom] = await page
        .locator(`${row} form > span`)
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().bottom));
      const [selectTop] = await page
        .locator(`${row} select`)
        .evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
      const isRowMissing =
        labelLeft === undefined ||
        selectLeft === undefined ||
        labelBottom === undefined ||
        selectTop === undefined;
      if (isRowMissing) throw new Error(`${subject} row missing`);
      expect(Math.abs(selectLeft - labelLeft)).toBeLessThanOrEqual(TOLERANCE);
      expect(selectTop).toBeGreaterThanOrEqual(labelBottom);
    }
  });

  // AC5 — the label column holds every locale's label whole, and the
  // selects' left edge does not move with the locale.
  await page.setViewportSize({ width: 1280, height: 900 });
  const edges: number[] = [];
  for (const locale of ["ja", "en", "zh-Hans", "zh-Hant"]) {
    await test.step(`${locale}: labels fit and selects stay aligned`, async () => {
      await page.context().addCookies([{ name: "mw_locale", value: locale, url: baseURL }]);
      await page.goto("/privacy");
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.getByTestId("privacy-phone-row")).toBeVisible();
      const overflow = await page
        .locator('[data-testid$="-row"] form > span')
        .evaluateAll((nodes) =>
          nodes.map((node) => ({ scroll: node.scrollWidth, client: node.clientWidth })),
        );
      expect(overflow).toHaveLength(3);
      for (const { scroll, client } of overflow) expect(scroll).toBeLessThanOrEqual(client);
      const selects = await xOf(page, SELECTS);
      expectAllEqual(selects, 5);
      const first = selects[0];
      if (first === undefined) throw new Error("no select");
      edges.push(first);
    });
  }
  expectAllEqual(edges, 4);
});

/** The form heading supplies the context for the short button label. */
test("the search field and Add button match select height and the form names the action", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signIn(page, `privacy-add-row-${randomUUID().slice(0, 8)}@example.com`, "Privacy Add Row");
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.goto("/privacy");
  await expect(page.getByTestId("refusals")).toBeVisible();

  // AC2 — the accessible-name context: the same element by role as by testid.
  const byRole = page
    .getByRole("form", { name: "Add a company" })
    .getByRole("button", { name: "Add" });
  await expect(byRole).toHaveAttribute("data-testid", "refusals-add");
  await expect(page.getByTestId("refusals-add")).toHaveCount(1);

  // AC3 — one control height across ③'s row and ①'s select, at three widths.
  for (const width of [1280, 981, 390]) {
    await test.step(`${width}px: search, Add and selects have equal heights`, async () => {
      await page.setViewportSize({ width, height: 900 });
      const [input] = await heightsOf(page, '[data-testid="refusals-picker-input"]');
      const [button] = await heightsOf(page, '[data-testid="refusals-add"]');
      const [select] = await heightsOf(page, '[data-testid="privacy-identity-policy"]');
      const isControlMissing = input === undefined || button === undefined || select === undefined;
      if (isControlMissing) throw new Error("control missing");
      expect(Math.abs(input - button)).toBeLessThanOrEqual(TOLERANCE);
      expect(Math.abs(input - select)).toBeLessThanOrEqual(TOLERANCE);
    });
  }
});
