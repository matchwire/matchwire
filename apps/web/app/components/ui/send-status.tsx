import { type ReactNode, useCallback, useState } from "react";

/**
 * A standing sr-only `role="status"` region that reads one sentence per
 * announcement (D-210, D-247): assistive technology registers a live region
 * when it MOUNTS, so the region is always in the tree, and every announcement
 * re-mounts its `<span>` under a new key so the same sentence twice is still a
 * DOM addition the reader speaks. `clear` empties the text without speaking —
 * for the moment a failure's own `role="alert"` takes over the telling.
 *
 * The home of the sentences a verb says to the ear only (§8 inline progress): a verb
 * whose result appears at the gesture point (the reply's bubble) fires no
 * Toast, and this region carries the same change as Sending then
 * Sent. Failures stay on the existing `Field` / `Banner` alerts.
 */
export function useSendAnnouncer(testId: string): {
  announce: (text: string) => void;
  clear: () => void;
  region: ReactNode;
} {
  const [announcement, setAnnouncement] = useState({ text: "", nonce: 0 });
  const announce = useCallback((text: string) => {
    setAnnouncement((current) => ({ text, nonce: current.nonce + 1 }));
  }, []);
  // The nonce stays: an empty span is nothing to speak, and the next
  // announcement still lands on a fresh key.
  const clear = useCallback(() => {
    setAnnouncement((current) => (current.text === "" ? current : { ...current, text: "" }));
  }, []);
  const region = (
    <div
      role="status"
      aria-live="polite"
      aria-atomic="true"
      className="sr-only"
      data-testid={testId}
    >
      <span key={announcement.nonce}>{announcement.text}</span>
    </div>
  );
  return { announce, clear, region };
}
