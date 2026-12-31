import { useCallback, useEffect, useRef, useState } from "react";

/**
 * Which hand a person pressed while the focus was on it, for a face whose
 * pressed hand stays unavailable once its send is through (the state it set
 * is the current one), or once its press reached the end of a walk that
 * sends nothing (the Previous / Next steps of the availability calendar, the
 * company calendar's team table and the list's side panel). That hand stays
 * unavailable WITHOUT the native
 * `disabled` — the face passes `keepsFocus` to its `Button` — so the person
 * keeps their place and the next Tab goes to its neighbour; it is let go when
 * the person moves the focus elsewhere, and the hand is then out of the Tab
 * order as on a freshly opened page. A hand pressed without the focus (a
 * pointer in a browser that leaves the focus where it was) has nothing to
 * keep. The face remembers and the `Button` only draws: `key` is the face's
 * own name for the hand. A face may also keep a hand that was NOT the pressed
 * one but held the focus as a neighbour's send closed it (the company page's
 * fact rows): it passes that hand as `within`, and the hand is unavailable
 * only while the face says `disabled`.
 */
export function useKeptHand<K>(): {
  kept: K | null;
  /** Call as a press is sent: remembers the focused button when it is inside `within`. */
  keep: (key: K, within: HTMLElement) => void;
  /** The kept hand's `onBlur`. */
  release: (key: K, blurred: HTMLElement) => void;
  /** Call on an answer that left the hand available (a send cut off or refused). */
  forget: () => void;
} {
  const [kept, setKept] = useState<K | null>(null);
  const hand = useRef<HTMLButtonElement | null>(null);
  // A hand taken off the page hears no blur: once the focus is no longer on
  // the kept hand, nothing is kept, whatever took it away.
  useEffect(() => {
    if (kept !== null && document.activeElement !== hand.current) setKept(null);
  });
  return {
    kept,
    keep: (key, within) => {
      const focused = document.activeElement;
      if (focused instanceof HTMLButtonElement && within.contains(focused)) {
        hand.current = focused;
        setKept(key);
      }
    },
    // Leaving the window blurs the hand too, with the focus still on it:
    // only a focus that went elsewhere lets go. It lets go once the focus has
    // landed (the next `focusin`, or the next task when it lands nowhere):
    // redrawn while the blur is still running, the face would change under a
    // document whose focus is on `body`, and a focus trap that takes such a
    // focus back (the list's side panel, whose walk keeps its Previous / Next
    // here) would pull the Tab onto its box instead of the neighbour.
    release: (key, blurred) => {
      const doc = blurred.ownerDocument;
      if (doc.activeElement === blurred) return;
      const letGo = () => {
        doc.removeEventListener("focusin", letGo);
        clearTimeout(timer);
        if (doc.activeElement !== blurred) setKept((now) => (now === key ? null : now));
      };
      doc.addEventListener("focusin", letGo);
      const timer = setTimeout(letGo, 0);
    },
    forget: useCallback(() => setKept(null), []),
  };
}
