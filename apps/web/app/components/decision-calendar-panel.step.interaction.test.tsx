// @vitest-environment jsdom
import type { EmployerScheduleDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import jaAvailability from "../locales/ja/availability.json";
import { guardRead } from "../lib/transport-failure";
import { addCalendarDays, zonedCalendarDate, zonedDateTimeToUtc } from "../lib/zoned-time";
import { DecisionCalendarHost } from "./decision-calendar-panel";
import { EmployerDecisionCard } from "./employer-decision-card";
import { byTestId, CUT, press, settle } from "./kept-read.test-helper";
import { PANEL_LATENCY_BUDGET_MS } from "./panel-latency";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";

/**
 * The schedule card's calendar panel stepped with ‹ Previous / Next › (D-448):
 * 3 days outside the opening read are read on their own, exactly, and drawn
 * as the opening's are; while that read is on its way the grid, its toolbar
 * and the pressed step stay, the columns are drawn empty under `aria-busy`
 * and a spinner turns beside Next past the budget; the seat keeps its face
 * through a step; a read cut off on the way is the header's Banner.
 */

const SLOT = "44444444-4444-4444-8444-444444444444";
const ZONE = "Asia/Tokyo";
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
// 11:00 in Tokyo, ten days ahead.
const agreedDate = addCalendarDays(zonedCalendarDate(new Date(), ZONE), 10);
const startsAt = zonedDateTimeToUtc(agreedDate, "11:00", ZONE);

function scheduleDecision(agreed: Date): EmployerScheduleDecision {
  return {
    kind: "schedule",
    ref: "11111111-1111-4111-8111-111111111111",
    waitingSince: new Date(Date.now() - DAY_MS),
    jobId: "22222222-2222-4222-8222-222222222222",
    addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
    subject: {
      candidateName: "Taro Candidate",
      personId: "77777777-7777-4777-8777-777777777777",
      jobTitle: "Founding Engineer",
    },
    slots: [{ slotId: SLOT, startsAt: agreed, endsAt: new Date(agreed.getTime() + HOUR_MS) }],
  } as unknown as EmployerScheduleDecision;
}

/** Each day around the agreed day: a slot at 13:00, an interview at 15:00, a Google event at 9:00. */
const DAYS = Array.from({ length: 15 }, (_, i) => addCalendarDays(agreedDate, i - 7));
const at = (date: string, time: string) => zonedDateTimeToUtc(date, time, ZONE).getTime();

type Mode = "whole" | "unread" | typeof CUT;

/** The server: answers what falls in the asked window, as the route does. */
function windowAnswer(from: number, to: number, mode: Exclude<Mode, typeof CUT>) {
  const inside = (start: number, end: number) => start < to && end > from;
  return {
    timeZone: ZONE,
    slots: DAYS.filter((d) => inside(at(d, "13:00"), at(d, "14:00"))).map((d) => ({
      id: `slot-${d}`,
      startsAt: new Date(at(d, "13:00")).toISOString(),
      endsAt: new Date(at(d, "14:00")).toISOString(),
    })),
    interviews: DAYS.filter((d) => inside(at(d, "15:00"), at(d, "16:00"))).map((d) => ({
      id: `iv-${d}`,
      startsAt: new Date(at(d, "15:00")).toISOString(),
      endsAt: new Date(at(d, "16:00")).toISOString(),
      jobTitle: "Founding Engineer",
      candidateName: "Another Candidate",
    })),
    busy:
      mode === "unread"
        ? []
        : DAYS.filter((d) => inside(at(d, "09:00"), at(d, "10:00"))).map((d) => ({
            start: new Date(at(d, "09:00")).toISOString(),
            end: new Date(at(d, "10:00")).toISOString(),
          })),
    unread: mode === "unread",
    expired: false,
  };
}

interface Asked {
  from: string;
  to: string;
}

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let mode: Mode;
let asked: Asked[];
let gate: Array<() => void> | null;

/** Where the agreed slot is and the zone the server answers in; the Tokyo scene by default. */
interface Scene {
  agreed: Date;
  zone: string;
}

async function mount(first: Mode, scene: Scene = { agreed: startsAt, zone: ZONE }): Promise<void> {
  mode = first;
  asked = [];
  gate = null;
  const serve = async (url: URL) => {
    const from = url.searchParams.get("from") ?? "";
    const to = url.searchParams.get("to") ?? "";
    asked.push({ from, to });
    const waiting = gate;
    if (waiting !== null) await new Promise<void>((release) => waiting.push(release));
    if (mode === CUT) throw new TypeError("Failed to fetch");
    return { ...windowAnswer(Date.parse(from), Date.parse(to), mode), timeZone: scene.zone };
  };
  router = createMemoryRouter(
    [
      {
        path: "/org/decisions",
        element: (
          <main>
            <DecisionCalendarHost>
              <EmployerDecisionCard decision={scheduleDecision(scene.agreed)} disabled={false} />
            </DecisionCalendarHost>
          </main>
        ),
      },
      {
        path: "/org/calendar/window",
        loader: ({ request }) => guardRead(() => serve(new URL(request.url))),
      },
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
  await press(byTestId("decision-open"));
  await settleOverlayOpenFocus();
}

const hold = () => {
  gate = [];
};
async function release(): Promise<void> {
  const waiting = gate ?? [];
  gate = null;
  await act(async () => {
    for (const go of waiting) go();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}
async function waitPastBudget(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, PANEL_LATENCY_BUDGET_MS + 50));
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
const count = (prefix: string) =>
  panel()?.querySelectorAll(`[data-testid^="${prefix}"]`).length ?? 0;
const drawn = () => ({
  slots: count("availability-block-slot-"),
  interviews: count("availability-block-interview-"),
  bands: count("availability-busy-"),
});
const next = () => inPanel("availability-next");
const prev = () => inPanel("availability-prev");
const grid = () => inPanel("availability-calendar");
const body = () => inPanel("decision-calendar-body");
const stepPending = () => inPanel("decision-calendar-step-pending");
const sentence = () => inPanel("availability-calendar-read-failed");
const banner = () => byTestId("decision-calendar-read-failed");

/** The 3 days starting `offset` days from the agreed day, as the grid reports them. */
function threeDays(offset: number): Asked {
  const first = addCalendarDays(agreedDate, offset);
  return {
    from: zonedDateTimeToUtc(first, "00:00", ZONE).toISOString(),
    to: zonedDateTimeToUtc(addCalendarDays(first, 3), "00:00", ZONE).toISOString(),
  };
}
const OPENING: Asked = {
  from: new Date(startsAt.getTime() - 2 * DAY_MS).toISOString(),
  to: new Date(startsAt.getTime() + 2 * DAY_MS).toISOString(),
};

describe("navigating beyond the initially loaded schedule dates (D-448)", () => {
  it("AC5: reads the first three days once and fetches exactly the new visible range on navigation", async () => {
    await mount("whole");
    expect(asked).toEqual([OPENING]);
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 3 });
    expect(inPanel("availability-calendar-status-readFailed")).toBeNull();

    await press(next());
    expect(asked).toEqual([OPENING, threeDays(2)]);
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 3 });
    expect(panel()?.querySelector('[data-testid^="availability-calendar-status-"]')).toBeNull();
    expect(
      inPanel(`availability-block-interview-iv-${addCalendarDays(agreedDate, 3)}`),
    ).not.toBeNull();
    expect(document.activeElement).toBe(next());

    await press(prev());
    await press(prev());
    expect(asked.slice(2)).toEqual([OPENING, threeDays(-4)]);
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 3 });
  });

  it("AC5: retains the grid, toolbar and Next focus while busy, hides prior dates and delays the spinner beside Next", async () => {
    await mount("whole");
    hold();
    await press(next());
    expect(grid()).not.toBeNull();
    expect(next()).not.toBeNull();
    expect(document.activeElement).toBe(next());
    expect(body()?.getAttribute("aria-busy")).toBe("true");
    expect(drawn()).toEqual({ slots: 0, interviews: 0, bands: 0 });
    expect(inPanel("panel-pending")).toBeNull();

    await waitPastBudget();
    expect(stepPending()).not.toBeNull();
    // Beside Next, in the grid's toolbar.
    expect(next()?.nextElementSibling).toBe(stepPending());
    expect(document.activeElement).toBe(next());

    await release();
    expect(stepPending()).toBeNull();
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 3 });
    expect(document.activeElement).toBe(next());
  });

  it("AC5: retains the grid under a red navigation error and focuses Close after retry succeeds", async () => {
    await mount("whole");
    mode = CUT;
    await press(next());
    expect(grid()).not.toBeNull();
    expect(byTestId("slide-over-notice")?.contains(banner())).toBe(true);
    expect(drawn()).toEqual({ slots: 0, interviews: 0, bands: 0 });
    expect(document.activeElement).toBe(next());

    mode = "whole";
    const before = asked.length;
    await press(byTestId("decision-calendar-read-failed-retry"));
    expect(asked.slice(before)).toEqual([threeDays(2)]);
    expect(banner()).toBeNull();
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 3 });
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
  });

  it("AC5: keeps the warning and Next focus across unavailable ranges and retries the visible three days", async () => {
    await mount("unread");
    expect(sentence()?.textContent).toBe(jaAvailability.toolbar.calendarReadFailed);
    const region = sentence();
    const changes: MutationRecord[] = [];
    const watch = new MutationObserver((records) => changes.push(...records));
    if (region !== null) {
      watch.observe(region, { childList: true, characterData: true, subtree: true });
    }

    hold();
    await press(next());
    expect(sentence()).toBe(region);
    expect(sentence()?.textContent).toBe(jaAvailability.toolbar.calendarReadFailed);
    await release();
    await settle();
    watch.disconnect();
    expect(sentence()).toBe(region);
    expect(changes).toEqual([]);
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 0 });
    expect(document.activeElement).toBe(next());

    mode = "whole";
    const before = asked.length;
    await press(inPanel("availability-calendar-read-failed-retry"));
    expect(asked.slice(before)).toEqual([threeDays(2)]);
    expect(inPanel("availability-calendar-status-readFailed")).toBeNull();
    expect(drawn().bands).toBe(3);
  });

  it("AC5: refreshes the visible range after navigation, skips reads while closed and resets on reopening", async () => {
    await mount("whole");
    await press(next());
    const before = asked.length;
    await act(async () => {
      await router.revalidate();
    });
    await settle();
    expect(asked.slice(before)).toEqual([threeDays(2)]);

    await act(async () => {
      panel()?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settle();
    expect(panel()).toBeNull();
    // Closed, the panel has let the stepped-to days go: a re-read behind the card's verbs reads nothing.
    const closedAt = asked.length;
    await act(async () => {
      await router.revalidate();
    });
    await settle();
    expect(asked.length).toBe(closedAt);
    await press(byTestId("decision-open"));
    await settleOverlayOpenFocus();
    expect(asked.slice(closedAt)).toEqual([OPENING]);
    expect(inPanel("availability-week-range")).not.toBeNull();
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 3 });
  });

  it("AC5: reads only the initial three days on reopening after navigation failed", async () => {
    await mount("whole");
    mode = CUT;
    await press(next());
    expect(banner()).not.toBeNull();
    await act(async () => {
      panel()?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    await settle();

    mode = "whole";
    const closedAt = asked.length;
    await press(byTestId("decision-open"));
    await settleOverlayOpenFocus();
    expect(asked.slice(closedAt)).toEqual([OPENING]);
    expect(banner()).toBeNull();
    expect(drawn()).toEqual({ slots: 3, interviews: 3, bands: 3 });
  });

  it("AC5: reads the initial range once even for a 23:30 slot the day after daylight saving ends", async () => {
    // New York leaves daylight time on 2027-11-07, a 25-hour day: the grid's
    // first column starts an hour before the opening read's 48 hours.
    const zone = "America/New_York";
    const agreed = zonedDateTimeToUtc("2027-11-08", "23:30", zone);
    const opening = {
      from: new Date(agreed.getTime() - 2 * DAY_MS).toISOString(),
      to: new Date(agreed.getTime() + 2 * DAY_MS).toISOString(),
    };
    expect(Date.parse(zonedDateTimeToUtc("2027-11-07", "00:00", zone).toISOString())).toBeLessThan(
      Date.parse(opening.from),
    );
    await mount("whole", { agreed, zone });
    expect(grid()).not.toBeNull();
    expect(asked).toEqual([opening]);
  });
});
