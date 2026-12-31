// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { Button } from "./button";
import { renderJa } from "./i18n.test-helper";
import { LAYER } from "./layers";
import { mountTriggerlessPage } from "./overlay-close-focus.test-helper";
import {
  closeEveryToast,
  fireToast,
  pressEscapeOnFocus,
  toastTitles,
  withToaster,
} from "./overlay-escape.test-helper";
import {
  readBeforeOverlayOpenFocus,
  settleOverlayOpenFocus,
} from "./overlay-open-focus.test-helper";
import {
  SlideOver,
  SlideOverContent,
  SlideOverDescription,
  SlideOverHeader,
  SlideOverTitle,
  SlideOverTrigger,
} from "./slide-over";

function expectNoIconOnlyControl(close: HTMLElement | null) {
  const header = close?.closest("div.slide-over-band");
  const unlabeled = [...(header?.querySelectorAll("button") ?? [])].filter(
    (b) => b.textContent?.trim() === "",
  );
  expect(unlabeled).toEqual([]);
}

describe("SlideOver", () => {
  it("renders the trigger with the dialog contract while closed", () => {
    const markup = renderJa(
      <SlideOver>
        <SlideOverTrigger asChild>
          <Button>Open details</Button>
        </SlideOverTrigger>
        <SlideOverContent>
          <SlideOverHeader>
            <SlideOverTitle>Candidate details</SlideOverTitle>
            <SlideOverDescription>Review without losing the list context.</SlideOverDescription>
          </SlideOverHeader>
          <p>Body</p>
        </SlideOverContent>
      </SlideOver>,
    );
    expect(markup).toContain('aria-haspopup="dialog"');
    expect(markup).toContain('data-state="closed"');
    expect(markup).toContain("Open details");
    // Portal content stays out of static markup — the e2e opens it for real.
    expect(markup).not.toContain("Candidate details");
  });

  describe("open header", () => {
    let root: Root | null = null;
    let container: HTMLElement;
    beforeEach(() => {
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      container = document.createElement("div");
      document.body.appendChild(container);
    });
    afterEach(async () => {
      await act(async () => {
        root?.unmount();
      });
      root = null;
      container.remove();
    });

    async function mountOpen(expandHref: string | undefined): Promise<void> {
      const router = createMemoryRouter([
        {
          path: "/",
          Component: () => (
            <SlideOver open>
              <SlideOverContent aria-describedby={undefined} data-testid="content">
                <SlideOverHeader expandHref={expandHref}>
                  <SlideOverTitle>Candidate details</SlideOverTitle>
                </SlideOverHeader>
                <p>Body</p>
              </SlideOverContent>
            </SlideOver>
          ),
        },
      ]);
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <I18nextProvider i18n={jaTestInstance()}>
            <RouterProvider router={router} />
          </I18nextProvider>,
        );
      });
    }
    const byTestId = (id: string): HTMLElement | null =>
      document.querySelector<HTMLElement>(`[data-testid="${id}"]`);

    it("AC1: ends the header with a labelled expand link and close button when expandHref is set", async () => {
      await mountOpen("/candidates/abc");
      const expand = byTestId("slide-over-expand");
      const close = byTestId("slide-over-close");
      expect(expand?.tagName).toBe("A");
      expect(expand?.getAttribute("href")).toBe("/candidates/abc");
      expect(expand?.textContent).toBe("広げる");
      expect(close?.tagName).toBe("BUTTON");
      expect(close?.textContent).toBe("閉じる");
      // The two sit in the same trailing group, Expand first.
      expect(expand?.parentElement).toBe(close?.parentElement);
      expect(expand?.nextElementSibling).toBe(close);
      // No icon-only control anywhere in the header (§12).
      expectNoIconOnlyControl(close);
    });

    it("keeps the content on the modal layer when a consumer passes its own z (D-240)", async () => {
      const router = createMemoryRouter([
        {
          path: "/",
          Component: () => (
            <SlideOver open>
              <SlideOverContent aria-describedby={undefined} className="z-60" data-testid="content">
                <SlideOverHeader>
                  <SlideOverTitle>Candidate details</SlideOverTitle>
                </SlideOverHeader>
              </SlideOverContent>
            </SlideOver>
          ),
        },
      ]);
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <I18nextProvider i18n={jaTestInstance()}>
            <RouterProvider router={router} />
          </I18nextProvider>,
        );
      });
      const classes = byTestId("content")?.className.split(" ") ?? [];
      expect(classes).toContain(LAYER.layer);
      expect(classes).not.toContain("z-60");
    });

    it("AC1: keeps the only expand link pinned on a panel with no actions", async () => {
      await mountOpen("/candidates/abc");
      expect(byTestId("slide-over-flow")).toBeNull();
      expect(byTestId("slide-over-expand")?.hasAttribute("data-slide-over-flows")).toBe(false);
    });

    it("AC1: shows only close without expandHref", async () => {
      await mountOpen(undefined);
      expect(byTestId("slide-over-expand")).toBeNull();
      expect(byTestId("slide-over-close")?.textContent).toBe("閉じる");
    });

    it("focuses close one deferral after paint, skipping the expand link (D-245)", async () => {
      await readBeforeOverlayOpenFocus(
        () => mountOpen("/candidates/abc"),
        () => expect(document.activeElement).toBe(document.body),
      );
      await settleOverlayOpenFocus();
      expect(document.activeElement).toBe(byTestId("slide-over-close"));
    });

    it("orders expand, close, actions, details, notices, name, secondary expand and position with the last three outside the compact pinned area", async () => {
      const router = createMemoryRouter([
        {
          path: "/",
          Component: () => (
            <SlideOver open>
              <SlideOverContent aria-describedby={undefined} data-testid="content">
                <SlideOverHeader
                  expandHref="/candidates/abc"
                  position="2/5"
                  actions={
                    <>
                      <Button size="sm" data-testid="hand-prev">
                        Previous
                      </Button>
                      <Button size="sm" data-testid="hand-next">
                        Next
                      </Button>
                    </>
                  }
                  notice={<p data-testid="said">Unable to send</p>}
                >
                  <SlideOverTitle>Candidate details</SlideOverTitle>
                </SlideOverHeader>
                <p>Body</p>
              </SlideOverContent>
            </SlideOver>
          ),
        },
      ]);
      root = createRoot(container);
      await act(async () => {
        root?.render(
          <I18nextProvider i18n={jaTestInstance()}>
            <RouterProvider router={router} />
          </I18nextProvider>,
        );
      });
      const content = byTestId("content");
      if (content === null) throw new Error("content missing");
      // The shapes are CSS alone, and each draws one seat of Expand and of the
      // position: this order, less the seat a shape does not draw, is its Tab order.
      const order = [...content.querySelectorAll("a[href], button, h2, span, [data-testid='said']")]
        .map((element) => element.getAttribute("data-testid") ?? element.tagName)
        .filter((name) => name !== "SPAN");
      expect(order).toEqual([
        "slide-over-expand",
        "slide-over-close",
        "panel-position",
        "hand-prev",
        "hand-next",
        "slide-over-notice-toggle",
        "said",
        "H2",
        "slide-over-flow-position",
        "slide-over-flow-expand",
      ]);
      // What a low panel pins holds the buttons, the hands and the notices —
      // and not the name, which stays the one heading the dialog is named by.
      const pinned = content.querySelector("[data-slide-over-pinned]");
      for (const id of ["slide-over-close", "hand-next", "said"]) {
        expect(pinned?.contains(byTestId(id)), id).toBe(true);
      }
      // The second seats say the same as the first and stand outside the
      // pinned box; only what has a second seat is marked as leaving it.
      for (const [first, second] of [
        ["slide-over-expand", "slide-over-flow-expand"],
        ["panel-position", "slide-over-flow-position"],
      ] as const) {
        expect(byTestId(second)?.textContent, second).toBe(byTestId(first)?.textContent);
        expect(byTestId(second)?.getAttribute("href"), second).toBe(
          byTestId(first)?.getAttribute("href"),
        );
        expect(pinned?.contains(byTestId(second)), second).toBe(false);
      }
      expect(
        [...content.querySelectorAll("[data-slide-over-flows]")].map((element) =>
          element.getAttribute("data-testid"),
        ),
      ).toEqual(["slide-over-expand", "panel-position"]);
      const heading = content.querySelector("h2");
      expect(pinned?.contains(heading)).toBe(false);
      expect(content.getAttribute("aria-labelledby")).toBe(heading?.id);
    });

    describe("details for notices collapsed in short narrow panels (D-358)", () => {
      let say: (notices: number) => Promise<void>;

      async function mountNotices(initial: number): Promise<void> {
        function Panel() {
          const [notices, setNotices] = useState(initial);
          say = async (next) => {
            await act(async () => setNotices(next));
          };
          return (
            <SlideOver open>
              <SlideOverContent aria-describedby={undefined} data-testid="content">
                <SlideOverHeader
                  notice={
                    notices === 0 ? null : (
                      <>
                        <p role="alert">Unable to send</p>
                        {notices > 1 ? <p role="alert">Unable to load</p> : null}
                      </>
                    )
                  }
                >
                  <SlideOverTitle>Candidate details</SlideOverTitle>
                </SlideOverHeader>
                <Button data-testid="in-body">Body action</Button>
              </SlideOverContent>
            </SlideOver>
          );
        }
        const router = createMemoryRouter([{ path: "/", Component: Panel }]);
        root = createRoot(container);
        await act(async () => {
          root?.render(
            <I18nextProvider i18n={jaTestInstance()}>
              <RouterProvider router={router} />
            </I18nextProvider>,
          );
        });
      }
      const toggle = () => byTestId("slide-over-notice-toggle");
      const more = () => byTestId("slide-over-notice-more");
      const press = async () => {
        await act(async () => toggle()?.click());
      };

      it("hides details without notices, adds (+1) for a second notice and keeps collapsed notices in the DOM", async () => {
        await mountNotices(0);
        expect(toggle()).toBeNull();
        await say(1);
        expect(toggle()?.textContent).toBe("詳細");
        expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
        expect(more()).toBeNull();
        await say(2);
        expect(more()?.textContent).toBe("(+1)");
        expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
        const alerts = [
          ...(byTestId("slide-over-notice")?.querySelectorAll('[role="alert"]') ?? []),
        ];
        expect(alerts.map((alert) => alert.textContent)).toEqual([
          "Unable to send",
          "Unable to load",
        ]);
        // Closed, the box the notices stand in is not taken out of the page.
        const list = alerts[0]?.parentElement;
        expect(alerts.every((alert) => alert.parentElement === list)).toBe(true);
        expect(list?.hasAttribute("hidden")).toBe(false);
        // Opened, that box is what Details says it controls.
        await press();
        expect(toggle()?.getAttribute("aria-controls")).toBe(list?.id);
      });

      it("opened, it stays open while a notice stands; once all have left, the next notice enters closed", async () => {
        await mountNotices(1);
        await press();
        expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
        await say(2);
        expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
        await say(1);
        expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
        await say(0);
        expect(toggle()).toBeNull();
        await say(1);
        expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
      });

      it("opened notices higher than their box and with no control in them: the box takes the keyboard; closed, or when they fit, it does not", async () => {
        await mountNotices(1);
        const list =
          byTestId("slide-over-notice")?.querySelector<HTMLElement>(
            '[role="alert"]',
          )?.parentElement;
        if (list == null) throw new Error("the notices' box is missing");
        // jsdom lays nothing out: the box is told how high it and its notices are.
        let content = 100;
        Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 50 });
        Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => content });
        await say(2);
        expect(list.hasAttribute("tabindex")).toBe(false);
        await press();
        expect(list.getAttribute("tabindex")).toBe("0");
        content = 50;
        await say(1);
        expect(list.hasAttribute("tabindex")).toBe(false);
      });

      describe("the opened box holds the focus when its notices come to fit", () => {
        let content: number;
        let list: HTMLElement;
        let resized: () => void;

        beforeEach(async () => {
          const observers: { callback: () => void; targets: Set<Element> }[] = [];
          vi.stubGlobal(
            "ResizeObserver",
            class {
              private readonly entry: { callback: () => void; targets: Set<Element> };
              constructor(callback: () => void) {
                this.entry = { callback, targets: new Set() };
                observers.push(this.entry);
              }
              observe(target: Element) {
                this.entry.targets.add(target);
              }
              unobserve(target: Element) {
                this.entry.targets.delete(target);
              }
              disconnect() {
                this.entry.targets.clear();
              }
            },
          );
          await mountNotices(2);
          await settleOverlayOpenFocus();
          const box =
            byTestId("slide-over-notice")?.querySelector<HTMLElement>(
              '[role="alert"]',
            )?.parentElement;
          if (box == null) throw new Error("the notices' box is missing");
          list = box;
          resized = () => {
            for (const { callback, targets } of observers) if (targets.has(list)) callback();
          };
          content = 100;
          Object.defineProperty(list, "clientHeight", { configurable: true, get: () => 50 });
          Object.defineProperty(list, "scrollHeight", { configurable: true, get: () => content });
          // A browser drops the focus of a box that loses its tabindex. jsdom keeps
          // it, and its blur() does nothing once the attribute is gone.
          const remove = list.removeAttribute.bind(list);
          list.removeAttribute = (name) => {
            if (name === "tabindex") list.blur();
            remove(name);
          };
          await press();
          expect(list.getAttribute("tabindex")).toBe("0");
        });
        afterEach(() => {
          vi.unstubAllGlobals();
        });

        it("the box keeps the focus through a resize and a render, and stops being a Tab stop once the focus leaves", async () => {
          await act(async () => list.focus());
          content = 50;
          await act(async () => resized());
          expect(list.getAttribute("tabindex")).toBe("0");
          expect(document.activeElement).toBe(list);
          await say(1);
          expect(list.getAttribute("tabindex")).toBe("0");
          expect(document.activeElement).toBe(list);
          await act(async () => byTestId("slide-over-close")?.focus());
          expect(list.hasAttribute("tabindex")).toBe(false);
        });

        it("the box keeps a focus that arrives after the measurement and before React draws it", async () => {
          content = 50;
          await act(async () => {
            resized();
            list.focus();
          });
          expect(list.getAttribute("tabindex")).toBe("0");
          expect(document.activeElement).toBe(list);
        });
      });

      it("keeps details open on close or panel focus and pointer presses but collapses on keyboard focus in the body and scrolls the control into view", async () => {
        // jsdom lays nothing out and rings every focus: the ring and the
        // bringing into view are told to it.
        const brought = vi.fn();
        const proto = Element.prototype as { scrollIntoView?: unknown };
        const had = Object.getOwnPropertyDescriptor(proto, "scrollIntoView");
        Object.defineProperty(proto, "scrollIntoView", { configurable: true, value: brought });
        let ringed = true;
        const matches = Element.prototype.matches;
        const ring = vi.spyOn(Element.prototype, "matches").mockImplementation(function (
          this: Element,
          selector: string,
        ) {
          return selector === ":focus-visible" ? ringed : matches.call(this, selector);
        });
        const twoFrames = () =>
          act(
            () =>
              new Promise<void>((done) =>
                requestAnimationFrame(() => requestAnimationFrame(() => done())),
              ),
          );
        try {
          await mountNotices(1);
          await settleOverlayOpenFocus();
          await press();
          await act(async () => toggle()?.focus());
          await act(async () => byTestId("slide-over-close")?.focus());
          expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
          // A press on a sentence or on blank ground puts the focus on the panel.
          await act(async () => byTestId("content")?.focus());
          expect(document.activeElement).toBe(byTestId("content"));
          expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
          // A pointer's press on a button of the body: focused, not ringed.
          ringed = false;
          await act(async () => byTestId("in-body")?.focus());
          expect(toggle()?.getAttribute("aria-expanded")).toBe("true");
          await twoFrames();
          expect(brought).not.toHaveBeenCalled();
          ringed = true;
          await act(async () => toggle()?.focus());
          await act(async () => byTestId("in-body")?.focus());
          expect(document.activeElement).toBe(byTestId("in-body"));
          expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
          await twoFrames();
          expect(brought.mock.contexts).toEqual([byTestId("in-body")]);
          expect(brought).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
          await press();
          await act(async () => byTestId("slide-over-close")?.focus());
          await act(async () => byTestId("in-body")?.focus());
          expect(toggle()?.getAttribute("aria-expanded")).toBe("false");
          await twoFrames();
        } finally {
          ring.mockRestore();
          if (had === undefined) delete proto.scrollIntoView;
          else Object.defineProperty(proto, "scrollIntoView", had);
        }
      });

      it("moves focus from details to close when the last notice disappears", async () => {
        await mountNotices(1);
        await settleOverlayOpenFocus();
        await act(async () => toggle()?.focus());
        expect(document.activeElement).toBe(toggle());
        await say(0);
        expect(document.activeElement).toBe(byTestId("slide-over-close"));
      });
    });

    it("AC2: the panel is full-width below md — max-w-2xl only under the md: variant", async () => {
      await mountOpen(undefined);
      const classes = (byTestId("content")?.className ?? "").split(/\s+/);
      expect(classes).toContain("md:max-w-2xl");
      expect(classes).not.toContain("max-w-2xl");
      expect(classes).toContain("inset-0");
    });
  });
  /**
   * Radix DismissableLayer ranks stacked layers at render time and re-ranks
   * them in a later Scheduler task; until then the LOWER layer still owns
   * Escape, so an early one closes the lower layer and leaves the upper one
   * standing. The re-rank's DOM traces are the two layers' `pointer-events`:
   * the upper layer reads its index as -1 on its first render and commits
   * `none`, then `auto` after the re-rank; the lower layer goes `auto` →
   * `none` (the listener swap rides that commit's passive effects, one
   * Scheduler task later). The e2e waits for the upper layer's `auto` before
   * its Escape (`apps/web-e2e/helpers/slide-over.ts`,
   * `awaitUpperLayerOwnsEscape`) — this test is where that trace's existence
   * is pinned. Real timers, no `act`: wrapping the click in `act` drains the
   * Scheduler and the window vanishes with it.
   */
  describe("stacked layers: the layering window", () => {
    let root: Root | null = null;
    let container: HTMLElement;
    let previousActEnvironment: boolean | undefined;
    const actGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
    beforeEach(() => {
      previousActEnvironment = actGlobal.IS_REACT_ACT_ENVIRONMENT;
      actGlobal.IS_REACT_ACT_ENVIRONMENT = false;
      container = document.createElement("div");
      document.body.appendChild(container);
    });
    afterEach(() => {
      root?.unmount();
      root = null;
      container.remove();
      actGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment;
    });

    /**
     * The app's shape: the upper layer is a SIBLING owned by a host (the
     * calendar host beside the decision panel), opened by a control inside
     * the lower layer — so closing the lower layer does not take the upper
     * one with it.
     */
    function Host() {
      const [lowerOpen, setLowerOpen] = useState(true);
      const [upperOpen, setUpperOpen] = useState(false);
      return (
        <>
          <SlideOver open={lowerOpen} onOpenChange={setLowerOpen}>
            <SlideOverContent aria-describedby={undefined} data-testid="lower">
              <SlideOverTitle>Lower layer</SlideOverTitle>
              <Button data-testid="open-upper" onClick={() => setUpperOpen(true)}>
                Open upper layer
              </Button>
            </SlideOverContent>
          </SlideOver>
          <SlideOver open={upperOpen} onOpenChange={setUpperOpen}>
            <SlideOverContent aria-describedby={undefined} data-testid="upper">
              <SlideOverTitle>Upper layer</SlideOverTitle>
            </SlideOverContent>
          </SlideOver>
        </>
      );
    }

    const byTestId = (id: string): HTMLElement | null =>
      document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const microtask = (): Promise<void> => new Promise((resolve) => queueMicrotask(resolve));
    const macrotask = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
    /** Spend macrotasks until `ready` holds — bounded, so a never-true predicate fails rather than hangs. */
    async function untilMacrotask(ready: () => boolean, message?: string): Promise<void> {
      for (let round = 0; round < 200 && !ready(); round += 1) {
        await macrotask();
      }
      expect(ready(), message).toBe(true);
    }
    const pressEscape = (): void => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    };
    /** How to read AC2a going red: the early Escape no longer lands on the lower layer, so Radix ranks layers live now and the e2e's pointer-events wait (`awaitUpperLayerOwnsEscape`) has lost its reason. */
    const windowClosedEarly =
      "the early Escape missed the lower layer: Radix ranks layers live now — retire the e2e's pointer-events wait (awaitUpperLayerOwnsEscape in apps/web-e2e/helpers/slide-over.ts)";

    it("AC2: an Escape inside the window closes the LOWER layer (upper reads pointer-events none); after the re-rank the upper layer reads auto, the lower none, and one Escape closes the upper layer only", async () => {
      root = createRoot(container);
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <Host />
        </I18nextProvider>,
      );
      // Mount settles through the same Scheduler task: the lower layer's own
      // re-rank is what writes its `auto`, so wait for that, not for paint.
      await untilMacrotask(() => byTestId("lower")?.style.pointerEvents === "auto");
      const lower = byTestId("lower");
      expect(byTestId("open-upper")).not.toBeNull();

      // AC2a — the window: the click's discrete update commits in a microtask
      // (upper layer painted, both layers in the set), the re-rank has not run.
      byTestId("open-upper")?.click();
      await microtask();
      expect(
        byTestId("upper"),
        "the upper layer must be painted before the Escape, or the claim about the window is vacuous",
      ).not.toBeNull();
      expect(lower?.style.pointerEvents).toBe("auto");
      // The upper layer's own trace of the window: its first render reads its
      // index as -1 and commits `none` — the value the e2e helper waits to
      // see turn `auto` (`awaitUpperLayerOwnsEscape`).
      expect(byTestId("upper")?.style.pointerEvents).toBe("none");
      pressEscape();
      // The lower layer took the Escape: it closes, the upper one stands.
      await untilMacrotask(() => byTestId("lower") === null, windowClosedEarly);
      expect(byTestId("upper")).not.toBeNull();
      root.unmount();
      root = null;

      // AC2b — past the window: the same stack, the Scheduler task re-ranks,
      // the lower layer commits `pointer-events: none`.
      container.remove();
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <Host />
        </I18nextProvider>,
      );
      await untilMacrotask(() => byTestId("lower")?.style.pointerEvents === "auto");
      const lowerAgain = byTestId("lower");
      byTestId("open-upper")?.click();
      await untilMacrotask(() => lowerAgain?.style.pointerEvents === "none");
      expect(byTestId("upper")).not.toBeNull();
      // Past the window the upper layer reads `auto` — the trace the e2e
      // helper waits for; if Radix stops writing it, this line reds first.
      expect(byTestId("upper")?.style.pointerEvents).toBe("auto");
      // The listener swap rides that commit's passive effects, which the
      // Scheduler flushes in its next task (the same time slice on an idle
      // machine, one task later on a loaded one). One macrotask lets it run.
      await macrotask();

      // AC2b/c — one Escape now closes the upper layer only; the next one
      // closes the lower, so "the lower survived" was a live path, not a
      // layer that could not close.
      pressEscape();
      await untilMacrotask(() => byTestId("upper") === null);
      expect(byTestId("lower")).not.toBeNull();
      await untilMacrotask(() => lowerAgain?.style.pointerEvents === "auto");
      pressEscape();
      await untilMacrotask(() => byTestId("lower") === null);
    });
  });

  it("opened without a Trigger, Escape returns focus to the button that opened it (D-361)", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const page = mountTriggerlessPage(({ open, onOpenChange }) => (
      <SlideOver open={open} onOpenChange={onOpenChange}>
        <SlideOverContent aria-describedby={undefined}>
          <SlideOverTitle>Candidate details</SlideOverTitle>
          <input data-testid="field" />
        </SlideOverContent>
      </SlideOver>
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
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const page = mountTriggerlessPage(
      ({ open, onOpenChange, onCloseAutoFocus }) => (
        <SlideOver open={open} onOpenChange={onOpenChange}>
          <SlideOverContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}>
            <SlideOverTitle>Candidate details</SlideOverTitle>
            <input data-testid="field" />
          </SlideOverContent>
        </SlideOver>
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

  it("under a toast fired after it opened, one Escape closes the panel and the toast stays", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const page = mountTriggerlessPage(
      ({ open, onOpenChange }) => (
        <SlideOver open={open} onOpenChange={onOpenChange}>
          <SlideOverContent aria-describedby={undefined}>
            <SlideOverTitle>Candidate details</SlideOverTitle>
            <input data-testid="field" />
          </SlideOverContent>
        </SlideOver>
      ),
      { around: withToaster },
    );
    try {
      await page.openFrom("door-a");
      await fireToast({ title: "Proposed." });
      pressEscapeOnFocus();
      expect(document.body.querySelector('[data-testid="field"]')).toBeNull();
      expect(toastTitles()).toEqual(["Proposed."]);
    } finally {
      closeEveryToast();
      page.unmount();
    }
  });

  it("a panel stacked on a panel, under a toast: one Escape closes the upper panel alone", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    // Siblings, as the reply and scheduling panels sit beside the list's own.
    const page = mountTriggerlessPage(
      ({ open, onOpenChange }) => (
        <SlideOver open={open} onOpenChange={onOpenChange}>
          <SlideOverContent aria-describedby={undefined} data-testid="upper">
            <SlideOverTitle>Reply</SlideOverTitle>
            <input data-testid="field" />
          </SlideOverContent>
        </SlideOver>
      ),
      {
        around: (inner) =>
          withToaster(
            <>
              <SlideOver open>
                <SlideOverContent aria-describedby={undefined} data-testid="lower">
                  <SlideOverTitle>Candidate details</SlideOverTitle>
                </SlideOverContent>
              </SlideOver>
              {inner}
            </>,
          ),
      },
    );
    try {
      await page.openFrom("door-a");
      await fireToast({ title: "Reply sent." });
      pressEscapeOnFocus();
      expect(document.body.querySelector('[data-testid="upper"]')).toBeNull();
      expect(page.byTestId("lower").dataset.state).toBe("open");
      expect(toastTitles()).toEqual(["Reply sent."]);
    } finally {
      closeEveryToast();
      page.unmount();
    }
  });

  it("under a toast, a consumer's onEscapeKeyDown that prevents the default keeps the face and the toast", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const asked: KeyboardEvent[] = [];
    const page = mountTriggerlessPage(
      ({ open, onOpenChange }) => (
        <SlideOver open={open} onOpenChange={onOpenChange}>
          <SlideOverContent
            aria-describedby={undefined}
            onEscapeKeyDown={(event) => {
              asked.push(event);
              event.preventDefault();
            }}
          >
            <SlideOverTitle>Candidate details</SlideOverTitle>
            <input data-testid="field" />
          </SlideOverContent>
        </SlideOver>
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
