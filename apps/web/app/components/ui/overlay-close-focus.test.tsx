// @vitest-environment jsdom
import { act, type ReactNode, useState } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localeTestInstance } from "../../i18n/test-instance";
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from "./dialog";
import { NAV_PROGRESS_FOCUS_SINK_ATTR } from "./landing-target";
import {
  type FaceUnderTestProps,
  mountTriggerlessPage,
  type TriggerlessPage,
} from "./overlay-close-focus.test-helper";
import { useOverlayCloseFocus } from "./overlay-close-focus";
import { NOTICE_AFTER_CLOSE_MS, overlayIsClosing } from "./overlay-closing";
import { settleOverlayOpenFocus } from "./overlay-open-focus.test-helper";
import { Tabs, TabsContent } from "./tabs";

/**
 * The rules of the closing focus that do not depend on which face wears
 * them, read through `Dialog`: a focus someone placed after the close is
 * left alone, a Trigger keeps the return Radix gives it, and a close that
 * no door takes lands on the heading that names the page — unless another
 * face is still open, the page changed, or the page has no such seat. A door
 * that left the page, before the close or after it, hands focus to the tab
 * panel or the open face it sat in, and to that heading otherwise. The
 * return itself is pinned per face (`dialog.test.tsx`, `slide-over.test.tsx`,
 * `sheet.test.tsx`).
 */

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let page: TriggerlessPage | null = null;
let cleanups: Array<() => void> = [];

afterEach(() => {
  page?.unmount();
  page = null;
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
});

