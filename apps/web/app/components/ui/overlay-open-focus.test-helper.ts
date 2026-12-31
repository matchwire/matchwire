import { act } from "react";

/**
 * Spend the opening-focus deferral of `overlay-open-focus.ts` inside `act`:
 * one animation frame, then one macrotask. Tests assert "still on the
 * trigger" before this and "on the destination" after it.
 */
export async function settleOverlayOpenFocus(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * Spend what a returned focus waits for (mutation records, the beat, a folded
 * `Confirm`'s task); after an unmount too, or a watch takes the next test's heading.
 */
export async function settleReturnedFocus(): Promise<void> {
  await act(async () => {});
  await settleOverlayOpenFocus();
  await act(async () => {
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
  });
}

/**
 * Make a press and read what stands before its beat, with the beat's frame
 * held until the read is made: a press takes real time to return, and on a
 * busy machine the frame and the task after it run inside it, so a read on
 * the next line finds the focus already at its destination. A frame that
 * comes due while held runs when the read is done, unless it was cancelled;
 * the caller then spends the beat as it did before.
 */
export async function readBeforeOverlayOpenFocus(
  press: () => Promise<unknown>,
  read: () => void,
): Promise<void> {
  const request = globalThis.requestAnimationFrame;
  const cancel = globalThis.cancelAnimationFrame;
  const due = new Map<number, () => void>();
  let holding = true;
  globalThis.requestAnimationFrame = (frame) => {
    const id = request((time) => {
      if (holding) due.set(id, () => frame(time));
      else frame(time);
    });
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    due.delete(id);
    cancel(id);
  };
  try {
    await press();
    read();
  } finally {
    holding = false;
    globalThis.requestAnimationFrame = request;
    globalThis.cancelAnimationFrame = cancel;
    for (const frame of due.values()) frame();
  }
}
