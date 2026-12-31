import { expect, type Page } from "@playwright/test";

/** What a caller waits for after a new window size. */
export interface HandedLengthsAsk {
  readonly width: number;
  readonly height: number;
  /** Whether the page's rails are waited for too; a page asked for rails with none is red. */
  readonly rails: boolean;
}

/**
 * Runs in the page: what is not yet as the product would hand it over now,
 * one line each, and nothing once all of it is.
 *
 * - The window is the size asked for.
 * - A bar's box, rounded up, is the height the document holds for its edge
 *   (`use-page-bar-height.ts`). A height the document holds for an edge where
 *   no bar is found is a line too.
 * - A rail holds what its reader gives now: its own height, rounded up, or —
 *   a rail with a part to hold and a rest (`decision-frame.tsx`) — the two
 *   heights that decide what is pinned and where the rest starts. A rail is
 *   found by the name it wears and by the lengths it holds; one found by the
 *   lengths alone is a line.
 */
function notHandedOver(ask: HandedLengthsAsk): string[] {
  const fit = (px: number) => `${Math.ceil(px)}px`;
  const named = (element: Element) =>
    element.getAttribute("data-testid") ??
    element.getAttribute("aria-label") ??
    element.tagName.toLowerCase();
  const lines: string[] = [];
  if (window.innerWidth !== ask.width || window.innerHeight !== ask.height) {
    lines.push(
      `window: ${window.innerWidth}x${window.innerHeight}, asked ${ask.width}x${ask.height}`,
    );
  }

  let bars = 0;
  for (const [edge, property, selector] of [
    ["top", "--page-top-bar-height", ".page-top-bar, .page-shell-bar"],
    ["bottom", "--page-bottom-bar-height", ".page-foot-bar, .page-pinned-bar"],
  ] as const) {
    const handed = document.documentElement.style.getPropertyValue(property);
    const found = document.querySelectorAll(selector);
    if (found.length === 0 && handed !== "") {
      lines.push(`bar on the ${edge} edge ${property}: handed ${handed}, no bar found`);
    }
    for (const bar of found) {
      bars += 1;
      const box = fit(bar.getBoundingClientRect().height);
      if (handed !== box) {
        lines.push(`bar ${named(bar)} ${property}: handed ${handed || "nothing"}, box ${box}`);
      }
    }
  }
  if (bars === 0) lines.push("no bar on this page hands a height over");
  if (!ask.rails) return lines;

  // The foot of the last box drawn in a part, as the decision frame reads it.
  const footOf = (part: Element): number | null => {
    for (let box = part.lastElementChild; box !== null; box = box.previousElementSibling) {
      const rect = box.getBoundingClientRect();
      if (rect.height > 0) return rect.bottom;
      const inner = rect.width > 0 ? null : footOf(box);
      if (inner !== null) return inner;
    }
    return null;
  };
  // The name is worn under a width (`min-[981px]:page-rail`), at every width.
  const byName = new Set(
    [
      ...document.querySelectorAll<HTMLElement>('[class*="page-rail"], [class*="decision-rail"]'),
    ].filter(
      (element) =>
        !element.hasAttribute("data-rail-held-part") &&
        !element.hasAttribute("data-rail-rest-part"),
    ),
  );
  const byLength = [...document.querySelectorAll<HTMLElement>("[style]")].filter((element) =>
    [...element.style].some((property) => property.startsWith("--page-rail-")),
  );
  for (const rail of byLength) {
    if (!byName.has(rail)) lines.push(`rail ${named(rail)}: holds a length, wears no rail's name`);
  }
  if (byName.size === 0) lines.push("no rail on this page hands a height over");
  for (const rail of byName) {
    const now: Record<string, string> = {};
    const held = rail.querySelector(":scope > [data-rail-held-part]");
    const rest = rail.querySelector(":scope > [data-rail-rest-part]");
    if (held === null || rest === null) {
      now["--page-rail-height"] = fit(rail.getBoundingClientRect().height);
    } else {
      const gap = Number.parseFloat(getComputedStyle(rail).rowGap);
      const heldBox = held.getBoundingClientRect();
      const restStart = heldBox.height + (Number.isNaN(gap) ? 0 : gap);
      const restFoot = footOf(rest);
      const whole =
        restFoot === null
          ? heldBox.height
          : restStart + restFoot - rest.getBoundingClientRect().top;
      const heldFoot = footOf(held);
      now["--page-rail-height"] = fit(heldFoot === null ? whole : heldFoot - heldBox.top);
      now["--page-rail-whole-height"] = fit(whole);
      now["--page-rail-rest-start"] = `${restStart}px`;
    }
    // The product holds a height back while the person works in the rail.
    const worked = [
      rail.matches(":focus-within") ? "the focus is in it" : null,
      rail.matches(":hover") ? "the pointer is in it" : null,
    ].filter((hand) => hand !== null);
    for (const [property, value] of Object.entries(now)) {
      const handed = rail.style.getPropertyValue(property);
      if (handed !== value) {
        lines.push(
          `rail ${named(rail)} ${property}: handed ${handed || "nothing"}, now ${value}${
            worked.length > 0 ? ` (${worked.join(", ")})` : ""
          }`,
        );
      }
    }
  }
  return lines;
}

/**
 * After a new window size: returns once every bar on the page — and every
 * rail, when asked — holds what the product hands over at that size. A bar
 * hands its height to the document and a rail its lengths to itself once the
 * browser has laid the size out, and no count of frames says when that is;
 * this reads what the product wrote against the boxes as they stand. What
 * never arrives is red after `expect.poll`'s five seconds, naming the
 * element, the property, what was handed and what the box says now; so is a
 * page without the bar or the rail the caller waits for.
 *
 * For a new window size only. A rail whose box changed under the focus or
 * the pointer, with no new window, keeps the height it had — the product
 * holds it back — and waiting here for it would run into the ceiling.
 */
export async function handedLengthsSettled(page: Page, ask: HandedLengthsAsk): Promise<void> {
  await expect
    .poll(() => page.evaluate(notHandedOver, ask), {
      message: ask.rails
        ? "every bar and every rail holds what it hands over at this size"
        : "every bar's height is in the document's hands",
    })
    .toEqual([]);
}
