import { type RefObject, useEffect, useId, useRef } from "react";

/**
 * The one home of who takes Escape while a toast sits above an open face
 * (Dialog, SlideOver, Sheet). Radix hands Escape to the newest layer alone,
 * and a toast fired after a face opened is that layer: the face's own
 * listener is not attached, so the key closed the toast and left the face.
 * A toast is the face's branch, not a layer a person opened (D-240), and
 * the keyboard cannot reach it from inside a modal face — so the key
 * belongs to the face, as it does when the toast was on screen first.
 *
 * Two hands, one per side, and the event itself carries the agreement: the
 * toast that owns the key names the face it is for and stays, and that face
 * closes on a key that was handed to it and that nothing has taken since.
 * Neither side prevents the event to say so — an inline `Confirm` and a
 * consumer's `onEscapeKeyDown` read `defaultPrevented` as "already taken".
 *
 * It is also the one home of which Escape is not a close at all
 * (`escapeIsUsedInside`): the key the input method is using to cancel a
 * composition — the second `keydown` the same press sends after
 * `compositionend` included (`inputMethodUsedKey`) — and the key a control
 * inside is about to use. The faces
 * read it on both roads (under a toast, and through Radix's own Escape when
 * no toast is above), and so do `Popover` and the inline `Confirm`, so the
 * same key in the same field of a face ends the same way with or without a
 * toast. A toast with no face to hand the key to, and a menu, do not read
 * it.
 */

const handedTo = new WeakMap<Event, Element>();

const SEAT = "data-overlay-escape";

/** The legacy `keyCode` browsers report for a key the input method consumed. */
const IME_PROCESSED_KEY_CODE = 229;

/**
 * Some browsers timestamp the key at delivery. Chrome can resend Escape after the
 * cancellation input and render, so Enter's 30 ms guard would miss the duplicate. Keep
 * this window shorter than a second press or the first OS repeat (D-430).
 */
export const SAME_PRESS_WINDOW_MS = 100;

/**
 * A `keydown` stamped this much or more before `compositionend` was not
 * stamped on the same clock: the press-time reading is not used.
 */
const SAME_CLOCK_SPAN_MS = 1000;

/** The last `compositionend` no unmarked `keydown` has read yet. */
let compositionEnded: { heardAt: number; timeStamp: number } | null = null;

/** Each unmarked `keydown`'s verdict, so every reader of one key hears the same. */
const judgedKeys = new WeakMap<Event, boolean>();

/**
 * True when the input method used this key. During the composition the
 * key says so itself (`isComposing`, or the legacy code — also Safari's
 * shape after `compositionend`). One press can also end the composition
 * and then arrive again unmarked: Chrome on macOS resends it as a real
 * `keydown` once the input method has both cancelled and issued a command,
 * and Safari can deliver it after `compositionend` with its own code. So
 * the first unmarked `keydown` after `compositionend` is read as that same
 * press when it was stamped no later than the composition's end (the OS's
 * press time, which Blink stamps keys with; WebKit and Gecko are unread) or
 * heard within `SAME_PRESS_WINDOW_MS` of it — either reading suffices. Whichever key reads the mark spends it,
 * hit or miss, so the next Escape — and any Escape pressed later than that
 * window after an Enter — closes as before.
 */
export function inputMethodUsedKey(event: KeyboardEvent): boolean {
  if (event.isComposing || event.keyCode === IME_PROCESSED_KEY_CODE) return true;
  const known = judgedKeys.get(event);
  if (known !== undefined) return known;
  const ended = compositionEnded;
  compositionEnded = null;
  let used = false;
  if (ended !== null) {
    const stampedBefore = ended.timeStamp - event.timeStamp;
    used =
      (stampedBefore >= 0 && stampedBefore < SAME_CLOCK_SPAN_MS) ||
      performance.now() - ended.heardAt < SAME_PRESS_WINDOW_MS;
  }
  judgedKeys.set(event, used);
  return used;
}

// One pair of listeners for the page, in the capture phase of the document,
// attached when this module first runs in the browser — the root layout's
// Toaster imports it, so before any face, Popover or Confirm can mount and
// before Radix attaches its own Escape listener. The keydown listener only
// lets every key spend the mark (judged once, remembered for the readers).
if (typeof document !== "undefined") {
  document.addEventListener(
    "compositionend",
    (event) => {
      compositionEnded = { heardAt: performance.now(), timeStamp: event.timeStamp };
    },
    { capture: true },
  );
  document.addEventListener("keydown", (event) => void inputMethodUsedKey(event), {
    capture: true,
  });
}

const USES_ESCAPE = "data-uses-escape";

