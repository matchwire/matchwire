import type { ReactNode } from "react";
import { cn } from "./cn";

/**
 * The column template of a heading/value pair list: three equal tracks, the
 * heading on the first and the value across the other two, with the heading's
 * track never narrower than its longest word. While every word fits its third
 * the tracks are the equal thirds of `grid-cols-3`; a word that does not fit
 * widens its own track instead of running into the value. The template is the
 * `pair` grid token in `app.css`.
 */
export const PAIR_COLUMNS_CLASSES = "grid-cols-pair";

/**
 * A pair list reads the width of the box it is PLACED in, never the
 * viewport's: a card beside a rail or inside a panel is narrow on a wide
 * screen. Under 24rem the pairs stack — heading over value — and from 24rem
 * the list is the two-column form.
 */
export const PAIR_LIST_CONTAINER_CLASSES = "@container";
export const PAIR_LIST_CLASSES = cn(
  "m-0 grid grid-cols-1 gap-y-3",
  "@sm:grid-cols-pair @sm:gap-x-4 @sm:gap-y-1.5",
);
export const PAIR_ROW_CLASSES = "grid gap-y-1 @sm:contents";
/** A heading wraps inside its box; a single word longer than the box breaks. */
export const PAIR_TERM_CLASSES = "min-w-0 wrap-break-word text-fg-muted text-sub @sm:col-span-1";
/** A value breaks anywhere: an address or a URL written without a break never leaves the list. */
export const PAIR_VALUE_CLASSES = "m-0 min-w-0 wrap-anywhere text-sub @sm:col-span-2";

/** The list of heading/value pairs: a `<dl>` inside the container it measures. */
export function PairList({ children }: { children: ReactNode }) {
  return (
    <div className={PAIR_LIST_CONTAINER_CLASSES}>
      <dl className={PAIR_LIST_CLASSES}>{children}</dl>
    </div>
  );
}

/** One pair. `blank` draws the value in the faint tone a pair left unstated wears. */
export function Pair({
  term,
  blank = false,
  testId,
  children,
}: {
  term: ReactNode;
  blank?: boolean;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <div className={PAIR_ROW_CLASSES}>
      <dt className={PAIR_TERM_CLASSES}>{term}</dt>
      <dd
        className={cn(PAIR_VALUE_CLASSES, blank ? "text-fg-faint" : "text-fg")}
        data-testid={testId}
      >
        {children}
      </dd>
    </div>
  );
}
