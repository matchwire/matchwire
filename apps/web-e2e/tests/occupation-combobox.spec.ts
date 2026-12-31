import { expect, type Page, test } from "@playwright/test";
import { withDb } from "../helpers/db";
import { seedSreOccupation } from "../helpers/occupations";
import { signIn } from "../helpers/session";

// The style guide uses a real candidate session and the occupations API.
// The stub embeds identical text alike, so “sre” finds the bilingual seed
// by meaning while its English display name is an exact match.

const SRE_URI = "http://data.europa.eu/esco/occupation/e2e-sre";

async function openStyleguide(page: Page): Promise<void> {
  await seedSreOccupation(SRE_URI);
  await signIn(page);
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
  await page.goto("/styleguide");
  await expect(page.getByTestId("sg-root")).toHaveAttribute("data-hydrated", "true");
}

function combobox(page: Page) {
  return page.getByTestId("sg-occ-combobox");
}

test("sre offers both a semantic hit and the typed word and selecting the hit adds a chip", async ({
  page,
}) => {
  await openStyleguide(page);
  const input = combobox(page).getByRole("combobox");
  await input.fill("sre");
  const listbox = page.getByTestId("sg-occ-combobox-listbox");
  await expect(listbox).toBeVisible();
  // The create row opens the list; the first DICTIONARY hit is `-option-0`
  // whatever sits above it (the ordinal counts hits, not rows).
  await expect(listbox.getByRole("option").first()).toHaveAttribute(
    "data-testid",
    "sg-occ-combobox-create",
  );
  const option = page.getByTestId("sg-occ-combobox-option-0");
  // copy-free: English display name of the seeded occupation.
  await expect(option).toContainText("site reliability engineer");
  // The abbreviation is absent from the display names. A hit must come from the embedding.
  await expect(page.getByTestId("sg-occ-combobox-create")).toContainText(
    // copy-free: the create action includes the typed abbreviation.
    "Add “sre” as typed",
  );
  await expect(listbox.getByRole("option")).toHaveCount(2);
  await option.click();
  // copy-free: English display name of the seeded occupation.
  await expect(combobox(page).getByRole("list")).toContainText("site reliability engineer");
  await expect(input).toHaveValue("");
  await expect(listbox).not.toBeVisible();
});

test("empty input opens nothing, zero hits offer only creation and searching again allows selection", async ({
  page,
}) => {
  await openStyleguide(page);
  const input = combobox(page).getByRole("combobox");
  // Search is the only entry point: an empty-input click opens no listbox.
  await input.click();
  const listbox = page.getByTestId("sg-occ-combobox-listbox");
  await expect(listbox).toHaveCount(0);
  await input.fill("IT generalist");
  await expect(page.getByTestId("sg-occ-combobox-create")).toContainText(
    // copy-free: the create action includes the unmatched query.
    "Add “IT generalist” as typed",
  );
  await expect(page.getByTestId("sg-occ-combobox-empty-note")).toHaveCount(0);
  await expect(listbox.getByRole("option")).toHaveCount(1);
  // Recovery in place: searching again lands a chip (the first dictionary
  // hit, below the create row).
  await input.fill("sre");
  const option = page.getByTestId("sg-occ-combobox-option-0");
  // copy-free: English display name of the seeded occupation.
  await expect(option).toContainText("site reliability engineer");
  await option.click();
  // The demo capitalizes its chip. The seeded occupation has a distinct URI
  // and a lowercase initial. Match both names case-sensitively.
  const chips = combobox(page).getByRole("list");
  await expect(chips.getByRole("button")).toHaveCount(2);
  for (const label of ["Site reliability engineer", "site reliability engineer"]) {
    // copy-free: the remove action includes each occupation name.
    await expect(chips.getByRole("button", { name: `Remove ${label}`, exact: true })).toHaveCount(
      1,
    );
  }
  await expect(listbox).not.toBeVisible();
});

/** The word the create walk adds — a row of record in the e2e database, removed after the test. */
const VERBATIM_WORD = "Party planner";

async function userRowsNamed(
  word: string,
): Promise<Array<{ id: string; esco_uri: string | null }>> {
  return await withDb(async (client) => {
    const result = await client.query<{ id: string; esco_uri: string | null }>(
      "SELECT id, esco_uri FROM occupations WHERE name_en = $1",
      [word],
    );
    return result.rows;
  });
}

test.describe("adding an unknown occupation as typed", () => {
  test.afterEach(async () => {
    await withDb(async (client) => {
      await client.query("DELETE FROM occupations WHERE esco_uri IS NULL AND name_en = $1", [
        VERBATIM_WORD,
      ]);
    });
  });

  test("Enter before search settles does nothing, then creates one row and chip after zero results", async ({
    page,
  }) => {
    await openStyleguide(page);
    expect(await userRowsNamed(VERBATIM_WORD)).toEqual([]);
    const input = combobox(page).getByRole("combobox");
    const list = combobox(page).getByRole("list");
    await expect(list.getByRole("button")).toHaveCount(1);
    await input.fill(VERBATIM_WORD);
    // Before the search settles: no row of any kind, and Enter selects nothing
    // and creates nothing — the input keeps the word.
    await expect(page.getByTestId("sg-occ-combobox-create")).toHaveCount(0);
    await input.press("Enter");
    await expect(list.getByRole("button")).toHaveCount(1);
    await expect(input).toHaveValue(VERBATIM_WORD);
    // Settled at zero hits: the create row is the only row, no empty note.
    const create = page.getByTestId("sg-occ-combobox-create");
    // copy-free: the create action includes the custom occupation.
    await expect(create).toContainText(`Add “${VERBATIM_WORD}” as typed`);
    await expect(page.getByTestId("sg-occ-combobox-empty-note")).toHaveCount(0);
    // Enter activates it: the row is created through the real route and the
    // answer lands as the chip with its remove control; the input is empty.
    await input.press("Enter");
    await expect(
      // copy-free: the remove action includes the custom occupation.
      combobox(page).getByRole("button", { name: `Remove ${VERBATIM_WORD}`, exact: true }),
    ).toHaveCount(1);
    await expect(list.getByRole("button")).toHaveCount(2);
    await expect(input).toHaveValue("");
    const rows = await userRowsNamed(VERBATIM_WORD);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.esco_uri).toBeNull();
    // Typing the same word again offers no create row: it is already a chip.
    await input.fill(VERBATIM_WORD);
    await expect(page.getByTestId("sg-occ-combobox-empty-note")).toContainText(
      "No matching occupations",
    );
    await expect(page.getByTestId("sg-occ-combobox-create")).toHaveCount(0);
  });
});
