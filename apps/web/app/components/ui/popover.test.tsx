// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { Button } from "./button";
import { Popover, PopoverContent, PopoverTrigger } from "./popover";

/**
 * Runtime open/dismiss contract through the real Radix wiring — trigger
 * click opens, Escape closes and returns focus to the trigger. The
 * SlideOver-layered Escape order is browser behavior asserted in the
 * styleguide e2e.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper positions through floating-ui, which observes the anchor with
// ResizeObserver — absent from jsdom, stubbed as inert.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

function trigger(): HTMLButtonElement {
  const found = document.querySelector<HTMLButtonElement>("[data-testid='popover-trigger']");
  if (found === null) throw new Error("trigger not mounted");
  return found;
}

function content(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-testid='popover-content']");
}

describe("Popover with real Radix open and close behavior", () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <Popover>
            <PopoverTrigger asChild>
              <Button data-testid="popover-trigger">Select a reason</Button>
            </PopoverTrigger>
            <PopoverContent data-testid="popover-content">
              <p>Reason picker slot</p>
            </PopoverContent>
          </Popover>
        </I18nextProvider>,
      );
    });
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it("opens on click, closes on Escape and restores focus to the trigger", async () => {
    expect(content()).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    act(() => {
      // jsdom's click() never moves focus; focus first, as a real pointer or
      // keyboard activation would, so close has a place to return focus to.
      trigger().focus();
      trigger().click();
    });
    expect(content()).not.toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("true");

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      // The focus return runs in FocusScope's unmount setTimeout — flush it.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(content()).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });
});
