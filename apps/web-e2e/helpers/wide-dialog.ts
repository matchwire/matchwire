import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The `wide` Dialog (the settings modal's vessel) from `sm`: a card centred
 * in a transparent frame, with the scrim showing in the margins around it.
 * These helpers address points by where they sit against the CARD's box, so
 * a spec says "the left margin" or "the header band" and never a pixel.
 */

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** The card's box: the frame's one element child. */
async function cardBox(frame: Locator): Promise<Box> {
  const box = await frame.locator("> div").boundingBox();
  if (box === null) throw new Error("the wide dialog's card has no box");
  return box;
}

export type WideMargin = "left" | "top";

/** The middle of the margin on that side of the card. */
async function marginPoint(frame: Locator, side: WideMargin): Promise<{ x: number; y: number }> {
  const card = await cardBox(frame);
  // A margin narrower than a few pixels would make "its middle" the card's edge.
  expect(side === "left" ? card.x : card.y).toBeGreaterThanOrEqual(16);
  return side === "left"
    ? { x: card.x / 2, y: card.y + card.height / 2 }
    : { x: card.x + card.width / 2, y: card.y / 2 };
}

/**
 * The open has settled: focus is on the frame or inside it. The layer starts
 * listening for a press outside one task after it mounts — so the press that
 * opened it is not read as one — and a press that arrives before that is read
 * by nobody. Focus moves into the Dialog after that listener is attached, and
 * it is a state the page shows, so the wait is on focus and never on time. A
 * press on the card's empty surface leaves focus on the frame itself.
 */
async function expectFocusInside(frame: Locator): Promise<void> {
  await expect
    .poll(
      () => frame.evaluateAll((frames) => frames.some((el) => el.contains(document.activeElement))),
      { message: "focus is on the wide dialog's frame or inside it" },
    )
    .toBe(true);
}

/**
 * One mouse press (down and up) in the middle of that margin, once the open
 * has settled.
 */
export async function pressWideMargin(
  page: Page,
  frame: Locator,
  side: WideMargin = "left",
): Promise<void> {
  await expectFocusInside(frame);
  const point = await marginPoint(frame, side);
  await page.mouse.click(point.x, point.y);
}

/**
 * Mouse down inside the card, move out to the left margin, release there —
 * the shape of selecting a field's text past the card's edge. The press
 * starts on the header band, the one surface that holds no control in any
 * consumer (the settings modal's left edge is its rail of tabs).
 */
export async function dragFromCardToMargin(page: Page, frame: Locator): Promise<void> {
  const card = await cardBox(frame);
  const margin = await marginPoint(frame, "left");
  await page.mouse.move(card.x + card.width / 2, card.y + 24);
  await page.mouse.down();
  await page.mouse.move(margin.x, margin.y, { steps: 4 });
  await page.mouse.up();
}

/**
 * One mouse press on the card's own empty surface: the header band between
 * the title and “× Close”, or the panel's right padding at mid height —
 * neither holds a control in any consumer.
 */
export async function pressCardSurface(
  page: Page,
  frame: Locator,
  spot: "header" | "panel",
): Promise<void> {
  const card = await cardBox(frame);
  const point =
    spot === "header"
      ? { x: card.x + card.width / 2, y: card.y + 24 }
      : { x: card.x + card.width - 12, y: card.y + card.height / 2 };
  await page.mouse.click(point.x, point.y);
}
