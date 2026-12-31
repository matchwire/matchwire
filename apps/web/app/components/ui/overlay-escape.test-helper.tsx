import { act, type ReactNode } from "react";
import { SAME_PRESS_WINDOW_MS } from "./overlay-escape";
import { type ToastOptions, Toaster, toast } from "./toast";

/**
 * The one `<Toaster />` beside a page under test, for `mountTriggerlessPage`'s
 * `around`. The page comes first, as in the root layout.
 */
export function withToaster(page: ReactNode): ReactNode {
  return (
    <>
      {page}
      <Toaster />
    </>
  );
}

/** Fire a toast and let Radix re-rank its layers, so the toast owns Escape. */
export async function fireToast(options: ToastOptions): Promise<void> {
  await act(async () => {
    toast(options);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

/** The titles of the toasts on screen, oldest first. */
export function toastTitles(): string[] {
  return [...document.body.querySelectorAll("ol [data-testid='toast']")].map(
    (node) => node.querySelector("[class*='font-semibold']")?.textContent ?? "",
  );
}

/**
 * Empty the module-level store through each toast's own close, so a toast
 * left by one test is not on screen in the next. Call it while the Toaster
 * is still mounted.
 */
export function closeEveryToast(): void {
  const closes = document.body.querySelectorAll<HTMLButtonElement>("[data-testid='toast-close']");
  for (const close of closes) act(() => close.click());
  if (document.body.querySelector("[data-testid='toast']") !== null) {
    throw new Error("a toast declined its own close");
  }
}

/** One Escape on whatever holds focus, as the keyboard sends it. */
export function pressEscapeOnFocus(init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    (document.activeElement ?? document.body).dispatchEvent(event);
  });
  return event;
}

/** The environment's own event clock: what a fresh event is stamped with now. */
const eventClock = (): number => new Event("clock").timeStamp;

/** `event` stamped with `timeStamp`, as the browser would have stamped it. */
function stamped<E extends Event>(event: E, timeStamp: number): E {
  Object.defineProperty(event, "timeStamp", { value: timeStamp });
  return event;
}

function escapeKey(
  type: "keydown" | "keyup",
  init: KeyboardEventInit,
  timeStamp: number,
): KeyboardEvent {
  return stamped(
    new KeyboardEvent(type, { key: "Escape", bubbles: true, cancelable: true, ...init }),
    timeStamp,
  );
}

/** How a real input method's one cancelling Escape reaches the page. */
export type ImeEscapeShape =
  /**
   * Chrome on macOS: the key during the composition (229, composing), the
   * composition's end, then — when the input method also issued a command —
   * the key again, unmarked (`keyup` and `keydown`, 27), stamped with the
   * same press time.
   */
  | "chrome"
  /** Safari on macOS: the composition's end first, then the key, unmarked. */
  | "safari";

/**
 * Send the one Escape that cancels a composition in the focused field, the
 * way a real input method does in `shape`, and return the unmarked
 * `keydown` that comes after `compositionend`. `code` is that key's
 * `keyCode` (Safari sends 229 when the input method says it used the key).
 * `stamp: "delivery"` stamps it after `compositionend` instead of with the
 * press time (a browser whose key time is not the OS's); `stamp:
 * "other-clock"` stamps it seconds before, as a key stamped on a different
 * clock from the composition would be; `lateByMs` delays
 * it by real time after `compositionend` (a resend that comes late).
 */
export async function pressImeEscape(
  shape: ImeEscapeShape,
  {
    code = 27,
    stamp = "press",
    lateByMs = 0,
  }: { code?: 27 | 229; stamp?: "press" | "delivery" | "other-clock"; lateByMs?: number } = {},
): Promise<KeyboardEvent> {
  const field = document.activeElement ?? document.body;
  const pressedAt = eventClock();
  const endedAt = pressedAt + 2;
  act(() => {
    if (shape === "chrome") {
      field.dispatchEvent(escapeKey("keydown", { keyCode: 229, isComposing: true }, pressedAt));
    }
    field.dispatchEvent(
      stamped(new CompositionEvent("compositionend", { bubbles: true, data: "" }), endedAt),
    );
  });
  if (lateByMs > 0) {
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, lateByMs));
    });
  }
  const keyAt = stamp === "press" ? pressedAt : stamp === "delivery" ? endedAt + 3 : endedAt - 5000;
  const unmarked = escapeKey("keydown", { keyCode: code }, keyAt);
  act(() => {
    if (shape === "chrome") field.dispatchEvent(escapeKey("keyup", { keyCode: 27 }, keyAt));
    field.dispatchEvent(unmarked);
  });
  return unmarked;
}

/**
 * A composition ended by Enter in the focused field (Chrome's shape: the
 * key during the composition, then its end), with no unmarked key after it.
 */
export function confirmComposition(): void {
  const field = document.activeElement ?? document.body;
  const pressedAt = eventClock();
  act(() => {
    field.dispatchEvent(
      stamped(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 229,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        }),
        pressedAt,
      ),
    );
    field.dispatchEvent(
      stamped(
        new CompositionEvent("compositionend", { bubbles: true, data: "text" }),
        pressedAt + 2,
      ),
    );
  });
}

/** Real time passing, longer than the same-press window. */
export async function waitPastSamePressWindow(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, SAME_PRESS_WINDOW_MS + 50));
  });
}
