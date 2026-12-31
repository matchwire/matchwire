// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OVERLAY_OPEN_FOCUS_DELAY,
  overlayOpenAutoFocus,
  resolveOverlayOpenFocusTarget,
  scheduleOverlayOpenFocus,
} from "./overlay-open-focus";

/**
 * AC1/AC2 — the shared opening focus: nothing moves in the task that opens
 * the face, the resolved target takes focus one deferral later, and the
 * deferral stands down for a face that left or a focus that already landed
 * inside. The target resolution follows Radix's own order (first non-link
 * tabbable, else the container), so the destination is today's.
 */

let container: HTMLDivElement;
let trigger: HTMLButtonElement;

function mountFace(inner: string): void {
  trigger = document.createElement("button");
  trigger.textContent = "open";
  document.body.appendChild(trigger);
  trigger.focus();
  container = document.createElement("div");
  container.setAttribute("role", "dialog");
  container.tabIndex = -1;
  container.innerHTML = inner;
  document.body.appendChild(container);
}

/** Radix dispatches a cancelable custom event on the FocusScope container. */
function dispatchOpen(handler: (event: Event) => void): Event {
  const event = new CustomEvent("focusScope.autoFocusOnMount", {
    bubbles: false,
    cancelable: true,
  });
  container.addEventListener("focusScope.autoFocusOnMount", handler, { once: true });
  container.dispatchEvent(event);
  return event;
}

/** The deferral's own clock: one frame plus a macrotask covers every rung. */
function tick(): void {
  vi.advanceTimersToNextFrame();
  vi.advanceTimersByTime(1);
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["requestAnimationFrame", "cancelAnimationFrame", "setTimeout", "clearTimeout"],
  });
});

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

describe("resolveOverlayOpenFocusTarget (AC2)", () => {
  it("explicit target first, then the first non-link tabbable in document order, else the container", () => {
    mountFace(
      '<a href="/x" id="link">link</a><input hidden id="hid"><button disabled id="dis">d</button><input type="hidden" id="hiddenInput"><span tabindex="-1" id="neg">n</span><textarea id="first"></textarea><button id="second">b</button>',
    );
    const first = container.querySelector<HTMLElement>("#first");
    expect(resolveOverlayOpenFocusTarget(container)).toBe(first);
    const second = container.querySelector<HTMLElement>("#second");
    expect(resolveOverlayOpenFocusTarget(container, () => second)).toBe(second);
    // A resolver that finds nothing falls through to the default order.
    expect(resolveOverlayOpenFocusTarget(container, () => null)).toBe(first);
  });

  it("a face whose only tabbables are links lands on the container itself", () => {
    mountFace('<a href="/x">one</a><a href="/y">two</a>');
    expect(resolveOverlayOpenFocusTarget(container)).toBe(container);
  });

  it("tabindex>=0 counts, inert does not", () => {
    mountFace(
      '<div inert><button id="in-inert">x</button></div><div tabindex="0" id="roving">r</div>',
    );
    expect(resolveOverlayOpenFocusTarget(container)).toBe(container.querySelector("#roving"));
  });
});

