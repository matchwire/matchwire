// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import { localeTestInstance } from "../../i18n/test-instance";
import { Button } from "./button";
import { Confirm } from "./confirm";
import {
  Dialog,
  DialogContent,
  type DialogContentProps,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "./dialog";
import { renderJa } from "./i18n.test-helper";
import {
  type FaceUnderTestProps,
  mountTriggerlessPage,
  type TriggerlessPage,
} from "./overlay-close-focus.test-helper";
import {
  closeEveryToast,
  fireToast,
  pressEscapeOnFocus,
  toastTitles,
  withToaster,
} from "./overlay-escape.test-helper";
import { settleOverlayOpenFocus } from "./overlay-open-focus.test-helper";

/**
 * Dialog static render covers the trigger contract
 * (aria-haspopup, closed state). Opening and aria-modal are browser behavior
 * asserted in the styleguide e2e; Esc-close is walked on the settings modal
 * (settings.spec.ts). The close button lives
 * in Radix's portal, which static markup never reaches, so its contract is
 * read from an open dialog mounted in jsdom.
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

describe("Dialog", () => {
  it("renders the trigger with the dialog contract while closed", () => {
    const markup = renderJa(
      <Dialog>
        <DialogTrigger asChild>
          <Button variant="danger">Delete</Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Delete this job?</DialogTitle>
            <DialogDescription>This action cannot be undone.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button>Cancel</Button>
            <Button variant="danger">Delete</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>,
    );
    expect(markup).toContain('aria-haspopup="dialog"');
    expect(markup).toContain('data-state="closed"');
    expect(markup).toContain("Delete");
    // Portal content stays out of static markup — the e2e opens it for real.
    expect(markup).not.toContain("Delete this job?");
  });

  it.each(["default", "wide"] as const)(
    "gives the %s close button the single localized name Close and a coarse target (D-207, D-237)",
    (variant) => {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root?.render(
          <I18nextProvider i18n={localeTestInstance("ja")}>
            <Dialog open>
              <DialogContent variant={variant} aria-describedby={undefined}>
                <DialogTitle>Settings</DialogTitle>
              </DialogContent>
            </Dialog>
          </I18nextProvider>,
        );
      });
      const close = document.body.querySelector<HTMLButtonElement>('[data-testid="dialog-close"]');
      expect(close).not.toBeNull();
      const classes = close?.className.split(" ") ?? [];
      expect(classes).toContain("coarse-hit-height");
      // The visible word is the name: no aria-label exists to drift from it.
      expect(close?.textContent).toBe("閉じる");
      expect(close?.hasAttribute("aria-label")).toBe(false);
      expect(close?.querySelector("svg")).not.toBeNull();
      expect(document.body.querySelectorAll('[data-testid="dialog-close"]')).toHaveLength(1);
      // The title drawn WITHOUT DialogHeader still reserves the control's room.
      const title = document.body.querySelector<HTMLElement>("[role='dialog'] h2");
      expect(title?.textContent).toBe("Settings");
      expect(title?.className.split(" ")).toContain("pr-28");
    },
  );

  // D-283: the centred card is capped at the small viewport's height and
  // scrolls as a whole; the wide frame keeps its own clipped card.
  it("the default card wears the height cap and its own scroll, the wide frame does not", () => {
    const classesOf = (variant: "default" | "wide") => {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root?.render(
          <I18nextProvider i18n={localeTestInstance("ja")}>
            <Dialog open>
              <DialogContent variant={variant} aria-describedby={undefined}>
                <DialogTitle>Settings</DialogTitle>
              </DialogContent>
            </Dialog>
          </I18nextProvider>,
        );
      });
      const classes = document.body.querySelector("[role='dialog']")?.className.split(" ") ?? [];
      act(() => root?.unmount());
      container.remove();
      root = null;
      container = null;
      return classes;
    };
    const centred = classesOf("default");
    for (const token of [
      "max-h-svh",
      "overflow-y-auto",
      "fixed",
      "top-1/2",
      "left-1/2",
      "max-w-lg",
    ]) {
      expect(centred, token).toContain(token);
    }
    // The layer still comes last (D-240).
    expect(centred.at(-1)).toBe("z-50");
    const wide = classesOf("wide");
    expect(wide).toContain("fixed");
    expect(wide).not.toContain("max-h-svh");
    expect(wide).not.toContain("overflow-y-auto");
  });

  // Below `sm` the wide frame is as wide as the card it holds: pinned to
  // both edges it is narrower than the `w-screen` card by the scrollbar
  // gutter, and the card reads as content wider than its box.
  it("the wide frame is the card's width below sm and spans the viewport from sm", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Dialog open>
            <DialogContent variant="wide" aria-describedby={undefined}>
              <DialogTitle>Settings</DialogTitle>
            </DialogContent>
          </Dialog>
        </I18nextProvider>,
      );
    });
    const frame = document.body.querySelector("[role='dialog']");
    const frameClasses = frame?.className.split(" ") ?? [];
    for (const token of [
      "pointer-events-none!",
      "fixed",
      "inset-y-0",
      "left-0",
      "w-screen",
      "sm:right-0",
      "sm:w-auto",
      "sm:items-center",
      "sm:justify-center",
      "sm:p-10",
    ]) {
      expect(frameClasses, token).toContain(token);
    }
    // Neither edge pin that would narrow the frame below `sm`.
    expect(frameClasses).not.toContain("inset-0");
    expect(frameClasses).not.toContain("right-0");
    const cardClasses = frame?.firstElementChild?.className.split(" ") ?? [];
    for (const token of [
      "pointer-events-auto",
      "w-screen",
      "flex-1",
      "overflow-hidden",
      "sm:h-(--spacing-settings-modal)",
      "sm:w-full",
      "sm:max-w-4xl",
      "sm:flex-none",
    ]) {
      expect(cardClasses, token).toContain(token);
    }
  });

  // From `sm` a press in the wide frame's margins has to reach the scrim.
  // Radix writes `pointer-events: auto` inline on an open modal's content,
  // which a plain class loses to — so the frame wears the important
  // spelling and never the plain one. The browser's cascade is read by the
  // wide Dialog's margin walks in the styleguide and settings e2e; this pins
  // the spelling they depend on.
  it("the open wide frame wears the important pointer-events spelling, the centred card none", () => {
    const frameOf = (variant: "default" | "wide") => {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root?.render(
          <I18nextProvider i18n={localeTestInstance("ja")}>
            <Dialog open>
              <DialogContent variant={variant} aria-describedby={undefined}>
                <DialogTitle>Settings</DialogTitle>
              </DialogContent>
            </Dialog>
          </I18nextProvider>,
        );
      });
      const frame = document.body.querySelector<HTMLElement>("[role='dialog']");
      const read = {
        state: frame?.dataset.state,
        inline: frame?.style.pointerEvents,
        classes: frame?.className.split(" ") ?? [],
      };
      act(() => root?.unmount());
      container.remove();
      root = null;
      container = null;
      return read;
    };
    const wide = frameOf("wide");
    expect(wide.state).toBe("open");
    // The inline value the class has to outrank is really there.
    expect(wide.inline).toBe("auto");
    expect(wide.classes).toContain("pointer-events-none!");
    expect(wide.classes).not.toContain("pointer-events-none");
    // The centred card IS the pressable face.
    const centred = frameOf("default");
    expect(centred.inline).toBe("auto");
    expect(centred.classes.filter((token) => token.startsWith("pointer-events-"))).toEqual([]);
  });

  /**
   * AC3 — the opening focus (D-245): the trigger keeps focus in the task
   * that opens the face, the first non-link tabbable takes it one deferral
   * later, a consumer's `preventDefault()` retires the default, and
   * `openFocusTarget` names another destination.
   */
  describe("opening focus", () => {
    function mountWithTrigger(
      variant: "default" | "wide",
      props: Partial<React.ComponentProps<typeof DialogContent>> = {},
    ): HTMLButtonElement {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      act(() => {
        root?.render(
          <I18nextProvider i18n={localeTestInstance("ja")}>
            <Dialog>
              <DialogTrigger asChild>
                <Button data-testid="trigger">Open</Button>
              </DialogTrigger>
              <DialogContent variant={variant} aria-describedby={undefined} {...props}>
                <DialogTitle>Invitation</DialogTitle>
                <a href="/help">Help</a>
                <input data-testid="first" />
                <input data-testid="second" />
              </DialogContent>
            </Dialog>
          </I18nextProvider>,
        );
      });
      const trigger = document.body.querySelector<HTMLButtonElement>('[data-testid="trigger"]');
      if (trigger === null) throw new Error("trigger missing");
      act(() => {
        trigger.focus();
        trigger.click();
      });
      return trigger;
    }
    const byTestId = (id: string): HTMLElement | null =>
      document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);

    it.each(["default", "wide"] as const)(
      "%s: the trigger holds focus when the face opens; the first input takes it one deferral later, past the link",
      async (variant) => {
        const trigger = mountWithTrigger(variant);
        expect(byTestId("first")).not.toBeNull();
        expect(document.activeElement).toBe(trigger);
        await settleOverlayOpenFocus();
        expect(document.activeElement).toBe(byTestId("first"));
      },
    );

    it("a consumer's onOpenAutoFocus that prevents the default keeps focus where it left it", async () => {
      const trigger = mountWithTrigger("default", {
        onOpenAutoFocus: (event) => event.preventDefault(),
      });
      await settleOverlayOpenFocus();
      expect(document.activeElement).toBe(trigger);
    });

    it("openFocusTarget names the destination", async () => {
      mountWithTrigger("default", {
        openFocusTarget: (face) => face.querySelector<HTMLElement>('[data-testid="second"]'),
      });
      await settleOverlayOpenFocus();
      expect(document.activeElement).toBe(byTestId("second"));
    });
  });
  /**
   * The closing focus of a face opened WITHOUT a Trigger (D-361): it returns
   * to the element that held focus when the face appeared, unless the
   * consumer's `onCloseAutoFocus` chose a destination of its own.
   */
  describe("closing focus without a Trigger", () => {
    let page: TriggerlessPage | null = null;
    afterEach(() => {
      page?.unmount();
      page = null;
    });

    const dialog =
      (variant: "default" | "wide" = "default") =>
      ({
        open,
        onOpenChange,
        onCloseAutoFocus,
      }: {
        open: boolean;
        onOpenChange: (open: boolean) => void;
        onCloseAutoFocus?: (event: Event) => void;
      }) => (
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent
            variant={variant}
            aria-describedby={undefined}
            onCloseAutoFocus={onCloseAutoFocus}
          >
            <DialogTitle>Panel</DialogTitle>
            <input data-testid="field" />
          </DialogContent>
        </Dialog>
      );

    it.each(["default", "wide"] as const)(
      "%s: Escape returns focus to the button that opened it",
      async (variant) => {
        page = mountTriggerlessPage(dialog(variant));
        await page.openFrom("door-a");
        page.pressEscape();
        await page.settleCloseFocus();
        expect(document.activeElement).toBe(page.byTestId("door-a"));
      },
    );

    it("opened again from another button, it returns to that one", async () => {
      page = mountTriggerlessPage(dialog());
      await page.openFrom("door-a");
      page.pressEscape();
      await page.settleCloseFocus();
      await page.openFrom("door-b");
      page.pressEscape();
      await page.settleCloseFocus();
      expect(document.activeElement).toBe(page.byTestId("door-b"));
    });

    // A consumer that prevents the default and has nothing to focus (a
    // remembered door that is not there) has still spoken: focus stays put.
    it("a consumer that only prevents the default leaves focus where the close left it", async () => {
      page = mountTriggerlessPage(dialog(), {
        onCloseAutoFocus: (event) => event.preventDefault(),
      });
      await page.openFrom("door-a");
      page.pressEscape();
      await page.settleCloseFocus();
      expect(document.activeElement).toBe(document.body);
    });

    // The avatar crop's shape: the face opens from a button INSIDE a modal
    // that stays open. With the inner face gone the outer trap can park
    // focus on the outer frame instead of `body`; both are a focus still
    // owed, and a test without the outer modal never reaches the second.
    it.each(["body", "the outer frame"] as const)(
      "inside an open modal, with focus fallen to %s, it returns to the button and the outer stays open",
      async (fallen) => {
        page = mountTriggerlessPage(dialog(), {
          around: (inner) => (
            <Dialog open>
              <DialogContent aria-describedby={undefined} data-testid="outer">
                <DialogTitle>Outside</DialogTitle>
                {inner}
              </DialogContent>
            </Dialog>
          ),
        });
        await page.openFrom("door-b");
        page.pressEscape();
        const outer = page.byTestId("outer");
        if (fallen === "the outer frame") outer.focus();
        expect(document.activeElement).toBe(fallen === "body" ? document.body : outer);
        await page.settleCloseFocus();
        expect(document.activeElement).toBe(page.byTestId("door-b"));
        expect(outer.dataset.state).toBe("open");
        expect(document.body.querySelector('[data-testid="field"]')).toBeNull();
      },
    );
  });

  /**
   * Escape while a toast fired after the face is on screen (D-240's branch,
   * read for the keyboard): the face takes the key as if no toast were
   * there, and the toast stays for its own time.
   */
  describe("Escape under a toast", () => {
    let page: TriggerlessPage | null = null;
    afterEach(() => {
      closeEveryToast();
      page?.unmount();
      page = null;
    });

    const face =
      (variant: "default" | "wide", props: Partial<DialogContentProps> = {}) =>
      ({ open, onOpenChange }: FaceUnderTestProps) => (
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent variant={variant} aria-describedby={undefined} {...props}>
            <DialogTitle>Settings</DialogTitle>
            <input data-testid="field" />
          </DialogContent>
        </Dialog>
      );
    const fieldIsOpen = (): boolean =>
      document.body.querySelector('[data-testid="field"]') !== null;

    it.each(["default", "wide"] as const)(
      "%s: one Escape closes the face, the toast stays, and focus returns to the opener",
      async (variant) => {
        page = mountTriggerlessPage(face(variant), { around: withToaster });
        await page.openFrom("door-a");
        await fireToast({ title: "Saved." });
        const pressed = pressEscapeOnFocus();
        expect(fieldIsOpen()).toBe(false);
        expect(toastTitles()).toEqual(["Saved."]);
        // Marked taken, as Radix marks the Escape it closes a face on.
        expect(pressed.defaultPrevented).toBe(true);
        await page.settleCloseFocus();
        expect(document.activeElement).toBe(page.byTestId("door-a"));
      },
    );

    it("two toasts: one Escape still closes the face, and both stay", async () => {
      page = mountTriggerlessPage(face("default"), { around: withToaster });
      await page.openFrom("door-a");
      await fireToast({ title: "Saved." });
      await fireToast({ title: "Notifications toggled." });
      pressEscapeOnFocus();
      expect(fieldIsOpen()).toBe(false);
      expect(toastTitles()).toEqual(["Saved.", "Notifications toggled."]);
    });

    it.each(["default", "wide"] as const)(
      "%s: a consumer's onEscapeKeyDown is asked once and, preventing the default, keeps the face and the toast",
      async (variant) => {
        const asked: KeyboardEvent[] = [];
        page = mountTriggerlessPage(
          face(variant, {
            onEscapeKeyDown: (event) => {
              asked.push(event);
              event.preventDefault();
            },
          }),
          { around: withToaster },
        );
        await page.openFrom("door-a");
        await fireToast({ title: "Saved." });
        const pressed = pressEscapeOnFocus();
        expect(asked).toEqual([pressed]);
        expect(fieldIsOpen()).toBe(true);
        expect(toastTitles()).toEqual(["Saved."]);
      },
    );

    it("an armed Confirm holding focus takes the key: it disarms, the face and the toast stay", async () => {
      page = mountTriggerlessPage(
        ({ open, onOpenChange }) => (
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Settings</DialogTitle>
              <input data-testid="field" />
              <Confirm
                question="Revoke?"
                trigger={
                  <button type="button" data-testid="arm">
                    Revoke
                  </button>
                }
              >
                <button type="button">Revoke</button>
              </Confirm>
            </DialogContent>
          </Dialog>
        ),
        { around: withToaster },
      );
      await page.openFrom("door-a");
      const arm = page.byTestId("arm");
      act(() => {
        arm.focus();
        arm.click();
      });
      await settleOverlayOpenFocus();
      const armed = document.body.querySelector("[data-confirm-armed]");
      expect(armed?.contains(document.activeElement)).toBe(true);
      await fireToast({ title: "Saved." });
      pressEscapeOnFocus();
      expect(document.body.querySelector("[data-confirm-armed]")).toBeNull();
      expect(fieldIsOpen()).toBe(true);
      expect(toastTitles()).toEqual(["Saved."]);
    });
  });
});
