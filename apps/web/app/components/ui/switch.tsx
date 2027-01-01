import { type ComponentProps, useId } from "react";
import { cn, FOCUS_RING, HELD_FACE } from "./cn";
import { useHeldPress } from "./held-press";
import { useHydrated } from "./use-hydrated";

/**
 * §8 `Switch` — the ON/OFF toggle for a standing setting that acts on its own (pausing an `auto`
 * condition rule). A button with `role="switch"` + `aria-checked`, styled with tokens only: the track is
 * `wire-solid` when on and `ink-tint` when off (state never rides color alone — the thumb position moves),
 * the thumb sits at the flex start/end per state, the track color transitions `motion-reduce`-aware,
 * and focus wears the one §12 ring.
 *
 * The finger's target is a wordless `<label htmlFor>` around the track (D-064): on a coarse pointer
 * `.coarse-hit-target` grows the label to 44×44 CSS px and the browser's label activation forwards a
 * tap in the label's margin to the button exactly once, while the track stays 36×20 centred inside so
 * the look never changes; on a fine pointer the label has no min-size and its box IS the track's box.
 * The label carries no text — the accessible name still comes from the caller's `aria-label` /
 * `aria-labelledby` — and focus stays on the button. `className` and every other prop land on the
 * button; `data-testid` stays on the button and the label derives `<testid>-target`.
 *
 * `busy` with `disabled` is the switch a person pressed while its own send is in flight: it wears
 * the same dim face through `aria-disabled` with `aria-busy`, keeps the focus, and discards every
 * press — the one its label forwards included — the way `Button` does (`useHeldPress`). The thumb
 * still moves only once the save is through. `disabled` alone stays the native attribute, and `busy`
 * alone says nothing.
 *
 * Given a `name`, the switch is a field of its form rather than a hand that acts on its own
 * (the SMS number's also use as a contact number): a native checkbox with `role="switch"`
 * sends the name with
 * the value `on` while on and nothing while off, and flips without JavaScript too. The look is the same
 * — the checkbox lies transparent over the same track and thumb, and the track draws from the
 * checkbox's own state (`peer-checked`, `peer-focus-visible`, `peer-disabled`), so a page that has not
 * run its script still shows a press. The caller still owns `checked` and hears each flip through
 * `onCheckedChange`; Enter flips it as it flips the button, rather than sending the form. A field
 * sends with its form, so it takes no `busy`.
 */
const TRACK_CLASSES = cn(
  "inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border border-border-soft px-0.5 transition-colors motion-reduce:transition-none disabled:cursor-not-allowed disabled:opacity-50",
  HELD_FACE,
  FOCUS_RING,
);

const THUMB_CLASSES = "pointer-events-none block size-4 rounded-full bg-surface shadow-card";

const TARGET_CLASSES = "coarse-hit-target inline-flex shrink-0 items-center justify-center";

/** The switch that acts on its own: a button. */
export type ButtonSwitchProps = Omit<
  ComponentProps<"button">,
  "type" | "role" | "children" | "name"
> & {
  /** The switch state — the caller owns it (a fetcher round-trip, never local truth). */
  checked: boolean;
  /** Lands on the button; the wrapping label derives `<value>-target` from it. */
  "data-testid"?: string;
  /** Given together with `disabled`: this switch's own send is in flight (see `Switch`). */
  busy?: boolean;
  name?: undefined;
};

/** The switch that sends with its form: a native checkbox under `name` (see `Switch`). */
export type FieldSwitchProps = Omit<
  ComponentProps<"input">,
  "type" | "role" | "children" | "checked" | "defaultChecked" | "onChange" | "value"
> & {
  /** The form field the switch sends while on, with the value `on`. */
  name: string;
  /** The switch state — the caller owns it. */
  checked: boolean;
  /** Each flip, with the state it flipped to. */
  onCheckedChange: (checked: boolean) => void;
  /** Lands on the checkbox; the wrapping label derives `<value>-target` from it. */
  "data-testid"?: string;
};

export type SwitchProps = ButtonSwitchProps | FieldSwitchProps;

export function Switch(props: SwitchProps) {
  return props.name === undefined ? <ButtonSwitch {...props} /> : <FieldSwitch {...props} />;
}

/**
 * The track of the field switch, drawn from the checkbox before it (`peer`):
 * the same box, colors, thumb positions, ring and dim face as the button's.
 */
const FIELD_TRACK_CLASSES =
  "inline-flex h-5 w-9 shrink-0 items-center justify-start rounded-full border border-border-soft bg-ink-tint px-0.5 transition-colors motion-reduce:transition-none peer-checked:justify-end peer-checked:bg-wire-solid peer-disabled:opacity-50 peer-focus-visible:ring-2 peer-focus-visible:ring-bg peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-wire";

/** The checkbox itself: transparent, over the whole track, so a press and the focus land on it. */
const FIELD_INPUT_CLASSES =
  "peer absolute inset-0 m-0 size-full cursor-pointer appearance-none opacity-0 disabled:cursor-not-allowed";

function FieldSwitch({
  checked,
  onCheckedChange,
  className,
  id,
  "data-testid": testId,
  onKeyDown,
  ...props
}: FieldSwitchProps) {
  const generatedId = useId();
  const switchId = id ?? generatedId;
  return (
    <label
      htmlFor={switchId}
      className={TARGET_CLASSES}
      data-testid={testId === undefined ? undefined : `${testId}-target`}
    >
      <span className={cn("relative inline-flex shrink-0", className)}>
        <input
          type="checkbox"
          // biome-ignore lint/a11y/useAriaPropsForRole: a native checkbox carries its own checked state, which the switch role reads; an `aria-checked` drawn by the server would go stale on a flip made without JavaScript, and ARIA in HTML forbids it on a checkbox.
          role="switch"
          id={switchId}
          checked={checked}
          onChange={(event) => onCheckedChange(event.currentTarget.checked)}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            // Enter flips it, as on the button: a checkbox's own Enter sends its
            // form, which would send the number before the switch could be
            // turned off. Without script Enter still sends, the browser's way.
            if (event.key !== "Enter" || event.defaultPrevented) return;
            event.preventDefault();
            if (!event.currentTarget.disabled) onCheckedChange(!checked);
          }}
          className={FIELD_INPUT_CLASSES}
          data-testid={testId}
          {...props}
        />
        <span aria-hidden="true" className={FIELD_TRACK_CLASSES}>
          <span className={THUMB_CLASSES} />
        </span>
      </span>
    </label>
  );
}

function ButtonSwitch({
  checked,
  className,
  id,
  "data-testid": testId,
  busy,
  onKeyDown,
  onKeyUp,
  ...props
}: ButtonSwitchProps) {
  const ready = useHydrated();
  const held = ready && busy === true && props.disabled === true;
  const heldPress = useHeldPress(held, onKeyDown, onKeyUp);
  const generatedId = useId();
  const switchId = id ?? generatedId;
  return (
    <label
      htmlFor={switchId}
      className={TARGET_CLASSES}
      data-testid={testId === undefined ? undefined : `${testId}-target`}
    >
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-busy={held ? "true" : undefined}
        id={switchId}
        className={cn(TRACK_CLASSES, checked ? "bg-wire-solid" : "bg-ink-tint", className)}
        data-testid={testId}
        {...props}
        disabled={!ready || props.disabled}
        {...heldPress}
      >
        {/* The thumb sits at the flex start/end — position, not color, carries the state (§5). */}
        <span className={cn(THUMB_CLASSES, checked ? "ml-auto" : "mr-auto")} />
      </button>
    </label>
  );
}
