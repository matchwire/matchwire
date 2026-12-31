// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ComboboxInput } from "./combobox-input";
import { Input } from "./input";
import { OtpInput } from "./otp-input";
import { Select } from "./select";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

type Handlers = { onKeyDown?: () => void; onChange?: () => void };

/** The four fields that share the rule, each beside a second field of its form. */
const FIELDS: Record<string, (disabled: boolean, handlers: Handlers) => ReactNode> = {
  Input: (disabled, { onKeyDown }) => (
    <>
      <Input data-testid="field" disabled={disabled} onKeyDown={onKeyDown} />
      <Input data-testid="other" disabled={disabled} />
    </>
  ),
  Select: (disabled, { onKeyDown }) => (
    <>
      <Select data-testid="field" disabled={disabled} onKeyDown={onKeyDown}>
        <option>a</option>
        <option>b</option>
      </Select>
      <Input data-testid="other" disabled={disabled} />
    </>
  ),
  ComboboxInput: (disabled, { onKeyDown }) => (
    <>
      <ComboboxInput
        data-testid="field"
        expanded={false}
        controls="list"
        disabled={disabled}
        onKeyDown={onKeyDown}
      />
      <Input data-testid="other" disabled={disabled} />
    </>
  ),
  OtpInput: (disabled, { onChange }) => (
    <OtpInput
      value="12345"
      onChange={onChange ?? (() => {})}
      boxLabel={(n) => (n === 6 ? "field" : n === 1 ? "other" : `box ${n}`)}
      disabled={disabled}
    />
  ),
};

function mount(name: string, handlers: Handlers = {}) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const draw = (disabled: boolean) => act(() => root?.render(FIELDS[name]?.(disabled, handlers)));
  draw(false);
  const find = (id: string) =>
    container?.querySelector(`[data-testid='${id}'], [aria-label='${id}']`) as
      | HTMLInputElement
      | HTMLSelectElement;
  act(() => find("field").focus());
  return { draw, field: find("field"), other: find("other") };
}

