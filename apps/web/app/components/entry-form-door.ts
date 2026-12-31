import { type RefObject, useLayoutEffect, useRef } from "react";
import { focusIsStillOwed } from "./ui/overlay-close-focus";
import { OVERLAY_OPEN_FOCUS_DELAY } from "./ui/overlay-open-focus-delay";
import { dropThePressRepeatsWithin } from "./ui/press-repeats";

/**
 * Where focus goes as a form opens in place of the door a person pressed, and
 * once it closes — saved or cancelled. The form took the place of the door
 * that opened it (a row's Edit button, a section's Add button), so the focus its
 * pressed hand held falls to `body` as it leaves — or, when the form sits in
 * an open dialog, to that dialog's box, where its focus trap parks it. One
 * opening beat later, a focus nobody holds goes to
 * that door again: the return a closed face makes to its trigger (D-246),
 * applied to a form that closes without a face. Its own module, so a page
 * without such a form does not carry it.
 *
 * "Nobody holds it" is one count for the opening and the return
 * (`focusIsStillOwed`): `body`, or the box of the dialog the destination
 * sits in. A dialog's box holding the focus of a form outside it is someone's
 * place, and stays.
 */

/**
 * The return waiting for its beat, and the forms that appeared since it was
 * asked for: while one of them is still on the page, the person has moved on
 * to it, and the return places nothing.
 */
let pendingReturn: { cancel: () => void; movedOnTo: HTMLElement[] } | undefined;

/**
 * One opening beat later, a focus nobody holds goes to `pick`'s answer when
 * it is on the page; nothing happens when there is none. A focus a person or
 * another hand placed in the meantime stays, and a beat that ends on another
 * pathname moves nothing. Returns the cancel.
 */
export function placeUnheldFocusAfterBeat(pick: () => HTMLElement | null): () => void {
  const pathname = window.location.pathname;
  return OVERLAY_OPEN_FOCUS_DELAY(() => {
    if (window.location.pathname !== pathname) return;
    const door = pick();
    if (door?.isConnected === true && focusIsStillOwed(door)) door.focus();
  });
}

/**
 * A door: a `data-testid` (the page's own name, never typed text), or — for a
 * door whose name several rows share — a hand that finds it on the page.
 */
export type EntryFormDoor = string | (() => HTMLElement | null);

/**
 * Call as an entry form closes. The doors are in order of preference (a
 * draft's own Edit button before its row's, when the save took the draft away).
 */
export function returnToEntryFormDoor(doors: readonly EntryFormDoor[]): void {
  pendingReturn?.cancel();
  const movedOnTo: HTMLElement[] = [];
  const cancel = placeUnheldFocusAfterBeat(() => {
    if (pendingReturn === waiting) pendingReturn = undefined;
    if (movedOnTo.some((frame) => frame.isConnected)) return null;
    for (const door of doors) {
      const found =
        typeof door === "string" ? document.querySelector(`[data-testid="${door}"]`) : door();
      if (found instanceof HTMLElement) return found;
    }
    return null;
  });
  const waiting = { cancel, movedOnTo };
  pendingReturn = waiting;
}

/**
 * Call as an entry form appears: a return still waiting for its beat belongs
 * to a form the person has already moved past, and gives way to this one —
 * for as long as this one stays. A form that is gone again before the beat
 * (an editor re-keyed under the answer that closes it, a development build's
 * second mount) was never the person's next place, and the return stands.
 */
function entryFormAppeared(frame: HTMLElement): void {
  pendingReturn?.movedOnTo.push(frame);
}

/** The fields a person writes in: buttons and links are not counted. */
const FIELDS = 'input:not([type="hidden"]), select, textarea';

function firstField(frame: HTMLElement): HTMLElement | null {
  for (const field of frame.querySelectorAll<HTMLElement>(FIELDS)) {
    if (!field.matches(":disabled")) return field;
  }
  return null;
}

/**
 * Where an opened form's focus lands: its first field, and in a form whose
 * every field is closed to the person (a picker with nothing to pick), its
 * first button that can be pressed — the way out.
 */
