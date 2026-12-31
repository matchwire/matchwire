import { expect, type Page } from "@playwright/test";

/**
 * The shared `Tabs` rail activates manually (D-252): an arrow key
 * moves focus to the next tab without selecting it — `aria-selected`, the
 * URL and the drawn panel stay the first tab's — and Enter selects the
 * focused tab. `first` is the selected tab the page opened on, `second` the
 * tab the arrow reaches; `urlFor` spells the URL the selection of a tab
 * lands on.
 */
export async function expectManualTabActivation(
  page: Page,
  options: {
    first: string;
    second: string;
    urlFor: (tab: string) => RegExp;
    /** The key that moves from `first` to `second` (the rail's direction). */
    key?: "ArrowRight" | "ArrowLeft";
  },
): Promise<void> {
  const first = page.getByTestId(`decisions-tab-${options.first}`);
  const second = page.getByTestId(`decisions-tab-${options.second}`);
  const panel = page.getByTestId("decisions-tab-panel");
  await expect(first).toHaveAttribute("aria-selected", "true");
  const firstId = await first.getAttribute("id");
  await expect(panel).toHaveAttribute("aria-labelledby", firstId ?? "");
  // The page may have opened on the bare route (its first standing kind) —
  // whatever the URL is, the arrow must not move it.
  const urlBefore = page.url();

  await first.focus();
  await page.keyboard.press(options.key ?? "ArrowRight");
  await expect(second).toBeFocused();
  // Focus moved, the selection did not: no URL move, the same panel.
  await expect(second).toHaveAttribute("aria-selected", "false");
  await expect(first).toHaveAttribute("aria-selected", "true");
  expect(page.url()).toBe(urlBefore);
  await expect(panel).toHaveAttribute("aria-labelledby", firstId ?? "");

  await page.keyboard.press("Enter");
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(first).toHaveAttribute("aria-selected", "false");
  await expect(page).toHaveURL(options.urlFor(options.second));
  await expect(panel).toHaveAttribute("aria-busy", "false");
}
