import type { RefCallback } from "react";

const HEIGHT_PROPERTY = "--page-rail-height";

/**
 * What a rail hands to itself: custom properties and their lengths, as the
 * CSS reads them.
 */
export type RailLengths = Readonly<Record<`--${string}`, string>>;

/** Rounded up, like a bar's: a rail one fraction too high does not fit. */
export const fitLength = (px: number): string => `${Math.ceil(px)}px`;

function tellLengths(rail: HTMLElement, read: (rail: HTMLElement) => RailLengths): void {
  for (const [property, value] of Object.entries(read(rail))) {
    if (rail.style.getPropertyValue(property) !== value) rail.style.setProperty(property, value);
  }
}

/**
 * The `ref` of a rail that is pinned only while it fits under the shell bar
 * (the rail's utility in `app.css`): hands a height to the rail, read when
 * the rail is drawn and again whenever its box changes — a document added, a
 * detail opened, text zoomed. The reader says which height: the rail's own,
 * or the parts of it that have to fit for each to be pinned (the decision
 * frame's hands, and the rest under them). Whether that fits, and so whether
 * the rail is pinned, stays CSS alone: nothing here reads the viewport or a
 * bar.
 * Only the property is written; the scroll position and the focus are the
 * person's. The server's markup hands nothing over, and a rail that hands
 * nothing over is pinned.
 *
 * While the person is working in the rail — the focus is in it, or the
 * pointer is: a mouse over it, or a finger whose last touch was in it (a
 * button pressed in Safari takes no focus) — a change of its height is not
 * handed over. A pinned rail that grew past the room under the bar would
 * otherwise go back to its place in the page and take the field just typed
 * into, or the button just pressed, off the screen; a rail that shrank to
 * fit would jump from its place in the page to the bar. The rail keeps what
 * it was until the focus and the pointer have both left it (a focus that
 * dropped to nothing leaves with the mouse); then its height is handed
 * over, and it moves with the page if it no longer fits. A new window size
 * is handed over at once: the window is the person's own act.
 *
 * What is held back is what decides whether a box is pinned (`fits`). Where
 * a box stands under another in the same rail (`places`) is handed over at
 * once, worked in or not: a field that grows under the hand pushes what is
 * under it down, pinned or in the page, and never lies over it.
 */
function handOver(rail: HTMLElement, { fits, places, parts }: RailReader): () => void {
  const tell = () => {
    if (places !== undefined) tellLengths(rail, places);
    tellLengths(rail, fits);
  };
  let pointerInside = false;
  let focusInside = false;
  const settle = () => {
    if (!pointerInside && !focusInside) tell();
    else if (places !== undefined) tellLengths(rail, places);
  };
  const inside = (target: EventTarget | null) => target instanceof Node && rail.contains(target);
  const enter = () => {
    pointerInside = true;
  };
  // A finger leaves the rail as it lifts off the screen; it is out only once
  // it touches somewhere else.
  const leave = (event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    pointerInside = false;
    // A mouse that leaves takes along a focus that has dropped to nothing:
    // the button it pressed turned off, and nothing else holds the rail.
    if (document.activeElement === null || document.activeElement === document.body) {
      focusInside = false;
    }
    settle();
  };
  // The focus is in the rail from the moment it lands there until it lands
  // somewhere else. A focus dropped to nothing — the button just pressed
  // turned off, the row just removed, the window left — is still the
  // person's work in the rail, until a mouse leaves it.
  const focusIn = (event: FocusEvent) => {
    focusInside = inside(event.target);
    settle();
  };
  // A press outside the rail leaves it, focus or no focus.
  const pressDown = (event: PointerEvent) => {
    if (inside(event.target)) return;
    pointerInside = false;
    focusInside = false;
    settle();
  };

  tell();
  rail.addEventListener("pointerenter", enter);
  rail.addEventListener("pointerdown", enter);
  rail.addEventListener("pointerleave", leave);
  document.addEventListener("focusin", focusIn, true);
  document.addEventListener("pointerdown", pressDown, true);
  window.addEventListener("resize", tell);
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(settle);
  observer?.observe(rail, { box: "border-box" });
  // A rail as high as its column does not change with what it holds: the
  // boxes in it that do are watched too.
  for (const part of parts?.(rail) ?? []) observer?.observe(part, { box: "border-box" });
  return () => {
    observer?.disconnect();
    rail.removeEventListener("pointerenter", enter);
    rail.removeEventListener("pointerdown", enter);
    rail.removeEventListener("pointerleave", leave);
    document.removeEventListener("focusin", focusIn, true);
    document.removeEventListener("pointerdown", pressDown, true);
    window.removeEventListener("resize", tell);
  };
}

export interface RailReader {
  /** The lengths that decide whether the rail, or a part of it, is pinned. */
  fits: (rail: HTMLElement) => RailLengths;
  /** Where a part of the rail stands under another. */
  places?: (rail: HTMLElement) => RailLengths;
  /**
   * Boxes inside the rail whose change of height is a change of what is
   * handed over — for a rail whose own box does not follow them.
   */
  parts?: (rail: HTMLElement) => Iterable<Element>;
}

export const pageRailLengthsOf =
  (reader: RailReader): RefCallback<HTMLElement> =>
  (rail) =>
    rail === null ? undefined : handOver(rail, reader);

/** A rail that fits whole or is not pinned: its own height. */
export const pageRailHeight = pageRailLengthsOf({
  fits: (rail) => ({ [HEIGHT_PROPERTY]: fitLength(rail.getBoundingClientRect().height) }),
});
