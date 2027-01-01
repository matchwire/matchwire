import type { ComponentProps } from "react";
import { cn, HELD_FACE } from "./cn";
import { useHeldField } from "./held-field";
import { CONTROL_CLASSES, controlBorder } from "./input";
import { useHydrated } from "./use-hydrated";

/**
 * The input half of the ARIA combobox pattern. This primitive owns the aria
 * wiring (`role`, `aria-expanded`, `aria-controls`, `aria-activedescendant`,
 * `aria-autocomplete`) so consumers outside `components/ui/` never hand-write
 * it (the primitive-sweep contract); the consumer keeps owning the listbox it
 * points at, the option ids, and the keyboard walk.
 *
 * A field that holds the focus when `disabled` arrives — the pick that
 * reached the consumer's cap, the word whose send is out — keeps it on the
 * held path (`held-field.ts`): no key but Tab reaches the consumer's walk,
 * and a paste is discarded with them.
 */
export type ComboboxInputProps = Omit<ComponentProps<"input">, "role" | "type"> & {
  /** Whether the controlled listbox currently offers options. */
  expanded: boolean;
  /** The controlled listbox element's id. */
  controls: string;
  /** The active option's id, when one is active. */
  activeDescendant?: string;
  /** Error-state border, mirroring `Input`'s `invalid` (a combobox can sit in a validated form field). */
  invalid?: boolean;
};

export function ComboboxInput({
  expanded,
  controls,
  activeDescendant,
  invalid = false,
  className,
  disabled,
  readOnly,
  onFocus,
  onBlur,
  onKeyDown,
  onMouseDown,
  onPaste,
  ...props
}: ComboboxInputProps) {
  const ready = useHydrated();
  const heldField = useHeldField<HTMLInputElement>(
    disabled || (!ready && props.value !== undefined),
    {
      onFocus,
      onBlur,
      onKeyDown,
      onMouseDown,
    },
  );
  return (
    <input
      readOnly={heldField.held ? true : readOnly}
      onPaste={(event) => {
        // A read-only field still hears a paste, and the consumer may split
        // one into a batch.
        if (heldField.held) event.preventDefault();
        else onPaste?.(event);
      }}
      type="search"
      role="combobox"
      aria-expanded={expanded}
      aria-controls={controls}
      aria-activedescendant={activeDescendant}
      aria-autocomplete="list"
      aria-invalid={invalid === true ? true : undefined}
      autoComplete="off"
      className={cn(CONTROL_CLASSES, controlBorder(invalid), HELD_FACE, className)}
      {...props}
      {...heldField.props}
    />
  );
}
