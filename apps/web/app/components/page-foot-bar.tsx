import { type ReactNode, useEffect, useLayoutEffect, useRef } from "react";
import { usePageBarHeight } from "../lib/use-page-bar-height";

/**
 * The bar at the foot of a page that is walked from its top to its bottom —
 * the onboarding steps and the two `ready` pages: a note at the left, the
 * page's one way on at the right, and, when the page has one, a notice above
 * both. On a viewport at least 30rem high it is pinned to the bottom edge; on
 * a lower one it stands at the end of the page and scrolls with it
 * (`page-foot-bar` in `app.css`, D-367).
 *
 * A notice that appears takes its height above the button. Pinned, the bar
 * grows upward and the button stays where it was pressed. Not pinned, the
 * notice pushes the button down and off the screen, so the button is brought
 * back into view the nearest way, once, when the notice appears: the person
 * who pressed it reads the notice and the button on one screen. The button is
 * the one the keyboard is on, or else the one that sent the bar's form — a
 * browser that does not move the focus to a pressed button still names it as
 * the form's submitter. Nothing moves the focus, and nothing scrolls when the
 * button is already in view, which is every time the bar is pinned.
 */
export function PageFootBar({
  notice = null,
  "data-testid": testId,
  children,
}: {
  /** The page's notice for a send from this bar; `null` while there is none. */
  notice?: ReactNode | null;
  "data-testid": string;
  children: ReactNode;
}) {
  const bar = useRef<HTMLDivElement>(null);
  const sender = useRef<HTMLElement | null>(null);
  const noticed = notice !== null;
  usePageBarHeight(bar, "bottom");

  useEffect(() => {
    const el = bar.current;
    if (el === null) return;
    const remember = (event: SubmitEvent) => {
      sender.current = event.submitter;
    };
    el.addEventListener("submit", remember);
    return () => el.removeEventListener("submit", remember);
  }, []);

  useLayoutEffect(() => {
    const el = bar.current;
    if (!noticed || el === null) return;
    const focused = document.activeElement;
    const hand = focused !== el && el.contains(focused) ? focused : sender.current;
    if (hand !== null && el.contains(hand)) hand.scrollIntoView({ block: "nearest" });
    // One press, one notice: a later notice for another hand's send finds no sender.
    sender.current = null;
  }, [noticed]);

  return (
    <div
      ref={bar}
      className="page-foot-bar z-10 mt-5 flex w-full flex-wrap items-center gap-4 border-border-soft border-t bg-surface px-6 py-3"
      data-testid={testId}
    >
      {notice}
      {children}
    </div>
  );
}
