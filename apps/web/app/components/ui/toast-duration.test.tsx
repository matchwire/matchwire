// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { toast, Toaster, UNDO_TOAST_MS } from "./toast";

/**
 * Runtime duration contract, driven through the real Radix wiring
 * (Provider → Root → close timer) — a mock of the duration resolution
 * would not catch a regression in the wiring itself. The undo flows
 * rely on the undo window (`UNDO_TOAST_MS`) staying intact at runtime.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

function visibleToasts(container: HTMLElement): string[] {
  return [...container.querySelectorAll("ol [data-testid='toast']")].map(
    (node) => node.querySelector("[class*='font-semibold']")?.textContent ?? "",
  );
}

describe("Toaster duration with real Radix", () => {
  let container: HTMLElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <Toaster />
        </I18nextProvider>,
      );
    });
  });

  afterEach(() => {
    // Drain every close timer while still mounted so each toast dismisses
    // itself out of the module-level store before the next test.
    act(() => {
      vi.runAllTimers();
    });
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it("keeps an UNDO_TOAST_MS toast past the 4000ms default and dismisses it just after UNDO_TOAST_MS", () => {
    act(() => {
      toast({ title: "Undoable toast", durationMs: UNDO_TOAST_MS });
    });
    expect(visibleToasts(container)).toEqual(["Undoable toast"]);

    // Past the provider default — an override lost to the default dies here.
    act(() => {
      vi.advanceTimersByTime(4600);
    });
    expect(visibleToasts(container)).toEqual(["Undoable toast"]);

    act(() => {
      vi.advanceTimersByTime(UNDO_TOAST_MS - 4600 - 200);
    });
    expect(visibleToasts(container)).toEqual(["Undoable toast"]);

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(visibleToasts(container)).toEqual([]);
  });

  it("dismisses a toast without durationMs just after the provider default of 4000ms", () => {
    act(() => {
      toast({ title: "Default toast" });
    });

    act(() => {
      vi.advanceTimersByTime(3800);
    });
    expect(visibleToasts(container)).toEqual(["Default toast"]);

    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(visibleToasts(container)).toEqual([]);
  });

  it("expires on the original schedule after Escape reaches the underlying page", () => {
    act(() => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <Dialog defaultOpen>
            <DialogContent aria-describedby={undefined} onOpenAutoFocus={(e) => e.preventDefault()}>
              <DialogTitle>Settings</DialogTitle>
              <input data-testid="field" />
            </DialogContent>
          </Dialog>
          <Toaster />
        </I18nextProvider>,
      );
    });
    const field = document.body.querySelector<HTMLInputElement>("[data-testid='field']");
    act(() => field?.focus());
    expect(document.activeElement).toBe(field);
    act(() => {
      toast({ title: "Toast with specified duration", durationMs: 8000 });
    });
    act(() => {
      vi.advanceTimersByTime(3000);
    });
    act(() => {
      field?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(document.body.querySelector("[data-testid='field']")).toBeNull();
    expect(visibleToasts(container)).toEqual(["Toast with specified duration"]);

    // Neither stopped nor started again: 7.8s after it fired it is there, 8.2s after it is gone.
    act(() => {
      vi.advanceTimersByTime(4800);
    });
    expect(visibleToasts(container)).toEqual(["Toast with specified duration"]);
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(visibleToasts(container)).toEqual([]);
  });

  it("expires concurrent 8000ms and default toasts independently", () => {
    act(() => {
      toast({ title: "Custom duration toast", durationMs: 8000 });
      toast({ title: "Default toast" });
    });
    expect(visibleToasts(container)).toEqual(["Custom duration toast", "Default toast"]);

    act(() => {
      vi.advanceTimersByTime(4200);
    });
    expect(visibleToasts(container)).toEqual(["Custom duration toast"]);

    act(() => {
      vi.advanceTimersByTime(4000);
    });
    expect(visibleToasts(container)).toEqual([]);
  });
});
