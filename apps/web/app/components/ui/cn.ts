import { type ClassValue, clsx } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * tailwind-merge must learn the @theme vocabulary: the type-scale
 * steps (`text-body` …) are font sizes, not text colors — without this, a
 * `text-fg` + `text-body` pair would wrongly collapse to one class — and
 * `rounded-card` / `rounded-input` are the two §2 radius bands.
 */
const twMerge = extendTailwindMerge({
  extend: {
    theme: {
      text: ["legend", "sub", "meta", "body", "title", "section", "page", "stat"],
      radius: ["card", "input"],
    },
  },
});

/** Compose class names: clsx conditionals + Tailwind conflict resolution. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

/**
 * §12 focus ring — the one visible-focus form every interactive primitive
 * uses. The bg-colored inner ring separates the outer wire outline from a
 * solid wire face, while the outline stays visible on light and dark surfaces.
 * Neither layer changes layout and both appear only for keyboard focus.
 */
export const FOCUS_RING =
  "focus-visible:ring-2 focus-visible:ring-bg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-wire";

/**
 * The face of a hand or a field that is unavailable yet keeps the focus
 * (`aria-disabled` on `Button`, `Switch`, `Input`, `Select` and the boxes of
 * `OtpInput`): dimmed to 50% with its ring. Opacity dims the
 * ring too, so the ring is drawn in `fg` — the one token that, halved against
 * the surface, still clears 3:1 on light and dark — where a `wire` ring would
 * fall to about 2:1. The colour and the dimming are one pair: keep them
 * together. Its selector outranks `FOCUS_RING`'s whatever the class order.
 */
export const HELD_FACE =
  "aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:focus-visible:outline-fg";

/**
 * §12 standalone text link — the face AND the hit box of a text link that
 * stands alone on its line (a breadcrumb, a back link, a "see all", a door,
 * a row that is one link, a contact). The `inline-link` utility draws the
 * face; `.coarse-hit-target` grows the box to 44×44 under a coarse pointer,
 * and that min-size only takes on a box, so the link is `inline-flex` — the
 * text keeps its baseline, the underline its place, the fine look its line.
 * Never for a link inside running text: an inline-flex box cannot wrap with
 * the sentence around it, and WCAG 2.5.8 exempts that link anyway (D-212).
 */
export const STANDALONE_LINK_CLASSES = cn(
  "inline-link coarse-hit-target inline-flex items-center rounded-input",
  FOCUS_RING,
);
