// @vitest-environment jsdom
import type { EmployerScheduleDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaAvailability from "../locales/ja/availability.json";
import jaCommon from "../locales/ja/common.json";
import { unpressable } from "../testing/unpressable";
import { DecisionCalendarHost } from "./decision-calendar-panel";
import { EmployerDecisionCard } from "./employer-decision-card";
import {
  byTestId,
  CUT,
  press,
  pressEscape,
  type ReadWire,
  readWire,
  settle,
} from "./kept-read.test-helper";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

/**
 * The schedule card's calendar panel when the Google events laid over its
 * 3-day grid are not the viewer's whole calendar (D-447): the grid's toolbar
 * seat says a window a live calendar left unread — no events drawn, the hand
 * that reads the panel again — and an expired connection beside the live
 * calendars' events; a calendar read whole says nothing and the legend stays
 * the panel's three. Events once drawn stay through a later answer that is
 * not whole, silently; another card's read keeps nothing of them.
 */

const SLOT = "44444444-4444-4444-8444-444444444444";
const OTHER_SLOT = "55555555-5555-4555-8555-555555555555";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const startsAt = new Date(Date.now() + 10 * DAY_MS);

function scheduleDecision(ref: string, slotId: string): EmployerScheduleDecision {
  return {
    kind: "schedule",
    ref,
    waitingSince: new Date(Date.now() - DAY_MS),
    jobId: "22222222-2222-4222-8222-222222222222",
    addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
    subject: {
      candidateName: "Taro Candidate",
      personId: "77777777-7777-4777-8777-777777777777",
      jobTitle: "Founding Engineer",
    },
    slots: [{ slotId, startsAt, endsAt: new Date(startsAt.getTime() + HOUR_MS) }],
  } as unknown as EmployerScheduleDecision;
}

/** The window's answer: the agreed hour is a Google event, unless nothing was read. */
function windowAnswer(
  read: { unread?: boolean; expired?: boolean; events?: boolean },
  interviewId?: string,
) {
  return {
    timeZone: "Asia/Tokyo",
    slots: [],
    interviews:
      interviewId === undefined
        ? []
        : [
            {
              id: interviewId,
              startsAt: new Date(startsAt.getTime() + 2 * HOUR_MS).toISOString(),
              endsAt: new Date(startsAt.getTime() + 3 * HOUR_MS).toISOString(),
              jobTitle: "Founding Engineer",
              candidateName: "Another Candidate",
            },
          ],
    busy:
      read.events === false
        ? []
        : [
            {
              start: startsAt.toISOString(),
              end: new Date(startsAt.getTime() + HOUR_MS).toISOString(),
            },
          ],
    unread: read.unread ?? false,
    expired: read.expired ?? false,
  };
}

const WHOLE = windowAnswer({});
/** One live calendar answered (its events come back), another did not. */
const PARTLY = windowAnswer({ unread: true });
const EXPIRED_ONLY = windowAnswer({ expired: true, events: false });
const NOTHING_CONNECTED = windowAnswer({ events: false });

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let wire: ReadWire;

async function mount(first: unknown): Promise<void> {
  wire = readWire(first);
  router = createMemoryRouter(
    [
      {
        path: "/org/decisions",
        element: (
          <main>
            <DecisionCalendarHost>
              <div data-testid="card-a">
                <EmployerDecisionCard
                  decision={scheduleDecision("11111111-1111-4111-8111-111111111111", SLOT)}
                  disabled={false}
                />
              </div>
              <div data-testid="card-b">
                <EmployerDecisionCard
                  decision={scheduleDecision("66666666-6666-4666-8666-666666666666", OTHER_SLOT)}
                  disabled={false}
                />
              </div>
            </DecisionCalendarHost>
          </main>
        ),
      },
      { path: "/org/calendar/window", loader: wire.loader },
    ],
    { initialEntries: ["/org/decisions"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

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

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const panel = () => byTestId("decision-calendar-panel");
const inPanel = (testId: string) =>
  panel()?.querySelector<HTMLElement>(`[data-testid='${testId}']`) ?? null;
const openCard = async (card: "card-a" | "card-b") => {
  await press(
    document.querySelector<HTMLElement>(`[data-testid='${card}'] [data-testid='decision-open']`),
  );
  await settleOverlayOpenFocus();
};
const closeCalendar = () => pressEscape(panel());
const bands = () => panel()?.querySelectorAll('[data-testid^="availability-busy-"]').length ?? 0;
const seat = (state: "readFailed" | "expired" | "connected" | "unconnected") =>
  inPanel(`availability-calendar-status-${state}`);
const anySeat = () => panel()?.querySelector('[data-testid^="availability-calendar-status-"]');
const sentence = () => inPanel("availability-calendar-read-failed");
const expiredSentence = () => inPanel("availability-calendar-expired");
const hand = () => inPanel("availability-calendar-read-failed-retry");
const settingsLink = () => inPanel("availability-calendar-settings-link");

async function revalidate(): Promise<void> {
  await act(async () => {
    await router.revalidate();
  });
  await settle();
}

/** The legend is the panel's three: the bands name themselves (D-284). */
function expectPanelLegend(): void {
  expect(inPanel("availability-legend-busy")).toBeNull();
}

describe("schedule panel with incomplete Google events (D-447)", () => {
  it("AC8: shows events without a warning on complete reads, neither when disconnected and three legend items in both cases", async () => {
    await mount(WHOLE);
    await openCard("card-a");
    expect(inPanel("availability-calendar")).not.toBeNull();
    expect(bands()).toBeGreaterThan(0);
    expect(anySeat()).toBeNull();
    expectPanelLegend();

    await closeCalendar();
    wire.answer(NOTHING_CONNECTED);
    await openCard("card-b");
    expect(inPanel("availability-calendar")).not.toBeNull();
    expect(bands()).toBe(0);
    expect(anySeat()).toBeNull();
    expectPanelLegend();
  });

  it("AC7: hides partial events and offers retry and settings, then shows all events and focuses Close after recovery", async () => {
    await mount(PARTLY);
    await openCard("card-a");
    expect(seat("readFailed")).not.toBeNull();
    expect(sentence()?.getAttribute("role")).toBe("status");
    expect(sentence()?.textContent).toBe(jaAvailability.toolbar.calendarReadFailed);
    expect(hand()?.textContent).toBe(jaCommon.error.reload);
    expect(settingsLink()?.textContent).toBe(jaAvailability.toolbar.calendarSettings);
    expect(settingsLink()?.getAttribute("href")).toBe("/org/decisions?settings=connections");
    expect(bands()).toBe(0);
    expectPanelLegend();
    expect(inPanel("decision-calendar-agreed")).not.toBeNull();
    expect(inPanel(`decision-schedule-confirm-${SLOT}`)).not.toBeNull();

    const before = wire.count();
    wire.answer(WHOLE);
    wire.hold();
    await press(hand());
    expect(unpressable(hand())).toBe(true);
    await wire.release();
    expect(wire.count()).toBe(before + 1);
    expect(anySeat()).toBeNull();
    expect(bands()).toBeGreaterThan(0);
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
  });

  it("AC7: keeps focus on retry and repeats the announcement after another failure", async () => {
    await mount(PARTLY);
    await openCard("card-a");
    // Every answer is decoded anew, so the press's own answer is another object.
    wire.answer(windowAnswer({ unread: true }));
    wire.hold();
    await press(hand());
    // While the press is on its way the sentence is out of the announcement.
    expect(sentence()?.textContent).toBe("");
    await wire.release();
    expect(seat("readFailed")).not.toBeNull();
    expect(sentence()?.textContent).toBe(jaAvailability.toolbar.calendarReadFailed);
    expect(document.activeElement).toBe(hand());
    expect(bands()).toBe(0);

    // A press whose read is cut off on the way is answered too: the hand is
    // offered again with the sentence, beside the panel's own Banner (D-295).
    wire.answer(CUT);
    await press(hand());
    expect(sentence()?.textContent).toBe(jaAvailability.toolbar.calendarReadFailed);
    expect(unpressable(hand())).toBe(false);
    expect(document.activeElement).toBe(hand());
    expect(byTestId("decision-calendar-read-failed")).not.toBeNull();
  });

  it("AC7: focuses the permission warning when retry reveals expired access and shows events from live connections", async () => {
    await mount(PARTLY);
    await openCard("card-a");
    wire.answer(windowAnswer({ expired: true }));
    await press(hand());
    expect(seat("expired")).not.toBeNull();
    expect(expiredSentence()?.textContent).toBe(jaAvailability.toolbar.calendarExpired);
    expect(document.activeElement).toBe(expiredSentence());
    expect(hand()).toBeNull();
    expect(bands()).toBeGreaterThan(0);
    expectPanelLegend();
  });

  it("AC7: preserves focus moved elsewhere by the user after a successful retry", async () => {
    await mount(PARTLY);
    await openCard("card-a");
    wire.answer(WHOLE);
    wire.hold();
    await press(hand());
    const confirm = inPanel(`decision-schedule-confirm-${SLOT}`);
    await act(async () => {
      confirm?.focus();
    });
    await wire.release();
    expect(anySeat()).toBeNull();
    expect(document.activeElement).toBe(confirm);
  });

  it("AC7: shows settings without retry for expired permissions and events only for remaining live connections", async () => {
    await mount(EXPIRED_ONLY);
    await openCard("card-a");
    expect(seat("expired")).not.toBeNull();
    expect(expiredSentence()?.getAttribute("role")).toBe("status");
    expect(expiredSentence()?.textContent).toBe(jaAvailability.toolbar.calendarExpired);
    expect(hand()).toBeNull();
    expect(settingsLink()?.getAttribute("href")).toBe("/org/decisions?settings=connections");
    expect(bands()).toBe(0);
    expectPanelLegend();

    await closeCalendar();
    wire.answer(windowAnswer({ expired: true }));
    await openCard("card-b");
    expect(seat("expired")).not.toBeNull();
    expect(bands()).toBeGreaterThan(0);
    expectPanelLegend();
  });

  it("AC7: silently retains events on refresh failure, updates availability and interviews and warns on confirmed expiry", async () => {
    await mount(WHOLE);
    await openCard("card-a");
    const drawn = bands();
    expect(drawn).toBeGreaterThan(0);

    wire.answer(windowAnswer({ unread: true, events: false }, "i1"));
    await revalidate();
    expect(bands()).toBe(drawn);
    expect(anySeat()).toBeNull();
    expect(sentence()).toBeNull();
    expect(inPanel("availability-block-interview-i1")).not.toBeNull();

    // Not whole again, and a connection found expired: the seat says the expiry over the kept events.
    wire.answer(windowAnswer({ unread: true, expired: true, events: false }));
    await revalidate();
    expect(seat("expired")).not.toBeNull();
    expect(bands()).toBe(drawn);
  });

  it("AC7: clears previous events when opening a different schedule card", async () => {
    await mount(WHOLE);
    await openCard("card-a");
    expect(bands()).toBeGreaterThan(0);
    await closeCalendar();

    wire.answer(PARTLY);
    await openCard("card-b");
    expect(inPanel(`decision-schedule-confirm-${OTHER_SLOT}`)).not.toBeNull();
    expect(seat("readFailed")).not.toBeNull();
    expect(bands()).toBe(0);
  });
});