/**
 * For a control that will use the next Escape itself (a field whose
 * candidate list is open): spread onto the element that holds the focus,
 * for exactly as long as that is true. Radix hears the key in the capture
 * phase, before the control does, so "it was used" cannot be read off the
 * event there — the control says so ahead of the key. Never derive it from
 * `aria-expanded`: a field can be expanded and leave Escape to its face
 * (the job switcher's search field).
 */
export const USES_ESCAPE_MARK: { [USES_ESCAPE]: "" } = { [USES_ESCAPE]: "" };

/**
 * True when this Escape is not a close: the input method used it
 * (`inputMethodUsedKey`), or it was pressed in a control that has said it
 * will use it.
 */
export function escapeIsUsedInside(event: KeyboardEvent): boolean {
  if (inputMethodUsedKey(event)) return true;
  return event.target instanceof Element && event.target.closest(`[${USES_ESCAPE}]`) !== null;
}

/**
 * A layer's `onEscapeKeyDown` for Radix's own Escape. Radix closes unless
 * this prevents the event, and that is the only way it offers to decline:
 * a key used inside is prevented and the consumer is not asked about it,
 * any other key goes to the consumer as before.
 */
export function leaveUsedEscape(
  consumer: ((event: KeyboardEvent) => void) | undefined,
): (event: KeyboardEvent) => void {
  return (event) => {
    if (escapeIsUsedInside(event)) {
      event.preventDefault();
      return;
    }
    consumer?.(event);
  };
}

/**
 * The face the key was pressed for. Inside a face, that face. With the
 * focus nowhere — a pressed control the send disabled gives it up to `body`
 * — the newest face: Radix mounts each in its own portal, in opening order,
 * and the one on top is the one a person is in.
 */
function faceOf(pressed: EventTarget | null): Element | null {
  if (!(pressed instanceof Element)) return null;
  if (pressed !== document.body && pressed !== document.documentElement) {
    return pressed.closest(`[${SEAT}]`);
  }
  const open = document.querySelectorAll(`[${SEAT}]`);
  return open[open.length - 1] ?? null;
}

/**
 * The toast's side. True when this Escape is a face's: one is open, the key
 * was pressed inside it or with the focus nowhere, and nothing floats over
 * it — a Popover or a menu holds the focus itself, and one opened by hover
 * leaves it where it was, so the floating content is looked for as well.
 * Otherwise the toast keeps the key as before: no face, focus inside the
 * toast, a floating face opened first.
 */
export function handEscapeToOverlay(event: KeyboardEvent): boolean {
  const face = faceOf(event.target);
  if (face === null) return false;
  if (document.querySelector("[data-radix-popper-content-wrapper]") !== null) return false;
  handedTo.set(event, face);
  return true;
}

/** What Radix's `Close` hands its child: the only public way to close from inside. */
type CloseHand = (event: Pick<Event, "defaultPrevented">) => void;

/** The face's seat: the attribute for its content element, and the same id for `OverlayEscape`. */
export function useOverlayEscapeSeat(): { id: string; mark: { [SEAT]: string } } {
  const id = useId();
  return { id, mark: { [SEAT]: id } };
}

/**
 * The face's side, rendered inside its content as the child of `Close
 * asChild`: it draws nothing, and the close Radix hands it is the one the
 * face's own Close uses. It hears the key last — as it bubbles out of the
 * document, after the layer Radix gave it to, an armed `Confirm`, and any
 * control inside the face that used it — and acts only on a key a toast
 * handed to THIS face, so with no toast above it Radix's own Escape is the
 * only one there is, and a face under another never hears the upper one's.
 * Then it does what Radix does: the consumer's `onEscapeKeyDown` first, and
 * the close unless that prevented it. A key used inside the face is not a
 * close (`escapeIsUsedInside`).
 */
export function OverlayEscape({
  onClick,
  seat,
  onEscapeKeyDown,
}: {
  onClick?: CloseHand;
  seat: string;
  onEscapeKeyDown: ((event: KeyboardEvent) => void) | undefined;
}): null {
  const live: RefObject<{ close: CloseHand | undefined; consumer: typeof onEscapeKeyDown }> =
    useRef({ close: onClick, consumer: onEscapeKeyDown });
  live.current = { close: onClick, consumer: onEscapeKeyDown };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      const face = handedTo.get(event);
      if (face === undefined || face.getAttribute(SEAT) !== seat) return;
      if (event.defaultPrevented || escapeIsUsedInside(event)) return;
      live.current.consumer?.(event);
      if (event.defaultPrevented) return;
      event.preventDefault();
      live.current.close?.({ defaultPrevented: false });
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [seat]);
  return null;
}
