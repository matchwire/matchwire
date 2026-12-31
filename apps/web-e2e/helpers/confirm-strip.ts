import { expect, type Locator } from "@playwright/test";

/**
 * Geometry of a list row that carries a two-step `Confirm` at its right end
 * (docs/design/README.md §8): the row's text side is its first element child,
 * the armed strip is the `[data-confirm-armed]` element inside the row.
 * Widths are measured, not class names — a class can be present and the row
 * still squeezed. Vertical and horizontal positions are offsets from the
 * row's own top-left corner, so a panel that scrolled between two readings
 * does not move them.
 */
export interface RowGeometry {
  /** The row's content box width (padding and border excluded). */
  inner: number;
  textWidth: number;
  textHeight: number;
  textBottom: number;
  /** Null while the confirm is idle. */
  strip: { top: number; width: number } | null;
  /**
   * The resting verb at the row's right end — the row's LAST child, so the
   * row handed in must end with its confirm. Null while the confirm is open.
   */
  verb: { left: number; top: number } | null;
}

export async function rowGeometry(row: Locator): Promise<RowGeometry> {
  return await row.evaluate((element) => {
    const text = element.firstElementChild;
    if (text === null) throw new Error("the row has no text side");
    const style = getComputedStyle(element);
    const inner =
      element.getBoundingClientRect().width -
      Number.parseFloat(style.paddingLeft) -
      Number.parseFloat(style.paddingRight) -
      Number.parseFloat(style.borderLeftWidth) -
      Number.parseFloat(style.borderRightWidth);
    const rowRect = element.getBoundingClientRect();
    const textRect = text.getBoundingClientRect();
    const strip = element.querySelector("[data-confirm-armed]");
    const isConfirmIdle = strip === null;
    const stripRect = isConfirmIdle ? null : strip.getBoundingClientRect();
    const verb = isConfirmIdle ? element.lastElementChild : null;
    const verbRect = verb === null ? null : verb.getBoundingClientRect();
    return {
      inner,
      textWidth: textRect.width,
      textHeight: textRect.height,
      textBottom: textRect.bottom - rowRect.top,
      strip:
        stripRect === null ? null : { top: stripRect.top - rowRect.top, width: stripRect.width },
      verb:
        verbRect === null
          ? null
          : { left: verbRect.left - rowRect.left, top: verbRect.top - rowRect.top },
    };
  });
}

/**
 * The armed face against the idle one: the strip sits on the row's next line
 * at the row's full inner width, and the text side is neither narrower nor
 * taller than before the press (a taller text side is a name or a date that
 * wrapped onto more lines).
 */
export async function expectStripBelowRowText(row: Locator, idle: RowGeometry): Promise<void> {
  await expect(row.locator("[data-confirm-armed]")).toBeVisible();
  const armed = await rowGeometry(row);
  if (armed.strip === null) throw new Error("the confirm is not armed");
  expect(armed.textWidth).toBeGreaterThanOrEqual(idle.textWidth - 0.5);
  expect(armed.textHeight).toBeLessThanOrEqual(idle.textHeight + 0.5);
  expect(armed.strip.top).toBeGreaterThanOrEqual(armed.textBottom - 0.5);
  expect(Math.abs(armed.strip.width - armed.inner)).toBeLessThanOrEqual(1);
}
