import {
  type FocusEvent,
  type FocusEventHandler,
  type KeyboardEvent,
  type KeyboardEventHandler,
  type MouseEvent,
  type MouseEventHandler,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/** The field's own handlers the held path wraps. */
export interface HeldFieldHandlers<E extends HTMLElement> {
  onFocus?: FocusEventHandler<E> | undefined;
  onBlur?: FocusEventHandler<E> | undefined;
  onKeyDown?: KeyboardEventHandler<E> | undefined;
  onMouseDown?: MouseEventHandler<E> | undefined;
}

/** The keys that move a select's choice or open its list, with a modifier or without. */
const CHOICE_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  " ",
]);

function isBrowserChord(event: KeyboardEvent<HTMLElement>): boolean {
  return (event.metaKey || event.ctrlKey) && !CHOICE_KEYS.has(event.key);
}

/**
 * The one path of a field that stays focusable while it is unavailable
 * (`Input`, `Select`, the boxes of `OtpInput`, `ComboboxInput`). The browser takes the focus
 * off a field the moment it gets the `disabled` attribute and never gives it
 * back, so a field that holds the focus when `disabled` arrives — the field
 * whose Enter sent the form, the select whose change was sent — is drawn
 * unavailable with `aria-disabled` instead and discards what would change or
 * send it: every key but Tab and the browser's own chords, a mouse press, and
 * the repeats of an Enter held down across the send, which stay spent until
 * the next fresh press. Once the focus leaves, it is the native `disabled` again;
 * a field that never held the focus always was. Spread `props` AFTER the
 * field's own props; a text field also wears `readOnly` while `held`.
 */
export function useHeldField<E extends HTMLElement>(
  disabled: boolean | undefined,
  own: HeldFieldHandlers<E>,
) {
  const [focused, setFocused] = useState(false);
  const element = useRef<E | null>(null);
  const held = disabled === true && focused;
  const spent = useRef(false);
  useEffect(() => {
    if (held) spent.current = true;
  }, [held]);
  // A focus lost earlier without a blur event (the field left the document
  // and came back) must not leave an unfocused field without the attribute.
  useLayoutEffect(() => {
    if (held && document.activeElement !== element.current) setFocused(false);
  }, [held]);
  const holds = (target: E) => {
    element.current = target;
    setFocused(true);
  };
  return {
    held,
    props: {
      disabled: held ? undefined : disabled,
      "aria-disabled": held ? ("true" as const) : undefined,
      onFocus: (event: FocusEvent<E>) => {
        holds(event.currentTarget);
        own.onFocus?.(event);
      },
      onBlur: (event: FocusEvent<E>) => {
        // The window losing the focus blurs the field too, but leaves it the
        // document's active element: it takes the focus back with the window.
        if (document.activeElement !== event.currentTarget) setFocused(false);
        own.onBlur?.(event);
      },
      onKeyDown: (event: KeyboardEvent<E>) => {
        // A key can only reach the field that holds the focus — one focused
        // before the page listened included.
        holds(event.currentTarget);
        if (event.key === "Enter") {
          if (!event.repeat) spent.current = held;
          if (held || (event.repeat && spent.current)) {
            event.preventDefault();
            return;
          }
        } else if (held && event.key !== "Tab" && !isBrowserChord(event)) {
          // Tab walks on and the browser's own chords (reload, close) stay
          // the person's; no other key reaches the field or its handlers.
          event.preventDefault();
          return;
        }
        own.onKeyDown?.(event);
      },
      onMouseDown: (event: MouseEvent<E>) => {
        if (held) {
          event.preventDefault();
          return;
        }
        own.onMouseDown?.(event);
      },
    },
  };
}
