import { useId } from "react";
import { Switch } from "./ui/switch";

/**
 * One policy row: the name on the left, the §8 Switch on the right (the
 * delegation ledger's row, D-143; no state word beside the thumb, the job
 * conditions' posture, D-067). `checked` is the loader value, revalidated
 * after a completed save and never flipped optimistically, so a refused save
 * (a typed 400, which skips revalidation) leaves the thumb where the stored
 * value is. The accessible name is the visible label via `aria-labelledby`;
 * the coarse-pointer target is the Switch's own wordless label, reachable as
 * `<testId>-switch-target`. The one home of the row's shape (D-170): the
 * authentication tab's own policy card and the fragment a module puts beside
 * it draw the same row from here. A caller that puts a consequence sentence
 * under the row (the 2FA requirement's, D-258) hands its id(s) as
 * `describedBy`, so the switch's reading follows its name with the
 * consequence; a row without one carries no `aria-describedby`.
 */
export function PolicySwitchRow({
  label,
  checked,
  disabled,
  busy,
  onToggle,
  testId,
  describedBy,
}: {
  label: string;
  checked: boolean;
  disabled: boolean;
  /** With `disabled`: this row's own send is in flight, and its switch keeps the focus. */
  busy?: boolean;
  onToggle: (next: boolean) => void;
  testId: string;
  /** Space-separated ids of the sentence(s) under the row, if any. */
  describedBy?: string;
}) {
  const labelId = useId();
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
      <span id={labelId} className="text-body text-fg" data-testid={`${testId}-label`}>
        {label}
      </span>
      <Switch
        checked={checked}
        busy={busy}
        disabled={disabled}
        aria-labelledby={labelId}
        aria-describedby={describedBy}
        onClick={() => onToggle(!checked)}
        data-testid={`${testId}-switch`}
      />
    </div>
  );
}
