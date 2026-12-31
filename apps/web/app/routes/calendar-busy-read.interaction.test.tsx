// @vitest-environment jsdom
import { act, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaAvailability from "../locales/ja/availability.json";
import jaCommon from "../locales/ja/common.json";
import type { CalendarConnectionStatus } from "../lib/use-calendar-busy-read";
import { weekStartOf, zonedCalendarDate, zonedDateTimeToUtc } from "../lib/zoned-time";
import AvailabilityPanel from "./calendar";
import OrgCalendarPage from "./org-calendar";
import { unpressable } from "../testing/unpressable";

/**
 * The two availability calendars' read of the external events when it never
 * reaches the server's answer, or the server could not read every live
 * calendar (design README §8, D-295, D-445): the page stays, the status seat
 * says the visible week could not be read and offers the hand that reads it
 * again, and events that arrived stay through a failed re-read. An expired
 * connection is said in the seat with no hand. The read's wire answers
 * `ReadFailed` through its `clientLoader` (`read-transport-coverage.test.ts`
 * runs that seat); here the wire's answer is handed to the page as the router
 * would hand it.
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
const CONNECTED = jaAvailability.toolbar.calendarConnected;
const EXPIRED = jaAvailability.toolbar.calendarExpired;

/** The visible week's Monday as YYYY-MM-DD in the mounted zone. */
function mondayDate(): string {
  return zonedCalendarDate(weekStartOf(new Date(), "Asia/Tokyo"), "Asia/Tokyo");
}

/** One event on the visible week's Monday, as the wire answers it. */
function oneEvent(flags: { unread?: boolean; expired?: boolean } = {}): {
  intervals: { start: string; end: string }[];
  unread: boolean;
  expired: boolean;
} {
  const monday = mondayDate();
  return {
    intervals: [
      {
        start: zonedDateTimeToUtc(monday, "11:00", "Asia/Tokyo").toISOString(),
        end: zonedDateTimeToUtc(monday, "12:30", "Asia/Tokyo").toISOString(),
      },
    ],
    unread: flags.unread === true,
    expired: flags.expired === true,
  };
}

/** What the read's wire does with one request. */
type Answer =
  /** The week's events arrive. */
  | "events"
  /** The server answered, but a live calendar did not: only part of the week's events. */
  | "unread"
  /** The live calendars' events arrive beside an expired connection. */
  | "expired"
  /** The read found the one live grant dead: no events, an expired connection. */
  | "expiredNow"
  /** The read never reached the server's answer (`guardRead`). */
  | "failed"
  /** The server refused: the session is over. */
  | "refused"
  /** Nothing yet — `settle` answers it. */
  | "held";

const FACES = [
  {
    face: "candidate",
    pagePath: "/availability",
    busyPath: "/api/availability-busy",
    Page: AvailabilityPanel as unknown as ComponentType<{ loaderData: unknown }>,
    loaderData: {
      metaTitle: "matchwire",
      slots: [],
      timeZone: "Asia/Tokyo",
      leadTime: null,
      interviews: [],
    },
  },
  {
    face: "staff",
    pagePath: "/org/calendar",
    busyPath: "/api/org-availability-busy",
    Page: OrgCalendarPage as unknown as ComponentType<{ loaderData: unknown }>,
    loaderData: {
      metaTitle: "matchwire",
      slots: [],
      timeZone: "Asia/Tokyo",
      interviews: [],
      team: { members: [], interviews: [] },
    },
  },
] as const;

describe.each(FACES)("$face calendar: the external events' read", (FACE) => {
  let container: HTMLElement;
  let root: Root;
  let answers: Answer[];
  let asked: number;
  let held: Array<(answer: Exclude<Answer, "held">) => void>;
  let router: ReturnType<typeof createMemoryRouter>;
  /** What the page's loader says of the person's connections, each time it is read. */
  let calendar: CalendarConnectionStatus;

  function respond(answer: Exclude<Answer, "held">): unknown {
    if (answer === "refused") throw data(null, { status: 401 });
    if (answer === "failed") return { readFailed: true };
    if (answer === "expiredNow") return { intervals: [], unread: false, expired: true };
    return oneEvent({ unread: answer === "unread", expired: answer === "expired" });
  }

  function Host() {
    const loaderData = useLoaderData();
    return <FACE.Page loaderData={loaderData} />;
  }

  async function mount(connection: CalendarConnectionStatus): Promise<void> {
    asked = 0;
    held = [];
    calendar = connection;
    router = createMemoryRouter(
      [
        {
          path: FACE.pagePath,
          loader: () => ({ ...FACE.loaderData, calendar }),
          action: async () => ({ ok: true, done: "add-slots", addedCount: 1 }),
          HydrateFallback: () => null,
          Component: Host,
          ErrorBoundary: () => <p data-testid="boundary" />,
        },
        {
          path: FACE.busyPath,
          loader: async () => {
            asked += 1;
            const answer = answers.shift() ?? "events";
            if (answer !== "held") return respond(answer);
            const settled = await new Promise<Exclude<Answer, "held">>((resolve) => {
              held.push(resolve);
            });
            return respond(settled);
          },
        },
      ],
      { initialEntries: [FACE.pagePath] },
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root.render(
        <I18nextProvider i18n={jaTestInstance()}>
          <RouterProvider router={router} />
          <Toaster />
        </I18nextProvider>,
      );
    });
    await flush();
  }

  const connected = { configured: true, live: true, expired: false };
  const unconnected = { configured: true, live: false, expired: false };

  afterEach(async () => {
    for (const close of Array.from(
      container.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
    )) {
      await act(async () => close.click());
    }
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  /** Let the router process a response/revalidation before asserting. */
  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  /** Answers the oldest read still on its way. */
  async function settle(answer: Exclude<Answer, "held">): Promise<void> {
    const resolve = held.shift();
    if (resolve === undefined) throw new Error("no read is on its way");
    await act(async () => resolve(answer));
    await flush();
  }

  function byTestId(testId: string): HTMLElement {
    const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
    if (element === null) throw new Error(`${testId} missing`);
    return element;
  }

  function queryTestId(testId: string): HTMLElement | null {
    return container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  }

  async function click(testId: string): Promise<void> {
    await act(async () => {
      byTestId(testId).click();
    });
    await flush();
  }

  const bands = () => container.querySelectorAll('[data-testid^="availability-busy-"]').length;
  const announced = () => byTestId("availability-calendar-read-failed").textContent;
  const retry = () =>
    byTestId("availability-calendar-read-failed-retry") as unknown as HTMLButtonElement;

  /** The seat says the week could not be read, in the shape of the other two states. */
  function expectTold(): void {
    const seat = byTestId("availability-calendar-status-readFailed");
    expect(announced()).toBe(SENTENCE);
    expect(byTestId("availability-calendar-read-failed").getAttribute("role")).toBe("status");
    expect(retry().textContent).toBe(jaCommon.error.reload);
    // The dot is the unconnected one: nothing is laid over the grid.
    expect(seat.querySelector("[aria-hidden='true'].rounded-full")?.className).toContain(
      "bg-error-text",
    );
    expect(seat.textContent).not.toContain(CONNECTED);
    expect(queryTestId("availability-calendar-settings-link")).not.toBeNull();
    expect(queryTestId("availability-legend-busy")).toBeNull();
    expect(bands()).toBe(0);
    expect(queryTestId("boundary")).toBeNull();
  }

  /** The seat says connected, and the week's events are laid over the grid. */
  function expectEvents(): void {
    expect(byTestId("availability-calendar-status-connected").textContent).toContain(CONNECTED);
    expect(announced()).toBe("");
    expect(queryTestId("availability-calendar-read-failed-retry")).toBeNull();
    expect(queryTestId("availability-legend-busy")).not.toBeNull();
    expect(bands()).toBe(1);
  }

  /** The seat says a connection has expired: the red dot, no hand, and Settings where it is mended. */
  function expectExpired(overlaid: boolean): void {
    const seat = byTestId("availability-calendar-status-expired");
    expect(byTestId("availability-calendar-expired").textContent).toBe(EXPIRED);
    expect(byTestId("availability-calendar-expired").getAttribute("role")).toBe("status");
    expect(seat.querySelector("[aria-hidden='true'].rounded-full")?.className).toContain(
      "bg-error-text",
    );
    expect(seat.textContent).not.toContain(CONNECTED);
    expect(announced()).toBe("");
    expect(queryTestId("availability-calendar-read-failed-retry")).toBeNull();
    expect(queryTestId("availability-calendar-settings-link")).not.toBeNull();
    expect(queryTestId("availability-legend-busy") !== null).toBe(overlaid);
    expect(queryTestId("boundary")).toBeNull();
  }

  /** Adds one open time through the grid's card: the router re-reads the events behind it. */
  async function saveOneSlot(): Promise<void> {
    const col = container.querySelector<HTMLElement>('[data-col-index="0"]');
    if (col === null) throw new Error("column missing");
    await act(async () => {
      for (const type of ["pointerdown", "pointerup"]) {
        col.dispatchEvent(
          new MouseEvent(type, { bubbles: true, cancelable: true, clientY: 450, button: 0 }),
        );
      }
    });
    await click("availability-card-confirm");
  }

  it("a week that could not be read is told in the status seat; the hand reads it again and the status takes the focus (AC6)", async () => {
    answers = ["failed", "held"];
    await mount(connected);
    expectTold();

    retry().focus();
    await click("availability-calendar-read-failed-retry");
    // On its way: the hand is busy, and the sentence is shown without being announced.
    expect(unpressable(retry())).toBe(true);
    expect(retry().getAttribute("aria-busy")).toBe("true");
    expect(announced()).toBe("");
    expect(byTestId("availability-calendar-status-readFailed").textContent).toContain(SENTENCE);

    await settle("events");
    expectEvents();
    expect(document.activeElement).toBe(byTestId("availability-calendar-status-text"));
    expect(asked).toBe(2);
  });

  it("a pressed read that fails again says the sentence again and keeps the focus on the hand (AC6)", async () => {
    answers = ["failed", "held"];
    await mount(connected);
    retry().focus();
    await click("availability-calendar-read-failed-retry");
    expect(announced()).toBe("");

    await settle("failed");
    expectTold();
    expect(unpressable(retry())).toBe(false);
    expect(document.activeElement).toBe(retry());
  });

  it("a focus the person moved while the pressed read was on its way is left alone (AC6)", async () => {
    answers = ["failed", "held"];
    await mount(connected);
    await click("availability-calendar-read-failed-retry");
    byTestId("availability-calendar-settings-link").focus();

    await settle("events");
    expectEvents();
    expect(document.activeElement).toBe(byTestId("availability-calendar-settings-link"));
  });

  it("walking to another week keeps the sentence until that week answers, and a week that fails too is not said twice (AC7)", async () => {
    answers = ["failed", "held", "held"];
    await mount(connected);
    const region = byTestId("availability-calendar-read-failed");
    const said: string[] = [];
    const observer = new MutationObserver(() => said.push(region.textContent));
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    await click("availability-next");
    // Waiting for the next week: the seat does not go back to connected.
    expect(queryTestId("availability-calendar-status-connected")).toBeNull();
    expect(announced()).toBe(SENTENCE);
    await settle("failed");
    expectTold();
    expect(byTestId("availability-calendar-read-failed")).toBe(region);
    // The announced region was never rewritten: nothing is read out again.
    expect(said).toEqual([]);

    await click("availability-prev");
    expect(announced()).toBe(SENTENCE);
    await settle("events");
    observer.disconnect();
    expectEvents();
    expect(asked).toBe(3);
  });

  it("a pressed read still on its way when the person walks to another week is not said for the walk, and is said once when that week fails (AC7)", async () => {
    answers = ["failed", "held", "held"];
    await mount(connected);
    await click("availability-calendar-read-failed-retry");
    expect(announced()).toBe("");

    byTestId("availability-next").focus();
    await click("availability-next");
    // The walked-to week has not answered: shown, not announced, focus left alone.
    expect(byTestId("availability-calendar-status-readFailed").textContent).toContain(SENTENCE);
    expect(announced()).toBe("");
    await settle("failed");
    expect(announced()).toBe("");
    await settle("failed");
    expectTold();
    expect(document.activeElement).toBe(byTestId("availability-next"));
  });

  it("a calendar disconnected on the page takes its events off the grid even when the re-read behind it fails", async () => {
    answers = ["events", "failed"];
    await mount(connected);
    expectEvents();

    calendar = unconnected;
    await act(async () => {
      await router.revalidate();
    });
    await flush();
    expect(queryTestId("availability-calendar-status-unconnected")).not.toBeNull();
    expect(bands()).toBe(0);
    expect(queryTestId("availability-legend-busy")).toBeNull();
    expect(queryTestId("boundary")).toBeNull();
  });

  it("events that arrived stay through a failed re-read behind a save, and nothing is said (AC8)", async () => {
    answers = ["events", "failed"];
    await mount(connected);
    expectEvents();

    await saveOneSlot();
    expect(asked).toBe(2);
    expectEvents();
    expect(queryTestId("availability-calendar-status-readFailed")).toBeNull();
    expect(queryTestId("boundary")).toBeNull();
  });

  it("a week that was told is read again behind a save: the events arrive, or the sentence stays without being said again (AC8)", async () => {
    answers = ["failed", "failed", "events"];
    await mount(connected);
    const region = byTestId("availability-calendar-read-failed");
    const said: string[] = [];
    const observer = new MutationObserver(() => said.push(region.textContent));
    observer.observe(region, { childList: true, characterData: true, subtree: true });

    await saveOneSlot();
    expect(asked).toBe(2);
    expectTold();
    expect(said).toEqual([]);
    observer.disconnect();

    await saveOneSlot();
    expect(asked).toBe(3);
    expectEvents();
  });

  it("a read the server refused still goes to the boundary (AC9)", async () => {
    answers = ["refused"];
    await mount(connected);
    expect(queryTestId("boundary")).not.toBeNull();
    expect(queryTestId("availability-calendar")).toBeNull();
  });

  it("nothing is read for a person with no connection, or where the connector is not configured (AC9)", async () => {
    answers = [];
    await mount(unconnected);
    expect(queryTestId("availability-calendar-status-unconnected")).not.toBeNull();
    expect(announced()).toBe("");
    expect(queryTestId("availability-calendar-read-failed-retry")).toBeNull();
    expect(asked).toBe(0);
    act(() => {
      root.unmount();
    });
    container.remove();

    await mount({ configured: false, live: false, expired: false });
    expect(container.querySelector('[data-testid^="availability-calendar-status-"]')).toBeNull();
    expect(asked).toBe(0);
  });
  it("a week the server could not read from every live calendar is told like a cut read, its events undrawn; the hand reads it again (D-445)", async () => {
    answers = ["unread", "held"];
    await mount(connected);
    expectTold();
    expect(queryTestId("availability-calendar-status-expired")).toBeNull();

    retry().focus();
    await click("availability-calendar-read-failed-retry");
    await settle("events");
    expectEvents();
    expect(document.activeElement).toBe(byTestId("availability-calendar-status-text"));
  });

  it("events that arrived stay when the re-read behind a save could not read every live calendar, and nothing is said (D-445)", async () => {
    answers = ["events", "unread"];
    await mount(connected);
    expectEvents();

    await saveOneSlot();
    expect(asked).toBe(2);
    expectEvents();
    expect(queryTestId("availability-calendar-status-readFailed")).toBeNull();
  });

  it("a person whose only connection has expired is told so, with no hand, and nothing is read (D-445)", async () => {
    answers = [];
    await mount({ configured: true, live: false, expired: true });
    expectExpired(false);
    expect(bands()).toBe(0);
    expect(asked).toBe(0);
  });

  it("an expired connection beside a live one is told, and the live calendar's events stay laid over the grid (D-445)", async () => {
    answers = ["expired"];
    await mount({ configured: true, live: true, expired: true });
    expectExpired(true);
    expect(bands()).toBe(1);
  });

  it("announces expiration in the existing region when a connection loses its grant (D-445)", async () => {
    answers = ["events", "expiredNow"];
    await mount(connected);
    expectEvents();
    const region = byTestId("availability-calendar-expired");
    expect(region.textContent).toBe("");

    await saveOneSlot();
    expect(byTestId("availability-calendar-expired")).toBe(region);
    // No live calendar is left to lay over the grid: no bands, no legend entry.
    expectExpired(false);
    expect(bands()).toBe(0);
  });

  it("an unread week beside an expired connection offers the hand; once read, the expired sentence takes its place and the focus (D-445)", async () => {
    answers = ["failed", "held"];
    await mount({ configured: true, live: true, expired: true });
    expectTold();
    expect(queryTestId("availability-calendar-status-expired")).toBeNull();

    retry().focus();
    await click("availability-calendar-read-failed-retry");
    await settle("expired");
    expectExpired(true);
    expect(bands()).toBe(1);
    expect(document.activeElement).toBe(byTestId("availability-calendar-expired"));
  });
});
