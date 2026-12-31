// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { CalendarBusyRead } from "../lib/use-calendar-busy-read";
import jaAvailability from "../locales/ja/availability.json";
import { AvailabilityCalendar } from "./availability-calendar";
import { unpressable } from "../testing/unpressable";

/**
 * The status seat's hand when its pressed read's answer and the end of that
 * read reach the calendar one draw apart (design README §8, D-295). A
 * fetcher's answer can be read the moment it arrives, while its state
 * follows in a transition, so a draw in between shows the seat the next
 * answer while its hand is still disabled. The pages' own suite
 * (`routes/calendar-busy-read.interaction.test.tsx`) hears both at once;
 * here the seat is handed each draw as it is. The seat's fourth state, a
 * connection whose grant has expired (D-445), is said in its own resident
 * status region and takes the focus the same way.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  // jsdom has no matchMedia; the calendar's narrow arm reads this stub.
  window.matchMedia = ((query: string) =>
    ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
});

const SENTENCE = jaAvailability.toolbar.calendarReadFailed;
const EXPIRED = jaAvailability.toolbar.calendarExpired;

let container: HTMLElement;
let root: Root;
let reloads: number;

/** One draw of the seat: the state it is in, and what its read says. */
interface Draw {
  calendarStatus: "connected" | "readFailed" | "expired";
  failure: CalendarBusyRead["failure"];
  reading: boolean;
}

const failed = (): NonNullable<CalendarBusyRead["failure"]> => ({ readFailed: true });

/** The seat's host: it is handed each draw, and the calendar under it stays mounted. */
let show: (next: Draw) => void;

function Host() {
  const [shown, setShown] = useState<Draw | null>(null);
  show = setShown;
  if (shown === null) return null;
  return (
    <AvailabilityCalendar
      slots={[]}
      interviews={[]}
      timeZone="Asia/Tokyo"
      locale="ja"
      leadTime={null}
      busy={false}
      submitPayload={() => true}
      calendarStatus={shown.calendarStatus}
      calendarRead={{
        failure: shown.failure,
        reading: shown.reading,
        reload: () => {
          reloads += 1;
        },
      }}
    />
  );
}

function draw(next: Draw): void {
  act(() => {
    show(next);
  });
}

beforeEach(() => {
  reloads = 0;
  const router = createMemoryRouter([{ path: "/", Component: Host }], { initialEntries: ["/"] });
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
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

const hand = () =>
  byTestId("availability-calendar-read-failed-retry") as unknown as HTMLButtonElement;
const announced = () => byTestId("availability-calendar-read-failed").textContent;
const expired = () => byTestId("availability-calendar-expired");

/** The seat told of `first`, its hand focused and pressed: the read is on its way. */
function press(first: NonNullable<CalendarBusyRead["failure"]>): void {
  draw({ calendarStatus: "readFailed", failure: first, reading: false });
  hand().focus();
  act(() => {
    hand().click();
  });
  expect(reloads).toBe(1);
  // The focus fell back to the page while the read was out: a browser that
  // did not keep it on the spinning hand. The fall is made by hand.
  hand().blur();
  draw({ calendarStatus: "readFailed", failure: first, reading: true });
  expect(unpressable(hand())).toBe(true);
  expect(announced()).toBe("");
  expect(document.activeElement).toBe(document.body);
}

it("a failed answer that arrives a draw before its read is over keeps the focus on the hand, and is said again only once the hand is offered again", () => {
  press(failed());
  const second = failed();

  // The answer is here, and the hand is still the pressed, disabled one.
  draw({ calendarStatus: "readFailed", failure: second, reading: true });
  expect(unpressable(hand())).toBe(true);
  // Said with a hand nobody can press, it would be said for a seat still busy.
  expect(announced()).toBe("");

  draw({ calendarStatus: "readFailed", failure: second, reading: false });
  expect(unpressable(hand())).toBe(false);
  expect(announced()).toBe(SENTENCE);
  expect(document.activeElement).toBe(hand());
});

it("events that arrive a draw before their read is over hand the focus to the status", () => {
  press(failed());

  draw({ calendarStatus: "connected", failure: null, reading: true });
  draw({ calendarStatus: "connected", failure: null, reading: false });
  expect(announced()).toBe("");
  expect(document.activeElement).toBe(byTestId("availability-calendar-status-text"));
});

it("an expired connection is said in a status region that was already there, with no hand and no read-failed sentence (D-445)", () => {
  draw({ calendarStatus: "connected", failure: null, reading: false });
  // Resident before the seat changes, so the sentence is announced on arrival.
  expect(expired().getAttribute("role")).toBe("status");
  expect(expired().textContent).toBe("");

  draw({ calendarStatus: "expired", failure: null, reading: false });
  expect(expired().getAttribute("role")).toBe("status");
  expect(expired().textContent).toBe(EXPIRED);
  expect(announced()).toBe("");
  expect(container.querySelector("[data-testid='availability-calendar-read-failed-retry']")).toBe(
    null,
  );
  expect(container.querySelector("[data-testid='availability-calendar-status-text']")).toBe(null);
});

it("a pressed read whose answer finds the grant expired hands the focus to the expired sentence (D-445)", () => {
  press(failed());

  draw({ calendarStatus: "expired", failure: null, reading: true });
  draw({ calendarStatus: "expired", failure: null, reading: false });
  expect(announced()).toBe("");
  expect(expired().textContent).toBe(EXPIRED);
  expect(document.activeElement).toBe(expired());
});
