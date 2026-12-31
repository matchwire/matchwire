import { type Ref, type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { NAV_PROGRESS_FOCUS_SINK_ATTR, resolveLandingTarget } from "./landing-target";
import { overlayFaceAppeared, overlayFaceLeft } from "./overlay-closing";
import { OVERLAY_OPEN_FOCUS_DELAY } from "./overlay-open-focus-delay";
import { dropThePressRepeatsOn } from "./press-repeats";

/**
 * The one home of where focus goes once an overlay has closed (Dialog,
 * SlideOver, Sheet). Radix returns focus to a `Trigger`; a face opened
 * without one — the URL, a context call, a button that is not a Trigger —
 * has nowhere to return to, and the focus the closing face held falls to
 * `body`: the next Tab starts from the top of the page. The face therefore
 * remembers the element that held focus when it appeared and hands focus
 * back to it, unless the consumer has already chosen a destination or a
 * Trigger has taken it. When none of them takes it — the face appeared with
 * focus on `body` (a link or a URL landed on the page with the face already
 * open) — focus goes to the heading that names the page. A door that left
 * the page, while the face was open or after the close gave it focus, hands
 * focus to the frame it sat in — its tab panel, the named section of a list,
 * or the face under the closed one — and to that heading when it sat in none
 * (§12). An answer pressed on a card in a list starts the same watch from its
 * own module (`answer-leave-focus.ts`). The closing interval the error banner
 * reads is state in `overlay-closing.ts`: the sign-in entries draw a banner
 * and no face, and load neither hand.
 */

/**
 * Whether a deferred move is still owed when its tick fires. The face that
 * held focus has left the DOM, so focus sits on `body` — or, inside an
 * overlay, on the enclosing dialog's container where FocusScope's trap parks
 * it — and the destination is due. Focus anywhere else is a landing someone
 * chose in the meantime (a consumer moving to a field, Tab arriving first,
 * another dialog opened on top) and is respected, the same guard as
 * `scheduleOverlayOpenFocus`.
 */
export function focusIsStillOwed(destination: HTMLElement | null): boolean {
  const active = document.activeElement;
  if (active === null || active === document.body) return true;
  return active.getAttribute("role") === "dialog" && active.contains(destination);
}

/**
 * What a face remembers when it appears: its door, the frame the door sat
 * in, and the page it appeared over.
 */
type OverlayOpening = { door: HTMLElement | null; frame: HTMLElement | null; pathname: string };
type OverlayOpener = RefObject<OverlayOpening | null>;

/**
 * The element holding focus right now, when it is one a person can be
 * returned to. `body` is no door, and neither is the navigation scrim: it
 * holds focus only while a slow move is in flight, so a face that appears as
 * that move lands (a link opened the page with the face already open) finds
 * focus there — nobody chose it, and it leaves the page a moment later.
 */
export function overlayDoorNow(): HTMLElement | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  return active.hasAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR) ? null : active;
}

/**
 * Rendered inside the face's content, so it mounts when the face appears and
 * not while the closed face's component merely renders. The opening focus is
 * one deferral away (D-245) and Radix's own trap has not run yet — layout
 * effects come first — so the active element here is still whatever opened
 * the face ({@link overlayDoorNow}). The pathname is remembered with it: a
 * close that left for another page is not a close over this one. Each
 * opening remembers afresh; the memory outlives the unmount because the
 * closing hand runs one task after it.
 */
export function OverlayOpenerMemory({ into }: { into: OverlayOpener }): null {
  useLayoutEffect(() => {
    const door = overlayDoorNow();
    into.current = { door, frame: frameAround(door), pathname: window.location.pathname };
  }, [into]);
  return null;
}

/**
 * An opener another open modal holds outside itself is not a place to
 * return to: Radix marks everything outside an open modal `aria-hidden`
 * (and the closing face has already lifted its own marks), so an opener
 * under such a mark sits outside a face that is still open.
 */
function isOutsideAnOpenModal(element: HTMLElement): boolean {
  return element.closest('[aria-hidden="true"]') !== null;
}

/**
 * The last destination: nothing took the focus the closed face held, so it
 * goes to the heading that names the page — the seat a landing uses
 * (`landing-target.ts`), read by a screen reader as the current place, with
 * the next Tab entering the page's content. Scroll stays where it is. Not
 * while focus sits anywhere a person or a hand put it, not while another
 * modal is open (the heading is behind it, under its mark), not when the
 * close left for another page (that move owns its own focus), and not on a
 * page with no such seat.
 */
