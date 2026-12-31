import { expect, type Page } from "@playwright/test";

/**
 * The heading outline a screen reader's heading list reads: the face holds
 * exactly one h1 and never skips a level on the way down (an h3 may follow
 * an h1 only through an h2). Hidden headings count — a `sr-only` h1 is the
 * outline's root on faces whose visible title is a brand lockup. Best
 * practice rules (`heading-order`, `page-has-heading-one`) are outside the
 * axe lane's WCAG tag set, so the faces that carry this guarantee assert it
 * here, in the journeys that already walk them.
 */
export async function expectHeadingOutline(page: Page): Promise<void> {
  const levels = await page
    .locator("h1, h2, h3, h4, h5, h6")
    .evaluateAll((nodes) => nodes.map((node) => Number(node.tagName.slice(1))));
  const where = page.url();
  expect(levels.length, `${where}: no heading at all`).toBeGreaterThan(0);
  expect(
    levels.filter((level) => level === 1),
    `${where}: h1 count (outline ${levels})`,
  ).toHaveLength(1);
  expect(levels[0], `${where}: the first heading is the h1 (outline ${levels})`).toBe(1);
  for (let index = 1; index < levels.length; index += 1) {
    const previous = levels[index - 1] as number;
    const level = levels[index] as number;
    expect(
      level <= previous + 1,
      `${where}: h${level} follows h${previous} (outline ${levels})`,
    ).toBe(true);
  }
}
