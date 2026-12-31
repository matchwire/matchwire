/**
 * The one home of an overlay's opening focus (Dialog, Sheet, SlideOver,
 * ConfirmPopover — every face Radix mounts through a portal with a
 * FocusScope). Radix's default moves focus synchronously inside the effect
 * that mounts the face, in the SAME task as the activation that opened it.
 * WebKit builds the accessibility objects of freshly inserted nodes lazily,
 * so a focus notification that arrives in that task is lost: with
 * VoiceOver the cursor stays on the button that was pressed and the dialog
 * is never announced, while the settings modal — opened a loader round-trip
 * later, in another task — is read in full (§12, D-245). The TARGET does not
 * change, only WHEN it is focused: one tick after the face is painted, which
 * is when the tree has its objects.
 */

import { OVERLAY_OPEN_FOCUS_DELAY } from "./overlay-open-focus-delay";
import { dropThePressRepeatsOn } from "./press-repeats";

export { OVERLAY_OPEN_FOCUS_DELAY };

/** Explicit target resolver a consumer may hand a face (`openFocusTarget`). */
export type OverlayOpenFocusTarget = (container: HTMLElement) => HTMLElement | null;

/**
 * The candidates in Radix's own order: every tabbable in document order
 * (`input`, `select`, `textarea`, `button`, `tabindex >= 0`) that is not a
 * link; `disabled` and hidden inputs are skipped, `hidden` and `inert`
 * subtrees pruned whole.
 */
function overlayOpenFocusCandidates(container: HTMLElement): HTMLElement[] {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_ELEMENT, {
    acceptNode: (node) => {
      const element = node as HTMLElement;
      // A hidden or inert subtree holds nothing focusable: prune it whole.
      if (element.hidden || element.hasAttribute("inert")) return NodeFilter.FILTER_REJECT;
      const isHiddenInput = element instanceof HTMLInputElement && element.type === "hidden";
      const disabled = (element as HTMLElement & { disabled?: boolean }).disabled === true;
      if (disabled || isHiddenInput) return NodeFilter.FILTER_SKIP;
      return element.tabIndex >= 0 && element.tagName !== "A"
        ? NodeFilter.FILTER_ACCEPT
        : NodeFilter.FILTER_SKIP;
    },
  });
  const candidates: HTMLElement[] = [];
  while (walker.nextNode()) {
    if (walker.currentNode instanceof HTMLElement) candidates.push(walker.currentNode);
  }
  return candidates;
}

/**
 * The element the open focus lands on — the same one Radix's own default
 * picks: the explicit target when given, else the first candidate above,
 * else the container itself (FocusScope gives it `tabIndex=-1`).
 */
export function resolveOverlayOpenFocusTarget(
  container: HTMLElement,
  explicit?: OverlayOpenFocusTarget,
): HTMLElement {
  const named = explicit?.(container);
  if (named) return named;
  return overlayOpenFocusCandidates(container)[0] ?? container;
}

/**
 * Radix's `focus(el, { select: true })`: the move never scrolls, and a text
 * input that took focus has its contents selected, so typing replaces them.
 */
function focusLikeRadix(element: HTMLElement): boolean {
  const previous = document.activeElement;
  element.focus({ preventScroll: true });
  if (document.activeElement === previous) return false;
  if (element instanceof HTMLInputElement && "select" in element) element.select();
  return true;
}

/**
 * Whether this face is still the newest open one. Radix portals append in
 * mount order, so a face opened inside the tick (a deep-linked panel whose
 * row was pressed at once, a popover stacked by automation) comes later in
 * document order; moving focus back into the lower face would dismiss a
 * non-modal upper one through its focus-outside rule.
 */
function isNewestOpenFace(container: HTMLElement): boolean {
  const faces = document.querySelectorAll<HTMLElement>('[role="dialog"][data-state="open"]');
  const newest = faces[faces.length - 1];
  return newest === undefined || newest === container || container.contains(newest);
}

/**
 * Take over Radix's `onOpenAutoFocus`: stop the synchronous default and
 * focus the resolved target one deferral later. Nothing happens if by then
 * the face has left the DOM (Escape inside the tick), something inside it
 * already holds focus (a consumer moved it, or Tab arrived first), or a
 * newer face opened on top. The target is resolved at firing time, so
 * late-mounted content counts.
 */
export function scheduleOverlayOpenFocus(
  event: Event,
  resolve: (container: HTMLElement) => HTMLElement = (container) =>
    resolveOverlayOpenFocusTarget(container),
): void {
  event.preventDefault();
  // `currentTarget` is null once the dispatch returns: capture it now.
  const container = event.currentTarget;
  if (!(container instanceof HTMLElement)) return;
  OVERLAY_OPEN_FOCUS_DELAY(() => {
    if (!container.isConnected || !isNewestOpenFace(container)) return;
    const active = document.activeElement;
    // Focus already INSIDE the face is a landing to respect; focus on the
    // face itself is not — FocusScope's trap parks it there whenever a node
    // is removed while `body` holds focus (a deep-linked face whose body
    // arrives inside the tick), and the destination is still owed.
    if (active !== null && active !== container && container.contains(active)) return;
    if (focusLikeRadix(resolve(container))) return;
    // A target that refused focus (unmounted, display: none) leaves the
    // previous owner in place: walk the remaining candidates as Radix's
    // `focusFirst` does, then land on the face itself rather than nowhere.
    for (const candidate of overlayOpenFocusCandidates(container)) {
      if (focusLikeRadix(candidate)) return;
    }
    container.focus({ preventScroll: true });
  });
}

/**
 * The handler a face installs as its `onOpenAutoFocus`: the consumer's own
 * handler runs first and keeps the last word (its `preventDefault()` retires
 * the shared default); otherwise the shared deferral takes over. Before
 * either, the press that opened the face is spent: until its key comes up,
 * its repeats reach nothing on the page — not the landing (a field would be
 * sent or filled with line breaks, a button pressed over and over), and not
 * the door, which still holds the focus for the beat before the landing and
 * would close the face it opened.
 */
export function overlayOpenAutoFocus(
  consumer: ((event: Event) => void) | undefined,
  target: OverlayOpenFocusTarget | undefined,
): (event: Event) => void {
  return (event) => {
    dropThePressRepeatsOn(document);
    consumer?.(event);
    if (event.defaultPrevented) return;
    scheduleOverlayOpenFocus(event, (container) =>
      resolveOverlayOpenFocusTarget(container, target),
    );
  };
}