function landOnThePageHeading(pathnameAtOpen: string): void {
  const active = document.activeElement;
  if (active !== null && active !== document.body) return;
  if (window.location.pathname !== pathnameAtOpen) return;
  const heading = resolveLandingTarget(document);
  if (heading === null || isOutsideAnOpenModal(heading)) return;
  heading.focus({ preventScroll: true });
}

/**
 * The nearest box around an element that takes focus and carries a name: the
 * tab panel it sits in, the face it sits in, or the section of a list that
 * says it is one (`LIST_FRAME_PROPS`). Most of the page has none.
 */
export function frameAround(element: HTMLElement | null): HTMLElement | null {
  const frame = element?.parentElement?.closest(
    '[role="tabpanel"], [role="dialog"], [data-list-frame]',
  );
  return frame instanceof HTMLElement ? frame : null;
}

/**
 * Where focus goes once a door has left the page: the frame the door sat in
 * while that frame is in front of every open face and takes the focus — a
 * screen reader names the list the person is in, and the next Tab enters
 * what is left of it — else the page's heading
 * ({@link landOnThePageHeading}). Only a focus nobody holds is moved.
 */
export function landWhereTheDoorSat(frame: HTMLElement | null, pathnameAtOpen: string): void {
  if (window.location.pathname !== pathnameAtOpen) return;
  if (frame !== null && !isOutsideAnOpenModal(frame) && focusIsStillOwed(frame)) {
    frame.focus({ preventScroll: true });
  }
  // A frame that left with its door took no focus, and neither did a hidden
  // one: the heading is next, and takes it only from `body`.
  landOnThePageHeading(pathnameAtOpen);
}

/**
 * The element a close handed focus to — the door, a Trigger, the consumer's
 * own choice, the frame or heading this module chose — is watched for as
 * long as it holds that focus, however long. A row that was answered inside
 * the face leaves the list a moment after the face, and takes its door with
 * it: the browser reports nothing, and focus is on `body`. When the watched
 * element leaves the page, focus goes where it sat
 * ({@link landWhereTheDoorSat}), one opening beat later so a consumer's own
 * hand goes first and is respected, and what took it is watched in turn.
 * The watch ends when the person moves on — focus lands on another element,
 * or leaves the watched one for `body` while it is still on the page — and
 * does nothing once the page is another one. An element that lost the focus
 * because it went out of reach (its own send dressed it in `disabled`) was
 * not left by anyone: the watch goes on, a focus nobody took since goes to
 * where the element sat once it leaves, and back to the element once it is
 * within reach again — the page is not scrolled to it (D-420). A face whose
 * trigger had already closed when the focus came back to it hands that
 * trigger in as `closed`: it is watched the same way, from that state.
 */
export function watchTheReturn(pathnameAtOpen: string, closed?: HTMLElement): void {
  const returned = closed ?? document.activeElement;
  if (!(returned instanceof HTMLElement) || returned === document.body) return;
  const frame = frameAround(returned);
  // The element went out of reach while the focus was its own to lose.
  let closedUnderFocus = closed !== undefined;
  const observer = new MutationObserver(() => {
    if (!returned.isConnected) {
      stop();
      OVERLAY_OPEN_FOCUS_DELAY(() => {
        const before = document.activeElement;
        landWhereTheDoorSat(frame, pathnameAtOpen);
        if (document.activeElement !== before) watchTheReturn(pathnameAtOpen);
      });
      return;
    }
    if (returned.matches(":disabled")) {
      if (document.activeElement === returned || focusIsStillOwed(returned)) {
        closedUnderFocus = true;
      }
      return;
    }
    if (!closedUnderFocus) return;
    closedUnderFocus = false;
    if (window.location.pathname !== pathnameAtOpen || isOutsideAnOpenModal(returned)) {
      stop();
      return;
    }
    if (focusIsStillOwed(returned)) returned.focus({ preventScroll: true });
  });
  // Once the element has left, a focus that moves is judged by the beat
  // above: a trap parks it on the face around the frame in this very tick.
  const focusMoved = (event: FocusEvent): void => {
    if (event.target !== returned && returned.isConnected) stop();
  };
  // A window that lost focus blurs the element and leaves it the active one.
  const focusLeft = (): void => {
    queueMicrotask(() => {
      if (!returned.isConnected || document.activeElement === returned) return;
      // A browser takes the focus from an element as it closes: nobody moved.
      if (returned.matches(":disabled") && focusIsStillOwed(returned)) closedUnderFocus = true;
      else stop();
    });
  };
  const stop = (): void => {
    observer.disconnect();
    document.removeEventListener("focusin", focusMoved, true);
    returned.removeEventListener("focusout", focusLeft);
  };
  observer.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["disabled"],
  });
  document.addEventListener("focusin", focusMoved, true);
  returned.addEventListener("focusout", focusLeft);
}

