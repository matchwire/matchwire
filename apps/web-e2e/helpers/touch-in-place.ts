/**
 * Switch the page a journey has open to a touch pointer, in place. The e2e
 * journeys run in a desktop window, and Chromium can make an open page's
 * pointer coarse without opening another (`Emulation.setTouchEmulationEnabled`
 * over CDP): `(pointer: coarse)` matches, the 44px floors apply, and nothing
 * is reloaded. `read` runs while the pointer is coarse; the mouse is put back
 * whether or not it throws, and the journey goes on from where it was.
 *
 * Chromium only. What `read` changes itself — the viewport, a planted text —
 * it puts back itself, before it returns.
 */
import { expect, type Page } from "@playwright/test";

export function pointerIsCoarse(page: Page): Promise<boolean> {
  return page.evaluate(() => matchMedia("(pointer: coarse)").matches);
}

export async function underTouchInPlace<T>(page: Page, read: () => Promise<T>): Promise<T> {
  const devtools = await page.context().newCDPSession(page);
  try {
    await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
    await expect
      .poll(() => pointerIsCoarse(page), "the switch to touch makes the pointer coarse")
      .toBe(true);
    return await read();
  } finally {
    try {
      await devtools.send("Emulation.setTouchEmulationEnabled", { enabled: false });
    } finally {
      await devtools.detach();
    }
  }
}
