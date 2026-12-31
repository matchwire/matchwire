/**
 * The free-text Enter guard prevents an IME confirmation Enter from posting
 * the interpretation action. The component owns the small amount of state;
 * this pure decision function covers both browser shapes:
 *
 * - Chrome and Firefox fire the confirming Enter's `keydown` during composition
 *   (`isComposing === true`, `keyCode === 229`) and before `compositionend`.
 * - Safari may fire `compositionend` first, then deliver the confirming Enter
 *   with `isComposing === false`. The only distinction from a real submit is
 *   its proximity to composition end, so the guard also swallows an Enter
 *   within {@link COMPOSITION_END_GUARD_MS}. A deliberate second Enter arrives
 *   much later.
 */

/** How long after `compositionend` an Enter still reads as the IME commit. */
export const COMPOSITION_END_GUARD_MS = 30;

/** The legacy `keyCode` browsers report for a key the IME consumed. */
const IME_PROCESSED_KEY_CODE = 229;

/** The keydown facts the guard reads (a React KeyboardEvent projection). */
export interface EnterKeyFacts {
  key: string;
  /** `KeyboardEvent.isComposing` (nativeEvent). */
  isComposing: boolean;
  /** Legacy `keyCode`; 229 = IME-processed key (nativeEvent). */
  keyCode: number;
  /** Event timestamp in the same clock as `lastCompositionEndAt`. */
  at: number;
}

/**
 * True when this Enter keydown is an IME commit and the form submit must be
 * blocked. Non-Enter keys are never blocked. `lastCompositionEndAt` is
 * `null` until the input's first `compositionend`.
 */
export function isImeCommitEnter(
  event: EnterKeyFacts,
  lastCompositionEndAt: number | null,
): boolean {
  if (event.key !== "Enter") return false;
  if (
    // Chrome: confirmation Enter during composition
    event.isComposing ||
    // IME-processed key (either engine)
    event.keyCode === IME_PROCESSED_KEY_CODE ||
    // Safari: confirmation Enter immediately after compositionend
    (lastCompositionEndAt !== null && event.at - lastCompositionEndAt < COMPOSITION_END_GUARD_MS)
  )
    return true;
  return false;
}
