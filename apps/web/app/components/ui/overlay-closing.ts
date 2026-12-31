/**
 * The closing interval of a face (Dialog, SlideOver, Sheet) and the count of
 * faces on the page: the state the closing hand writes
 * (`overlay-close-focus.ts`) and the error banner reads. Its own module,
 * importing nothing, so a page that draws a `Banner` and no face — the
 * sign-in entries — loads this state without the hand
 * (`pnpm payload:check`).
 */

/**
 * How long an alert waits once focus is back from a closed face before it is
 * drawn again. A screen reader told of a focus move and of a new alert in
 * the same instant speaks the focus and drops the alert; told of the alert
 * this long after the focus, it speaks both (D-370). An alert that held its
 * drawing for a hand inside it counts the same length from the last focus
 * move once the hand is out (`banner.tsx`).
 */
export const NOTICE_AFTER_CLOSE_MS = 250;

/**
 * The closing interval: from the moment a face leaves the page until focus
 * has been still for `NOTICE_AFTER_CLOSE_MS`. The error banner reads it, so
 * an alert that entered under the face is announced after
 * the focus the face hands back.
 */
let closing = false;
let facesOpen = 0;
let closingEnds: ReturnType<typeof setTimeout> | undefined;
let closingOn: Document | undefined;
const closingListeners = new Set<() => void>();

function setClosing(next: boolean): void {
  if (closing === next) return;
  closing = next;
  // The interval counts from the last focus move inside it: the closing
  // hand's, and a consumer's that lands a task later. It ends on the document
  // it began on: the timer can fire after that document is gone.
  if (next) {
    closingOn = document;
    closingOn.addEventListener("focusin", closeSettlesFromNow, true);
  } else closingOn?.removeEventListener("focusin", closeSettlesFromNow, true);
  for (const listener of [...closingListeners]) listener();
}

function closeSettlesFromNow(): void {
  clearTimeout(closingEnds);
  closingEnds = setTimeout(() => setClosing(false), NOTICE_AFTER_CLOSE_MS);
}

/** A face's content element entered the page. */
export function overlayFaceAppeared(): void {
  facesOpen += 1;
}

/**
 * A face's content element left the page — whether the face was closed or
 * its owner stopped rendering it. React detaches the ref in the commit that
 * removes the element.
 */
export function overlayFaceLeft(): void {
  facesOpen -= 1;
  setClosing(true);
  closeSettlesFromNow();
}

export function overlayIsClosing(): boolean {
  return closing;
}

/** Whether a face is on the page: what hides the page behind it is that face. */
export function overlayFaceIsOpen(): boolean {
  return facesOpen > 0;
}

export function subscribeOverlayClosing(listener: () => void): () => void {
  closingListeners.add(listener);
  return () => closingListeners.delete(listener);
}