function landing(frame: HTMLElement): HTMLElement | null {
  const field = firstField(frame);
  if (field !== null) return field;
  for (const hand of frame.querySelectorAll<HTMLElement>("button")) {
    if (!hand.matches(":disabled") && hand.getAttribute("aria-disabled") !== "true") return hand;
  }
  return null;
}

/**
 * An answer about to open its form, and who held the focus at the press that
 * asked for it. Gone a beat later when no form took it.
 */
let answerOpening: { held: Element | null; cancel: () => void } | undefined;

/**
 * The forms an answer opened, each with its press's holder — by the frame, so
 * a development build's second mount of the same frame counts the same holder
 * and not whoever holds the focus by then.
 */
const heldAtThePress = new WeakMap<HTMLElement, Element | null>();

/**
 * Call as an answer opens an entry form, right before the state that shows
 * it, with whoever held the focus at the press that sent for the answer. A
 * person had the whole wait to move on, so "nobody placed it" is counted from
 * the press: the form's first field takes a focus on `body` or still on
 * `heldAtPress`, and a focus moved during the wait stays where it was put.
 * It reaches the next form to appear within the beat — the one this answer's
 * state shows; call it only when one will appear. A form another door opens
 * — during the wait or after it — counts as it always did.
 */
export function entryFormOpensOnAnswer(heldAtPress: Element | null): void {
  answerOpening?.cancel();
  const opening = {
    held: heldAtPress,
    cancel: OVERLAY_OPEN_FOCUS_DELAY(() => {
      if (answerOpening === opening) answerOpening = undefined;
    }),
  };
  answerOpening = opening;
}

/**
 * A form appeared in place of — or below — the door a person pressed. One
 * opening beat later, its first field takes the focus: the person pressed
 * Edit or Add to write, and a screen reader is expected to say the
 * field's name and value — how "the form opened" would be heard; not observed
 * on a real one (D-401). The opened overlay's rule (D-245), for a form
 * without a face. Only a focus nobody placed is moved — one on `body`, on the
 * box of the dialog the form sits in, or still on whatever held it as the
 * form appeared (a door that stays on the page). A form an answer opens
 * counts the press's holder instead ({@link entryFormOpensOnAnswer}). A form
 * that closes before the beat places nothing. A return still
 * waiting gives way to it ({@link returnToEntryFormDoor}). Returns what to
 * call as the form leaves.
 */
function entryFormOpened(frame: HTMLElement): () => void {
  entryFormAppeared(frame);
  if (answerOpening !== undefined) {
    heldAtThePress.set(frame, answerOpening.held);
    answerOpening.cancel();
    answerOpening = undefined;
  }
  const heldAsItAppeared = heldAtThePress.has(frame)
    ? heldAtThePress.get(frame)
    : document.activeElement;
  const pathname = window.location.pathname;
  // The door the repeats were aimed at has been replaced under the held key,
  // and a field with a list of candidates would take one as "pick the first".
  const releaseKeys = dropThePressRepeatsWithin(frame);
  const cancelBeat = OVERLAY_OPEN_FOCUS_DELAY(() => {
    if (window.location.pathname !== pathname) return;
    if (focusIsStillOwed(frame) || document.activeElement === heldAsItAppeared) {
      landing(frame)?.focus();
    }
  });
  return () => {
    cancelBeat();
    releaseKeys();
  };
}

/**
 * The frame of a form that is its component's whole life: the component
 * mounts as the form opens ({@link entryFormOpened}).
 */
export function useEntryFormOpening<T extends HTMLElement>(): RefObject<T | null> {
  const frameRef = useRef<T | null>(null);
  useLayoutEffect(() => {
    const frame = frameRef.current;
    return frame === null ? undefined : entryFormOpened(frame);
  }, []);
  return frameRef;
}

/**
 * The same, as the `ref` of a frame that comes and goes inside a component
 * that stays (a row that swaps its read face for its editor): the frame's own
 * arrival on the page is the opening. Put it only on a frame a person's press
 * brings — a form that is on the page from the start is not opened by anyone.
 */
export function entryFormFrame(frame: HTMLElement | null): () => void {
  return frame === null ? () => {} : entryFormOpened(frame);
}
