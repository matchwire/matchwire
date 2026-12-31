import { useCallback, useEffect, useRef, useState } from "react";
import { dropThePressRepeatsOn } from "./press-repeats";

/**
 * A hand whose press rebuilds the part of the page it stands in: the answer
 * replaces the pressed element with another of the same name in the same
 * place, and a browser drops the focus of the element it removed to `body`
 * without passing it on. To the person the hand never left, so the rebuilt
 * hand takes the focus in the commit that put it there — no beat on `body`
 * for a screen reader to start the page from, and the next Tab is the hand
 * beside it. The rebuilt hand is another element, so the memory a button
 * keeps of the Enter that pressed it is gone: the same commit drops that
 * Enter's repeats until the key comes up (`press-repeats.ts`), or a held key
 * would press the new hand, rebuild it and press again.
 *
 * The memory lives in what outlives the rebuild (the page). It ends when the
 * rebuilt hand took the focus, when the person moved the focus to another
 * element while the answer was out, or when the page says no rebuild is this
 * press's answer (`answered(false)`: a refusal, a cut line; `forget`: another
 * hand's press). Only a focus nobody holds is taken. `holds` is for the beat
 * a rebuilt hand is built unavailable in (the send's rail still winding
 * down): a `Button` given it as `keepsFocus` can take the focus then. A hand
 * replaced by something else is `answer-in-place-focus.ts`; a hand that
 * leaves is `answer-leave-focus.ts`.
 */
export function useRebuiltHand(): {
  /** At the press, with the pressed hand: remembered only while it holds the focus. */
  pressed: (hand: HTMLElement) => void;
  /** The send is over: `rebuilds` says whether its answer rebuilds the hand. */
  answered: (rebuilds: boolean) => void;
  /** Another hand was pressed. */
  forget: () => void;
  /** The ref of the hand, on every build of it. */
  hand: (element: HTMLElement | null) => void;
  /** From a remembered press until its send is over. */
  holds: boolean;
} {
  const held = useRef<{ hand: HTMLElement; release: () => void } | null>(null);
  const [holds, setHolds] = useState(false);
  const drop = useCallback(() => {
    held.current?.release();
    held.current = null;
  }, []);
  // A page that leaves with the answer still out takes its listener with it.
  useEffect(() => drop, [drop]);
  const forget = useCallback(() => {
    drop();
    setHolds(false);
  }, [drop]);
  const pressed = useCallback(
    (hand: HTMLElement) => {
      drop();
      const active = document.activeElement;
      if (active === null || !hand.contains(active)) {
        setHolds(false);
        return;
      }
      // A removed element's focus falls to `body` without an event; a focus
      // the person moved arrives somewhere, and says so.
      const movedOn = (event: FocusEvent): void => {
        if (event.target instanceof Node && !hand.contains(event.target)) forget();
      };
      document.addEventListener("focusin", movedOn, true);
      held.current = {
        hand,
        release: () => document.removeEventListener("focusin", movedOn, true),
      };
      setHolds(true);
    },
    [drop, forget],
  );
  const answered = useCallback(
    (rebuilds: boolean) => {
      if (!rebuilds) drop();
      setHolds(false);
    },
    [drop],
  );
  const hand = useCallback(
    (element: HTMLElement | null) => {
      const from = held.current?.hand;
      // The pressed element attached again, or still on the page, is no rebuild.
      if (element === null || from === undefined || element === from || from.isConnected) return;
      drop();
      const active = document.activeElement;
      if (active !== null && active !== document.body) return;
      element.focus({ preventScroll: true });
      dropThePressRepeatsOn(element);
    },
    [drop],
  );
  return { pressed, answered, forget, hand, holds };
}
