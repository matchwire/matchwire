// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, type ButtonProps } from "./button";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** One Button inside a form with a field, redrawn with new props on demand. */
function mount(initial: ButtonProps) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const onSubmit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());
  const draw = (props: ButtonProps) =>
    act(() => {
      root?.render(
        <form onSubmit={onSubmit}>
          <input name="field" />
          <Button data-testid="hand" {...props}>
            Save
          </Button>
        </form>,
      );
    });
  draw(initial);
  const hand = () => container?.querySelector("[data-testid='hand']") as HTMLButtonElement;
  return { draw, hand, onSubmit };
}

function enter(target: HTMLElement, type: "keydown" | "keyup", repeat = false): KeyboardEvent {
  const event = new KeyboardEvent(type, { key: "Enter", repeat, bubbles: true, cancelable: true });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe("Button: the hand whose own send is in flight", () => {
  it("busy with disabled is drawn unavailable without the native attribute, keeps the focus and wears the same dim face", () => {
    const { draw, hand } = mount({});
    const element = hand();
    element.focus();
    draw({ busy: true, disabled: true });

    expect(hand()).toBe(element);
    expect(element.disabled).toBe(false);
    expect(element.hasAttribute("disabled")).toBe(false);
    expect(element.getAttribute("aria-disabled")).toBe("true");
    expect(element.getAttribute("aria-busy")).toBe("true");
    expect(document.activeElement).toBe(element);
    const classes = element.className.split(" ");
    for (const face of ["opacity-50", "cursor-not-allowed"]) {
      expect(classes).toContain(`disabled:${face}`);
      expect(classes).toContain(`aria-disabled:${face}`);
    }
    // The dimmed ring keeps 3:1 only when drawn in fg (D-400).
    expect(classes).toContain("aria-disabled:focus-visible:outline-fg");

    // The send is over: the same element, pressable, still holding the focus.
    draw({ busy: false, disabled: false });
    expect(hand()).toBe(element);
    expect(element.hasAttribute("aria-disabled")).toBe(false);
    expect(element.hasAttribute("aria-busy")).toBe(false);
    expect(document.activeElement).toBe(element);
  });

  it("discards every press while it spins: no onClick, and a submit hand does not send its form", () => {
    const onClick = vi.fn();
    const { draw, hand, onSubmit } = mount({ type: "submit", onClick });
    act(() => hand().click());
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    draw({ type: "submit", onClick, busy: true, disabled: true });
    act(() => hand().click());
    act(() => hand().click());
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledTimes(1);

    draw({ type: "submit", onClick });
    act(() => hand().click());
    expect(onClick).toHaveBeenCalledTimes(2);
    expect(onSubmit).toHaveBeenCalledTimes(2);
  });

  it("a key held down across the send does not press the hand again once it is back", () => {
    const { draw, hand } = mount({});
    const element = hand();
    expect(enter(element, "keydown").defaultPrevented).toBe(false);
    draw({ busy: true, disabled: true });
    expect(enter(element, "keydown", true).defaultPrevented).toBe(true);
    draw({});
    // Still the same press: its repeats stay spent after the hand is back.
    expect(enter(element, "keydown", true).defaultPrevented).toBe(true);
    enter(element, "keyup");
    expect(enter(element, "keydown").defaultPrevented).toBe(false);
    expect(enter(element, "keydown", true).defaultPrevented).toBe(false);
  });

  it("a send that ended before the key began to repeat still spends the repeats", () => {
    const { draw, hand } = mount({});
    const element = hand();
    expect(enter(element, "keydown").defaultPrevented).toBe(false);
    draw({ busy: true, disabled: true });
    draw({});
    expect(enter(element, "keydown", true).defaultPrevented).toBe(true);
    enter(element, "keyup");
    expect(enter(element, "keydown").defaultPrevented).toBe(false);
  });

  it("a press that went in by the pointer leaves the next key press whole", () => {
    const { draw, hand } = mount({});
    const element = hand();
    draw({ busy: true, disabled: true });
    draw({});
    expect(enter(element, "keydown").defaultPrevented).toBe(false);
    expect(enter(element, "keydown", true).defaultPrevented).toBe(false);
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

  it("keepsFocus with disabled is the same hand after its send: no spinner, no native attribute, the focus kept and every press discarded", () => {
    const onClick = vi.fn();
    const { draw, hand, onSubmit } = mount({ type: "submit", onClick });
    const element = hand();
    element.focus();
    draw({ type: "submit", onClick, busy: true, disabled: true });
    draw({ type: "submit", onClick, keepsFocus: true, disabled: true });

    expect(hand()).toBe(element);
    expect(element.hasAttribute("disabled")).toBe(false);
    expect(element.getAttribute("aria-disabled")).toBe("true");
    expect(element.hasAttribute("aria-busy")).toBe(false);
    expect(element.querySelector("svg")).toBeNull();
    expect(element.hasAttribute("keepsfocus")).toBe(false);
    expect(document.activeElement).toBe(element);
    act(() => element.click());
    expect(onClick).not.toHaveBeenCalled();
    expect(onSubmit).not.toHaveBeenCalled();

    // Let go by the caller: the native attribute, as any hand that sits out.
    draw({ type: "submit", onClick, disabled: true });
    expect(element.disabled).toBe(true);
    expect(element.hasAttribute("aria-disabled")).toBe(false);

    // Without `disabled` it says nothing: the hand is pressable.
    draw({ type: "submit", onClick, keepsFocus: true });
    expect(element.disabled).toBe(false);
    expect(element.hasAttribute("aria-disabled")).toBe(false);
    act(() => element.click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("disabled alone stays the native attribute, and busy alone stays pressable", () => {
    const onClick = vi.fn();
    const { draw, hand } = mount({ disabled: true, onClick });
    expect(hand().disabled).toBe(true);
    expect(hand().hasAttribute("aria-disabled")).toBe(false);

    draw({ busy: true, onClick });
    expect(hand().disabled).toBe(false);
    expect(hand().hasAttribute("aria-disabled")).toBe(false);
    act(() => hand().click());
    expect(onClick).toHaveBeenCalledTimes(1);
  });
});
