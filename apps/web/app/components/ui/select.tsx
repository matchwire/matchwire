import type { ComponentProps } from "react";
import { cn, FOCUS_RING, HELD_FACE } from "./cn";
import { useHeldField } from "./held-field";
import { ChevronDownIcon } from "./icons";
import { controlBorder, useFieldWiring } from "./input";
import { useHydrated } from "./use-hydrated";

export type SelectProps = ComponentProps<"select"> & {
  invalid?: boolean;
  variant?: "default" | "compact";
  /**
   * Keep the closed select one line at the exact control height, cutting what
   * the line cannot hold. Only for a select that takes its width from its own
   * longest option, so nothing is ever cut — the year and the month (D-328).
   */
  oneLine?: boolean;
  /**
   * `"body"` gives a `compact` select the height of a body-size field, for a
   * row it shares with one (README §8); its text stays at the meta step.
   * Other variants ignore it — `default` already has that height.
   */
  rowHeight?: "body";
};

/**
 * The control height as two spellings: the floor a select wears and the
 * exact one a `oneLine` select wears. `own` follows the select's text size;
 * `body` is the body-size field's height whatever the text size.
 */
const HEIGHTS = {
  own: { exact: "h-control", floor: "min-h-control" },
  body: { exact: "h-control-body", floor: "min-h-control-body" },
} as const;

/**
 * The folding shape, every select's own unless it asks for `oneLine` (D-332,
 * D-381): the control height becomes the floor and the
 * text may wrap, so an option one line holds is drawn as one line draws it
 * and one it does not hold takes the lines it needs — a word no line can hold
 * breaks by the document's own `overflow-wrap`. Whether a closed select wraps
 * its text is the engine's. Chromium's stylesheet gives a select
 * `white-space: pre` and its inner box inherits the author's value, so it
 * folds: measured. Firefox's gives it `white-space: nowrap !important`, so
 * there the option is expected to be cut as one line cuts it, at the same
 * height: read from its stylesheet, not run. Safari and iOS are not verified
 * either way (D-332). Nothing else about the control changes — `appearance`,
 * width, padding and arrow are shared.
 */
const folded = (floor: string) => `h-auto ${floor} whitespace-normal`;

const selectClasses = (oneLine: boolean, height: keyof typeof HEIGHTS) =>
  cn(
    "coarse-hit-target peer block",
    // `oneLine`: one line at the control height, what it cannot hold is cut.
    oneLine ? HEIGHTS[height].exact : folded(HEIGHTS[height].floor),
    "w-full appearance-none rounded-input border bg-surface py-control-y pr-8 pl-2.5 text-fg",
    "disabled:cursor-not-allowed disabled:opacity-50",
    FOCUS_RING,
  );

/**
 * Native `<select>` retokenized (design §8): the shared control skin plus an
 * explicit height so it stays flush with the `Input` variant beside it (both
 * grow to 44 under a coarse pointer, D-211), and
 * `appearance-none` + `ChevronDownIcon` in place of the platform arrow. The
 * element stays native — platform pickers and `selectOption()` keep working.
 * That height is a floor: the closed select grows past it for a chosen option
 * one line cannot hold, and the arrow stays at the middle of the grown select.
 * `className` lands on the wrapper (layout only); the widths mirror the
 * pre-wrapper variants: default fills its container, compact is intrinsic in
 * flex rows.
 */
export function Select({
  className,
  invalid: invalidProp,
  variant = "default",
  oneLine = false,
  rowHeight,
  children,
  "aria-describedby": describedByProp,
  disabled,
  onFocus,
  onBlur,
  onKeyDown,
  onMouseDown,
  ...props
}: SelectProps) {
  const { invalid, describedBy } = useFieldWiring(invalidProp, describedByProp);
  const ready = useHydrated();
  const heldField = useHeldField<HTMLSelectElement>(
    disabled || (!ready && !props.name && props.value !== undefined),
    {
      onFocus,
      onBlur,
      onKeyDown,
      onMouseDown,
    },
  );
  return (
    <span className={cn("relative block max-w-full", variant !== "compact" && "w-full", className)}>
      <select
        aria-invalid={invalid === true ? true : undefined}
        aria-describedby={describedBy}
        className={cn(
          selectClasses(oneLine, variant === "compact" && rowHeight === "body" ? "body" : "own"),
          variant === "compact" ? "text-meta" : "text-body",
          controlBorder(invalid),
          HELD_FACE,
        )}
        {...props}
        {...heldField.props}
      >
        {children}
      </select>
      <ChevronDownIcon className="-translate-y-1/2 pointer-events-none absolute top-1/2 right-2.5 text-fg-muted peer-disabled:opacity-50 peer-aria-disabled:opacity-50" />
    </span>
  );
}
