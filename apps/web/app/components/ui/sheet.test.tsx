// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { localeTestInstance } from "../../i18n/test-instance";
import { Button } from "./button";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "./sheet";
import { renderJa } from "./i18n.test-helper";
import { mountTriggerlessPage } from "./overlay-close-focus.test-helper";
import {
  closeEveryToast,
  fireToast,
  pressEscapeOnFocus,
  toastTitles,
  withToaster,
} from "./overlay-escape.test-helper";
import { settleOverlayOpenFocus } from "./overlay-open-focus.test-helper";

/**
 * Sheet static render ensures the trigger carries the dialog
 * contract while closed. Open/Esc-close, focus trap and focus return are
 * browser behavior — asserted in the app-shell drawer e2e. The close button
 * lives in Radix's portal, which static markup never reaches, so its
 * contract is read from an open sheet mounted in jsdom.
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  if (root !== null) act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

describe("Sheet", () => {
  it("renders the trigger with the dialog contract while closed", () => {
    const markup = renderJa(
      <Sheet>
        <SheetTrigger asChild>
          <Button variant="outline">Menu</Button>
        </SheetTrigger>
        <SheetContent side="right">
          <SheetTitle>Menu</SheetTitle>
          <SheetDescription>Full tree with section headings.</SheetDescription>
        </SheetContent>
      </Sheet>,
    );
    expect(markup).toContain('aria-haspopup="dialog"');
    expect(markup).toContain('data-state="closed"');
    // Portal content stays out of static markup — the e2e opens it for real.
    expect(markup).not.toContain("Full tree with section headings.");
  });

  it("gives the open sheet a coarse close target named only by its label (D-237)", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Sheet open>
            <SheetContent side="right" aria-describedby={undefined}>
              <SheetTitle>Menu</SheetTitle>
            </SheetContent>
          </Sheet>
        </I18nextProvider>,
      );
    });
    const close = document.body.querySelector<HTMLButtonElement>('[data-testid="sheet-close"]');
    expect(close).not.toBeNull();
    expect(close?.textContent).toBe("閉じる");
    expect(close?.hasAttribute("aria-label")).toBe(false);
    expect(close?.className.split(" ")).toContain("coarse-hit-height");
    expect(document.body.querySelectorAll('[data-testid="sheet-close"]')).toHaveLength(1);
  });

  it("focuses close one deferral after paint (D-245)", async () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Sheet open>
            <SheetContent side="right" aria-describedby={undefined}>
              <SheetTitle>Menu</SheetTitle>
              <a href="/jobs">Jobs</a>
            </SheetContent>
          </Sheet>
        </I18nextProvider>,
      );
    });
    expect(document.activeElement).toBe(document.body);
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="sheet-close"]'));
  });

  it("opened without a Trigger, Escape returns focus to the button that opened it (D-361)", async () => {
    const page = mountTriggerlessPage(({ open, onOpenChange }) => (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent side="right" aria-describedby={undefined}>
          <SheetTitle>Menu</SheetTitle>
        </SheetContent>
      </Sheet>
    ));
    try {
      await page.openFrom("door-a");
      page.pressEscape();
      await page.settleCloseFocus();
      expect(document.activeElement).toBe(page.byTestId("door-a"));
    } finally {
      page.unmount();
    }
  });

  it("a consumer's onCloseAutoFocus that prevents the default retires the shared return", async () => {
    const page = mountTriggerlessPage(
      ({ open, onOpenChange, onCloseAutoFocus }) => (
        <Sheet open={open} onOpenChange={onOpenChange}>
          <SheetContent
            side="right"
            aria-describedby={undefined}
            onCloseAutoFocus={onCloseAutoFocus}
          >
            <SheetTitle>Menu</SheetTitle>
          </SheetContent>
        </Sheet>
      ),
      { onCloseAutoFocus: (event) => event.preventDefault() },
    );
    try {
      await page.openFrom("door-a");
      page.pressEscape();
      await page.settleCloseFocus();
      expect(document.activeElement).toBe(document.body);
    } finally {
      page.unmount();
    }
  });

  it("under a toast fired after it opened, one Escape closes the sheet and the toast stays", async () => {
    const page = mountTriggerlessPage(
      ({ open, onOpenChange }) => (
        <Sheet open={open} onOpenChange={onOpenChange}>
          <SheetContent aria-describedby={undefined}>
            <SheetTitle>Navigation</SheetTitle>
            <input data-testid="field" />
          </SheetContent>
        </Sheet>
      ),
      { around: withToaster },
    );
    try {
      await page.openFrom("door-a");
      await fireToast({ title: "Saved." });
      pressEscapeOnFocus();
      expect(document.body.querySelector('[data-testid="field"]')).toBeNull();
      expect(toastTitles()).toEqual(["Saved."]);
    } finally {
      closeEveryToast();
      page.unmount();
    }
  });

  it("under a toast, a consumer's onEscapeKeyDown that prevents the default keeps the face and the toast", async () => {
    const asked: KeyboardEvent[] = [];
    const page = mountTriggerlessPage(
      ({ open, onOpenChange }) => (
        <Sheet open={open} onOpenChange={onOpenChange}>
          <SheetContent
            aria-describedby={undefined}
            onEscapeKeyDown={(event) => {
              asked.push(event);
              event.preventDefault();
            }}
          >
            <SheetTitle>Candidate details</SheetTitle>
            <input data-testid="field" />
          </SheetContent>
        </Sheet>
      ),
      { around: withToaster },
    );
    try {
      await page.openFrom("door-a");
      await fireToast({ title: "Saved." });
      const pressed = pressEscapeOnFocus();
      expect(asked).toEqual([pressed]);
      expect(document.body.querySelector('[data-testid="field"]')).not.toBeNull();
      expect(toastTitles()).toEqual(["Saved."]);
    } finally {
      closeEveryToast();
      page.unmount();
    }
  });
});
