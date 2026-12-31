// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ButtonSwitchProps, Switch } from "./switch";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** One Switch, redrawn with new props on demand. */
function mount(initial: Partial<ButtonSwitchProps>) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const draw = (props: Partial<ButtonSwitchProps>) =>
    act(() => {
      root?.render(<Switch checked={false} aria-label="Use rule" data-testid="hand" {...props} />);
    });
  draw(initial);
  const hand = () => container?.querySelector("[data-testid='hand']") as HTMLButtonElement;
  const target = () => container?.querySelector("[data-testid='hand-target']") as HTMLLabelElement;
  return { draw, hand, target };
}

function enter(target: HTMLElement, type: "keydown" | "keyup", repeat = false): KeyboardEvent {
  const event = new KeyboardEvent(type, { key: "Enter", repeat, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("Switch: the switch whose own send is in flight", () => {
  it("busy with disabled is drawn unavailable without the native attribute, says it is busy, keeps the focus and wears the same dim face", () => {
    const { draw, hand } = mount({});
    const element = hand();
    element.focus();
    draw({ busy: true, disabled: true });

    expect(hand()).toBe(element);
    expect(element.disabled).toBe(false);
    expect(element.hasAttribute("disabled")).toBe(false);
    expect(element.getAttribute("aria-disabled")).toBe("true");
    expect(element.getAttribute("aria-busy")).toBe("true");
    expect(element.getAttribute("aria-checked")).toBe("false");
    expect(document.activeElement).toBe(element);
    const classes = element.className.split(" ");
    for (const face of ["opacity-50", "cursor-not-allowed"]) {
      expect(classes).toContain(`disabled:${face}`);
      expect(classes).toContain(`aria-disabled:${face}`);
    }
    // The dimmed ring keeps 3:1 only when drawn in fg (D-400).
    expect(classes).toContain("aria-disabled:focus-visible:outline-fg");

    // The save is through: the same element, the thumb moved, still holding the focus.
    draw({ checked: true });
    expect(hand()).toBe(element);
    expect(element.hasAttribute("aria-disabled")).toBe(false);
    expect(element.hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(element);
  });

  it("discards every press while its send is out — a click and the one its label forwards", () => {
    const onClick = vi.fn();
    const { draw, hand, target } = mount({ onClick });
    act(() => target().click());
    expect(onClick).toHaveBeenCalledTimes(1);

    draw({ onClick, busy: true, disabled: true });
    act(() => hand().click());
    act(() => target().click());
    expect(onClick).toHaveBeenCalledTimes(1);

    draw({ onClick });
    act(() => hand().click());
    expect(onClick).toHaveBeenCalledTimes(2);
  });

  it("a key held down across the send does not flip the switch again once it is back", () => {
    const { draw, hand } = mount({});
    const element = hand();
    expect(enter(element, "keydown").defaultPrevented).toBe(false);
    draw({ busy: true, disabled: true });
    expect(enter(element, "keydown", true).defaultPrevented).toBe(true);
    draw({ checked: true });
    expect(enter(element, "keydown", true).defaultPrevented).toBe(true);
    enter(element, "keyup");
    expect(enter(element, "keydown").defaultPrevented).toBe(false);
  });

  it("passes the caller's key handlers through", () => {
    const onKeyDown = vi.fn();
    const onKeyUp = vi.fn();
    const { hand } = mount({ onKeyDown, onKeyUp });
    enter(hand(), "keydown");
    enter(hand(), "keyup");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onKeyUp).toHaveBeenCalledTimes(1);
  });

  it("disabled alone stays the native attribute, and busy alone stays pressable", () => {
    const onClick = vi.fn();
    const { draw, hand } = mount({ disabled: true, onClick });
    expect(hand().disabled).toBe(true);
    expect(hand().hasAttribute("aria-disabled")).toBe(false);
    expect(hand().hasAttribute("aria-busy")).toBe(false);

    draw({ busy: true, onClick });
    expect(hand().disabled).toBe(false);
    expect(hand().hasAttribute("aria-disabled")).toBe(false);
    expect(hand().hasAttribute("aria-busy")).toBe(false);
    act(() => hand().click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});

describe("Switch: the field switch", () => {
  it("Enter flips it, as on the button, and does not send its form", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const changes: boolean[] = [];
    act(() => {
      root?.render(
        <form>
          <Switch
            name="contactUse"
            checked
            onCheckedChange={(next) => changes.push(next)}
            aria-label="Use for contact too"
            data-testid="field"
          />
        </form>,
      );
    });
    const field = container.querySelector("[data-testid='field']") as HTMLInputElement;
    const event = enter(field, "keydown");
    expect(event.defaultPrevented).toBe(true);
    expect(changes).toEqual([false]);
  });
});
