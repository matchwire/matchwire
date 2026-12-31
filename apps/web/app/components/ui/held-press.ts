import {
  type KeyboardEvent,
  type KeyboardEventHandler,
  type MouseEvent,
  useEffect,
  useRef,
} from "react";

function discardPress(event: MouseEvent<HTMLButtonElement>): void {
  // A submit button's click is what sends its form — a field's Enter included.
  event.preventDefault();
  event.stopPropagation();
}

/** What a hand that keeps the focus while unavailable wears in place of the native `disabled`. */
const HELD = { disabled: undefined, "aria-disabled": "true", onClick: discardPress } as const;

/**
 * The one discard path of a hand that stays focusable while it is unavailable
 * (`Button`, `Switch`). The browser takes the focus off a button the moment it
 * gets the `disabled` attribute and never gives it back, so a held hand is
 * drawn unavailable with `aria-disabled` and discards every press itself — a
 * click, a press its label forwards, and the repeats of a key held down across
 * the send, which stay spent until the key comes up. Spread the result AFTER
 * the hand's own props.
 */
export function useHeldPress(
  held: boolean,
  onKeyDown: KeyboardEventHandler<HTMLButtonElement> | undefined,
  onKeyUp: KeyboardEventHandler<HTMLButtonElement> | undefined,
) {
  const spent = useRef(false);
  useEffect(() => {
    if (held) spent.current = true;
  }, [held]);
  const keyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter") {
      if (!event.repeat || held) spent.current = held;
      if (event.repeat && spent.current) event.preventDefault();
    }
    onKeyDown?.(event);
  };
  const keyUp = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "Enter") spent.current = false;
    onKeyUp?.(event);
  };
  return { ...(held ? HELD : null), onKeyDown: keyDown, onKeyUp: keyUp };
}
