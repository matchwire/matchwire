// @vitest-environment jsdom
import { DEFAULT_INTERVIEW_LEAD_TIME, leadTimeBoundary } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import jaAvailability from "../locales/ja/availability.json";
import {
  addCalendarDays,
  calendarWeekday,
  weekStartOf,
  zonedCalendarDate,
  zonedDateTimeToUtc,
} from "../lib/zoned-time";
import type { Route } from "./+types/calendar";
import AvailabilityPanel from "./calendar";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let narrowViewport = false;

beforeEach(() => {
  narrowViewport = false;
  busyIntervals = [];
  // jsdom has no matchMedia; the calendar's narrow arm reads this stub.
  window.matchMedia = ((query: string) =>
    ({
      matches: query.includes("max-width") ? narrowViewport : false,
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

function Host() {
  const loaderData = useLoaderData() as LoaderData;
  return <AvailabilityPanel {...({ loaderData } as unknown as Route.ComponentProps)} />;
}

async function mount(overrides: Partial<LoaderData> = {}): Promise<void> {
  received = [];
  responses = [];
  busyQueries = [];
  router = createMemoryRouter(
    [
      {
        path: "/availability",
        loader: (): LoaderData => ({
          metaTitle: "Calendar — matchwire",
          slots: [],
          timeZone: "Asia/Tokyo",
          leadTime: null,
          interviews: [],
          calendar: { configured: false, live: false, expired: false },
          ...overrides,
        }),
        action: async ({ request }) => {
          received.push(Object.fromEntries((await request.formData()).entries()));
          return responses.shift() ?? { ok: true, done: "add-slots", addedCount: 1 };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
      {
        // The busy read the keyed fetcher pulls per visible window (ADR-0169).
        path: "/api/availability-busy",
        loader: ({ request }) => {
          busyQueries.push(new URL(request.url).search);
          return { intervals: busyIntervals, unread: false, expired: false };
        },
      },
    ],
    { initialEntries: ["/availability"] },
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
  // The initial loader resolves asynchronously; settle before interacting.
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

function toasts(text: string): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter(
    (node) => node.textContent?.includes(text) === true,
  );
}

/**
 * jsdom lacks PointerEvent; React's pointer handlers accept a MouseEvent of
 * the right type. The axis is the full day but every expectation in this
 * file still speaks in the historical 10:00-anchored pixels — the fixed
 * offset below translates them onto the 0:00-based axis (jsdom rects are
 * 0-sized, so the column top is minute 0).
 */
const LEGACY_PX_PER_MIN = 0.5;
const CURRENT_PX_PER_MIN = 0.75;
const TEN_OCLOCK_MIN = 10 * 60;
function pointer(target: HTMLElement, type: string, clientY = 0): void {
  const minute = TEN_OCLOCK_MIN + clientY / LEGACY_PX_PER_MIN;
  target.dispatchEvent(
    new MouseEvent(type, {
      bubbles: true,
      cancelable: true,
      clientY: minute * CURRENT_PX_PER_MIN,
      button: 0,
    }),
  );
}

/** The weekday row's words: the day heads, without the unseen copy that sizes the ruler column. */
function dayHeadsText(): string {
  return [...byTestId("availability-day-heads").querySelectorAll("span:not([aria-hidden])")]
    .map((span) => span.textContent ?? "")
    .join(" ");
}

/** Drag on column 0 — clientY 0 = 10:00 in the helper's translated pixels. */
async function openCardViaDrag(): Promise<void> {
  const col = container.querySelector<HTMLElement>('[data-col-index="0"]');
  if (col === null) throw new Error("column missing");
  await act(async () => {
    pointer(col, "pointerdown", 0);
    pointer(col, "pointerup", 0);
  });
}

/** The visible week's Monday as YYYY-MM-DD in the mounted zone. */
function mondayDate(): string {
  return zonedCalendarDate(weekStartOf(new Date(), "Asia/Tokyo"), "Asia/Tokyo");
}

const setValue = async (element: HTMLElement, value: string): Promise<void> => {
  await act(async () => {
    const input = element as HTMLInputElement;
    const proto = Object.getPrototypeOf(input) as object;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
};

it("submits add-slots after tapping or dragging and uses server addedCount for the toast (R2/R3)", async () => {
  await mount();
  const locationKey = router.state.location.key;
  expect(queryTestId("availability-calendar")).not.toBeNull();

  await openCardViaDrag();
  expect(queryTestId("availability-add-card")).not.toBeNull();
  // The frame being drawn carries its times as a block does.
  const drawing = byTestId("availability-draft-ghost");
  expect(drawing.textContent).toBe("10:00〜11:00");
  expect(drawing.className.split(/\s+/)).toContain("@container");
  // The times sit in the one box that draws only whole lines.
  expect([...drawing.children].map((box) => box.className)).toEqual([
    "slot-whole-lines @max-slot-stack:-mx-1.5 @max-slot-stack:text-center",
  ]);
  expect(
    [...(drawing.firstElementChild?.children ?? [])].map((part) => [
      part.textContent,
      part.className,
    ]),
  ).toEqual([
    ["10:00", "whitespace-nowrap @max-slot-stack:block"],
    ["〜", "@max-slot-stack:hidden"],
    ["11:00", "whitespace-nowrap @max-slot-stack:block"],
  ]);
  // A tap (no move) drafts one hour from the grid top.
  expect((byTestId("availability-card-start") as HTMLInputElement).value).toBe("10:00");
  expect((byTestId("availability-card-end") as HTMLInputElement).value).toBe("11:00");

  responses.push({ ok: true, done: "add-slots", addedCount: 1 });
  await click("availability-card-confirm");
  await flush();

  expect(received[0]).toEqual({
    _action: "add-slots",
    date: mondayDate(),
    start: "10:00",
    end: "11:00",
    timeZone: "Asia/Tokyo",
  });
  expect(router.state.navigation.state).toBe("idle");
  expect(router.state.location.key).toBe(locationKey);
  expect(toasts(jaAvailability.toast.added)).toHaveLength(1);
  expect(queryTestId("availability-add-card")).toBeNull();
});

it("locks the recurring anchor weekday and submits additional weekdays and until with the displayed count (R2/R3)", async () => {
  await mount();
  await openCardViaDrag();
  await click("availability-card-repeat");

  const monday = mondayDate();
  const anchorWeekday = new Date(`${monday}T00:00:00Z`).getUTCDay();
  const anchorButton = byTestId(`availability-card-weekday-${anchorWeekday}`);
  expect(anchorButton.getAttribute("aria-disabled")).toBe("true");
  expect(anchorButton.getAttribute("aria-pressed")).toBe("true");
  // Clicking the anchor weekday never removes it.
  await click(`availability-card-weekday-${anchorWeekday}`);
  expect(anchorButton.getAttribute("aria-pressed")).toBe("true");

  const otherWeekday = (anchorWeekday + 2) % 7;
  await click(`availability-card-weekday-${otherWeekday}`);
  await click("availability-card-chip-2w");
  expect((byTestId("availability-card-until") as HTMLInputElement).value).toBe(
    addCalendarDays(monday, 14),
  );
  // 15 inclusive days × 2 weekdays = 5 occurrences (3 anchors + 2 others,
  // depending on order — the button says what the CLIENT previews).
  const confirmLabel = byTestId("availability-card-confirm").textContent ?? "";
  expect(confirmLabel).toMatch(/\d+件を追加する/);

  responses.push({ ok: true, done: "add-slots", addedCount: 5 });
  await click("availability-card-confirm");
  await flush();
  expect(received[0]).toMatchObject({
    _action: "add-slots",
    date: monday,
    repeat: "1",
    until: addCalendarDays(monday, 14),
  });
  const weekdays = String(received[0]?.weekdays)
    .split(",")
    .map(Number)
    .sort((a, b) => a - b);
  expect(weekdays).toEqual([anchorWeekday, otherWeekday].sort((a, b) => a - b));
  expect(toasts("5件を追加しました。")).toHaveLength(1);
});

it("previews two Sundays when the middle start falls in a clock change", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-03-01T12:00:00Z") });
  try {
    await mount({ timeZone: "America/New_York" });
    await openCardViaDrag();
    await setValue(byTestId("availability-card-date"), "2027-03-07");
    await setValue(byTestId("availability-card-start"), "02:30");
    await setValue(byTestId("availability-card-end"), "03:30");
    await click("availability-card-repeat");
    await click("availability-card-chip-2w");
    expect(byTestId("availability-card-confirm").textContent).toBe("2件を追加する");
  } finally {
    vi.useRealTimers();
  }
});

it("always shows the end date and clamps beyond 84 days with a toast (R2)", async () => {
  await mount();
  await openCardViaDrag();
  await click("availability-card-repeat");
  const monday = mondayDate();
  const until = byTestId("availability-card-until") as HTMLInputElement;
  // Default = anchor + 28 days, always visible while repeating.
  expect(until.value).toBe(addCalendarDays(monday, 28));
  await setValue(until, addCalendarDays(monday, 120));
  expect((byTestId("availability-card-until") as HTMLInputElement).value).toBe(
    addCalendarDays(monday, 84),
  );
  expect(toasts(jaAvailability.card.untilClamped)).toHaveLength(1);
});

it("disables covered recurrences at zero and reports already available for covered single slots (R2/R4)", async () => {
  // A slot covering the whole default grid day at the week's Monday.
  const monday = mondayDate();
  const covering = {
    id: "44444444-4444-4444-8444-444444444444",
    personId: "22222222-2222-4222-8222-222222222222",
    startsAt: new Date(`${monday}T00:00:00+09:00`),
    endsAt: new Date(`${addCalendarDays(monday, 1)}T00:00:00+09:00`),
    source: "manual" as const,
    createdAt: new Date(),
  };
  await mount({ slots: [covering] });
  await openCardViaDrag();
  await click("availability-card-repeat");
  // Anchor-only repeat, fully covered on every occurrence? No — only the
  // FIRST Monday is covered, so N > 0; shrink until to the anchor day.
  await setValue(byTestId("availability-card-until"), monday);
  const confirmButton = byTestId("availability-card-confirm") as HTMLButtonElement;
  expect(confirmButton.textContent).toBe("0件を追加する");
  expect(confirmButton.disabled).toBe(true);

  // The single (non-repeat) arm stays enabled and the SERVER's count names
  // the no-op toast.
  await click("availability-card-repeat");
  responses.push({ ok: true, done: "add-slots", addedCount: 0 });
  await click("availability-card-confirm");
  await flush();
  expect(toasts(jaAvailability.toast.alreadyCovered)).toHaveLength(1);
});

it("submits delete-slot with a toast on deletion but does nothing on close (R5)", async () => {
  const monday = mondayDate();
  const slot = {
    id: "55555555-5555-4555-8555-555555555555",
    personId: "22222222-2222-4222-8222-222222222222",
    startsAt: new Date(`${monday}T19:00:00+09:00`),
    endsAt: new Date(`${monday}T21:00:00+09:00`),
    source: "manual" as const,
    createdAt: new Date(),
  };
  await mount({ slots: [slot] });
  const block = byTestId(`availability-block-slot-${slot.id}`);
  expect(block.tagName).toBe("BUTTON");
  await act(async () => block.click());
  expect(queryTestId("availability-slot-popover")).not.toBeNull();

  await click("availability-slot-popover-close");
  expect(queryTestId("availability-slot-popover")).toBeNull();
  expect(received).toHaveLength(0);

  await act(async () => byTestId(`availability-block-slot-${slot.id}`).click());
  responses.push({ ok: true, done: "delete" });
  await click("availability-slot-popover-delete");
  await flush();
  expect(received[0]).toEqual({ _action: "delete-slot", slotId: slot.id });
  expect(toasts(jaAvailability.toast.deleted)).toHaveLength(1);
});

it("shows confirmed and proposed interviews with informational popovers only (R6)", async () => {
  const monday = mondayDate();
  await mount({
    interviews: [
      {
        id: "66666666-6666-4666-8666-666666666666",
        startsAt: new Date(`${monday}T17:00:00+09:00`),
        endsAt: new Date(`${monday}T18:00:00+09:00`),
        status: "confirmed",
        roomHref: "/engagements/88888888-8888-4888-8888-888888888888",
      },
      {
        id: "77777777-7777-4777-8777-777777777777",
        startsAt: new Date(`${addCalendarDays(monday, 1)}T10:00:00+09:00`),
        endsAt: new Date(`${addCalendarDays(monday, 1)}T11:00:00+09:00`),
        status: "proposed",
        roomHref: "/conversations/99999999-9999-4999-8999-999999999999",
      },
    ],
  });
  const confirmed = byTestId("availability-block-interview-66666666-6666-4666-8666-666666666666");
  // Each block holds its name, its state word for a block that is narrow or
  // cannot hold the name (D-318, D-323), and the wordless room the fit is read in.
  const runs = (block: HTMLElement) =>
    [...block.querySelectorAll(".slot-whole-lines > span")].map((run) => run.textContent);
  expect(runs(confirmed)).toEqual([
    jaAvailability.blocks.confirmed,
    jaAvailability.blocks.confirmedShort,
    "",
  ]);
  const proposed = byTestId("availability-block-interview-77777777-7777-4777-8777-777777777777");
  expect(runs(proposed)).toEqual([
    jaAvailability.blocks.proposed,
    jaAvailability.blocks.proposedShort,
    "",
  ]);

  await act(async () => proposed.click());
  const popover = byTestId("availability-interview-popover");
  expect(popover.textContent).toContain(jaAvailability.interviewPopover.proposedNote);
  // Display only: no respond controls, one close button — and the one door
  // to the room with the company (the chat on the agreed terms, D-139).
  expect(popover.querySelectorAll("button")).toHaveLength(1);
  expect(byTestId("availability-interview-popover-room").getAttribute("href")).toBe(
    "/conversations/99999999-9999-4999-8999-999999999999",
  );
  // The one door stands alone beside the close button: it wears the coarse
  // hit box so a thumb finds it at 44 (D-212).
  for (const cls of ["inline-link", "coarse-hit-target", "inline-flex", "text-sub"]) {
    expect(byTestId("availability-interview-popover-room").classList.contains(cls), cls).toBe(true);
  }
  await click("availability-interview-popover-close");

  await act(async () => confirmed.click());
  expect(byTestId("availability-interview-popover").textContent).toContain(
    jaAvailability.interviewPopover.confirmedNote,
  );
  // The confirmed interview's door is the engagement page, and no cancel
  // hand stands here (the room's rail has it).
  expect(byTestId("availability-interview-popover-room").getAttribute("href")).toBe(
    "/engagements/88888888-8888-4888-8888-888888888888",
  );
  expect(byTestId("availability-interview-popover").querySelectorAll("button")).toHaveLength(1);
  expect(received).toHaveLength(0);
});

it("saves shaded period settings with days converted to hours (R11)", async () => {
  await mount();
  await click("availability-legend-lead");
  expect(queryTestId("availability-lead-popover")).not.toBeNull();

  responses.push({ ok: true, done: "save-lead-time" });
  await setValue(byTestId("availability-lead-value"), "3");
  await flush();
  expect(received[0]).toEqual({ _action: "save-lead-time", value: "3", unit: "day" });
  expect(toasts(jaAvailability.toast.leadSaved).length).toBeGreaterThan(0);

  // Unit switch converts ×24 (3 days → 72 hours) and saves the pair.
  responses.push({ ok: true, done: "save-lead-time" });
  await setValue(byTestId("availability-lead-unit"), "hour");
  await flush();
  expect(received[1]).toEqual({ _action: "save-lead-time", value: "72", unit: "hour" });

  // …and back ÷24 with rounding (72 hours → 3 days).
  responses.push({ ok: true, done: "save-lead-time" });
  await setValue(byTestId("availability-lead-unit"), "day");
  await flush();
  expect(received[2]).toEqual({ _action: "save-lead-time", value: "3", unit: "day" });

  // Clearing the number field never saves a phantom 0.
  await setValue(byTestId("availability-lead-value"), "");
  await flush();
  expect(received).toHaveLength(3);
});

it("restores the 28-day default and navigates through the week containing day 84 (R1/R2)", async () => {
  await mount();
  await openCardViaDrag();
  await click("availability-card-repeat");
  const monday = mondayDate();
  await click("availability-card-chip-2w");
  await click("availability-card-chip-4w");
  expect((byTestId("availability-card-until") as HTMLInputElement).value).toBe(
    addCalendarDays(monday, 28),
  );
  await act(async () => {
    byTestId("availability-card-cancel").click();
  });

  // The horizon: 12 presses land on the week CONTAINING day +84 (the max
  // until target — no invisible block at the edge), and the 13th is refused.
  for (let i = 0; i < 12; i++) {
    await click("availability-next");
  }
  expect((byTestId("availability-next") as HTMLButtonElement).disabled).toBe(true);
  const heads = dayHeadsText();
  expect(heads).toContain(String(Number(addCalendarDays(monday, 84).slice(8))));
});

it("opens settings on shaded clicks and blocks drag creation (R11)", async () => {
  // A large lead (14 days) hatches every visible day fully; the NEXT week is
  // wholly future, so its hatch is all short-notice schedule (no past split — the split
  // itself is covered by the frozen-clock test below).
  await mount({ leadTime: { value: 14, unit: "day" } });
  await click("availability-next");
  expect(queryTestId("availability-past-overlay-0")).toBeNull();
  const overlay = byTestId("availability-lead-overlay-0");
  await act(async () => {
    pointer(overlay, "pointerdown", 0);
    overlay.click();
  });
  expect(queryTestId("availability-add-card")).toBeNull();
  expect(queryTestId("availability-lead-popover")).not.toBeNull();
});

function expectTodayBands() {
  expect(byTestId("availability-past-overlay-2").className).toContain("bg-past-wash");
  const todayLead = byTestId("availability-lead-overlay-2");
  expect(todayLead.getAttribute("title")).toBe(jaAvailability.lead.overlayTitle);
  expect(todayLead.className).toContain("bg-lead-hatch");
}

function expectLegendRegions() {
  expect(byTestId("availability-legend-past").textContent).toContain(jaAvailability.legend.past);
  expect(byTestId("availability-legend-past").querySelector(".bg-past-wash")).not.toBeNull();
  expect(byTestId("availability-legend-lead").querySelector(".bg-lead-hatch")).not.toBeNull();
}

it("dims past times with a default cursor and keeps settings closed on click", async () => {
  // Frozen at a Wednesday afternoon so the week has a wholly-past column
  // (Monday), and today splits into past-below-now / lead-above-now.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-19T15:00:00+09:00") });
  try {
    await mount();
    const past = byTestId("availability-past-overlay-0");
    // No hover title — a switched-off region explains itself.
    expect(past.getAttribute("title")).toBeNull();
    // The past is a switched-off input region: a dimming film, never the
    // striped lead hatch, and never the column's create crosshair.
    expect(past.className).toContain("bg-past-wash");
    expect(past.className).toContain("cursor-default");
    expect(past.className).not.toContain("bg-lead-hatch");
    expect(queryTestId("availability-lead-overlay-0")).toBeNull();
    await act(async () => {
      pointer(past, "pointerdown", 0);
      past.click();
    });
    expect(queryTestId("availability-lead-popover")).toBeNull();
    // Today (column 2): both bands, each with its own words and its own skin.
    expectTodayBands();
    // The legend names both regions, each swatch in its region's skin.
    expectLegendRegions();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps past and shaded slots visible with clickable popovers above overlays", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-19T15:00:00+09:00") });
  try {
    const pastSlot = {
      id: "44444444-4444-4444-8444-444444444444",
      personId: "22222222-2222-4222-8222-222222222222",
      startsAt: new Date("2026-08-17T10:00:00+09:00"),
      endsAt: new Date("2026-08-17T11:00:00+09:00"),
      source: "manual" as const,
      createdAt: new Date("2026-08-16T00:00:00+09:00"),
    };
    const leadSlot = {
      ...pastSlot,
      id: "55555555-5555-4555-8555-555555555555",
      startsAt: new Date("2026-08-19T18:00:00+09:00"),
      endsAt: new Date("2026-08-19T19:00:00+09:00"),
    };
    await mount({ slots: [pastSlot, leadSlot] });
    const past = byTestId(`availability-block-slot-${pastSlot.id}`);
    const lead = byTestId(`availability-block-slot-${leadSlot.id}`);
    // Blocks stack above the overlays — visible AND operable.
    expect(past.className).toContain("z-30");
    expect(lead.className).toContain("z-30");
    const cols = container.querySelector<HTMLElement>('[data-col-index="0"]');
    if (cols === null) throw new Error("column missing");
    await act(async () => {
      pointer(past, "pointerdown", 0);
      pointer(cols, "pointerup", 0);
      past.click();
    });
    expect(queryTestId("availability-slot-popover")).not.toBeNull();
    expect(queryTestId("availability-lead-popover")).toBeNull();
    await act(async () => {
      byTestId("availability-slot-popover-close").click();
    });
    await act(async () => {
      pointer(lead, "pointerdown", 0);
      pointer(cols, "pointerup", 0);
      lead.click();
    });
    expect(queryTestId("availability-slot-popover")).not.toBeNull();
    expect(queryTestId("availability-lead-popover")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("opens settings from the notice period pill showing its current value", async () => {
  await mount();
  const pill = byTestId("availability-legend-lead");
  expect(pill.textContent).toContain("直前の日程");
  expect(pill.textContent).toContain("1日");
  await click("availability-legend-lead");
  expect(queryTestId("availability-lead-popover")).not.toBeNull();
});

it("returns from future weeks to the current week before opening notice settings", async () => {
  await mount();
  const weekOf = () => byTestId("availability-week-range").textContent ?? "";
  const thisWeek = weekOf();
  await click("availability-next");
  expect(weekOf()).not.toBe(thisWeek);
  expect((byTestId("availability-prev") as HTMLButtonElement).disabled).toBe(false);

  await click("availability-legend-lead");
  // The setting is about today's edge: the view comes home, so the popover
  // never anchors on an unrelated column.
  expect(weekOf()).toBe(thisWeek);
  expect((byTestId("availability-prev") as HTMLButtonElement).disabled).toBe(true);
  expect(queryTestId("availability-lead-popover")).not.toBeNull();
});

it("retains focus on dimmed navigation at either boundary until blur disables it", async () => {
  await mount();
  const weekOf = () => byTestId("availability-week-range").textContent ?? "";
  const next = () => byTestId("availability-next");
  const prev = () => byTestId("availability-prev");
  await act(async () => next().focus());
  for (let i = 0; i < 12; i++) {
    await act(async () => next().click());
  }
  const lastWeek = weekOf();
  expect(document.activeElement).toBe(next());
  expect(next().getAttribute("aria-disabled")).toBe("true");
  expect(next().hasAttribute("disabled")).toBe(false);
  // A press on the kept hand is discarded: the window stays at the edge.
  await act(async () => next().click());
  expect(weekOf()).toBe(lastWeek);
  expect(document.activeElement).toBe(next());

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

it("disables unfocused next navigation at the boundary", async () => {
  await mount();
  for (let i = 0; i < 12; i++) {
    await click("availability-next");
  }
  expect((byTestId("availability-next") as HTMLButtonElement).disabled).toBe(true);
  expect(byTestId("availability-next").hasAttribute("aria-disabled")).toBe(false);
});

it("closes the draft card on range changes to avoid invisible drafts", async () => {
  await mount();
  await openCardViaDrag();
  expect(queryTestId("availability-add-card")).not.toBeNull();
  await click("availability-next");
  expect(queryTestId("availability-add-card")).toBeNull();
});

it("sets today as the minimum date and clamps past entries", async () => {
  await mount();
  await openCardViaDrag();
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo" }).format(new Date());
  expect(byTestId("availability-card-date").getAttribute("min")).toBe(today);
});

it("opens an add card near the current time on the earliest unshaded day from the legend", async () => {
  await mount();
  await click("availability-add-button");
  expect(queryTestId("availability-add-card")).not.toBeNull();
  const date = (byTestId("availability-card-date") as HTMLInputElement).value;
  const start = (byTestId("availability-card-start") as HTMLInputElement).value;
  // The opening slot clears the default-lead boundary (= it is un-hatched).
  const boundary = leadTimeBoundary(new Date(), DEFAULT_INTERVIEW_LEAD_TIME, "Asia/Tokyo");
  expect(zonedDateTimeToUtc(date, start, "Asia/Tokyo").getTime()).toBeGreaterThanOrEqual(
    boundary.getTime(),
  );
  expect(date).toBe(zonedCalendarDate(boundary, "Asia/Tokyo"));
  // The chosen day got a visible column (the window follows it when needed).
  const heads = dayHeadsText();
  expect(heads).toContain(String(Number(date.slice(8))));

  responses.push({ ok: true, done: "add-slots", addedCount: 1 });
  await click("availability-card-confirm");
  await flush();
  expect(received[0]).toMatchObject({ _action: "add-slots", date, start });
  expect(toasts(jaAvailability.toast.added)).toHaveLength(1);
});

it("updates the anchor weekday on date changes without losing other weekdays or moving the displayed week", async () => {
  await mount();
  await openCardViaDrag();
  await click("availability-card-repeat");
  const monday = mondayDate();
  const anchorWeekday = calendarWeekday(monday);
  const otherWeekday = (anchorWeekday + 3) % 7;
  await click(`availability-card-weekday-${otherWeekday}`);

  // Next week's Tuesday: outside the visible window on purpose.
  const nextDate = addCalendarDays(monday, 8);
  const newAnchor = calendarWeekday(nextDate);
  await setValue(byTestId("availability-card-date"), nextDate);
  expect(byTestId(`availability-card-weekday-${anchorWeekday}`).getAttribute("aria-pressed")).toBe(
    "false",
  );
  const anchorButton = byTestId(`availability-card-weekday-${newAnchor}`);
  expect(anchorButton.getAttribute("aria-pressed")).toBe("true");
  expect(anchorButton.getAttribute("aria-disabled")).toBe("true");
  // The manually added weekday survives the re-anchor.
  expect(byTestId(`availability-card-weekday-${otherWeekday}`).getAttribute("aria-pressed")).toBe(
    "true",
  );
  // The window scrolled so the picked day is on the grid.
  const heads = dayHeadsText();
  expect(heads).toContain(String(Number(nextDate.slice(8))));

  responses.push({ ok: true, done: "add-slots", addedCount: 4 });
  await click("availability-card-confirm");
  await flush();
  expect(received[0]).toMatchObject({ _action: "add-slots", date: nextDate, repeat: "1" });
  const weekdays = String(received[0]?.weekdays)
    .split(",")
    .map(Number)
    .sort((a, b) => a - b);
  expect(weekdays).toEqual([newAnchor, otherWeekday].sort((a, b) => a - b));
});

it("shows typed 400 server text in the availability-error banner without a toast", async () => {
  await mount();
  await openCardViaDrag();
  responses.push(data({ error: "Could not save this interval." }, { status: 400 }));
  await click("availability-card-confirm");
  await flush();
  expect(byTestId("availability-error").textContent).toBe("Could not save this interval.");
  expect(container.querySelectorAll("[data-testid='toast']")).toHaveLength(0);
});

it("opens a one-hour draft in a bottom sheet on mobile tap (R12)", async () => {
  narrowViewport = true;
  await mount();
  // 3-day view: exactly three day columns.
  expect(container.querySelectorAll("[data-col-index]")).toHaveLength(3);
  await openCardViaDrag();
  const card = byTestId("availability-add-card");
  expect((byTestId("availability-card-start") as HTMLInputElement).value).toBe("10:00");
  expect((byTestId("availability-card-end") as HTMLInputElement).value).toBe("11:00");
  expect(card.className).toContain("fixed");
  expect(card.className).toContain("bottom-0");
});

it("submits move-slot on drag and shows a change toast (PR3)", async () => {
  const monday = mondayDate();
  const slot = {
    id: "88888888-8888-4888-8888-888888888888",
    personId: "22222222-2222-4222-8222-222222222222",
    startsAt: new Date(`${monday}T19:00:00+09:00`),
    endsAt: new Date(`${monday}T21:00:00+09:00`),
    source: "manual" as const,
    createdAt: new Date(),
  };
  await mount({ slots: [slot] });
  const block = byTestId(`availability-block-slot-${slot.id}`);
  // Grab at the grid top (jsdom rects are 0-sized: pointer minute = 10:00,
  // grab offset = 10:00 − 19:00 = −540), then move +60min and release: the
  // whole block shifts one hour later.
  await act(async () => {
    pointer(block, "pointerdown", 0);
  });
  const cols = container.querySelector<HTMLElement>('[data-col-index="0"]');
  if (cols === null) throw new Error("column missing");
  responses.push({ ok: true, done: "move" });
  await act(async () => {
    pointer(cols, "pointermove", 30);
  });
  expect(byTestId("availability-move-ghost").textContent).toBe("20:00〜22:00");
  // The ghost draws its times the way a block does: three elements that
  // stack, without the wave dash, where the ghost is narrow.
  const ghost = byTestId("availability-move-ghost");
  expect(ghost.className.split(/\s+/)).toContain("@container");
  // The times sit in the one box that draws only whole lines.
  expect([...ghost.children].map((box) => box.className)).toEqual([
    "slot-whole-lines @max-slot-stack:-mx-1.5 @max-slot-stack:text-center",
  ]);
  expect(
    [...(ghost.firstElementChild?.children ?? [])].map((part) => [
      part.textContent,
      part.className,
    ]),
  ).toEqual([
    ["20:00", "whitespace-nowrap @max-slot-stack:block"],
    ["〜", "@max-slot-stack:hidden"],
    ["22:00", "whitespace-nowrap @max-slot-stack:block"],
  ]);
  await act(async () => {
    pointer(cols, "pointerup", 30);
  });
  await flush();
  expect(received[0]).toEqual({
    _action: "move-slot",
    slotId: slot.id,
    date: monday,
    start: "20:00",
    end: "22:00",
    timeZone: "Asia/Tokyo",
  });
  expect(toasts(jaAvailability.toast.moved)).toHaveLength(1);
  // The drag never doubled as a click — no popover opened.
  expect(queryTestId("availability-slot-popover")).toBeNull();
});

it("resizes only the end and still opens details on a stationary click (PR3)", async () => {
  const monday = mondayDate();
  const slot = {
    id: "99999999-9999-4999-8999-999999999999",
    personId: "22222222-2222-4222-8222-222222222222",
    startsAt: new Date(`${monday}T19:00:00+09:00`),
    endsAt: new Date(`${monday}T20:00:00+09:00`),
    source: "manual" as const,
    createdAt: new Date(),
  };
  await mount({ slots: [slot] });
  // A movable block announces itself with the open hand; its resize handles
  // keep their own ns-resize cursor.
  expect(byTestId(`availability-block-slot-${slot.id}`).className).toContain("cursor-grab");
  const handle = byTestId(`availability-resize-end-${slot.id}`);
  expect(handle.className).toContain("cursor-ns-resize");
  const cols = container.querySelector<HTMLElement>('[data-col-index="0"]');
  if (cols === null) throw new Error("column missing");
  responses.push({ ok: true, done: "move" });
  await act(async () => {
    pointer(handle, "pointerdown", 0);
    // Pointer at grid minute 11:15 → end clamps to max(pointer, start+15) —
    // here the end lands at 21:00 via clientY 330px (10:00 + 660min).
    pointer(cols, "pointermove", 330);
    pointer(cols, "pointerup", 330);
  });
  await flush();
  expect(received[0]).toEqual({
    _action: "move-slot",
    slotId: slot.id,
    date: monday,
    start: "19:00",
    end: "21:00",
    timeZone: "Asia/Tokyo",
  });

  // A plain click (no movement) still opens the detail popover.
  await act(async () => {
    pointer(byTestId(`availability-block-slot-${slot.id}`), "pointerdown", 0);
    pointer(cols, "pointerup", 0);
    byTestId(`availability-block-slot-${slot.id}`).click();
  });
  expect(queryTestId("availability-slot-popover")).not.toBeNull();
});

it("resizes only the start and stops 15 minutes before the end", async () => {
  const monday = mondayDate();
  const slot = {
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    personId: "22222222-2222-4222-8222-222222222222",
    startsAt: new Date(`${monday}T19:00:00+09:00`),
    endsAt: new Date(`${monday}T20:00:00+09:00`),
    source: "manual" as const,
    createdAt: new Date(),
  };
  await mount({ slots: [slot] });
  const handle = byTestId(`availability-resize-start-${slot.id}`);
  const cols = container.querySelector<HTMLElement>('[data-col-index="0"]');
  if (cols === null) throw new Error("column missing");
  responses.push({ ok: true, done: "move" });
  await act(async () => {
    pointer(handle, "pointerdown", 0);
    // Pointer at 21:00, past the end (20:00): the start stops at 19:45.
    pointer(cols, "pointermove", 330);
    pointer(cols, "pointerup", 330);
  });
  await flush();
  expect(received[0]).toEqual({
    _action: "move-slot",
    slotId: slot.id,
    date: monday,
    start: "19:45",
    end: "20:00",
    timeZone: "Asia/Tokyo",
  });
});

it("uses the dragged range from 15 minutes up and defaults shorter drags to one hour", async () => {
  await mount();
  const col = container.querySelector<HTMLElement>('[data-col-index="0"]');
  if (col === null) throw new Error("column missing");
  await act(async () => {
    pointer(col, "pointerdown", 0);
    // 10:00 → 10:15 (7.5 legacy px = 15 minutes): a 15-minute range stands.
    pointer(col, "pointermove", 7.5);
  });
  await act(async () => {
    pointer(col, "pointerup", 7.5);
  });
  expect((byTestId("availability-card-start") as HTMLInputElement).value).toBe("10:00");
  expect((byTestId("availability-card-end") as HTMLInputElement).value).toBe("10:15");
  await click("availability-card-cancel");

  await act(async () => {
    pointer(col, "pointerdown", 0);
    pointer(col, "pointermove", 7.5);
    // Back onto the anchor: the range is under 15 minutes, so one hour.
    pointer(col, "pointermove", 0);
  });
  await act(async () => {
    pointer(col, "pointerup", 0);
  });
  expect((byTestId("availability-card-start") as HTMLInputElement).value).toBe("10:00");
  expect((byTestId("availability-card-end") as HTMLInputElement).value).toBe("11:00");
});

it("hides unavailable tools and distinguishes disconnected and connected states by dot, settings link and legend", async () => {
  // dark (env unset): nothing renders — no dead lane, no link.
  await mount();
  expect(queryTestId("availability-calendar-status-connected")).toBeNull();
  expect(queryTestId("availability-calendar-status-unconnected")).toBeNull();
  expect(queryTestId("availability-legend-busy")).toBeNull();
  act(() => {
    root.unmount();
  });
  container.remove();

  // configured + zero connections: the same shape as connected — a red
  // Presence dot and disconnected status with only Settings linked.
  await mount({ calendar: { configured: true, live: false, expired: false } });
  const prompt = byTestId("availability-calendar-status-unconnected");
  expect(prompt.textContent).toContain("Googleカレンダー未接続");
  expect(prompt.getAttribute("href")).toBeNull();
  expect(prompt.querySelector(".bg-error-text")).not.toBeNull();
  expect(byTestId("availability-calendar-settings-link").getAttribute("href")).toBe(
    "/availability?settings=connections",
  );
  expect(queryTestId("availability-legend-busy")).toBeNull();
  expect(busyQueries).toHaveLength(0);
  act(() => {
    root.unmount();
  });
  container.remove();

  // connected: the success dot + connected, with only Settings as the link — and the
  // legend gains the Google entry right after available times.
  await mount({ calendar: { configured: true, live: true, expired: false } });
  const status = byTestId("availability-calendar-status-connected");
  expect(status.textContent).toContain("Googleカレンダー接続中");
  expect(status.querySelector(".bg-success-text")).not.toBeNull();
  const settingsLink = byTestId("availability-calendar-settings-link");
  expect(settingsLink.getAttribute("href")).toBe("/availability?settings=connections");
  const legend = byTestId("availability-legend-busy");
  expect(legend.textContent).toContain("Googleの予定");
  const legendRow = legend.parentElement;
  const entries = Array.from(legendRow?.children ?? []).map((node) => node.textContent ?? "");
  expect(entries[0]).toContain("空いている日時");
  expect(entries[1]).toContain("Googleの予定");
});

it("loads busy periods with a keyed fetcher and allows drag creation through noninteractive bands", async () => {
  const monday = mondayDate();
  busyIntervals = [
    {
      start: zonedDateTimeToUtc(monday, "11:00", "Asia/Tokyo").toISOString(),
      end: zonedDateTimeToUtc(monday, "12:30", "Asia/Tokyo").toISOString(),
    },
  ];
  await mount({ calendar: { configured: true, live: true, expired: false } });
  await flush();

  // The fetcher asked for the visible window (monday 00:00 → +7 days).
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
  expect(band?.textContent).toBe("Googleの予定");

  // Drag-create still STARTS on the column with bands present (the band is
  // never a hit target, so the pointer path stays the column's).
  await openCardViaDrag();
  expect(queryTestId("availability-add-card")).not.toBeNull();

  // Paging the window re-asks for the new range — nothing is cached/persisted.
  await click("availability-card-cancel");
  await click("availability-next");
  await flush();
  expect(busyQueries).toHaveLength(2);
  const next = new URLSearchParams(busyQueries[1]);
  expect(next.get("from")).toBe(
    zonedDateTimeToUtc(addCalendarDays(monday, 7), "00:00", "Asia/Tokyo").toISOString(),
  );
});