function press(
  target: HTMLElement,
  key: string,
  { repeat = false, metaKey = false, ctrlKey = false } = {},
): Event {
  const event = new KeyboardEvent("keydown", {
    key,
    repeat,
    metaKey,
    ctrlKey,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe.each(Object.keys(FIELDS))(
  "%s: the field that holds the focus when its form is sent",
  (name) => {
    it("is drawn unavailable without the native attribute and keeps the focus; the field beside it takes the native attribute", () => {
      const { draw, field, other } = mount(name);
      draw(true);

      expect(field.hasAttribute("disabled")).toBe(false);
      expect(field.getAttribute("aria-disabled")).toBe("true");
      if (field instanceof HTMLInputElement) expect(field.readOnly).toBe(true);
      expect(document.activeElement).toBe(field);
      const classes = field.className.split(" ");
      for (const face of ["opacity-50", "cursor-not-allowed"]) {
        expect(classes).toContain(`disabled:${face}`);
        expect(classes).toContain(`aria-disabled:${face}`);
      }
      expect(classes).toContain("aria-disabled:focus-visible:outline-fg");
      expect(other.disabled).toBe(true);
      expect(other.hasAttribute("aria-disabled")).toBe(false);

      // The send is over: the same element is an ordinary field again, still holding the focus.
      draw(false);
      expect(field.hasAttribute("aria-disabled")).toBe(false);
      if (field instanceof HTMLInputElement) expect(field.readOnly).toBe(false);
      expect(other.disabled).toBe(false);
      expect(document.activeElement).toBe(field);
    });

    it("discards every key meanwhile but Tab and the browser's own chords, and a mouse press", () => {
      const onKeyDown = vi.fn();
      const { draw, field } = mount(name, { onKeyDown });
      draw(true);

      for (const key of ["Enter", "a", "ArrowDown", " ", "Backspace"]) {
        expect(press(field, key).defaultPrevented).toBe(true);
      }
      expect(onKeyDown).not.toHaveBeenCalled();
      expect(press(field, "Tab").defaultPrevented).toBe(false);
      expect(press(field, "r", { metaKey: true }).defaultPrevented).toBe(false);
      expect(press(field, "r", { ctrlKey: true }).defaultPrevented).toBe(false);
      // A modifier does not let through the keys that move a select's choice or open its list.
      for (const key of [
        "ArrowUp",
        "ArrowDown",
        "ArrowLeft",
        "ArrowRight",
        "Home",
        "End",
        "PageUp",
        "PageDown",
        " ",
      ]) {
        expect(press(field, key, { ctrlKey: true }).defaultPrevented).toBe(true);
        expect(press(field, key, { metaKey: true }).defaultPrevented).toBe(true);
      }
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      act(() => {
        field.dispatchEvent(down);
      });
      expect(down.defaultPrevented).toBe(true);
    });

    it("keeps the repeats of the Enter held across the send spent until the next fresh press", () => {
      const { draw, field } = mount(name);
      // The press that sends, then the send comes and goes while the key stays down.
      expect(press(field, "Enter").defaultPrevented).toBe(false);
      draw(true);
      draw(false);

      expect(press(field, "Enter", { repeat: true }).defaultPrevented).toBe(true);
      expect(press(field, "Enter", { repeat: true }).defaultPrevented).toBe(true);
      expect(press(field, "Enter").defaultPrevented).toBe(false);
      // A key held down in a field no send disabled still repeats.
      expect(press(field, "Enter", { repeat: true }).defaultPrevented).toBe(false);

      // A send that came and went with no key down spends nothing of the next press.
      draw(true);
      draw(false);
      expect(press(field, "Enter").defaultPrevented).toBe(false);
      expect(press(field, "Enter", { repeat: true }).defaultPrevented).toBe(false);
    });

    it("takes the native attribute once the person moves the focus away, and the window leaving does not count", () => {
      const { draw, field } = mount(name);
      draw(true);

      // The window loses the focus: the field is blurred but stays the active element.
      act(() => {
        field.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      });
      expect(field.hasAttribute("disabled")).toBe(false);
      expect(document.activeElement).toBe(field);

      act(() => field.blur());
      expect(field.disabled).toBe(true);
      expect(field.hasAttribute("aria-disabled")).toBe(false);
    });
  },
);

describe("Input: a focus the browser took without telling", () => {
  it("takes the native attribute when it no longer holds the focus", () => {
    const { draw, field } = mount("Input");
    // Leaving the document drops the focus with no blur event, as a disabled fieldset does.
    const { parentNode, nextSibling } = field;
    parentNode?.removeChild(field);
    parentNode?.insertBefore(field, nextSibling);
    expect(document.activeElement).toBe(document.body);

    draw(true);
    expect(field.disabled).toBe(true);
    expect(field.hasAttribute("aria-disabled")).toBe(false);
  });
});

describe("Input: a field focused before the page listened", () => {
  it("holds the focus from its first key on", () => {
    const { draw, field, other } = mount("Input");
    // The focus arrives unheard, as it does on a field focused before hydration.
    act(() => other.focus());
    const unheard = (event: Event) => event.stopPropagation();
    document.addEventListener("focusin", unheard, true);
    field.focus();
    document.removeEventListener("focusin", unheard, true);

    expect(press(field, "Enter").defaultPrevented).toBe(false);
    draw(true);
    expect(field.hasAttribute("disabled")).toBe(false);
    expect(field.getAttribute("aria-disabled")).toBe("true");
    expect(document.activeElement).toBe(field);
  });
});

describe("Select: the arrow", () => {
  it("dims with the held select as it does with a disabled one", () => {
    const { field } = mount("Select");
    const arrow = field.parentElement?.querySelector("svg");
    const classes = arrow?.getAttribute("class")?.split(" ") ?? [];
    expect(classes).toContain("peer-disabled:opacity-50");
    expect(classes).toContain("peer-aria-disabled:opacity-50");
  });
});

describe("ComboboxInput: the held field", () => {
  it("does not hand a paste to its consumer", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const onPaste = vi.fn();
    const draw = (disabled: boolean) =>
      act(() =>
        root?.render(
          <ComboboxInput expanded={false} controls="list" disabled={disabled} onPaste={onPaste} />,
        ),
      );
    draw(false);
    const field = container.querySelector("input") as HTMLInputElement;
    act(() => field.focus());
    const paste = () => {
      const event = new Event("paste", { bubbles: true, cancelable: true });
      act(() => {
        field.dispatchEvent(event);
      });
      return event;
    };

    draw(true);
    expect(paste().defaultPrevented).toBe(true);
    expect(onPaste).not.toHaveBeenCalled();
    draw(false);
    expect(paste().defaultPrevented).toBe(false);
    expect(onPaste).toHaveBeenCalledTimes(1);
  });
});

describe("OtpInput: the held box", () => {
  it("does not take a pasted code", () => {
    const onChange = vi.fn();
    const { draw, field } = mount("OtpInput", { onChange });
    draw(true);

    const paste = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(paste, { clipboardData: { getData: () => "654321" } });
    act(() => {
      field.dispatchEvent(paste);
    });
    expect(paste.defaultPrevented).toBe(true);
    expect(onChange).not.toHaveBeenCalled();
  });
});
