import {
  focusIsStillOwed,
  frameAround,
  landWhereTheDoorSat,
  overlayDoorNow,
  watchTheReturn,
} from "./overlay-close-focus";
import { OVERLAY_OPEN_FOCUS_DELAY } from "./overlay-open-focus-delay";

/**
 * An answer pressed on a card or a row of a list, with no face opened: the
 * card leaves the list and takes the pressed hand with it, the browser
 * reports nothing, and focus is on `body`. The card or row around the hand
 * that held focus at the press is watched until it leaves the page; one
 * opening beat later, a focus nobody holds goes to the frame the hand sat in
 * — the tab panel, the named section of the list — and to the page's heading
 * when that frame left too: the seats and the order a closed face uses
 * (`overlay-close-focus.ts`, §12). Frames can sit inside one another (a
 * section of drafts inside the review that holds every section): the focus
 * goes to the innermost one still on the page. A card that stays and shows the answer
 * where the hand was is not left: nothing is moved for it here, and the card
 * places the focus on its answer itself (`answer-in-place-focus.ts`).
 *
 * A hand that sends from inside an open face — the settings dialog's tabs —
 * and leaves when its answer swaps the step it stood on is watched by
 * {@link watchHandPressedInSection}: the named section it stood in takes the
 * focus, and the next Tab enters the step that replaced it.
 *
 * Its own module, so a page with a face and no such card does not carry it.
 */

/**
 * What a list's section wears to be a frame (`frameAround`): it takes focus
 * from a script, never from Tab, and — not a control — draws no ring, so the
 * section also carries `outline-none` and a name.
 */
export const LIST_FRAME_PROPS = { tabIndex: -1, "data-list-frame": "" } as const;

/**
 * Where a hand stands in the page. A hand inside a face that names its door
 * (a confirmation's second step, floating over the card that opened it)
 * stands where that door stands: the face sits outside the list, and leaves
 * with the door.
 */
function placeOf(hand: HTMLElement): HTMLElement {
  const face = hand.closest('[role="dialog"][id]');
  if (face === null) return hand;
  for (const door of document.querySelectorAll("[aria-controls]")) {
    if (door.getAttribute("aria-controls") !== face.id || !(door instanceof HTMLElement)) continue;
    return face.contains(door) ? hand : placeOf(door);
  }
  return hand;
}

/**
 * The box that leaves the list with an answer: the outermost card
 * (`article`) or row (`li`) between the hand and its frame, so a row inside
 * a card is not taken for the card. A hand in neither is its own box.
 */
function itemAround(hand: HTMLElement, frame: HTMLElement): HTMLElement {
  let item = hand;
  for (let box = hand.parentElement; box !== null && box !== frame; box = box.parentElement) {
    if (box.matches("article, li")) item = box;
  }
  return item;
}

/** Every frame around the hand, from the one nearest to it outwards. */
function framesAround(hand: HTMLElement): HTMLElement[] {
  const frames: HTMLElement[] = [];
  for (let frame = frameAround(hand); frame !== null; frame = frameAround(frame)) {
    frames.push(frame);
  }
  return frames;
}

let stopWatching: (() => void) | undefined;

/**
 * Call at the press, before the card hides. Nothing is watched when focus is
 * on `body` (a browser that leaves it there on a click), when the hand stands
 * inside an open face, whose own hands place focus after an answer, or when
 * it stands in no frame at all: a decision's own page lands by its move.
 *
 * The watch outlives a hand that stops taking focus or leaves alone: a row
 * that stays for the length of its send and then fades takes the pressed
 * button out of reach, the browser drops its focus to `body`, and the row
 * leaves later. It ends when
 * focus lands on another element while the card or row is still on the page
 * — the person moved on — and moves nothing once the page is another one. No
 * clock ends it.
 */
