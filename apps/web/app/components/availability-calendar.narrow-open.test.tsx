// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { AvailabilityCalendar } from "./availability-calendar";

/**
 * Which days a page calendar opens on (D-450). The 3-day grid below width 720
 * opens on today, whatever the weekday, and the previous button steps back three days at
 * a time down to this week's Monday. The 7-day grid opens on this week's
 * Monday, and a 3-day grid widened to 7 days draws the week containing its
 * window. An anchored 3-day grid (the decision panel) opens on the day before
 * its anchor, as before.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Instants in the weeks of Monday 2026-12-07 and Monday 2026-12-14, in Asia/Tokyo.
const SATURDAY = "2026-12-12T09:00:00+09:00";
const SUNDAY = "2026-12-13T10:00:00+09:00";
const MONDAY = "2026-12-14T10:00:00+09:00";
const WEDNESDAY = "2026-12-16T10:00:00+09:00";

let narrowMatches = true;
const narrowListeners = new Set<() => void>();

beforeEach(() => {
  narrowMatches = true;
  narrowListeners.clear();
  // jsdom has no matchMedia; the calendar's narrow arm reads this stub, and a
  // change of width calls back its listeners.
  window.matchMedia = ((query: string) =>
    ({
      get matches() {
        return narrowMatches;
      },
      media: query,
      addEventListener: (_type: string, listener: () => void) => narrowListeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) =>
        narrowListeners.delete(listener),
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
});

let container: HTMLElement;
let root: Root;

type CalendarProps = Partial<Parameters<typeof AvailabilityCalendar>[0]>;

function mount(clock: string, props: CalendarProps = {}): void {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(clock) });
  const router = createMemoryRouter(
    [
      {
        path: "/",
        Component: () => (
          <AvailabilityCalendar
            slots={[]}
            interviews={[]}
            timeZone="Asia/Tokyo"
            locale="ja"
            leadTime={null}
            busy={false}
            submitPayload={() => true}
            {...props}
          />
        ),
      },
    ],
    { initialEntries: ["/"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.useRealTimers();
});

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

/** The day of the month each column head names, left to right. */
function columnDays(): number[] {
  const heads = Array.from(byTestId("availability-day-heads").children).slice(1);
  return heads.map((head) => Number((head.textContent ?? "").split(" ").at(-1)));
}

function prevDisabled(): boolean {
  return (byTestId("availability-prev") as HTMLButtonElement).disabled;
}

function step(direction: "prev" | "next"): void {
  act(() => {
    byTestId(`availability-${direction}`).click();
  });
}

function setNarrow(narrow: boolean): void {
  narrowMatches = narrow;
  act(() => {
    for (const listener of narrowListeners) listener();
  });
}

describe("the 3-day page grid opens on today", () => {
  it("opens three days from Saturday and steps back three days at a time until Monday", () => {
    mount(SATURDAY);
    expect(columnDays()).toEqual([12, 13, 14]);
    expect(prevDisabled()).toBe(false);
    step("prev");
    expect(columnDays()).toEqual([9, 10, 11]);
    expect(prevDisabled()).toBe(false);
    step("prev");
    expect(columnDays()).toEqual([7, 8, 9]);
    expect(prevDisabled()).toBe(true);
  });

  it("starts on today for Sunday and Wednesday and disables Previous on Monday", () => {
    mount(SUNDAY);
    expect(columnDays()).toEqual([13, 14, 15]);
    expect(prevDisabled()).toBe(false);
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();

    mount(WEDNESDAY);
    expect(columnDays()).toEqual([16, 17, 18]);
    expect(prevDisabled()).toBe(false);
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();

    mount(MONDAY);
    expect(columnDays()).toEqual([14, 15, 16]);
    expect(prevDisabled()).toBe(true);
  });
});

describe("the grids that keep their opening window", () => {
  it("opens the wide seven-day grid on Monday with Previous disabled", () => {
    narrowMatches = false;
    mount(SATURDAY);
    expect(columnDays()).toEqual([7, 8, 9, 10, 11, 12, 13]);
    expect(prevDisabled()).toBe(true);
  });

  it("starts the three-day grid one day before the anchor and uses the anchor for the lower bound", () => {
    mount(SATURDAY, { visibleDays: 3, anchorDate: "2026-12-16" });
    expect(columnDays()).toEqual([15, 16, 17]);
    act(() => root.unmount());
    container.remove();
    vi.useRealTimers();

    // An anchor on this week's Monday opens one day before it, and that day
    // is as far back as the previous button goes.
    mount(MONDAY, { visibleDays: 3, anchorDate: "2026-12-14" });
    expect(columnDays()).toEqual([13, 14, 15]);
    expect(prevDisabled()).toBe(true);
  });
});

describe("widening the 3-day page grid", () => {
  it("expands an open window to seven days starting on the Monday of its week", () => {
    mount(SATURDAY);
    expect(columnDays()).toEqual([12, 13, 14]);
    setNarrow(false);
    expect(columnDays()).toEqual([7, 8, 9, 10, 11, 12, 13]);
    expect(prevDisabled()).toBe(true);
  });

  it("expands a window advanced to next week from that Monday and preserves its position when narrowed", () => {
    mount(SATURDAY);
    step("next");
    expect(columnDays()).toEqual([15, 16, 17]);
    setNarrow(false);
    expect(columnDays()).toEqual([14, 15, 16, 17, 18, 19, 20]);
    setNarrow(true);
    expect(columnDays()).toEqual([14, 15, 16]);
  });
});
