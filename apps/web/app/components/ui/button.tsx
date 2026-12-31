import { cva, type VariantProps } from "class-variance-authority";
import type { ComponentProps } from "react";
import { Link } from "react-router";
import { cn, FOCUS_RING, HELD_FACE } from "./cn";
import { useHeldPress } from "./held-press";
import { Spinner } from "./icons";

/**
 * Encodes the amber constraint: a Button can render amber only through
 * `intent="human-decision"`, for a primary human-decision action. This is one
 * of the primitives allowlisted by `design:check`; routes must opt in through
 * the prop. Classes are exported so tests can assert them without spelling
 * amber tokens outside allowlisted files.
 */
export const AMBER_BUTTON_CLASSES = ["border-amber", "bg-amber-tint"] as const;

/**
 * The button FACE for a non-button element: a document-navigation `<a>`
 * (a resource-route download) joins the row-item verb grammar while keeping
 * native navigation semantics. Behavior (type, busy) stays
 * `Button`'s own.
 */
export const buttonVariants = cva(
  cn(
    "coarse-hit-height inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-input border font-sans transition motion-reduce:transition-none",
    "disabled:cursor-not-allowed disabled:opacity-50",
    // The face of a hand whose own send is in flight (see `Button`).
    HELD_FACE,
    FOCUS_RING,
  ),
  {
    variants: {
      variant: {
        solid: "border-wire-solid bg-wire-solid font-semibold text-wire-on-solid hover:opacity-90",
        outline: "border-border bg-surface text-fg hover:bg-ink-tint",
        ghost: "border-transparent bg-transparent text-fg hover:bg-ink-tint",
        // §4: the error fill for confirming a destructive action — the
        // measured error-text on error-tint pair (5.18:1 / 6.44:1).
        danger: "border-error-text bg-error-tint text-error-text",
      },
      size: {
        xs: "px-2.5 py-0.5 text-sub leading-control",
        sm: "px-3.5 py-1.5 text-meta leading-control",
        md: "px-3.5 py-1.5 text-meta leading-control",
        // A button beside an Input/Select in one row is that field's height
        // (README §8), so the row keeps ONE control height whatever the
        // button says. The field's text size names the height: `control`
        // beside a body-size field, and `control-compact` beside a compact
        // one — there the button's own meta-step text gives the same
        // em-based height as the field's. The height is a floor: a label the
        // row folds onto two lines grows the button instead of leaving it.
        control: "min-h-control-body px-3.5 py-1.5 text-meta leading-control",
        "control-compact": "min-h-control px-3.5 py-1.5 text-meta leading-control",
      },
      intent: {
        default: "",
        "human-decision": "",
      },
    },
    compoundVariants: [
      // Human decision: amber-tint face, amber border, and foreground text
      // (measured contrast 15.14:1). This only replaces variant colors and
      // replaces the variant's colors, keeps its geometry.
      { intent: "human-decision", className: [...AMBER_BUTTON_CLASSES, "text-fg"].join(" ") },
    ],
    defaultVariants: { variant: "outline", size: "md", intent: "default" },
  },
);

export type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    /**
     * In-flight fetcher state: `aria-busy="true"` plus a leading Spinner.
     * Independent of `disabled` — resubmission control stays the caller's
     * fetcher design. Given together with `disabled`, the Button keeps the
     * focus and discards the presses itself (see `Button`).
     */
    busy?: boolean;
    /**
     * Given together with `disabled`: the hand a person pressed and still
     * stands on, unavailable now that its send is over or now that its press
     * reached the end of a walk (a Previous / Next step). It keeps the focus
     * and discards the presses as the spinning hand does, without the
     * Spinner. The caller says how long — until the person moves the focus.
     * The same serves a hand that held the focus when another hand's send
     * closed it.
     */
    keepsFocus?: boolean;
  };

/**
 * `busy` with `disabled` is the hand whose own send is in flight. The browser
 * takes the focus off a button the moment it gets the `disabled` attribute and
 * never gives it back, so the person who pressed with the keyboard would lose
 * their place. That hand is drawn unavailable (`aria-disabled`, the same dim
 * face) and keeps the focus, and the Button itself discards every press on it
 * (`useHeldPress`, shared with `Switch`).
 * `keepsFocus` with `disabled` is the same hand after its send, or a step
 * pressed into the end of its walk: no Spinner, the same face, the focus
 * still on it. `disabled` alone stays the native attribute.
 */
export function Button({
  className,
  variant,
  size,
  intent,
  type,
  busy,
  keepsFocus,
  onKeyDown,
  onKeyUp,
  children,
  ...props
}: ButtonProps) {
  const held = (busy === true || keepsFocus === true) && props.disabled === true;
  const heldPress = useHeldPress(held, onKeyDown, onKeyUp);
  return (
    <button
      // Explicit by default: an unwired <button> must not submit a form.
      type={type ?? "button"}
      aria-busy={busy === true ? "true" : undefined}
      className={cn(buttonVariants({ variant, size, intent }), className)}
      {...props}
      {...heldPress}
    >
      {busy === true ? <Spinner /> : null}
      {children}
    </button>
  );
}

export type ButtonLinkProps = ComponentProps<typeof Link> & VariantProps<typeof buttonVariants>;

/**
 * A router `Link` wearing the Button face — the one route for a navigation
 * that sits in a button row (a card's Open door, the panel header's Expand),
 * so no surface hand-writes a solid or outline face on a raw anchor. A
 * separate export rather than `asChild`: `Button`'s `type`/`busy` have no
 * meaning on a link, and the split keeps the type from admitting them.
 */
export function ButtonLink({ className, variant, size, intent, ...props }: ButtonLinkProps) {
  return <Link className={cn(buttonVariants({ variant, size, intent }), className)} {...props} />;
}
