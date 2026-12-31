/**
 * The beat an overlay's focus waits before it moves. Its own module, so a
 * hand that only needs the beat (`overlay-close-focus.ts`,
 * `answer-leave-focus.ts`) does not carry the opening focus's resolver with it.
 */

/**
 * The deferral: one animation frame, then one macrotask. The lowest rung of
 * the experiment ladder (synchronous → rAF → rAF + setTimeout(0) → container
 * then target) that Safari's VoiceOver announced, measured on `/org/members`
 * Invite: synchronous and rAF alone left the cursor on the button in
 * every trial (3 of 3 for rAF), rAF + setTimeout(0) read the dialog's name
 * and the destination in every trial. The frame lets the
 * face paint; the task after it is when WebKit has posted the new subtree's
 * accessibility objects, so the focus notification finds one. The root is
 * not the portal but "focus moved onto a freshly inserted node in the
 * activation's own task", so the inline `Confirm` moves onto its armed face's
 * cancel, and back onto its remounted trigger, through this same constant
 * (D-246). The beat ends on the document it began on: the task half is not
 * the page's clock, so it can fire after that document is gone, and then it
 * runs nothing. Returns the cancel.
 */
export const OVERLAY_OPEN_FOCUS_DELAY = (run: () => void): (() => void) => {
  const armedOn = document;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const frame = requestAnimationFrame(() => {
    timer = setTimeout(() => {
      if (globalThis.document === armedOn) run();
    }, 0);
  });
  return () => {
    cancelAnimationFrame(frame);
    if (timer !== undefined) clearTimeout(timer);
  };
};