export function watchAnswerPressed(): void {
  stopWatching?.();
  const pressed = overlayDoorNow();
  if (pressed === null) return;
  const hand = placeOf(pressed);
  const frames = framesAround(hand);
  const [nearest] = frames;
  if (nearest === undefined || hand.closest('[role="dialog"]') !== null) return;
  const item = itemAround(hand, nearest);
  const pathname = window.location.pathname;
  const observer = new MutationObserver(() => {
    if (item.isConnected) return;
    stop();
    OVERLAY_OPEN_FOCUS_DELAY(() => {
      const before = document.activeElement;
      // Read at the beat: a section that left in the same answer is skipped.
      landWhereTheDoorSat(frames.find((frame) => frame.isConnected) ?? null, pathname);
      if (document.activeElement !== before) watchTheReturn(pathname);
    });
  });
  // The step from the floating face back to its door is the face's own.
  const focusMoved = (event: FocusEvent): void => {
    if (event.target !== hand && event.target !== pressed && item.isConnected) stop();
  };
  const stop = (): void => {
    observer.disconnect();
    document.removeEventListener("focusin", focusMoved, true);
    if (stopWatching === stop) stopWatching = undefined;
  };
  stopWatching = stop;
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener("focusin", focusMoved, true);
}

/**
 * Call at the press of a hand that sends and may leave with its answer: a
 * step of a section replaced by the next one, a row deleted, a form remade.
 * The hand that held focus at the press and the named section around it
 * (`LIST_FRAME_PROPS`) are remembered; when the hand leaves the page, one
 * opening beat later a focus nobody holds — on `body`, or parked on the box of
 * the face the section sits in — goes to that section, and when the section
 * left with the hand (the last row of a list that draws no empty state) to
 * the innermost frame around it still on the page: the tab panel of the
 * settings dialog. A hand that stays (a refusal, a save in place) keeps its
 * own focus and nothing is moved.
 *
 * Unlike {@link watchAnswerPressed} this one watches inside an open face, and
 * only the pressed hand itself. It ends when focus lands on another element
 * while the hand is still on the page, and at the next press.
 */
export function watchHandPressedInSection(): void {
  stopWatching?.();
  const pressed = overlayDoorNow();
  const section = pressed?.closest("[data-list-frame]");
  if (pressed === null || !(section instanceof HTMLElement)) return;
  const frames = [section, ...framesAround(section)];
  watchThePressedHandLeave(pressed, () => {
    // Read at the beat: a section that left with its hand is skipped.
    const seat = frames.find((frame) => frame.isConnected);
    if (seat !== undefined && focusIsStillOwed(seat)) seat.focus({ preventScroll: true });
  });
}

/**
 * Call at the press of a hand that sends from a page with no section around
 * it, and whose answer replaces the whole face it stood on: a closed room
 * that reopens, a request form that becomes its sent state. Whatever held the
 * focus at the press — the hand, or the field Enter was pressed in — is
 * remembered; when it leaves the page, one opening beat later a focus still on
 * `body` goes to the page's heading, the seat a landing uses (§12). A hand
 * that stays keeps its own focus, a focus the person moved stays where they
 * put it, and nothing is placed once the page is another one.
 *
 * A hand inside an open face is not watched here: the face places its own.
 */
export function watchHandPressedOnPage(): void {
  stopWatching?.();
  const pressed = overlayDoorNow();
  if (pressed === null || pressed.closest('[role="dialog"]') !== null) return;
  const pathname = window.location.pathname;
  watchThePressedHandLeave(pressed, () => landWhereTheDoorSat(null, pathname));
}

/**
 * Watches the pressed element until it leaves the page, then lands one opening
 * beat later. The watch ends when focus lands on another element while the
 * pressed one is still on the page, and at the next press.
 */
function watchThePressedHandLeave(pressed: HTMLElement, land: () => void): void {
  const observer = new MutationObserver(() => {
    if (pressed.isConnected) return;
    stop();
    OVERLAY_OPEN_FOCUS_DELAY(land);
  });
  const focusMoved = (event: FocusEvent): void => {
    if (event.target !== pressed && pressed.isConnected) stop();
  };
  const stop = (): void => {
    observer.disconnect();
    document.removeEventListener("focusin", focusMoved, true);
    if (stopWatching === stop) stopWatching = undefined;
  };
  stopWatching = stop;
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener("focusin", focusMoved, true);
}

/**
 * Call at a press that names its own destination — the door that opens a form
 * in its place, whose first field takes the focus, and that form's cancel,
 * whose focus goes back to the door (`entry-form-door.ts`). It is a next
 * press like any other, and the watch of the hand pressed before it ends here
 * even when the press moved no focus (a browser that leaves focus where it
 * was on a click): the section's landing and the door's rule never both
 * place.
 */
export function endPressedHandWatch(): void {
  stopWatching?.();
}
