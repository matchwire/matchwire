import {
  type ChangeEvent,
  type ChangeEventHandler,
  type Ref,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
} from "react";

/** The value the caller holds for the field, and the handler that changes it. */
interface CallerState<E extends HTMLElement> {
  value?: string | number | readonly string[] | undefined;
  onChange?: ChangeEventHandler<E> | undefined;
}

/**
 * Keeps what a person types into a text field that the server drew before
 * the page's code has loaded (`Input`, `Textarea`). React leaves those letters
 * on the screen but calls no `onChange` for them, so the caller's state stays
 * at the value the server drew: a send finds nothing to send, and the next
 * render wipes the letters. As React takes the field over, this calls
 * `onChange` with what the field holds. It writes nothing to the field,
 * because a write would break off a conversion of an input method. A field
 * mounted later holds what its caller gave it, so nothing happens there.
 *
 * A field without a `value` keeps its letters by itself. Only the listeners
 * around it hear of them here.
 *
 * A text that the browser put back on Back looks the same as a typed one. A
 * field whose `onChange` saves at once therefore wears `autoComplete="off"`,
 * or an old value would be saved over a newer one.
 *
 * React itself writes the server's text back into a textarea that the server
 * did not draw empty, before any effect runs. The unnamed editor waits until then.
 */
export function useTypedBeforeReady<E extends HTMLInputElement | HTMLTextAreaElement>(
  ref: Ref<E> | undefined,
  { value, onChange }: CallerState<E>,
): Ref<E> {
  const element = useRef<E>(null);
  useImperativeHandle<E | null, E | null>(ref, () => element.current, []);
  // biome-ignore lint/correctness/useExhaustiveDependencies: only the moment React takes the field over counts; from then on React reports every change itself.
  useLayoutEffect(() => {
    const field = element.current;
    if (field === null) return;
    // The browser can hold another text than `value` with no typing: a textarea
    // turns CRLF into LF, a date field drops what is no date. A copy of the
    // field shows what it makes of `value`.
    const untouched = field.cloneNode() as E;
    untouched.value = String(value ?? field.defaultValue);
    if (field.value === untouched.value) return;
    // For the listeners around the field, such as the mark for unsaved changes.
    // Sent from the parent: from the field, React would take a letter typed
    // while it was drawing for a change of its own and write the old text back.
    field.parentElement?.dispatchEvent(new Event("input", { bubbles: true }));
    if (value === undefined) return;
    onChange?.({ target: field, currentTarget: field } as ChangeEvent<E>);
  }, []);
  return element;
}
