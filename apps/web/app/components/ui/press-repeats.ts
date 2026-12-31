/**
 * The one hand that keeps a held press's key repeats from a place the press
 * was not aimed at: what the press opened, handed its focus to, or returned
 * to after closing. The keys are the two that press: Enter, and Space — a
 * menu item is chosen on Space going down, so a held Space reaches the face
 * that item opened the way a held Enter does.
 * Imports nothing, so every module that changes what is under a held key can
 * use it without carrying another module's page. The menu alone keeps a copy
 * of its own (`dropdown-menu.tsx`): the entrances draw one, and this module
 * would ride every page before sign-in. The hold does not remember which of
 * the two keys it waits for: either one coming up ends it.
 */

/** Whether the key is one that presses the thing under the focus. */
function isPressKey(event: KeyboardEvent): boolean {
  return event.key === "Enter" || event.key === " ";
}

/**
 * Until the Enter or Space being held comes up, its key repeats do not reach
 * `within` — a form that opened under the key, or the whole document. A fresh press
 * ends the hold as well, and reaches the page as it always did. Listens on
 * the document, before any handler of the page's own: the key can come up
 * while the focus is still on `body`. Returns the release.
 */
export function dropThePressRepeatsWithin(within: Node): () => void {
  const release = () => {
    document.removeEventListener("keydown", onKeyDown, true);
    document.removeEventListener("keyup", onKeyUp, true);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (!isPressKey(event)) return;
    if (!event.repeat) {
      release();
      return;
    }
    if (event.target instanceof Node && within.contains(event.target)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  const onKeyUp = (event: KeyboardEvent) => {
    if (isPressKey(event)) release();
  };
  document.addEventListener("keydown", onKeyDown, true);
  document.addEventListener("keyup", onKeyUp, true);
  return release;
}

/** The hold a hand outside an opening form asked for, released as the next one starts. */
let handedOver: (() => void) | undefined;

/**
 * The same hold, for a press whose place changed under it without a form
 * opening: a hand that passes its focus to the field it emptied (the import
 * rail's Add), a question folded under its confirming hand, a face that
 * closed, a face that opened (a dialog, a sheet, a side panel, a question).
 * Until the key comes up its repeats do not reach `within` — no line
 * breaks in a field of several lines, no second press on the door a closed
 * face returned to, no press on the landing of the face the key opened. A
 * press that was not a key has no key to wait for, so one hold stands at a
 * time.
 */
export function dropThePressRepeatsOn(within: Node): void {
  handedOver?.();
  handedOver = dropThePressRepeatsWithin(within);
}
