// @vitest-environment jsdom
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub, useRevalidator } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localeTestInstance } from "../../i18n/test-instance";
import { Dialog, DialogContent, DialogTitle } from "./dialog";
import { renderJa } from "./i18n.test-helper";
import { LAYER } from "./layers";
import { NOTICE_AFTER_CLOSE_MS } from "./overlay-closing";
import {
  closeEveryToast,
  fireToast,
  pressEscapeOnFocus,
  toastTitles,
} from "./overlay-escape.test-helper";
import { SENTENCE_AFTER_CLOSE_MS, SENTENCE_WAITS_AT_MOST_MS } from "./page-settle";
import { appendToastEntry, TOAST_VARIANT_CLASSES, Toaster, toast } from "./toast";

/**
 * Static rendering covers the labeled viewport and semantic faces. Success
 * and error pair matching text colors with their backgrounds, and no amber
 * variant exists. The close control's contract is read from a fired toast
 * mounted in jsdom; styleguide E2E covers firing, dismissal, and live regions.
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

describe("Toaster", () => {
  it("renders the labeled viewport region", () => {
    const markup = renderJa(<Toaster />);
    expect(markup).toContain('role="region"');
    expect(markup).toContain("通知");
    expect(markup).toContain("<ol");
    // The telling region is in the first document, before any toast.
    expect(markup).toContain('data-testid="toast-announcer"');
  });

  it("names the close button only by its label and dismisses that toast (D-237)", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Toaster />
        </I18nextProvider>,
      );
    });
    act(() => toast({ title: "Saved." }));
    expect(container?.querySelectorAll('[data-testid="toast"]')).toHaveLength(1);
    const close = container?.querySelector<HTMLButtonElement>('[data-testid="toast-close"]');
    expect(close).not.toBeNull();
    expect(close?.textContent).toBe("閉じる");
    expect(close?.hasAttribute("aria-label")).toBe(false);
    expect(close?.className.split(" ")).toContain("coarse-hit-height");
    act(() => close?.click());
    expect(container?.querySelectorAll('[data-testid="toast"]')).toHaveLength(0);
  });

  it("a toast's action is its own 44×44 seat on a coarse pointer, its label centred; a toast without one draws no action (D-278)", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Toaster />
        </I18nextProvider>,
      );
    });
    act(() => toast({ title: "Saved." }));
    expect(container?.querySelectorAll('[data-testid="toast"]')).toHaveLength(1);
    expect(container?.querySelector('[data-testid="toast-action"]')).toBeNull();
    let undone = 0;
    act(() =>
      toast({
        title: "Declined.",
        action: { label: "Undo", onClick: () => undone++ },
      }),
    );
    const actions = container?.querySelectorAll<HTMLButtonElement>('[data-testid="toast-action"]');
    expect(actions).toHaveLength(1);
    const action = actions?.[0];
    expect(action?.tagName).toBe("BUTTON");
    expect(action?.textContent).toBe("Undo");
    expect(action?.className.split(" ")).toEqual(
      expect.arrayContaining([
        "coarse-hit-target",
        "justify-center",
        "items-center",
        "border-border",
        "bg-surface",
        "text-meta",
      ]),
    );
    act(() => action?.click());
    expect(undone).toBe(1);
  });

  it("sits on the toast layer and leaves pointer events to Radix's inline value (D-240)", () => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Toaster />
        </I18nextProvider>,
      );
    });
    act(() => toast({ title: "Saved." }));
    const viewport = container?.querySelector("ol");
    const viewportClasses = viewport?.className.split(" ") ?? [];
    expect(viewportClasses).toContain(LAYER.toast);
    // The layer is composed last, like every other face's, so a later z
    // utility can never outrank it in tailwind-merge.
    expect(viewportClasses.at(-1)).toBe(LAYER.toast);
    // Stretched between both 16px insets, capped at 320px and pushed right by
    // the auto margin (D-280). A fixed width — `w-80`, with `max-w-full` as
    // its only cap — let the left edge leave a narrow screen.
    expect(viewportClasses).toEqual(
      expect.arrayContaining(["fixed", "right-4", "bottom-4", "left-4", "ml-auto", "max-w-80"]),
    );
    // Read past any variant prefix: `sm:w-80` would fix the width just the same.
    const utilities = viewportClasses.map((cls) => cls.slice(cls.lastIndexOf(":") + 1));
    expect(utilities.filter((utility) => /^(w|min-w|size)-/.test(utility))).toEqual([]);
    expect(utilities.filter((utility) => utility.startsWith("max-w-"))).toEqual(["max-w-80"]);
    // The root is a DismissableLayer: Radix writes `pointer-events` inline per
    // layer order, and a utility on the class would only ever lose to it.
    const entry = container?.querySelector('[data-testid="toast"]');
    expect(entry?.className.split(" ").filter((cls) => cls.startsWith("pointer-events-"))).toEqual(
      [],
    );
  });
});

describe("Toaster — Escape with no face open", () => {
  const mountTwo = async (): Promise<void> => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Toaster />
        </I18nextProvider>,
      );
    });
    // The store is the module's: what the tests above fired is still in it.
    closeEveryToast();
    await fireToast({ title: "Old notice" });
    await fireToast({ title: "New notice" });
  };

  it("Escape on the page closes the newest toast", async () => {
    await mountTwo();
    pressEscapeOnFocus();
    expect(toastTitles()).toEqual(["Old notice"]);
    closeEveryToast();
  });

  it("Escape with focus inside a toast closes that toast", async () => {
    await mountTwo();
    const older = document.body.querySelector<HTMLElement>("ol [data-testid='toast']");
    act(() => older?.focus());
    expect(document.activeElement).toBe(older);
    pressEscapeOnFocus();
    expect(toastTitles()).toEqual(["New notice"]);
    closeEveryToast();
  });
});

/** A page whose modal fires a toast: as it closes, a task before it closes, or staying open. */
function InvitePage() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="door" onClick={() => setOpen(true)}>
        Invite
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Invite members</DialogTitle>
          <button
            type="button"
            data-testid="send"
            onClick={() => {
              toast({ title: "Created one invitation." });
              setOpen(false);
            }}
          >
            Send invitation
          </button>
          <button type="button" data-testid="save" onClick={() => toast({ title: "Saved." })}>
            Save
          </button>
        </DialogContent>
      </Dialog>
      <Toaster />
    </>
  );
}

