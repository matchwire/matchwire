/**
 * The element that names the page a person is on: the id a landing named,
 * else the surface's `[data-landing]`, else its first `h1`; null when the
 * document has none of them. One resolver for every hand that puts focus on
 * the current place — the landing after a submission (`landing-focus.tsx`)
 * and an overlay closed with no door to return to
 * (`overlay-close-focus.ts`).
 */
export function resolveLandingTarget(doc: Document, targetId?: string): HTMLElement | null {
  if (targetId !== undefined) {
    const named = doc.getElementById(targetId);
    if (named instanceof HTMLElement) return named;
  }
  const marked = doc.querySelector("[data-landing]");
  if (marked instanceof HTMLElement) return marked;
  const heading = doc.querySelector("h1");
  return heading instanceof HTMLElement ? heading : null;
}

/**
 * Marks the navigation scrim as the focus sink it is. Focus held there is
 * focus nobody chose: a landing treats it like `body`
 * (`landing-focus.tsx`), and a face that appears while it holds focus
 * remembers no door (`overlay-close-focus.ts`).
 */
export const NAV_PROGRESS_FOCUS_SINK_ATTR = "data-nav-focus-sink";
