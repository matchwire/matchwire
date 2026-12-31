import { useCallback, useRef } from "react";

/**
 * An answer pressed on a card that stays: the hands are replaced, where they
 * stood, by the sentence that says what was answered, and the hand that held
 * focus is gone. The sentence takes that focus — a screen reader reads the
 * answer, and the next Tab is the hand beside it. The sentence is no control:
 * it wears `tabIndex={-1}` and `outline-none`, the seat a landing heading and
 * a list's frame use (§12). What was pressed is remembered past a refused or
 * failed send, until the next press or a sentence that appears while the
 * focus is on another element: a sentence that arrives later by another road
 * still takes the focus from the pressed hand. The card that leaves instead
 * is `answer-leave-focus.ts`.
 */

/**
 * A list that re-reads after the answer may move the card to another place
 * in it, and a browser drops the focus of a node it moves. Until the person
 * moves on — a focus on another element, a press of the pointer, a Tab — a
 * focus that fell to `body` while the sentence is on the page goes back to it.
 */
function keepOn(sentence: HTMLElement): () => void {
  const observer = new MutationObserver(() => {
    if (!sentence.isConnected) return;
    const active = document.activeElement;
    if (active === null || active === document.body) sentence.focus({ preventScroll: true });
  });
  const stop = (): void => {
    observer.disconnect();
    document.removeEventListener("focusin", movedOn, true);
    document.removeEventListener("pointerdown", stop, true);
    document.removeEventListener("keydown", tabbed, true);
  };
  const movedOn = (event: FocusEvent): void => {
    if (event.target !== sentence) stop();
  };
  // A Tab that leaves the page for the browser's own frame focuses nothing
  // in the document.
  const tabbed = (event: KeyboardEvent): void => {
    if (event.key === "Tab") stop();
  };
  observer.observe(document.body, { childList: true, subtree: true });
  document.addEventListener("focusin", movedOn, true);
  document.addEventListener("pointerdown", stop, true);
  document.addEventListener("keydown", tabbed, true);
  return stop;
}

/**
 * `pressed(hands)` at the press, with the pressed hand (or the form whose
 * field sent it); `sentence` is the ref of the answer's sentence. Nothing is
 * remembered when no part of `hands` holds focus (a browser that leaves it on
 * `body` at a click) or when the hands stand inside an open face, whose own
 * hands place focus after an answer. When the sentence appears, focus goes to
 * it only from `hands` (the pressed hand, or another part of the form that
 * sent) or from `body`: a person who moved on while the answer was out is
 * left where they are.
 */
export function useAnswerInPlace(): {
  pressed: (hands: HTMLElement) => void;
  sentence: (element: HTMLElement | null) => (() => void) | undefined;
} {
  const held = useRef<Element | null>(null);
  const pressed = useCallback((hands: HTMLElement) => {
    const active = document.activeElement;
    const isHeld = active !== null && hands.contains(active);
    held.current = isHeld && hands.closest('[role="dialog"]') === null ? hands : null;
  }, []);
  const sentence = useCallback((element: HTMLElement | null) => {
    const from = held.current;
    if (element === null || from === null) return undefined;
    const active = document.activeElement;
    if (active !== null && active !== document.body && !from.contains(active)) {
      held.current = null;
      return undefined;
    }
    // The sentence stands in for the hand: attached a second time (a
    // development double mount), it lands again.
    held.current = element;
    element.focus({ preventScroll: true });
    return keepOn(element);
  }, []);
  return { pressed, sentence };
}
