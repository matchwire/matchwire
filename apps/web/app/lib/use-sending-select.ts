import { type FormEvent, type RefObject, useEffect, useRef } from "react";
import { useOwnSend } from "./use-in-page-save";

/**
 * A select that sends on change rides the page's one rail (D-363): disabled
 * while the rail carries any send — a change then would show a stage that is
 * never sent. The shared `Select` keeps the focus on the select whose change
 * was sent; should the focus drop onto the page all the same, that row takes
 * it back once the rail idles. A focus the person moved elsewhere meanwhile
 * is left alone, and a change the rail did not accept returns nothing.
 */
export function useSendingSelect(
  busy: boolean,
  submitSave: (event: FormEvent<HTMLFormElement>) => boolean,
): {
  select: RefObject<HTMLSelectElement | null>;
  onSubmit: (event: FormEvent<HTMLFormElement>) => void;
} {
  const select = useRef<HTMLSelectElement>(null);
  const { sending, markSent } = useOwnSend(busy);
  const sent = useRef(false);
  useEffect(() => {
    if (sending) {
      sent.current = true;
      return;
    }
    if (!sent.current) return;
    sent.current = false;
    const focused = document.activeElement;
    if (focused === null || focused === document.body) select.current?.focus();
  }, [sending]);
  return {
    select,
    onSubmit: (event) => {
      if (submitSave(event)) markSent();
    },
  };
}
