// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { Disclosure, DisclosureContent, DisclosureTrigger } from "./disclosure";

/**
 * The aria wiring contract through real Radix Collapsible: the trigger's
 * `aria-expanded` tracks toggling, `aria-controls` names the content, and a
 * controlled `open` follows external (URL-derived) state.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

function mount(node: React.ReactElement): void {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(node);
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function trigger(): HTMLButtonElement {
  const found = container.querySelector<HTMLButtonElement>("[data-testid='trigger']");
  if (found === null) throw new Error("trigger not mounted");
  return found;
}

/**
 * Details parity: closed content stays in the DOM, marked data-state=closed
 * and display:none through the state-scoped class (the real hiding is CSS,
 * asserted visually in the styleguide e2e).
 */
function contentClosed(): boolean {
  const content = container.querySelector<HTMLElement>("[data-testid='content']");
  return (
    content !== null &&
    content.dataset.state === "closed" &&
    content.className.includes("data-[state=closed]:hidden")
  );
}

function expectTriggerReportsOutward() {
  act(() => {
    trigger().click();
  });
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(contentClosed()).toBe(true);
}

describe("Disclosure ARIA relationships", () => {
  it("synchronizes aria-expanded on toggle and matches aria-controls to the content ID", () => {
    mount(
      <Disclosure>
        <DisclosureTrigger data-testid="trigger">Decision summary</DisclosureTrigger>
        <DisclosureContent data-testid="content">Evidence text</DisclosureContent>
      </Disclosure>,
    );
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(trigger().getAttribute("type")).toBe("button");
    // Details parity: closed content is mounted (SSR-visible) but CSS-hidden.
    expect(contentClosed()).toBe(true);

    act(() => {
      trigger().click();
    });
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    const content = container.querySelector<HTMLElement>("[data-testid='content']");
    expect(content).not.toBeNull();
    expect(trigger().getAttribute("aria-controls")).toBe(content?.id);

    act(() => {
      trigger().click();
    });
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(contentClosed()).toBe(true);
  });

  it("applies coarse-hit-target and p-0 by default while preserving asChild styling", () => {
    mount(
      <Disclosure>
        <DisclosureTrigger data-testid="trigger">View evidence</DisclosureTrigger>
        <DisclosureContent data-testid="content">Evidence</DisclosureContent>
      </Disclosure>,
    );
    expect(trigger().classList.contains("coarse-hit-target")).toBe(true);
    expect(trigger().classList.contains("p-0")).toBe(true);
    act(() => {
      root.unmount();
    });
    container.remove();
    mount(
      <Disclosure>
        <DisclosureTrigger asChild>
          <button type="button" data-testid="trigger" className="own-face">
            Closed view
          </button>
        </DisclosureTrigger>
        <DisclosureContent data-testid="content">Closed</DisclosureContent>
      </Disclosure>,
    );
    expect(trigger().className).toBe("own-face");
  });

  it("follows external state for controlled open", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" data-testid="external" onClick={() => setOpen((o) => !o)}>
            External toggle
          </button>
          <Disclosure open={open} onOpenChange={setOpen}>
            <DisclosureTrigger data-testid="trigger">Closed view</DisclosureTrigger>
            <DisclosureContent data-testid="content">Closed items</DisclosureContent>
          </Disclosure>
        </div>
      );
    }
    mount(<Host />);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    act(() => {
      container.querySelector<HTMLButtonElement>("[data-testid='external']")?.click();
    });
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(container.querySelector("[data-testid='content']")).not.toBeNull();

    // The trigger still reports outward so the external state stays in sync.
    expectTriggerReportsOutward();
  });
});
