import type { ReactNode } from "react";
import { cn, FOCUS_RING } from "./cn";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

/**
 * A chip that carries an explanation: pressing it — a tap, a click, Enter or
 * Space — opens the explanation in a `Popover` beside it; a press outside or
 * Escape closes it, and Escape leaves focus on the chip (D-327). Hover and
 * focus alone open nothing: a face that opens only on hover or focus never
 * reaches a finger.
 *
 * The button is the finger's target and the chip's face is a span inside it
 * (D-207, the `RefChip` form): under a coarse pointer `.coarse-hit-target`
 * grows the button to 44×44 CSS px with the face centred, and under a fine
 * pointer the button has no padding, border or min-size, so its box IS the
 * face's box. In a row the button never shrinks: narrower than its face, the
 * face would leave it (the coarse floor replaces a flex item's own) or fold
 * (D-351). The accessible name is the face's own words, and `data-testid`
 * sits on the button.
 *
 * The explanation is prose with nothing to operate, so focus stays on the chip
 * while it is open (the role help's posture, D-168): Radix's default would
 * move it into a face that holds no tabbable. A chip with nothing to explain
 * is not this part — it stays a plain span outside the tab order.
 */
export function ExplainChip({
  explanation,
  label,
  testId,
  children,
}: {
  /** The sentence the press opens. */
  explanation: ReactNode;
  /** The chip's visible words: the name of the opened face. */
  label: string;
  testId?: string;
  /** The chip's face — a span with its own look; the button around it draws nothing. */
  children: ReactNode;
}) {
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid={testId}
          className={cn(
            "coarse-hit-target inline-flex shrink-0 cursor-pointer items-center justify-center rounded-full border-0 bg-transparent p-0 font-sans",
            FOCUS_RING,
          )}
        >
          {children}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="bottom"
        align="start"
        collisionPadding={16}
        // Radix gives the face `role="dialog"`; its name is the chip's words.
        aria-label={label}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
        }}
        className="w-max max-w-(--radix-popover-content-available-width) px-2.5 py-1 text-left font-normal text-sub"
        data-testid={testId === undefined ? undefined : `${testId}-explanation`}
      >
        {/* Two width ceilings: the Radix variable is the room the viewport
            leaves, the inner cap the reading width. */}
        <span className="wrap-anywhere block max-w-xs">{explanation}</span>
      </PopoverContent>
    </Popover>
  );
}
