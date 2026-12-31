// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaAvailability from "../locales/ja/availability.json";
import jaStaffAvailability from "../locales/ja/staffAvailability.json";
import {
  addCalendarDays,
  weekStartOf,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "../lib/zoned-time";
import type { Route } from "./+types/org-calendar";
import OrgCalendarPage from "./org-calendar";

// The team view shows confirmed interviews. Personal availability and busy times stay private.
declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  busyIntervals = [];
  // jsdom has no matchMedia; the calendar's narrow arm reads this stub.
  window.matchMedia = ((query: string) =>
    ({
      matches: false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
});

type LoaderData = Route.ComponentProps["loaderData"];

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Array<Record<string, unknown>>;
let responses: unknown[];
let busyQueries: string[];
let busyIntervals: { start: string; end: string }[] = [];

const SELF_ID = "22222222-2222-4222-8222-222222222222";
const PEER_ID = "33333333-3333-4333-8333-333333333333";

function Host() {
  const loaderData = useLoaderData() as LoaderData;
  return <OrgCalendarPage {...({ loaderData } as unknown as Route.ComponentProps)} />;
}

async function mount(overrides: Partial<LoaderData> = {}): Promise<void> {
  received = [];
  responses = [];
  busyQueries = [];
  router = createMemoryRouter(
    [
      {
        path: "/org/calendar",
        loader: (): LoaderData =>
          ({
            metaTitle: "Calendar — matchwire",
            slots: [],
            timeZone: "Asia/Tokyo",
            interviews: [],
            team: {
              members: [
                { personId: SELF_ID, name: "Minoru Kotani", avatarUrl: null },
                { personId: PEER_ID, name: "Shinobu Yaegashi", avatarUrl: null },
              ],
              interviews: [],
            },
            calendar: { configured: false, live: false, expired: false },
            ...overrides,
          }) as LoaderData,
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true, done: "add-slots", addedCount: 1 };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
      {
        path: "/api/org-availability-busy",
        loader: ({ request }) => {
          busyQueries.push(new URL(request.url).search);
          return { intervals: busyIntervals, unread: false, expired: false };
        },
      },
    ],
    { initialEntries: ["/org/calendar"] },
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
}

/** jsdom lacks PointerEvent; React's pointer handlers accept a MouseEvent of the right type. */
function pointer(target: HTMLElement, type: string, clientY = 0): void {
  target.dispatchEvent(
    new MouseEvent(type, { bubbles: true, cancelable: true, clientY, button: 0 }),
  );
}

/** The visible week's Monday as YYYY-MM-DD in the mounted zone. */
function mondayDate(): string {
  return zonedCalendarDate(weekStartOf(new Date(), "Asia/Tokyo"), "Asia/Tokyo");
}

const confirmedEntry = (overrides: Record<string, unknown> = {}) => ({
  personId: SELF_ID,
  id: "66666666-6666-4666-8666-666666666666",
  startsAt: new Date(`${mondayDate()}T17:00:00+09:00`).toISOString(),
  endsAt: new Date(`${mondayDate()}T18:00:00+09:00`).toISOString(),
  jobTitle: "SRE",
  candidateName: "Yoshino Himuro",
  ...overrides,
});

it("renders the weekly grid without lead-time shading, pills or proposed legend (R2/R3)", async () => {
  await mount();
  expect(queryTestId("availability-calendar")).not.toBeNull();
  expect(queryTestId("availability-legend-lead")).toBeNull();
  expect(container.querySelector('[data-testid^="availability-lead-overlay-"]')).toBeNull();
  expect(container.textContent).not.toContain(jaAvailability.legend.lead);
  expect(container.textContent).not.toContain(jaAvailability.legend.proposed);
  // Page chrome: the mine-view sub and note.
  expect(container.textContent).toContain(jaStaffAvailability.sub.mine);
  expect(byTestId("org-calendar-note").textContent).toBe(jaStaffAvailability.note.mine);
});

it("submits add-slots through the rail after dragging and confirming the card (R5)", async () => {
  await mount();
  const col = container.querySelector<HTMLElement>('[data-col-index="0"]');
  if (col === null) throw new Error("column missing");
  await act(async () => {
    pointer(col, "pointerdown", 0);
    pointer(col, "pointerup", 0);
  });
  expect(queryTestId("availability-add-card")).not.toBeNull();
  responses.push({ ok: true, done: "add-slots", addedCount: 1 });
  await click("availability-card-confirm");
  await flush();
  expect(received[0]).toMatchObject({
    _action: "add-slots",
    date: mondayDate(),
    timeZone: "Asia/Tokyo",
  });
  expect(
    Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).some(
      (node) => node.textContent?.includes(jaAvailability.toast.added) === true,
    ),
  ).toBe(true);
});

it("shows personal confirmed interviews as labelled read-only bands with informational popovers (R4)", async () => {
  const entry = confirmedEntry();
  await mount({ interviews: [entry] as unknown as LoaderData["interviews"] });
  const band = byTestId(`availability-block-interview-${entry.id}`);
  // The full name where the block holds it whole, the candidate's name alone
  // where it is narrow or cannot (D-318, D-323): two runs, one of them drawn
  // at a time, and the wordless room the fit is read in.
  expect(
    [...band.querySelectorAll(".slot-whole-lines > span")].map((run) => run.textContent),
  ).toEqual(["面接 — SRE(Yoshino Himuro)", "Yoshino Himuro", ""]);
  await act(async () => band.click());
  const popover = byTestId("availability-interview-popover");
  expect(popover.textContent).toContain("面接 — SRE(Yoshino Himuro)");
  // Display only: no respond controls, one close button.
  expect(popover.querySelectorAll("button")).toHaveLength(1);
  expect(received).toHaveLength(0);
});

it("shows only confirmed interviews in the seven-day team table with start, job and candidate, never availability (R6)", async () => {
  const monday = mondayDate();
  const slot = {
    id: "55555555-5555-4555-8555-555555555555",
    personId: SELF_ID,
    startsAt: new Date(`${monday}T10:00:00+09:00`),
    endsAt: new Date(`${monday}T12:00:00+09:00`),
    source: "manual" as const,
    createdAt: new Date(),
  };
  await mount({
    slots: [slot] as unknown as LoaderData["slots"],
    team: {
      members: [
        { personId: SELF_ID, name: "Minoru Kotani", avatarUrl: null },
        { personId: PEER_ID, name: "Shinobu Yaegashi", avatarUrl: null },
      ],
      interviews: [
        confirmedEntry({
          personId: PEER_ID,
          id: "77777777-7777-4777-8777-777777777777",
          startsAt: new Date(`${monday}T16:00:00+09:00`).toISOString(),
          endsAt: new Date(`${monday}T17:00:00+09:00`).toISOString(),
          jobTitle: "Backend",
          candidateName: "Ritsu Shingyoji",
        }),
      ],
    } as unknown as LoaderData["team"],
  });

  await click("org-calendar-view-team");
  expect(byTestId("org-calendar-view-team").getAttribute("aria-pressed")).toBe("true");
  expect(queryTestId("availability-calendar")).toBeNull();
  const table = byTestId("org-calendar-team-table");
  const peerRow = byTestId(`org-calendar-team-row-${PEER_ID}`);
  expect(peerRow.textContent).toContain("Shinobu Yaegashi");
  expect(peerRow.textContent).toContain("16:00 Backend(Ritsu Shingyoji)");
  expect(peerRow.textContent).toContain("—");
  // The viewer's own row exists but their SLOT surfaces nowhere: no slot
  // testid, no slot copy, not even the time range — availability is the
  // member's own material (E18).
  expect(table.querySelector('[data-testid^="availability-block-slot-"]')).toBeNull();
  expect(table.textContent).not.toContain("10:00");
  expect(table.textContent).not.toContain(jaAvailability.legend.slot);
  // The chrome switches with the view.
  expect(container.textContent).toContain(jaStaffAvailability.sub.team);
  expect(byTestId("org-calendar-note").textContent).toBe(jaStaffAvailability.note.team);
});

it("distinguishes namesakes with avatars or initials and full names", async () => {
  const TWIN_ID = "44444444-4444-4444-8444-444444444444";
  await mount({
    team: {
      members: [
        { personId: SELF_ID, name: "Minoru Kotani", avatarUrl: null },
        {
          personId: PEER_ID,
          name: "Shinobu Yaegashi",
          avatarUrl: "https://signed.example/avatars/yaegashi/display.jpg",
        },
        { personId: TWIN_ID, name: "Shinobu Yaegashi", avatarUrl: null },
      ],
      interviews: [],
    } as unknown as LoaderData["team"],
  });
  await click("org-calendar-view-team");
  const peerRow = byTestId(`org-calendar-team-row-${PEER_ID}`);
  const twinRow = byTestId(`org-calendar-team-row-${TWIN_ID}`);
  expect(peerRow.querySelector('[data-testid="person-chip-image"]')?.getAttribute("src")).toBe(
    "https://signed.example/avatars/yaegashi/display.jpg",
  );
  expect(peerRow.querySelector('[data-testid="person-chip-initial"]')).toBeNull();
  expect(twinRow.querySelector('[data-testid="person-chip-image"]')).toBeNull();
  expect(twinRow.querySelector('[data-testid="person-chip-initial"]')?.textContent).toBe("S");
  // The row head keeps one line: a table shrinks a column to its narrowest content (D-310).
  expect(peerRow.querySelector('[data-testid="person-chip"]')?.className).toContain(
    "whitespace-nowrap",
  );
  // Both rows carry the full name bare — the avatar is the only difference.
  expect(peerRow.textContent).toContain("Shinobu Yaegashi");
  expect(twinRow.textContent).toContain("Shinobu Yaegashi");
  expect(twinRow.textContent).not.toContain("さん");
  const selfRow = byTestId(`org-calendar-team-row-${SELF_ID}`);
  expect(selfRow.querySelector('[data-testid="person-chip-initial"]')?.textContent).toBe("M");
});

it("shares displayed week across view toggles and team navigation (R6)", async () => {
  await mount();
  const weekOf = () => byTestId("availability-week-range").textContent ?? "";
  const thisWeek = weekOf();
  await click("availability-next");
  const nextWeek = weekOf();
  expect(nextWeek).not.toBe(thisWeek);

  await click("org-calendar-view-team");
  // The team table shows the SAME week the grid was on.
  expect(byTestId("org-calendar-team-range").textContent).toBe(nextWeek);
  const monday = mondayDate();
  expect(byTestId("org-calendar-team-table").textContent).toContain(
    String(Number(addCalendarDays(monday, 7).slice(8))),
  );

  const teamPrev = byTestId("org-calendar-team-prev");
  const teamNext = byTestId("org-calendar-team-next");
  expect(teamPrev.textContent).toBe("‹前へ");
  expect(teamNext.textContent).toBe("次へ›");
  expect(teamPrev.hasAttribute("aria-label")).toBe(false);
  expect(teamNext.hasAttribute("aria-label")).toBe(false);

  // Team-side nav moves the shared week state…
  await click("org-calendar-team-next");
  const teamWeek = byTestId("org-calendar-team-range").textContent ?? "";
  expect(teamWeek).not.toBe(nextWeek);

  // …and the round trip back lands the grid on that same week.
  await click("org-calendar-view-mine");
  expect(weekOf()).toBe(teamWeek);
});

it("retains focus at team navigation boundaries until blur disables the button", async () => {
  await mount();
  await click("org-calendar-view-team");
  const weekOf = () => byTestId("org-calendar-team-range").textContent ?? "";
  const next = () => byTestId("org-calendar-team-next");
  const prev = () => byTestId("org-calendar-team-prev");
  await act(async () => next().focus());
  for (let i = 0; i < 12; i++) {
    await act(async () => next().click());
  }
  const lastWeek = weekOf();
  expect(document.activeElement).toBe(next());
  expect(next().getAttribute("aria-disabled")).toBe("true");
  expect(next().hasAttribute("disabled")).toBe(false);
  await act(async () => next().click());
  expect(weekOf()).toBe(lastWeek);

  await act(async () => prev().focus());
  expect(next().hasAttribute("disabled")).toBe(true);
  expect(next().hasAttribute("aria-disabled")).toBe(false);

  for (let i = 0; i < 12; i++) {
    await act(async () => prev().click());
  }
  expect(document.activeElement).toBe(prev());
  expect(prev().getAttribute("aria-disabled")).toBe("true");
  expect(prev().hasAttribute("disabled")).toBe(false);
  await act(async () => next().focus());
  expect(prev().hasAttribute("disabled")).toBe(true);
  expect(prev().hasAttribute("aria-disabled")).toBe(false);
});

it("shows three personal days below 720px and returns from a full Monday-to-Sunday team week to today (D-450)", async () => {
  // A Saturday in the week of Monday 2026-12-07, below width 720.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-12T09:00:00+09:00") });
  window.matchMedia = ((query: string) =>
    ({
      matches: true,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    }) as unknown as MediaQueryList) as typeof window.matchMedia;
  try {
    await mount();
    const gridDays = () =>
      Array.from(byTestId("availability-day-heads").children)
        .slice(1)
        .map((head) => (head.textContent ?? "").split(" ").at(-1));
    expect(gridDays()).toEqual(["12", "13", "14"]);
    expect((byTestId("availability-prev") as HTMLButtonElement).disabled).toBe(false);

    await click("org-calendar-view-team");
    const teamDays = Array.from(byTestId("org-calendar-team-table").querySelectorAll("thead th"))
      .slice(1)
      .map((head) => (head.textContent ?? "").split(" ").at(-1));
    expect(teamDays).toEqual(["12/7", "12/8", "12/9", "12/10", "12/11", "12/12", "12/13"]);
    expect((byTestId("org-calendar-team-prev") as HTMLButtonElement).disabled).toBe(true);

    await click("org-calendar-view-mine");
    expect(gridDays()).toEqual(["12", "13", "14"]);
  } finally {
    vi.useRealTimers();
  }
});

it("aligns the hidden, disconnected or connected toolbar after the toggle with ml-auto", async () => {
  // dark (env unset): nothing renders — no dead lane, no link, no fetch.
  await mount();
  // A busy fetch lands only after a macrotask; flush before reading the count.
  await flush();
  expect(queryTestId("availability-calendar-status-connected")).toBeNull();
  expect(queryTestId("availability-calendar-status-unconnected")).toBeNull();
  expect(queryTestId("availability-legend-busy")).toBeNull();
  expect(busyQueries).toHaveLength(0);
  act(() => {
    root.unmount();
  });
  container.remove();

  // Configured with zero connections: a dot indicates disconnection. Settings opens the
  // settings modal's connections tab over THIS page.
  await mount({ calendar: { configured: true, live: false, expired: false } });
  const prompt = byTestId("availability-calendar-status-unconnected");
  expect(prompt.textContent).toContain("Googleカレンダー未接続");
  expect(prompt.querySelector(".bg-error-text")).not.toBeNull();
  expect(byTestId("availability-calendar-settings-link").getAttribute("href")).toBe(
    "/org/calendar?settings=connections",
  );
  expect(queryTestId("availability-legend-busy")).toBeNull();
  await flush();
  expect(busyQueries).toHaveLength(0);
  // The status sits AFTER the view toggle in the same toolbar row (ml-auto
  // keeps it on the right edge without crowding the toggle).
  const toolbar = prompt.parentElement;
  expect(toolbar?.contains(byTestId("org-calendar-view-team"))).toBe(true);
  expect(prompt.className).toContain("ml-auto");
  act(() => {
    root.unmount();
  });
  container.remove();

  // connected: the success dot + connected, and the legend gains the Google entry.
  await mount({ calendar: { configured: true, live: true, expired: false } });
  const status = byTestId("availability-calendar-status-connected");
  expect(status.textContent).toContain("Googleカレンダー接続中");
  expect(status.querySelector(".bg-success-text")).not.toBeNull();
  expect(byTestId("availability-calendar-settings-link").getAttribute("href")).toBe(
    "/org/calendar?settings=connections",
  );
  expect(byTestId("availability-legend-busy").textContent).toContain("Googleの予定");
});

function expectPagedWindowQuery(monday: string) {
  expect(busyQueries).toHaveLength(2);
  const next = new URLSearchParams(busyQueries[1]);
  expect(next.get("from")).toBe(
    zonedDateTimeToUtc(addCalendarDays(monday, 7), "00:00", "Asia/Tokyo").toISOString(),
  );
}

it("fetches busy periods by window and shows read-only ink-tint bands in connected personal mode", async () => {
  const monday = mondayDate();
  busyIntervals = [
    {
      start: zonedDateTimeToUtc(monday, "11:00", "Asia/Tokyo").toISOString(),
      end: zonedDateTimeToUtc(monday, "12:30", "Asia/Tokyo").toISOString(),
    },
  ];
  await mount({ calendar: { configured: true, live: true, expired: false } });
  await flush();

  // The fetcher asked the STAFF resource for the visible window.
  expect(busyQueries).toHaveLength(1);
  const query = new URLSearchParams(busyQueries[0]);
  expect(query.get("from")).toBe(zonedDateTimeToUtc(monday, "00:00", "Asia/Tokyo").toISOString());
  expect(query.get("to")).toBe(
    zonedDateTimeToUtc(addCalendarDays(monday, 7), "00:00", "Asia/Tokyo").toISOString(),
  );

  // The band renders display-only: aria-hidden, pointer-events-none, labeled.
  const band = container.querySelector<HTMLElement>('[data-testid^="availability-busy-"]');
  expect(band).not.toBeNull();
  expect(band?.getAttribute("aria-hidden")).toBe("true");
  expect(band?.className).toContain("pointer-events-none");
  expect(band?.className).toContain("bg-ink-tint");

  // Paging the window re-asks for the new range — nothing is cached/persisted.
  await click("availability-next");
  await flush();
  expectPagedWindowQuery(monday);
});

it("omits busy bands and legend in team view without reading other calendars", async () => {
  const monday = mondayDate();
  busyIntervals = [
    {
      start: zonedDateTimeToUtc(monday, "11:00", "Asia/Tokyo").toISOString(),
      end: zonedDateTimeToUtc(monday, "12:30", "Asia/Tokyo").toISOString(),
    },
  ];
  await mount({ calendar: { configured: true, live: true, expired: false } });
  await flush();
  expect(container.querySelector('[data-testid^="availability-busy-"]')).not.toBeNull();

  // Capture BEFORE the toggle so the count can catch a fired read after it.
  const fetchesBefore = busyQueries.length;
  await click("org-calendar-view-team");
  await flush();
  // The team table carries no busy band, no legend entry, no toolbar status —
  // and the toggle fires no new busy read.
  expect(container.querySelector('[data-testid^="availability-busy-"]')).toBeNull();
  expect(queryTestId("availability-legend-busy")).toBeNull();
  expect(queryTestId("availability-calendar-status-connected")).toBeNull();
  expect(busyQueries).toHaveLength(fetchesBefore);
});
