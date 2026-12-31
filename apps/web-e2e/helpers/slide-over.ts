import { expect, type Locator, type Page } from "@playwright/test";

/**
 * The walks' grip on the LAYERING WINDOW of two stacked Radix layers.
 *
 * Radix DismissableLayer ranks stacked layers at render time and re-ranks
 * them one Scheduler task after the upper layer paints. Until that re-rank
 * the LOWER layer (the decision panel) still owns Escape: an Escape pressed
 * inside the window closes the panel under the layer it was meant for, and
 * the walk then fails to find the panel it expects to survive. A human hand
 * never presses Escape 10ms after Enter; a Playwright walk does, so the walk
 * waits for the re-rank's DOM trace before an Escape meant for the upper
 * layer.
 *
 * The trace read here is the UPPER layer's own: DismissableLayer reads its
 * index as -1 on its first render (it joins the layer set in an effect), so
 * the upper layer commits `pointer-events: none` inside the window and
 * `auto` once the re-rank has run. That none → auto is the same for a modal
 * SlideOver and a non-modal Popover stacked over a modal layer, whereas the
 * lower layer's `none` is written only under a modal upper layer — one
 * contract for every pair. The Escape listener swap rides that commit's
 * passive effects, which the Scheduler flushes in its next task, so one page
 * macrotask follows the `auto` — the same order `slide-over.test.tsx` AC2b
 * takes (the window itself is pinned there; the reason lives in
 * `slide-over.tsx`'s docstring).
 *
 * `upper` is the Radix layer JUST opened over a modal layer (SlideOver /
 * Dialog / Sheet), already asserted visible by the caller. The wait cannot
 * detect a misuse: over a NON-modal lower layer Radix writes no inline
 * `pointer-events` on the upper layer's first frame, the computed value is
 * `auto` from that frame on, and the wait passes at once without having
 * waited for anything.
 */
export async function awaitUpperLayerOwnsEscape(page: Page, upper: Locator): Promise<void> {
  await expect(upper).toHaveCSS("pointer-events", "auto");
  await page.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
}

/**
 * Close a Radix layer and wait until its FOCUS RETURN has run.
 *
 * The layer leaves the DOM inside the handling of the close itself, but Radix
 * FocusScope returns the focus one `setTimeout(0)` later: until that task
 * runs the focus sits on the body, and when it runs the focus goes back to
 * the door that opened the layer, wherever the focus is by then. A walk that
 * puts the focus on ANOTHER door and presses a key inside that window can
 * have the focus pulled back under it, and the key then lands on the first
 * door. A human hand cannot move that fast; a Playwright walk does, so a walk
 * that closes a layer and opens the next door by KEY closes through here. A
 * click needs no such wait: it lands on the element under the pointer.
 *
 * What is waited for is the return itself, not a time and not a focus target
 * (where a layer with no door lands depends on the page: its heading, or the
 * body when it has none, which reads the same before and after). FocusScope announces the return by
 * dispatching `focusScope.autoFocusOnUnmount` on the layer's own node, after
 * the node has left the DOM, where no locator finds it any more — so the
 * listener is armed BEFORE the close, while the node can still be reached. It
 * is registered ahead of the product's own handler for that event, and both
 * run in the one dispatch: by the time the walk can read the mark, the focus
 * has finished moving.
 *
 * `layer` is the open layer's content node — the element FocusScope wraps
 * (SlideOver's panel) — and `close` is the walk's own closing act. Handed a
 * node inside the layer instead, the event never reaches the listener and the
 * wait times out: a misuse reads red, never as a wait that waited for nothing.
 */
export async function closeLayerAndAwaitFocusReturn(
  layer: Locator,
  close: () => Promise<void>,
): Promise<void> {
  const closing = await layer.evaluateHandle((node) => {
    const element = node as HTMLElement;
    element.addEventListener(
      "focusScope.autoFocusOnUnmount",
      () => {
        element.dataset.focusReturnRan = "true";
      },
      { once: true },
    );
    return element;
  });
  await close();
  await expect(layer).toHaveCount(0);
  await expect
    .poll(() => closing.evaluate((element) => element.dataset.focusReturnRan ?? null), {
      message: "Radix ran the closed layer's focus return",
    })
    .toBe("true");
  await closing.dispose();
}
