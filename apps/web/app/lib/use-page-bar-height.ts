import { type RefObject, useEffect, useLayoutEffect } from "react";

type PageEdge = "top" | "bottom";

const HEIGHT_PROPERTY = {
  top: "--page-top-bar-height",
  bottom: "--page-bottom-bar-height",
} as const satisfies Record<PageEdge, string>;

/**
 * Rounded up — a height rounded down leaves the last pixel of a focused
 * control under the bar — and never more than the box: a wider clearance
 * moves a field already in view the moment it is typed into (D-336). A bar
 * that draws no box measures zero.
 */
function tellHeight(bar: HTMLElement | null, edge: PageEdge): void {
  if (bar === null) return;
  const value = `${Math.ceil(bar.getBoundingClientRect().height)}px`;
  const root = document.documentElement.style;
  if (root.getPropertyValue(HEIGHT_PROPERTY[edge]) !== value) {
    root.setProperty(HEIGHT_PROPERTY[edge], value);
  }
}

/**
 * Hands the height of a bar that stands on an edge of the page to the
 * document, which keeps that height clear for what the keyboard, the caret, a
 * jump inside the page or a script brings into view (`app.css`). Whether the
 * bar is pinned, and so whether the document clears anything, stays CSS
 * alone: nothing here reads the viewport. Only the property is written; the
 * scroll position and the focus are the person's.
 *
 * One bar per edge at a time. The height arrives once the page's script runs;
 * the server's markup clears nothing.
 */
export function usePageBarHeight(bar: RefObject<HTMLElement | null>, edge: PageEdge): void {
  // Read before every paint the bar takes part in, so a landing that scrolls
  // after the same commit already finds the clearance; the observer follows
  // what changes the box without a render — a window resized, a row that
  // wraps, text zoomed.
  useLayoutEffect(() => {
    tellHeight(bar.current, edge);
  });
  // A layout cleanup and not a passive one: when one page's bar leaves in the
  // commit that draws the next page's, the leaving bar's cleanup runs before
  // the arriving bar's reading, never over it.
  useLayoutEffect(
    () => () => {
      document.documentElement.style.removeProperty(HEIGHT_PROPERTY[edge]);
    },
    [edge],
  );
  useEffect(() => {
    const box = bar.current;
    if (box === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => tellHeight(box, edge));
    observer.observe(box, { box: "border-box" });
    return () => observer.disconnect();
  }, [bar, edge]);
}