/** A face that closes on its own button. */
function ClosingFace() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" data-testid="door" onClick={() => setOpen(true)}>
        Schedule
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent>
          <DialogTitle>Schedule</DialogTitle>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** A page whose button starts the reload an action ends in. */
let reload: (() => void) | undefined;
let reloads = 0;
function ReloadingPage() {
  const revalidator = useRevalidator();
  return (
    <>
      <button type="button" data-testid="decide" onClick={() => void revalidator.revalidate()}>
        Confirm
      </button>
      <ClosingFace />
      <Toaster />
    </>
  );
}

/**
 * The store's clock is the module's, so each test's fake clock starts well
 * past where the last one stopped: the page is settled when a test begins.
 */
let clock = Date.now();
const startClock = (): void => {
  clock += 10 * 60_000;
  vi.useFakeTimers({ now: clock });
};

describe("Toaster — the sentence a screen reader is told (D-440)", () => {
  const byTestId = (id: string): HTMLElement => {
    const found = document.body.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (found === null) throw new Error(`no ${id}`);
    return found;
  };
  const boxes = (): number => document.body.querySelectorAll("ol [data-testid='toast']").length;
  const pass = (ms: number): void => act(() => void vi.advanceTimersByTime(ms));
  /** Every announcing node on the page that holds words. */
  const telling = (): Element[] =>
    [...document.body.querySelectorAll('[role="status"],[role="alert"],[aria-live]')].filter(
      (node) => node.textContent !== "",
    );
  const mount = (page: ReactNode): HTMLElement => {
    startClock();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root?.render(<I18nextProvider i18n={localeTestInstance("ja")}>{page}</I18nextProvider>);
    });
    // The store is the module's: what the tests above fired is still in it.
    closeEveryToast();
    return byTestId("toast-announcer");
  };
  afterEach(() => {
    // Unmounted on the fake clock, so a face that leaves here settles here.
    act(() => root?.unmount());
    root = null;
    act(() => void vi.runAllTimers());
    vi.useRealTimers();
  });

  it("with no face about, Radix tells the toast at once and the standing region stays empty", () => {
    const region = mount(<InvitePage />);
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("assertive");
    expect(region.textContent).toBe("");

    act(() => toast({ title: "Declined.", action: { label: "Undo", onClick() {} } }));
    expect(boxes()).toBe(1);
    // Past the two frames after which Radix fills its own region.
    pass(100);
    const heard = telling();
    expect(heard).toHaveLength(1);
    expect(heard[0]).not.toBe(region);
    expect(heard[0]?.textContent).toBe("通知 Declined.Undo");
    pass(SENTENCE_WAITS_AT_MOST_MS);
    expect(region.textContent).toBe("");
    expect(telling()).toEqual([]);
  });

  it("a toast born as its face closes is on screen at once, and told once, from the standing region, when focus has rested after the close", () => {
    const region = mount(<InvitePage />);
    act(() => byTestId("door").click());
    pass(NOTICE_AFTER_CLOSE_MS);
    act(() => byTestId("send").click());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    expect(boxes()).toBe(1);
    expect(region.textContent).toBe("");
    // The close hands focus back a task later; the longer rest counts from there.
    pass(SENTENCE_AFTER_CLOSE_MS - 50);
    // Radix's own region for this toast is not on the page.
    expect(telling()).toEqual([]);
    pass(100);
    expect(region.textContent).toBe("通知 Created one invitation.");
    expect(region.children).toHaveLength(1);
    expect(telling()).toEqual([region]);
    pass(1000);
    expect(byTestId("toast-announcer")).toBe(region);
    expect(region.textContent).toBe("");

    // Focus that moves again before it has rested asks for the longer rest again.
    act(() => byTestId("door").click());
    pass(NOTICE_AFTER_CLOSE_MS);
    act(() => byTestId("send").click());
    pass(400);
    act(() => byTestId("door").blur());
    act(() => byTestId("door").focus());
    pass(SENTENCE_AFTER_CLOSE_MS - 1);
    expect(region.textContent).toBe("");
    pass(1);
    expect(region.textContent).toBe("通知 Created one invitation.");
    pass(SENTENCE_WAITS_AT_MOST_MS);

    // Long after the close, a toast is Radix's again.
    act(() => toast({ title: "Saved." }));
    pass(100);
    expect(region.textContent).toBe("");
    expect(telling().map((node) => node.textContent)).toEqual(["通知 Saved."]);
  });

  it("a toast with no face about, born while Radix is kept quiet for an earlier one, is told once from the standing region", () => {
    const region = mount(<InvitePage />);
    act(() => byTestId("door").click());
    pass(NOTICE_AFTER_CLOSE_MS);
    act(() => byTestId("save").click());
    pass(100);
    act(() => void pressEscapeOnFocus());
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    // The close has settled, and Radix is still kept quiet for the first toast.
    pass(SENTENCE_AFTER_CLOSE_MS);
    expect(document.body.querySelector('[role="dialog"]')).toBeNull();
    act(() => toast({ title: "Declined." }));
    const heard: string[] = [];
    for (let waited = 0; waited <= SENTENCE_WAITS_AT_MOST_MS; waited += 50) {
      for (const node of telling()) {
        if (node.textContent?.includes("Declined."))
          heard.push(node === region ? "standing" : "other");
      }
      pass(50);
    }
    expect(heard.length).toBeGreaterThan(0);
    expect(new Set(heard)).toEqual(new Set(["standing"]));
    expect(region.textContent).toBe("");
  });

  it("a toast born under an open face waits for a close to begin, and is told after that close when one did", () => {
    const region = mount(<InvitePage />);
    act(() => byTestId("door").click());
    pass(NOTICE_AFTER_CLOSE_MS);
    act(() => byTestId("save").click());
    expect(boxes()).toBe(1);
    pass(NOTICE_AFTER_CLOSE_MS - 1);
    expect(region.textContent).toBe("");
    pass(1);
    expect(region.textContent).toBe("通知 Saved.");
    expect(telling()).toEqual([region]);
    // An open modal hides the page outside it, and spares this region.
    expect(region.closest('[aria-hidden="true"]')).toBeNull();
    pass(1000);

    // A toast replaced while it waited says nothing: the one that took its place is told.
    act(() => toast({ title: "Saved.", dedupeKey: "saved" }));
    act(() => toast({ title: "Saved.", dedupeKey: "saved" }));
    pass(NOTICE_AFTER_CLOSE_MS);
    expect(region.children).toHaveLength(1);
    pass(1000);

    // The face leaves a moment after the toast was born.
    act(() => byTestId("save").click());
    pass(NOTICE_AFTER_CLOSE_MS - 100);
    act(() => byTestId("dialog-close").click());
    pass(SENTENCE_AFTER_CLOSE_MS - 50);
    expect(region.textContent).toBe("");
    pass(100);
    expect(region.textContent).toBe("通知 Saved.");
  });

  it("under a face, a toast born into a load is told once the load has landed and the wait has passed, and no later than the longest wait", async () => {
    reloads = 0;
    const Stub = createRoutesStub([
      {
        path: "/",
        Component: ReloadingPage,
        loader: () => {
          reloads += 1;
          if (reloads === 1) return null;
          return new Promise<null>((resolve) => {
            reload = () => resolve(null);
          });
        },
      },
    ]);
    startClock();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(
        <I18nextProvider i18n={localeTestInstance("ja")}>
          <Stub />
        </I18nextProvider>,
      );
      await vi.advanceTimersByTimeAsync(10);
    });
    closeEveryToast();
    const region = byTestId("toast-announcer");
    const land = (): Promise<void> =>
      act(async () => {
        reload?.();
        await vi.advanceTimersByTimeAsync(0);
      });
    // The answer arrives while the page it changed is still loading.
    const decide = (): void => {
      act(() => byTestId("decide").click());
      act(() => toast({ title: "Confirmed." }));
    };
    act(() => byTestId("door").click());
    pass(NOTICE_AFTER_CLOSE_MS);

    decide();
    expect(boxes()).toBe(1);
    pass(NOTICE_AFTER_CLOSE_MS + 200);
    expect(region.textContent).toBe("");
    await land();
    pass(NOTICE_AFTER_CLOSE_MS - 1);
    expect(region.textContent).toBe("");
    pass(1);
    expect(region.textContent).toBe("通知 Confirmed.");
    pass(1000);

    // A load that does not land.
    decide();
    pass(SENTENCE_WAITS_AT_MOST_MS - 1);
    expect(region.textContent).toBe("");
    pass(1);
    expect(region.textContent).toBe("通知 Confirmed.");
    await land();
    pass(1000);

    // A load still in flight when a face leaves is the close's: it lands
    // after the rest has run out, and asks for the longer rest all the same.
    decide();
    act(() => byTestId("dialog-close").click());
    pass(SENTENCE_AFTER_CLOSE_MS + 200);
    await land();
    pass(SENTENCE_AFTER_CLOSE_MS - 1);
    expect(region.textContent).toBe("");
    pass(1);
    expect(region.textContent).toBe("通知 Confirmed.");
  });
});

