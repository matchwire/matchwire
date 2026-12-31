/**
 * Whether a person cannot press this control. A control that sits out a send
 * carries the native `disabled`; the hand whose own send is in flight carries
 * `aria-disabled` instead, so the focus stays on it (`Button`). A test that
 * says "cannot be pressed" reads both through this one reader, and the shape
 * of each is pinned once, beside `Button` and beside the held field
 * (`held-field.interaction.test.tsx`). `aria-disabled` counts only on a
 * button that says its send is out (`aria-busy`: a spinning `Button`, a
 * pressed `Switch`) and on the field or select that holds the focus (the
 * shared `Input`, `Select` and `OtpInput` keep the focused field focusable
 * while it sits out, and discard what would change or send it; an input
 * counts only when it is also `readOnly`, and no checkbox or radio goes
 * through `Input`): any other field, select or hand is unpressable by the
 * native attribute alone. The one hand outside this reader is a hand that
 * keeps the focus after its send, or after its press reached the end of a
 * walk (a Previous / Next step) (`keepsFocus`): `aria-disabled` with no spinner,
 * which reads as pressable here, so its tests read the attributes themselves.
 */
export function unpressable(element: Element | null | undefined): boolean {
  if (element === null || element === undefined) {
    throw new Error("unpressable: no element to read");
  }
  return (
    (element as Partial<HTMLButtonElement>).disabled === true ||
    (element.getAttribute("aria-disabled") === "true" &&
      (element.tagName === "BUTTON"
        ? element.getAttribute("aria-busy") === "true"
        : (element.tagName === "SELECT" ||
            (element.tagName === "INPUT" && (element as HTMLInputElement).readOnly)) &&
          element.ownerDocument.activeElement === element))
  );
}