describe("the closing focus of an overlay", () => {
  it("leaves a focus placed between the close and the closing hand where it is, Radix's pull back to the Trigger included", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });
    act(() => {
      root.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <button type="button" data-testid="bystander">
            C
          </button>
          <Dialog>
            <DialogTrigger data-testid="trigger">Open</DialogTrigger>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Panel</DialogTitle>
              <input data-testid="field" />
            </DialogContent>
          </Dialog>
        </I18nextProvider>,
      );
    });
    const byTestId = (id: string) =>
      document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    act(() => {
      byTestId("trigger")?.focus();
      byTestId("trigger")?.click();
    });
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("field"));
    act(() => {
      byTestId("field")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    byTestId("bystander")?.focus();
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(byTestId("bystander"));
  });

  // The job switcher's shape: a face that HAS a Trigger, opened by a
  // shortcut while a field on the page holds focus. Radix's return to the
  // Trigger is the destination it has always had.
  it("a face with a Trigger opened from another focused element still returns to the Trigger", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });
    let openIt: () => void = () => undefined;
    function Page() {
      const [open, setOpen] = useState(false);
      openIt = () => setOpen(true);
      return (
        <>
          <input data-testid="page-field" />
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger data-testid="trigger">Open</DialogTrigger>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Panel</DialogTitle>
              <input data-testid="field" />
            </DialogContent>
          </Dialog>
        </>
      );
    }
    act(() => {
      root.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Page />
        </I18nextProvider>,
      );
    });
    const byTestId = (id: string) =>
      document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    byTestId("page-field")?.focus();
    act(() => openIt());
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("field"));
    // Radix's return comes first: the field is not focused on the way.
    let fieldFocused = 0;
    byTestId("page-field")?.addEventListener("focus", () => {
      fieldFocused += 1;
    });
    act(() => {
      byTestId("field")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(byTestId("trigger"));
    expect(fieldFocused).toBe(0);
  });

  it("with no opener remembered, Radix's own return to the Trigger still runs", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });
    let openIt: () => void = () => undefined;
    function Page() {
      const [open, setOpen] = useState(false);
      openIt = () => setOpen(true);
      return (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogTrigger data-testid="trigger">Open</DialogTrigger>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>Panel</DialogTitle>
            <input data-testid="field" />
          </DialogContent>
        </Dialog>
      );
    }
    act(() => {
      root.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Page />
        </I18nextProvider>,
      );
    });
    // Opened while `body` holds focus: nothing is remembered.
    expect(document.activeElement).toBe(document.body);
    act(() => openIt());
    await settleOverlayOpenFocus();
    const field = document.body.querySelector<HTMLElement>('[data-testid="field"]');
    expect(document.activeElement).toBe(field);
    act(() => {
      field?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await act(async () => {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(document.body.querySelector('[data-testid="trigger"]'));
  });

  it("does not hand focus to an opener outside a modal that is still open", async () => {
    // Both faces appear in one commit while a page button holds focus, so the
    // inner face remembers a button the outer modal keeps outside itself.
    function Stacked({ open, onOpenChange }: FaceUnderTestProps) {
      // The outer modal opens in the inner one's commit and then stays open.
      const [outerOpen, setOuterOpen] = useState(false);
      if (open && !outerOpen) setOuterOpen(true);
      return (
        <>
          <Dialog open={outerOpen}>
            <DialogContent aria-describedby={undefined} data-testid="outer">
              <DialogTitle>Outside</DialogTitle>
              <button type="button" data-testid="outer-button">
                Outer button
              </button>
            </DialogContent>
          </Dialog>
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent aria-describedby={undefined} data-testid="inner">
              <DialogTitle>Inside</DialogTitle>
              <input data-testid="field" />
            </DialogContent>
          </Dialog>
        </>
      );
    }
    const mounted = mountTriggerlessPage((props) => <Stacked {...props} />);
    page = mounted;
    await mounted.openFrom("door-a");
    expect(mounted.byTestId("door-a").closest('[aria-hidden="true"]')).not.toBeNull();
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(mounted.byTestId("outer").dataset.state).toBe("open");
    expect(document.activeElement).not.toBe(mounted.byTestId("door-a"));
  });

  // The page a link or a URL landed on with the face already open: nothing
  // held focus when the face appeared, so there is no door to return to.
  function TriggerlessFace({ open, onOpenChange, onCloseAutoFocus }: FaceUnderTestProps) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}>
          <DialogTitle>Panel</DialogTitle>
          <input data-testid="field" />
        </DialogContent>
      </Dialog>
    );
  }

  const underHeading = (seat: ReactNode) => (content: ReactNode) => (
    <>
      {seat}
      {content}
    </>
  );
  const heading = (
    <h1 tabIndex={-1} data-testid="heading">
      Page
    </h1>
  );

  /** Open the face while `body` holds focus: jsdom's `click()` moves no focus. */
  async function openWithNoDoor(mounted: TriggerlessPage): Promise<void> {
    expect(document.activeElement).toBe(document.body);
    act(() => mounted.byTestId("door-a").click());
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(mounted.byTestId("field"));
  }

  it("a face that appeared with focus on body lands on the page's first h1 when it closes", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    await openWithNoDoor(mounted);
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("heading"));
  });

  // A link that arrives with the face open: the move was slow enough for the
  // navigation scrim to take focus, and the scrim is still on the page when
  // the face appears and when it closes.
  it("focus held by the navigation scrim when the face appeared is no door: the close lands on the heading", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />, {
      around: underHeading(
        <>
          {heading}
          <div tabIndex={-1} data-testid="scrim" {...{ [NAV_PROGRESS_FOCUS_SINK_ATTR]: "" }} />
        </>,
      ),
    });
    page = mounted;
    mounted.byTestId("scrim").focus();
    act(() => mounted.byTestId("door-a").click());
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(mounted.byTestId("field"));
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("heading"));
  });

  it("the page's [data-landing] seat comes before its h1", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />, {
      around: underHeading(
        <>
          {heading}
          <h2 tabIndex={-1} data-landing data-testid="landing">
            Seat
          </h2>
        </>,
      ),
    });
    page = mounted;
    await openWithNoDoor(mounted);
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("landing"));
  });

  it("a door that left the page while the face was open hands the close to the heading", async () => {
    function Vanishing({ open, onOpenChange }: FaceUnderTestProps) {
      const [gone, setGone] = useState(false);
      return (
        <>
          {gone ? null : (
            <button type="button" data-testid="row-door" onClick={() => onOpenChange(true)}>
              Row
            </button>
          )}
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Panel</DialogTitle>
              <button type="button" data-testid="answer" onClick={() => setGone(true)}>
                Answer
              </button>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    const mounted = mountTriggerlessPage((props) => <Vanishing {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    act(() => mounted.byTestId("answer").click());
    expect(document.body.querySelector('[data-testid="row-door"]')).toBeNull();
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("heading"));
  });

  it("a door that no longer takes focus hands the close to the heading", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("door-a");
    mounted.byTestId("door-a").setAttribute("disabled", "");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("heading"));
  });

  it("a consumer that only stops the default keeps the close on body, heading or not", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />, {
      around: underHeading(heading),
      onCloseAutoFocus: (event) => event.preventDefault(),
    });
    page = mounted;
    await openWithNoDoor(mounted);
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("a focus someone placed before the closing hand ran is not pulled to the heading", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    await openWithNoDoor(mounted);
    mounted.pressEscape();
    mounted.byTestId("elsewhere").focus();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("elsewhere"));
  });

  it("a face closed over a modal that is still open does not reach for the heading behind it", async () => {
    function Stacked({ open, onOpenChange }: FaceUnderTestProps) {
      const [outerOpen, setOuterOpen] = useState(false);
      if (open && !outerOpen) setOuterOpen(true);
      return (
        <>
          <Dialog open={outerOpen}>
            <DialogContent aria-describedby={undefined} data-testid="outer">
              <DialogTitle>Outside</DialogTitle>
              <button type="button" data-testid="outer-button">
                Outer button
              </button>
            </DialogContent>
          </Dialog>
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent aria-describedby={undefined} data-testid="inner">
              <DialogTitle>Inside</DialogTitle>
              <input data-testid="field" />
            </DialogContent>
          </Dialog>
        </>
      );
    }
    const mounted = mountTriggerlessPage((props) => <Stacked {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    await openWithNoDoor(mounted);
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(mounted.byTestId("outer").dataset.state).toBe("open");
    expect(document.activeElement).not.toBe(mounted.byTestId("heading"));
  });

  it("a close that left for another page does not land on the heading", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    const before = window.location.pathname;
    cleanups.push(() => window.history.replaceState(null, "", before));
    await openWithNoDoor(mounted);
    window.history.replaceState(null, "", "/another-page");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("a page with no heading seat keeps the close on body", async () => {
    const mounted = mountTriggerlessPage((props) => <TriggerlessFace {...props} />);
    page = mounted;
    await openWithNoDoor(mounted);
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
  });

  // A row of a list: its door opens the face, and the row leaves the list
  // once it was answered — while the face is open (`answer`), or after the
  // close gave the door its focus back (`leave`). The list may sit in a tab
  // panel, which can leave with it.
  let leave: (what: "row" | "panel") => void = () => undefined;
  // The door closes for its own send (HTML `disabled`) and opens again.
  let shut: (now: boolean) => void = () => undefined;
  function RowFace({
    open,
    onOpenChange,
    onCloseAutoFocus,
    inTabPanel,
  }: FaceUnderTestProps & { inTabPanel: boolean }) {
    const [gone, setGone] = useState<"none" | "row" | "panel">("none");
    const [shutNow, setShutNow] = useState(false);
    leave = setGone;
    shut = setShutNow;
    const row =
      gone === "none" ? (
        <button
          type="button"
          data-testid="row-door"
          disabled={shutNow}
          onClick={() => onOpenChange(true)}
        >
          Row
        </button>
      ) : null;
    return (
      <>
        {inTabPanel ? (
          gone === "panel" ? null : (
            <Tabs value="slot">
              <TabsContent value="slot" data-testid="tab-panel">
                {row}
              </TabsContent>
            </Tabs>
          )
        ) : (
          row
        )}
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}>
            <DialogTitle>Panel</DialogTitle>
            <button type="button" data-testid="answer" onClick={() => setGone("row")}>
              Answer
            </button>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  /** The row leaves, and the beat the shared hand waits before it moves focus is spent. */
  async function leaveAndSettle(mounted: TriggerlessPage, what: "row" | "panel"): Promise<void> {
    act(() => leave(what));
    await mounted.settleCloseFocus();
    await settleOverlayOpenFocus();
  }

  /** The right panels' own hand: stop the default and return to the door. */
  const returnToTheDoorMyself = (event: Event): void => {
    event.preventDefault();
    document.body.querySelector<HTMLElement>('[data-testid="row-door"]')?.focus();
  };

  it("a door the consumer returned to, leaving the page after the close, hands focus to the heading", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel={false} />, {
      around: underHeading(heading),
      onCloseAutoFocus: returnToTheDoorMyself,
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("row-door"));
    await leaveAndSettle(mounted, "row");
    expect(document.activeElement).toBe(mounted.byTestId("heading"));
  });

  it("a door that sat in a tab panel, leaving after the close, hands focus to that panel, and the panel to the heading", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("row-door"));
    await leaveAndSettle(mounted, "row");
    expect(document.activeElement).toBe(mounted.byTestId("tab-panel"));
    // The panel now holds the focus the close handed on: it is watched too.
    await leaveAndSettle(mounted, "panel");
    expect(document.activeElement).toBe(mounted.byTestId("heading"));
  });

  it("a door and its tab panel leaving together hand focus to the heading", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
      onCloseAutoFocus: returnToTheDoorMyself,
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    await leaveAndSettle(mounted, "panel");
    expect(document.activeElement).toBe(mounted.byTestId("heading"));
  });

  it("a focus placed in the beat after the door left is not pulled to the tab panel", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    act(() => leave("row"));
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
    mounted.byTestId("elsewhere").focus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(mounted.byTestId("elsewhere"));
  });

  it("a person who moved on before the door left is not followed: a focus that falls later stays where it fell", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    mounted.byTestId("elsewhere").focus();
    mounted.byTestId("row-door").focus();
    await leaveAndSettle(mounted, "row");
    expect(document.activeElement).toBe(document.body);
  });

  it("a person who left the door for the page itself is not followed either", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    // A press on empty page: focus leaves the door for `body`, the door stays.
    mounted.byTestId("row-door").blur();
    await mounted.settleCloseFocus();
    await leaveAndSettle(mounted, "row");
    expect(document.activeElement).toBe(document.body);
  });

  // Another window taking the keyboard blurs the door and leaves it the
  // active element: the person has not moved on, and coming back they are
  // still owed the place.
  it("a window that lost focus does not end the watch", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    const door = mounted.byTestId("row-door");
    door.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(door);
    // The window is back: the browser reports focus on the same element.
    door.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await leaveAndSettle(mounted, "row");
    expect(document.activeElement).toBe(mounted.byTestId("tab-panel"));
  });

  // A browser that reports the loss of focus of an element as it is removed
  // must not end the watch in that report: that removal is what it waits for.
  it("a focus lost in the removal itself does not end the watch", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    const door = mounted.byTestId("row-door");
    // The report comes first and is read a microtask later, by which time
    // the element is off the page.
    act(() => {
      door.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      leave("row");
    });
    await mounted.settleCloseFocus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(mounted.byTestId("tab-panel"));
  });

  // Chromium moves focus to the body when the focused control becomes unavailable.
  async function returnThenShutTheDoor(mounted: TriggerlessPage): Promise<HTMLElement> {
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    const door = mounted.byTestId("row-door");
    expect(document.activeElement).toBe(door);
    // jsdom takes no focus from an element that closes, so the loss is made
    // by hand; it is read a microtask later, with the door already closed.
    act(() => {
      door.blur();
      shut(true);
    });
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
    return door;
  }

  it("a door that went out of reach under the returned focus was not left: leaving, it hands focus to its tab panel, and to the heading with none", async () => {
    const framed = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = framed;
    await returnThenShutTheDoor(framed);
    await leaveAndSettle(framed, "row");
    expect(document.activeElement).toBe(framed.byTestId("tab-panel"));
    framed.unmount();

    const bare = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel={false} />, {
      around: underHeading(heading),
    });
    page = bare;
    await returnThenShutTheDoor(bare);
    await leaveAndSettle(bare, "row");
    expect(document.activeElement).toBe(bare.byTestId("heading"));
  });

  it("the same door back within reach takes the focus again, without scrolling the page to it", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    const door = await returnThenShutTheDoor(mounted);
    const focus = vi.spyOn(door, "focus");
    act(() => shut(false));
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(door);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    // It is still the watched one: leaving later, it hands the focus on.
    await leaveAndSettle(mounted, "row");
    expect(document.activeElement).toBe(mounted.byTestId("tab-panel"));
  });

  it("a person who moved to another hand while the door was out of reach is not followed, whether the door leaves or comes back", async () => {
    const leaving = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = leaving;
    await returnThenShutTheDoor(leaving);
    leaving.byTestId("elsewhere").focus();
    await leaveAndSettle(leaving, "row");
    expect(document.activeElement).toBe(leaving.byTestId("elsewhere"));
    leaving.unmount();

    const back = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = back;
    await returnThenShutTheDoor(back);
    back.byTestId("elsewhere").focus();
    act(() => shut(false));
    await back.settleCloseFocus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(back.byTestId("elsewhere"));
    // Moved on and then off every hand: a door that comes back is not theirs.
    back.byTestId("elsewhere").blur();
    act(() => shut(true));
    act(() => shut(false));
    await back.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
  });

  // A browser that takes the focus from a closing element and reports
  // nothing: the closing itself is read from the page.
  it("a door that lost the focus unreported as it went out of reach takes it again once back within reach", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    const door = mounted.byTestId("row-door");
    const unreported = (event: Event): void => event.stopPropagation();
    document.addEventListener("focusout", unreported, true);
    cleanups.push(() => document.removeEventListener("focusout", unreported, true));
    act(() => {
      door.blur();
      shut(true);
    });
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
    act(() => shut(false));
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(door);
  });

  it("a door back within reach once the page is another one takes no focus", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    const before = window.location.pathname;
    cleanups.push(() => window.history.replaceState(null, "", before));
    await returnThenShutTheDoor(mounted);
    window.history.replaceState(null, "", "/another-page");
    act(() => shut(false));
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("a focus a person placed in the beat is theirs afterwards too: it is not watched", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    // An element of the page React does not own, so the test can remove it.
    const theirs = document.createElement("button");
    document.body.appendChild(theirs);
    cleanups.push(() => theirs.remove());
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    act(() => leave("row"));
    await mounted.settleCloseFocus();
    theirs.focus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(theirs);
    theirs.remove();
    await mounted.settleCloseFocus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(document.body);
  });

  it("a door that left after the page became another one moves no focus", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    const before = window.location.pathname;
    cleanups.push(() => window.history.replaceState(null, "", before));
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    window.history.replaceState(null, "", "/another-page");
    await leaveAndSettle(mounted, "row");
    expect(document.activeElement).toBe(document.body);
  });

  it("a door that left its tab panel while the face was open hands the close to that panel", async () => {
    const mounted = mountTriggerlessPage((props) => <RowFace {...props} inTabPanel />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    act(() => mounted.byTestId("answer").click());
    expect(document.body.querySelector('[data-testid="row-door"]')).toBeNull();
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("tab-panel"));
  });

  it("a tab panel behind a modal that is still open is not reached for", async () => {
    // Both faces appear in one commit from a door in a page tab panel, so the
    // inner face remembers a frame the outer modal keeps behind itself.
    function Stacked({ open, onOpenChange }: FaceUnderTestProps) {
      const [outerOpen, setOuterOpen] = useState(false);
      if (open && !outerOpen) setOuterOpen(true);
      return (
        <>
          <Tabs value="slot">
            <TabsContent value="slot" data-testid="tab-panel">
              <button type="button" data-testid="row-door" onClick={() => onOpenChange(true)}>
                Row
              </button>
            </TabsContent>
          </Tabs>
          <Dialog open={outerOpen}>
            <DialogContent aria-describedby={undefined} data-testid="outer">
              <DialogTitle>Outside</DialogTitle>
            </DialogContent>
          </Dialog>
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent aria-describedby={undefined} data-testid="inner">
              <DialogTitle>Inside</DialogTitle>
              <input data-testid="field" />
            </DialogContent>
          </Dialog>
        </>
      );
    }
    const mounted = mountTriggerlessPage((props) => <Stacked {...props} />);
    page = mounted;
    await mounted.openFrom("row-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(mounted.byTestId("outer").dataset.state).toBe("open");
    expect(mounted.byTestId("tab-panel").closest('[aria-hidden="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(document.body);
  });

  // The lower face's focus trap parks a focus that fell to `body` on the
  // face's own box. Nobody chose that: the tab panel the door sat in, inside
  // that face, still takes it — after the close, and in the beat after a
  // door that left later.
  function TabbedStack({ open, onOpenChange }: FaceUnderTestProps) {
    const [redrawn, setRedrawn] = useState(false);
    leave = () => setRedrawn(true);
    return (
      <>
        <Dialog open>
          <DialogContent aria-describedby={undefined} data-testid="outer">
            <DialogTitle>Outside</DialogTitle>
            <Tabs value="slot">
              <TabsContent value="slot" data-testid="tab-panel">
                {redrawn ? null : (
                  <button type="button" data-testid="inner-door" onClick={() => onOpenChange(true)}>
                    View
                  </button>
                )}
              </TabsContent>
            </Tabs>
            <button type="button" data-testid="outer-button">
              Outer button
            </button>
          </DialogContent>
        </Dialog>
        <Dialog open={open} onOpenChange={onOpenChange}>
          <DialogContent aria-describedby={undefined} data-testid="inner">
            <DialogTitle>Inside</DialogTitle>
            <button type="button" data-testid="walk" onClick={() => setRedrawn(true)}>
              Next
            </button>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  it("a focus the lower face's trap parked on its own box is still owed to the tab panel inside it", async () => {
    const mounted = mountTriggerlessPage((props) => <TabbedStack {...props} />);
    page = mounted;
    await settleOverlayOpenFocus();
    await mounted.openFrom("inner-door");
    act(() => mounted.byTestId("walk").click());
    mounted.pressEscape();
    mounted.byTestId("outer").focus();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("tab-panel"));
  });

  it("the same parked focus, after a door that left once the close had returned to it", async () => {
    const mounted = mountTriggerlessPage((props) => <TabbedStack {...props} />);
    page = mounted;
    await settleOverlayOpenFocus();
    await mounted.openFrom("inner-door");
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("inner-door"));
    act(() => leave("row"));
    mounted.byTestId("outer").focus();
    await mounted.settleCloseFocus();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(mounted.byTestId("tab-panel"));
  });

  // D-361 (4) for a door that has left and sat in no frame: a focus placed
  // between the close and the closing hand is still someone's, and Radix's
  // pull back to the Trigger is stopped.
  it("a focus placed after the close stays where it is when the door has left and the face has a Trigger", async () => {
    function Triggered({ open, onOpenChange }: FaceUnderTestProps) {
      const [gone, setGone] = useState(false);
      return (
        <>
          {gone ? null : (
            <button type="button" data-testid="row-door" onClick={() => onOpenChange(true)}>
              Row
            </button>
          )}
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogTrigger data-testid="trigger">Open</DialogTrigger>
            <DialogContent aria-describedby={undefined}>
              <DialogTitle>Panel</DialogTitle>
              <button type="button" data-testid="answer" onClick={() => setGone(true)}>
                Answer
              </button>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    const mounted = mountTriggerlessPage((props) => <Triggered {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    await mounted.openFrom("row-door");
    act(() => mounted.byTestId("answer").click());
    mounted.pressEscape();
    mounted.byTestId("elsewhere").focus();
    await mounted.settleCloseFocus();
    expect(document.activeElement).toBe(mounted.byTestId("elsewhere"));
  });

  it("a face closed over a face still open, its door gone from that face, lands on that face's frame", async () => {
    // The outer face is on the page from the start; the inner one opens from
    // a door inside it, and the outer face redraws without that door.
    function Stacked({ open, onOpenChange }: FaceUnderTestProps) {
      const [redrawn, setRedrawn] = useState(false);
      return (
        <>
          <Dialog open>
            <DialogContent aria-describedby={undefined} data-testid="outer">
              <DialogTitle>Outside</DialogTitle>
              {redrawn ? null : (
                <button type="button" data-testid="inner-door" onClick={() => onOpenChange(true)}>
                  View
                </button>
              )}
              <button type="button" data-testid="outer-button">
                Outer button
              </button>
            </DialogContent>
          </Dialog>
          <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent aria-describedby={undefined} data-testid="inner">
              <DialogTitle>Inside</DialogTitle>
              <button type="button" data-testid="walk" onClick={() => setRedrawn(true)}>
                Next
              </button>
            </DialogContent>
          </Dialog>
        </>
      );
    }
    const mounted = mountTriggerlessPage((props) => <Stacked {...props} />, {
      around: underHeading(heading),
    });
    page = mounted;
    await settleOverlayOpenFocus();
    await mounted.openFrom("inner-door");
    act(() => mounted.byTestId("walk").click());
    expect(document.body.querySelector('[data-testid="inner-door"]')).toBeNull();
    mounted.pressEscape();
    await mounted.settleCloseFocus();
    expect(mounted.byTestId("outer").dataset.state).toBe("open");
    expect(document.activeElement).toBe(mounted.byTestId("outer"));
  });

  // A face closed by a held Enter returns its focus to the door, and the
  // key's repeats would press that door: the face would open again.
  it("the repeats of the Enter that closed the face reach nothing until the key comes up or a fresh press arrives", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    cleanups.push(() => {
      act(() => root.unmount());
      container.remove();
    });
    let setOpenNow: (open: boolean) => void = () => undefined;
    let consumerKeepsTheFocus = false;
    function Page() {
      const [open, setOpen] = useState(false);
      setOpenNow = setOpen;
      return (
        <>
          <a href="#elsewhere" data-testid="later-landing">
            T
          </a>
          <Dialog open={open} onOpenChange={setOpen}>
            <DialogTrigger data-testid="trigger">Open</DialogTrigger>
            <DialogContent
              aria-describedby={undefined}
              onCloseAutoFocus={(event) => {
                if (consumerKeepsTheFocus) event.preventDefault();
              }}
            >
              <DialogTitle>Panel</DialogTitle>
              <input data-testid="field" />
            </DialogContent>
          </Dialog>
        </>
      );
    }
    act(() => {
      root.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Page />
        </I18nextProvider>,
      );
    });
    const byTestId = (id: string) =>
      document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    const openAndClose = async (close: () => void) => {
      act(() => {
        byTestId("trigger")?.focus();
        setOpenNow(true);
      });
      await settleOverlayOpenFocus();
      act(close);
      await act(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      });
      expect(document.body.querySelector('[role="dialog"]')).toBeNull();
      if (!consumerKeepsTheFocus) expect(document.activeElement).toBe(byTestId("trigger"));
    };
    /** Whether an Enter `keydown` aimed at `on` reached it unprevented. */
    const enterReaches = (on: string, repeat: boolean): boolean => {
      const event = new KeyboardEvent("keydown", {
        key: "Enter",
        repeat,
        bubbles: true,
        cancelable: true,
      });
      let arrived = false;
      const arrive = () => {
        arrived = true;
      };
      byTestId(on)?.addEventListener("keydown", arrive);
      byTestId(on)?.dispatchEvent(event);
      byTestId(on)?.removeEventListener("keydown", arrive);
      return arrived && !event.defaultPrevented;
    };
    const enterComesUp = () =>
      document.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));

    // The face's own send closed it under the held key.
    await openAndClose(() => setOpenNow(false));
    expect(enterReaches("trigger", true)).toBe(false);
    // Wherever the focus lands a beat later is covered as well.
    expect(enterReaches("later-landing", true)).toBe(false);
    enterComesUp();
    expect(enterReaches("trigger", true)).toBe(true);

    // A fresh press ends the hold and is delivered, and so are its repeats.
    await openAndClose(() => setOpenNow(false));
    expect(enterReaches("trigger", false)).toBe(true);
    expect(enterReaches("trigger", true)).toBe(true);

    // A consumer that chose the destination itself gets the same hold.
    consumerKeepsTheFocus = true;
    await openAndClose(() => setOpenNow(false));
    expect(enterReaches("later-landing", true)).toBe(false);
    enterComesUp();
    consumerKeepsTheFocus = false;

    // Closed without an Enter: the next press is a fresh one, and arrives.
    await openAndClose(() => {
      byTestId("field")?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(enterReaches("trigger", false)).toBe(true);
    enterComesUp();
  });
});

describe("the closing interval's timer", () => {
  it("ends the interval on the document it began on, even once that document is gone", () => {
    function Face() {
      const { face } = useOverlayCloseFocus(undefined);
      return <div ref={face} />;
    }
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);
    act(() => root.render(<Face />));
    vi.useFakeTimers();
    const page = globalThis.document;
    try {
      // The face leaves: the interval begins and its timer is armed.
      act(() => root.unmount());
      container.remove();
      expect(overlayIsClosing()).toBe(true);
      // The environment is torn down before the timer fires.
      Reflect.deleteProperty(globalThis, "document");
      vi.advanceTimersByTime(NOTICE_AFTER_CLOSE_MS);
      expect(overlayIsClosing()).toBe(false);
    } finally {
      globalThis.document = page;
      vi.useRealTimers();
    }
  });
});