describe("TOAST_VARIANT_CLASSES", () => {
  it("uses the measured §4 pairs (same-system text on tint)", () => {
    expect(TOAST_VARIANT_CLASSES.success).toContain("bg-success-tint");
    expect(TOAST_VARIANT_CLASSES.success).toContain("text-success-text");
    expect(TOAST_VARIANT_CLASSES.error).toContain("bg-error-tint");
    expect(TOAST_VARIANT_CLASSES.error).toContain("text-error-text");
    expect(TOAST_VARIANT_CLASSES.default).toContain("bg-surface");
  });

  it("offers exactly three variants without an amber toast (§4/§9)", () => {
    expect(Object.keys(TOAST_VARIANT_CLASSES).sort()).toEqual(["default", "error", "success"]);
  });
});

describe("appendToastEntry replacement by dedupeKey", () => {
  it("replaces rather than stacks an entry with the same dedupeKey", () => {
    const first = { id: 1, title: "Saved.", dedupeKey: "conditions-saved" };
    const second = { id: 2, title: "Saved.", dedupeKey: "conditions-saved" };
    const result = appendToastEntry([first], second);
    expect(result).toEqual([second]);
  });

  it("stacks entries with different or absent dedupeKey values", () => {
    const keyed = { id: 1, title: "A", dedupeKey: "a" };
    const otherKey = { id: 2, title: "B", dedupeKey: "b" };
    const keyless = { id: 3, title: "C" };
    expect(appendToastEntry([keyed], otherKey)).toEqual([keyed, otherKey]);
    expect(appendToastEntry([keyed, otherKey], keyless)).toEqual([keyed, otherKey, keyless]);
    // Keyless entries continue to stack.
    expect(appendToastEntry([keyless], { id: 4, title: "D" })).toHaveLength(2);
  });
});