describe("scheduleOverlayOpenFocus (AC1)", () => {
  it("prevents Radix's default, leaves focus on the trigger, then focuses the target with preventScroll one deferral later", () => {
    mountFace('<input id="first">');
    const first = container.querySelector<HTMLInputElement>("#first");
    if (first === null) throw new Error("missing input");
    const focus = vi.spyOn(first, "focus");
    const event = dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(trigger);
    tick();
    expect(document.activeElement).toBe(first);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
  });

  it("does nothing when the face left the DOM inside the deferral (Escape first)", () => {
    mountFace('<input id="first">');
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    container.remove();
    tick();
    expect(document.activeElement).toBe(trigger);
  });

  it("does not override a focus that already landed inside the face", () => {
    mountFace('<input id="first"><button id="chosen">c</button>');
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    container.querySelector<HTMLElement>("#chosen")?.focus();
    tick();
    expect(document.activeElement).toBe(container.querySelector("#chosen"));
  });

  it("focus parked on the face itself inside the deferral (FocusScope's mutation trap) still lands on the destination", () => {
    mountFace('<input id="first">');
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    container.focus();
    expect(document.activeElement).toBe(container);
    tick();
    expect(document.activeElement).toBe(container.querySelector("#first"));
  });

  it("a Tab that moved focus outside during the deferral still ends inside the face", () => {
    mountFace('<input id="first">');
    const neighbour = document.createElement("button");
    document.body.appendChild(neighbour);
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    neighbour.focus();
    tick();
    expect(document.activeElement).toBe(container.querySelector("#first"));
  });

  it("stands down when a newer face opened on top inside the deferral", () => {
    mountFace('<input id="first">');
    container.setAttribute("data-state", "open");
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    const upper = document.createElement("div");
    upper.setAttribute("role", "dialog");
    upper.setAttribute("data-state", "open");
    document.body.appendChild(upper);
    tick();
    expect(document.activeElement).toBe(trigger);
    // A face nested INSIDE this one is not "on top": the move still lands.
    upper.remove();
    container.appendChild(upper);
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    tick();
    expect(document.activeElement).toBe(container.querySelector("#first"));
  });

  it("a target that refuses focus leaves the face itself focused, never nowhere", () => {
    mountFace("<p>prose only</p>");
    dispatchOpen((e) => scheduleOverlayOpenFocus(e, () => document.createElement("button")));
    tick();
    expect(document.activeElement).toBe(container);
  });

  it("a first candidate that refuses focus hands over to the next, as Radix's focusFirst does", () => {
    mountFace('<button id="shy">s</button><input id="next">');
    const shy = container.querySelector<HTMLButtonElement>("#shy");
    // A display:none control is tabbable by attribute but refuses focus.
    vi.spyOn(shy as HTMLButtonElement, "focus").mockImplementation(() => {});
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    tick();
    expect(document.activeElement).toBe(container.querySelector("#next"));
  });

  it("a text input that took focus has its contents selected, as Radix's select: true did", () => {
    mountFace('<input id="first" value="Ao Hoshino">');
    const first = container.querySelector<HTMLInputElement>("#first");
    if (first === null) throw new Error("missing input");
    const select = vi.spyOn(first, "select");
    dispatchOpen((e) => scheduleOverlayOpenFocus(e));
    tick();
    expect(document.activeElement).toBe(first);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it("the deferral is at least one frame: a synchronous run would have moved focus before the tick", () => {
    const run = vi.fn();
    OVERLAY_OPEN_FOCUS_DELAY(run);
    expect(run).not.toHaveBeenCalled();
    tick();
    expect(run).toHaveBeenCalledTimes(1);
  });

  // The frame half is the page's clock, the task half is not: a teardown that
  // removes the document between the two leaves the task to fire on no page.
  it("a beat whose page is gone before its task half runs nothing", () => {
    const run = vi.fn(() => document.activeElement);
    const page = globalThis.document;
    OVERLAY_OPEN_FOCUS_DELAY(run);
    vi.advanceTimersToNextFrame();
    try {
      Reflect.deleteProperty(globalThis, "document");
      expect(() => vi.advanceTimersByTime(1)).not.toThrow();
    } finally {
      globalThis.document = page;
    }
    expect(run).not.toHaveBeenCalled();
  });
});

describe("overlayOpenAutoFocus (R3)", () => {
  it("the consumer's handler runs first; its preventDefault retires the shared default", () => {
    mountFace('<input id="first">');
    const consumer = vi.fn((event: Event) => event.preventDefault());
    dispatchOpen(overlayOpenAutoFocus(consumer, undefined));
    expect(consumer).toHaveBeenCalledTimes(1);
    tick();
    expect(document.activeElement).toBe(trigger);
  });

  it("without a consumer veto the explicit target wins over the first tabbable", () => {
    mountFace('<input id="first"><button id="named">n</button>');
    const consumer = vi.fn();
    dispatchOpen(
      overlayOpenAutoFocus(consumer, (face) => face.querySelector<HTMLElement>("#named")),
    );
    expect(consumer).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
    tick();
    expect(document.activeElement).toBe(container.querySelector("#named"));
  });
});

describe("the press that opened the face is spent", () => {
  const keyReaches = (target: Element, key: string, repeat: boolean): boolean => {
    const event = new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true });
    target.dispatchEvent(event);
    return !event.defaultPrevented;
  };
  const keyComesUp = (key: string): void => {
    document.dispatchEvent(new KeyboardEvent("keyup", { key, bubbles: true }));
  };

  it("from the open on, the repeats of Enter and Space reach nothing on the page until the key comes up or a fresh press arrives", () => {
    mountFace('<textarea id="first"></textarea>');
    const field = container.querySelector("#first") as HTMLElement;
    dispatchOpen(overlayOpenAutoFocus(undefined, undefined));
    // Before the landing the door still holds the focus: a repeat there
    // would close the face it opened.
    expect(keyReaches(trigger, "Enter", true)).toBe(false);
    tick();
    expect(document.activeElement).toBe(field);
    expect(keyReaches(field, "Enter", true)).toBe(false);
    expect(keyReaches(field, " ", true)).toBe(false);
    // Another key's repeats are not this hand's.
    expect(keyReaches(field, "ArrowDown", true)).toBe(true);
    keyComesUp("Enter");
    expect(keyReaches(field, "Enter", true)).toBe(true);

    // A fresh press ends the hold and is delivered, and so are its repeats.
    dispatchOpen(overlayOpenAutoFocus(undefined, undefined));
    expect(keyReaches(field, " ", true)).toBe(false);
    expect(keyReaches(field, "Enter", false)).toBe(true);
    expect(keyReaches(field, "Enter", true)).toBe(true);
  });

  it("a consumer that retires the shared landing still has the press spent", () => {
    mountFace('<input id="first">');
    dispatchOpen(overlayOpenAutoFocus((event) => event.preventDefault(), undefined));
    expect(keyReaches(trigger, "Enter", true)).toBe(false);
    keyComesUp("Enter");
    expect(keyReaches(trigger, "Enter", true)).toBe(true);
  });
});