/**
 * The handler a face installs as its `onCloseAutoFocus`. The consumer's own
 * handler runs first and keeps the last word: its `preventDefault()` retires
 * everything below. With an opener remembered, a focus someone placed since
 * the face closed stays where it is — Radix's pull back to a Trigger is
 * stopped. Otherwise Radix's default runs untouched, so a face that has a
 * Trigger returns to it exactly as before (a face opened by a shortcut while
 * a field held focus included), and only then, if focus is still owed —
 * there was no Trigger to take it — it goes to the remembered opener. With
 * no opener to return to (none was remembered, it sits outside a modal still
 * open) and focus still on `body`, the page's heading takes it
 * ({@link landOnThePageHeading}); a door that was remembered and has left
 * the page, or takes no focus, hands it to the frame it sat in first
 * ({@link landWhereTheDoorSat}). Whatever took the focus — the consumer's
 * choice included — is then watched until focus moves again
 * ({@link watchTheReturn}).
 *
 * Before any of it, the press that closed the face is spent: an Enter (or a
 * Space) still held down repeats, and a repeat on the door the focus returned to presses
 * it and opens the face again. Until that key comes up or a fresh press
 * arrives, its repeats reach nothing on the page — wherever the focus went,
 * now or a beat later. A face closed without a key (a pointer, Escape, its
 * own doing) has no repeat to drop.
 */
export function overlayCloseAutoFocus(
  consumer: ((event: Event) => void) | undefined,
  opener: OverlayOpener,
): (event: Event) => void {
  return (event) => {
    dropThePressRepeatsOn(document);
    consumer?.(event);
    const opening = opener.current;
    if (opening === null) return;
    if (event.defaultPrevented) {
      watchTheReturn(opening.pathname);
      return;
    }
    const door = opening.door !== null && !isOutsideAnOpenModal(opening.door) ? opening.door : null;
    // A door that has left the page sits in no dialog: the focus a trap
    // parked on the face around its frame is still owed.
    const seat = door?.isConnected === false ? (opening.frame ?? door) : door;
    if (seat !== null && !focusIsStillOwed(seat)) {
      event.preventDefault();
      return;
    }
    // Radix's own handler runs right after this one, in the same dispatch.
    queueMicrotask(() => {
      if (door !== null && focusIsStillOwed(door)) door.focus();
      if (opening.door !== null) landWhereTheDoorSat(opening.frame, opening.pathname);
      else landOnThePageHeading(opening.pathname);
      watchTheReturn(opening.pathname);
    });
  };
}

/**
 * What a face needs: the memory to mount in its content, the ref its content
 * element carries (the consumer's own ref is handed the same element), and
 * the handler.
 */
export function useOverlayCloseFocus(
  consumer: ((event: Event) => void) | undefined,
  consumerRef?: Ref<HTMLDivElement>,
): {
  opener: OverlayOpener;
  face: (element: HTMLDivElement | null) => void;
  onCloseAutoFocus: (event: Event) => void;
} {
  const opener = useRef<OverlayOpening | null>(null);
  const shown = useRef<HTMLDivElement | null>(null);
  const handed = useRef(consumerRef);
  handed.current = consumerRef;
  // One identity for the face's life: a ref that changed between renders
  // would be detached and attached again, and read as the face leaving.
  const face = useCallback((element: HTMLDivElement | null): void => {
    if (element !== null && shown.current === null) overlayFaceAppeared();
    if (element === null && shown.current !== null) overlayFaceLeft();
    shown.current = element;
    const theirs = handed.current;
    if (typeof theirs === "function") theirs(element);
    else if (theirs != null) theirs.current = element;
  }, []);
  return { opener, face, onCloseAutoFocus: overlayCloseAutoFocus(consumer, opener) };
}
