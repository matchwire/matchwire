/**
 * The words a toast says — its title, description and action label — read
 * from the toast's body (`toast-body`), never from the whole toast: the close
 * control at the row’s end carries the visible word “Close” (D-237), which
 * is the control's name, not the toast's message. A test that pins a toast's
 * message byte for byte reads it through here.
 */
export function toastWords(toast: Element | null | undefined): string {
  return toast?.querySelector("[data-testid='toast-body']")?.textContent ?? "";
}
