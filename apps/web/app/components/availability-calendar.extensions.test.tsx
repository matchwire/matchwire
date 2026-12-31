// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  addCalendarDays,
  formatSlotLabel,
  weekStartOf,
  zonedCalendarDate,
} from "../lib/zoned-time";
import jaAvailability from "../locales/ja/availability.json";
import { AvailabilityCalendar, type CalendarInterview } from "./availability-calendar";
import { FOCUS_RING } from "./ui/cn";
import { pressImeEscape, waitPastSamePressWindow } from "./ui/overlay-escape.test-helper";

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

let container: HTMLElement;
let root: Root;

type CalendarProps = Partial<Parameters<typeof AvailabilityCalendar>[0]>;

/** Host with real state so a controlled `visStart` actually moves on change. */
function ControlledHost(props: CalendarProps & { initialVisStart?: number }) {
  const { initialVisStart, ...rest } = props;
  const [visStart, setVisStart] = useState(initialVisStart ?? 0);
  return (
    <AvailabilityCalendar
      slots={[]}
      interviews={[]}
      timeZone="Asia/Tokyo"
      locale="ja"
      leadTime={null}
      busy={false}
      submitPayload={() => true}
      {...rest}
      {...(initialVisStart === undefined
        ? {}
        : {
            visStart,
            onVisStartChange: (next: number) => {
              setVisStart(next);
              (props.onVisStartChange as ((n: number) => void) | undefined)?.(next);
            },
          })}
    />
  );
}

function mount(props: CalendarProps & { initialVisStart?: number } = {}): void {
  const router = createMemoryRouter(
    [{ path: "/", Component: () => <ControlledHost {...props} /> }],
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
});

function byTestId(testId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

it("makes the keyboard-scrollable time grid a named focusable region", () => {
  mount();
  const region = byTestId("availability-scroll-region");
  expect(region.tagName).toBe("SECTION");
  expect(region.getAttribute("tabindex")).toBe("0");
  expect(region.getAttribute("aria-label")).toBe("カレンダーの時間帯");
});

function queryTestId(testId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
}

// D-211: the slot card's date and time fields are the shared compact `Input`,
// which wears the coarse hit box in front of its skin. The repeat's "until"
// date and the lead-time number are the same component.
it("applies coarse-hit-target to the slot date, start and end fields", () => {
  mount();
  act(() => {
    byTestId("availability-add-button").click();
  });
  expect(queryTestId("availability-add-card")).not.toBeNull();
  for (const field of [
    "availability-card-date",
    "availability-card-start",
    "availability-card-end",
  ]) {
    const input = byTestId(field);
    expect(input.tagName).toBe("INPUT");
    expect(input.className.startsWith("coarse-hit-target ")).toBe(true);
    expect(input.className).toContain("text-meta");
    expect(input.className).toContain(" h-control ");
  }
});

// D-282: under a coarse pointer the weekday's `<button>` is a wordless outer
// box that grows in height and takes a seventh of the row, and the circle is
// the `<span>` inside it. The outer box wears no size and no skin of its own,
// so under a fine pointer it is exactly the circle's box.
it("draws the weekday circle on a span inside a button with no direct text", () => {
  mount();
  act(() => {
    byTestId("availability-add-button").click();
  });
  act(() => {
    byTestId("availability-card-repeat").click();
  });
  const buttons = [0, 1, 2, 3, 4, 5, 6].map((day) => byTestId(`availability-card-weekday-${day}`));
  const row = buttons[0]?.parentElement;
  expect(row?.className.split(" ")).toEqual(
    expect.arrayContaining(["flex", "gap-1.5", "pointer-coarse:gap-0"]),
  );
  expect(buttons.map((button) => button.parentElement)).toEqual(buttons.map(() => row));
  const pressed = buttons.filter((button) => button.getAttribute("aria-pressed") === "true");
  expect(pressed).toHaveLength(1);
  for (const button of buttons) {
    expect(button.tagName).toBe("BUTTON");
    const outer = button.className.split(" ");
    expect(outer).toEqual(
      expect.arrayContaining([
        "coarse-hit-height",
        "inline-flex",
        "items-center",
        "justify-center",
        "rounded-full",
        "pointer-coarse:flex-1",
      ]),
    );
    for (const absent of [
      "coarse-hit-target",
      "h-8",
      "w-8",
      "border",
      "border-border",
      "border-wire-solid",
      "bg-surface",
      "bg-wire-solid",
    ]) {
      expect(outer).not.toContain(absent);
    }
    expect(button.children).toHaveLength(1);
    const circle = button.firstElementChild;
    expect(circle?.tagName).toBe("SPAN");
    expect(circle?.textContent).toBe(button.textContent);
    const face = circle?.className.split(" ") ?? [];
    expect(face).toEqual(
      expect.arrayContaining(["h-8", "w-8", "rounded-full", "border", "text-meta"]),
    );
    const on = button.getAttribute("aria-pressed") === "true";
    expect(face).toContain(on ? "bg-wire-solid" : "bg-surface");
    expect(face).not.toContain(on ? "bg-surface" : "bg-wire-solid");
  }
});

// D-282: the hand-made repeat row grows as a box in front of its own skin.
it("applies coarse-hit-target to the repeat label", () => {
  mount();
  act(() => {
    byTestId("availability-add-button").click();
  });
  const label = byTestId("availability-card-repeat").parentElement;
  expect(label?.tagName).toBe("LABEL");
  expect(label?.className.startsWith("coarse-hit-target ")).toBe(true);
  expect(label?.className).toContain("mt-3 flex cursor-pointer items-center gap-2");
});

const confirmedInterview = (overrides: Partial<CalendarInterview> = {}): CalendarInterview => ({
  id: "66666666-6666-4666-8666-666666666666",
  startsAt: new Date("2026-08-19T17:00:00+09:00"),
  endsAt: new Date("2026-08-19T18:00:00+09:00"),
  status: "confirmed",
  ...overrides,
});

it("keeps the upcoming appointment pill and proposed legend by default on the candidate page", () => {
  mount();
  expect(byTestId("availability-legend-lead").textContent).toContain(jaAvailability.legend.lead);
  expect(container.textContent).toContain(jaAvailability.legend.proposed);
  // The pill itself grows to 44 on a coarse pointer; no wordless outer box (D-277).
  expect(byTestId("availability-legend-lead").className.split(/\s+/)).toEqual(
    expect.arrayContaining(["coarse-hit-target", "rounded-full"]),
  );
});

it("hides hatching, legend pill and save action with leadSurface=false while retaining dimmed past times", () => {
  // Frozen mid-week afternoon: the candidate surface would render BOTH the
  // past wash and (with a 14-day lead) a hatch on every future column.
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-19T15:00:00+09:00") });
  try {
    mount({ leadSurface: false, leadTime: { value: 14, unit: "day" } });
    expect(queryTestId("availability-legend-lead")).toBeNull();
    expect(container.querySelector('[data-testid^="availability-lead-overlay-"]')).toBeNull();
    expect(container.textContent).not.toContain(jaAvailability.legend.lead);
    // The elapsed-time wash is NOT part of the lead surface — it stays.
    expect(queryTestId("availability-past-overlay-0")).not.toBeNull();
    expect(byTestId("availability-legend-past").textContent).toContain(jaAvailability.legend.past);
  } finally {
    vi.useRealTimers();
  }
});

it("uses the interview label for the band heading, popover heading and accessible name or falls back to default copy", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-19T12:00:00+09:00") });
  try {
    const labeled = confirmedInterview({ label: "Interview — SRE(Yoshino Himuro)" });
    const plain = confirmedInterview({
      id: "77777777-7777-4777-8777-777777777777",
      startsAt: new Date("2026-08-20T10:00:00+09:00"),
      endsAt: new Date("2026-08-20T11:00:00+09:00"),
    });
    mount({ interviews: [labeled, plain] });
    const labeledBand = byTestId(`availability-block-interview-${labeled.id}`);
    expect(labeledBand.textContent).toBe("Interview — SRE(Yoshino Himuro)");
    const plainBand = byTestId(`availability-block-interview-${plain.id}`);
    expect(interviewNames(plainBand)).toEqual({
      wide: jaAvailability.blocks.confirmed,
      narrow: jaAvailability.blocks.confirmedShort,
    });

    act(() => {
      labeledBand.click();
    });
    const popover = byTestId("availability-interview-popover");
    expect(popover.getAttribute("aria-label")).toBe("Interview — SRE(Yoshino Himuro)");
    expect(popover.querySelector("p")?.textContent).toBe("Interview — SRE(Yoshino Himuro)");
  } finally {
    vi.useRealTimers();
  }
});

it("omits the proposed legend entry with proposedLegend=false", () => {
  // (The entry is the component's one legend use of the human-decision
  // accent; the text pin keeps this file off that token's allowlist.)
  mount({ proposedLegend: false });
  expect(container.textContent).not.toContain(jaAvailability.legend.proposed);
  // The confirmed legend entry is untouched.
  expect(container.textContent).toContain(jaAvailability.legend.confirmed);
});

// “Previous” and “Next” supply the accessible names. The arrows are decorative.
it("shows Previous and Next as visible week controls without aria-label", () => {
  mount();
  const prev = byTestId("availability-prev");
  const next = byTestId("availability-next");
  expect(prev.textContent).toBe(`‹${jaAvailability.toolbar.prev}`);
  expect(next.textContent).toBe(`${jaAvailability.toolbar.next}›`);
  expect(prev.hasAttribute("aria-label")).toBe(false);
  expect(next.hasAttribute("aria-label")).toBe(false);
  expect(prev.querySelector('[aria-hidden="true"]')?.textContent).toBe("‹");
  expect(next.querySelector('[aria-hidden="true"]')?.textContent).toBe("›");
});

it("renders toolbarExtra after week navigation in the toolbar row", () => {
  mount({ toolbarExtra: <span data-testid="org-view-toggle">Me/Team</span> });
  const extra = byTestId("org-view-toggle");
  expect(extra.parentElement).toBe(byTestId("availability-next").parentElement);
});

it("calls onVisStartChange with seven days added and follows the controlled visStart", () => {
  const seen: number[] = [];
  mount({ initialVisStart: 0, onVisStartChange: (next) => seen.push(next) });
  const before = byTestId("availability-week-range").textContent;
  act(() => {
    byTestId("availability-next").click();
  });
  expect(seen).toEqual([7]);
  expect(byTestId("availability-week-range").textContent).not.toBe(before);
  act(() => {
    byTestId("availability-prev").click();
  });
  expect(seen).toEqual([7, 0]);
  expect(byTestId("availability-week-range").textContent).toBe(before);
});

it("AC8: visibleDays=3 + anchorDate=D renders exactly D-1 / D / D+1 as the columns", () => {
  // A day three weeks out: inside the horizon, never in this week.
  const anchor = new Date();
  anchor.setUTCDate(anchor.getUTCDate() + 21);
  const iso = anchor.toISOString().slice(0, 10);
  const dayOf = (date: string) => Number(date.slice(8));
  const shift = (date: string, days: number) => {
    const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
  };
  mount({ visibleDays: 3, anchorDate: iso, readOnly: true });
  const heads = [
    ...(container
      .querySelector('[data-testid="availability-day-heads"]')
      ?.querySelectorAll("span:not([aria-hidden])") ?? []),
  ]
    .map((span) => span.textContent ?? "")
    .filter((text) => text !== "");
  expect(heads).toHaveLength(3);
  expect(heads.map((text) => Number(text.split(" ")[1]))).toEqual([
    dayOf(shift(iso, -1)),
    dayOf(iso),
    dayOf(shift(iso, 1)),
  ]);
});

it("AC3: an anchor ON this week's Monday opens D-1/D/D+1 across the week boundary — prev is spent at that floor, next moves and prev returns to it", () => {
  const monday = zonedCalendarDate(weekStartOf(new Date(), "Asia/Tokyo"), "Asia/Tokyo");
  const dayOf = (date: string) => Number(date.slice(8));
  const heads = () =>
    [...byTestId("availability-day-heads").querySelectorAll("span:not([aria-hidden])")]
      .map((span) => span.textContent ?? "")
      .filter((text) => text !== "")
      .map((text) => Number(text.split(" ")[1]));
  mount({ visibleDays: 3, anchorDate: monday, readOnly: true });
  expect(heads()).toEqual([
    dayOf(addCalendarDays(monday, -1)),
    dayOf(monday),
    dayOf(addCalendarDays(monday, 1)),
  ]);
  const prev = byTestId("availability-prev") as HTMLButtonElement;
  const next = byTestId("availability-next") as HTMLButtonElement;
  expect(prev.disabled).toBe(true);
  expect(next.disabled).toBe(false);
  // Forward one window (3 days), then back: the floor is the anchored D-1, not Monday.
  act(() => {
    next.click();
  });
  expect(heads()[0]).toBe(dayOf(addCalendarDays(monday, 2)));
  expect(prev.disabled).toBe(false);
  act(() => {
    prev.click();
  });
  expect(heads()).toEqual([
    dayOf(addCalendarDays(monday, -1)),
    dayOf(monday),
    dayOf(addCalendarDays(monday, 1)),
  ]);
  expect(prev.disabled).toBe(true);
});

it("AC8: readOnly draws slot bands without move/resize handles or the crosshair column, and the highlight frames the agreed interval", () => {
  const anchor = new Date();
  anchor.setUTCDate(anchor.getUTCDate() + 21);
  anchor.setUTCHours(1, 0, 0, 0); // 10:00 Asia/Tokyo
  const tokyoTime = anchor.getTime() + 9 * 3_600_000;
  const iso = new Date(tokyoTime).toISOString().slice(0, 10);
  const slot = { id: "slot-1", startsAt: anchor, endsAt: new Date(anchor.getTime() + 3_600_000) };
  mount({
    visibleDays: 3,
    anchorDate: iso,
    readOnly: true,
    slots: [slot],
    highlight: [{ id: "agreed", start: anchor, end: new Date(anchor.getTime() + 3_600_000) }],
  });
  expect(container.querySelector('[data-testid="availability-block-slot-slot-1"]')).not.toBeNull();
  expect(container.querySelector('[data-testid="availability-resize-start-slot-1"]')).toBeNull();
  expect(container.querySelector('[data-testid="availability-resize-end-slot-1"]')).toBeNull();
  const slotBand = container.querySelector('[data-testid="availability-block-slot-slot-1"]');
  expect(slotBand?.className).not.toContain("cursor-grab");
  for (const column of container.querySelectorAll("[data-col-index]")) {
    expect(column.className).toContain("cursor-default");
    expect(column.className).not.toContain("cursor-crosshair");
  }
  const frames = [...container.querySelectorAll('[data-testid^="availability-highlight-"]')];
  expect(frames).toHaveLength(1);
  expect(frames[0]?.className).toContain("border-2");
  expect(frames[0]?.className).toContain("border-wire");
  // The frame sits in the anchor column (index 1), at the slot's top.
  expect(frames[0]?.parentElement?.getAttribute("data-col-index")).toBe("1");
  expect(slotBand?.parentElement).toBe(frames[0]?.parentElement);
});

it("AC8: without visibleDays/anchorDate the grid keeps its 7 columns from this week's Monday and stays editable", () => {
  mount({});
  const heads = [
    ...(container
      .querySelector('[data-testid="availability-day-heads"]')
      ?.querySelectorAll("span:not([aria-hidden])") ?? []),
  ].filter((span) => (span.textContent ?? "") !== "");
  expect(heads).toHaveLength(7);
  for (const column of container.querySelectorAll("[data-col-index]")) {
    expect(column.className).toContain("cursor-crosshair");
  }
  expect(container.querySelector('[data-testid^="availability-highlight-"]')).toBeNull();
});

// ---- The display-only face: nothing that looks pressable and does nothing ---

const FOCUS_RING_WORDS = FOCUS_RING.split(/\s+/);

/** One slot at 10:00–11:00 Asia/Tokyo three weeks out, and the day it falls on. */
function futureSlot() {
  const startsAt = new Date();
  startsAt.setUTCDate(startsAt.getUTCDate() + 21);
  startsAt.setUTCHours(1, 0, 0, 0);
  const endsAt = new Date(startsAt.getTime() + 3_600_000);
  return {
    slot: { id: "slot-1", startsAt, endsAt },
    date: zonedCalendarDate(startsAt, "Asia/Tokyo"),
    spoken: `${jaAvailability.slotPopover.title} ${formatSlotLabel(startsAt, endsAt, "Asia/Tokyo", "ja", "〜")}`,
  };
}

/**
 * A slot's visible times: start, the separator, end as three elements whose text reads
 * as one string, with the words that stack them in a narrow block — the two
 * times each take a row and the separator is not drawn.
 * They sit in the one box that draws only the lines the block holds whole.
 */
function expectStackingTimes(holder: Element, start: string, end: string): void {
  const boxes = [...holder.children].filter((child) => !child.hasAttribute("data-testid"));
  // One box wears the narrow block's words: the whole-lines box, or — on the
  // display face — the centring box around it.
  const held = holder.className.split(/\s+/).includes("my-auto");
  if (held) expect(holder.className).toBe(`my-auto ${NARROW_WORDS}`);
  expect(boxes.map((box) => [box.tagName, box.className])).toEqual([
    ["SPAN", held ? "slot-whole-lines" : NARROW_WHOLE_LINES],
  ]);
  const [box] = boxes;
  if (box === undefined) throw new Error("the times have no whole-lines box");
  expect(
    [...box.childNodes, ...holder.childNodes].filter((node) => node.nodeType === node.TEXT_NODE)
      .length,
    "bare text beside the three elements",
  ).toBe(0);
  const parts = [...box.children];
  expect(parts.map((part) => part.tagName)).toEqual(["SPAN", "SPAN", "SPAN"]);
  expect(parts.map((part) => part.textContent)).toEqual([start, "〜", end]);
  // A time never breaks inside itself; only a narrow block stacks the two.
  expect(parts.map((part) => part.className)).toEqual([
    "whitespace-nowrap @max-slot-stack:block",
    "@max-slot-stack:hidden",
    "whitespace-nowrap @max-slot-stack:block",
  ]);
}

/**
 * The box a narrow block's text sits in (D-318): the lines the block holds
 * whole, and — only in a block narrower than the stacking width — the whole
 * inside of the border, with the text in its middle.
 */
const NARROW_WORDS = "@max-slot-stack:-mx-1.5 @max-slot-stack:text-center";
const NARROW_WHOLE_LINES = `slot-whole-lines ${NARROW_WORDS}`;

/** What the unseen copy of a full name wears, and the room it is laid out in (D-323). */
const NAME_ROOM_CLASSES =
  "slot-whole-lines-room pointer-events-none invisible absolute inset-x-0 top-0 overflow-hidden @max-slot-stack:hidden";
const NAME_COPY_CLASSES = "slot-name-copy";

/**
 * An interview block's visible name: one whole-lines box. A name with a short
 * form holds two runs — the full name and the short one — and takes a narrow
 * block's whole inside. While the full name fits (what jsdom, which lays
 * nothing out, reads), the full run is drawn except in a narrow block and the
 * short one only there; once it does not fit, the short run is drawn at every
 * width. Beside the runs sits the room with the unseen copy the fit is read
 * from: no text in the document, nothing to press. A name without a short
 * form is a single run, keeps the block's padding and has no room.
 */
function interviewNames(block: Element, fits = true): { wide: string; narrow: string | null } {
  const boxes = block.querySelectorAll(".slot-whole-lines");
  expect(boxes.length).toBe(1);
  const box = boxes[0];
  if (box === undefined) throw new Error("the name has no whole-lines box");
  expect(box.tagName).toBe("SPAN");
  const runs = [...box.children];
  // On the display face the centring box around the name wears the words.
  const around = box.parentElement;
  const held = around?.className.split(/\s+/).includes("my-auto") === true;
  if (runs.length === 0) {
    expect(box.className).toBe("slot-whole-lines");
    if (held) expect(around?.className).toBe("my-auto");
    expect(block.querySelector("[data-name-room], [data-name]")).toBeNull();
    return { wide: box.textContent ?? "", narrow: null };
  }
  expect(box.className).toBe(
    held ? "slot-whole-lines relative" : `slot-whole-lines relative ${NARROW_WORDS}`,
  );
  if (held) expect(around?.className).toBe(`my-auto ${NARROW_WORDS}`);
  expect(runs.map((run) => [run.tagName, run.className])).toEqual([
    ["SPAN", fits ? "@max-slot-stack:hidden" : "hidden"],
    ["SPAN", fits ? "hidden @max-slot-stack:inline" : ""],
    ["SPAN", NAME_ROOM_CLASSES],
  ]);
  expect([...box.childNodes].every((node) => node.nodeType === node.ELEMENT_NODE)).toBe(true);
  // The room and its copy: unseen, unspoken, wordless, with nothing to press or focus.
  const room = runs[2];
  expect(room?.getAttribute("aria-hidden")).toBe("true");
  expect(room?.textContent).toBe("");
  expect(room?.querySelector("button, a, input, [tabindex], [role]")).toBeNull();
  const copies = [...(room?.children ?? [])];
  expect(copies.map((copy) => [copy.tagName, copy.className])).toEqual([
    ["SPAN", NAME_COPY_CLASSES],
  ]);
  expect(copies[0]?.getAttribute("data-name")).toBe(runs[0]?.textContent);
  expect(copies[0]?.childNodes.length).toBe(0);
  return { wide: runs[0]?.textContent ?? "", narrow: runs[1]?.textContent ?? "" };
}

/** The display block's whole shape: a plain box holding the spoken line and the visible one. */
function expectDisplayBlock(block: HTMLElement, spoken: string, visible: string): void {
  expect(block.tagName).toBe("DIV");
  for (const attribute of ["tabindex", "aria-label", "role", "type"]) {
    expect(block.hasAttribute(attribute)).toBe(false);
  }
  const classes = block.className.split(/\s+/);
  expect(classes).toEqual(expect.arrayContaining(["flex", "flex-col", "cursor-default"]));
  for (const word of FOCUS_RING_WORDS) expect(classes).not.toContain(word);
  const children = [...block.children];
  expect(children.map((child) => child.tagName)).toEqual(["SPAN", "SPAN"]);
  const [spokenSpan, visibleSpan] = children;
  expect(spokenSpan?.className).toBe("sr-only");
  expect(spokenSpan?.hasAttribute("aria-hidden")).toBe(false);
  expect(spokenSpan?.textContent).toBe(spoken);
  expect(visibleSpan?.getAttribute("aria-hidden")).toBe("true");
  expect(visibleSpan?.className.split(/\s+/)[0]).toBe("my-auto");
  // What a block draws where it is not narrow; a narrow block's short name is read apart.
  const wide = [...(visibleSpan?.querySelectorAll("*") ?? [])].some((part) =>
    part.hasAttribute("data-name-room"),
  )
    ? interviewNames(block).wide
    : visibleSpan?.textContent;
  expect(wide).toBe(visible);
}

it("hides Add availability in readOnly mode and opens the add card otherwise", () => {
  mount({ visibleDays: 3, readOnly: true, leadSurface: false });
  expect(queryTestId("availability-add-button")).toBeNull();
  // The legend row itself stays: only the entrance leaves it.
  expect(byTestId("availability-legend-past").textContent).toContain(jaAvailability.legend.past);
  act(() => {
    root.unmount();
  });
  container.remove();

  mount();
  const add = byTestId("availability-add-button");
  expect(add.tagName).toBe("BUTTON");
  expect(add.className.split(/\s+/)).toContain("ml-auto");
  expect(add.textContent).toBe(jaAvailability.legend.add);
  expect(queryTestId("availability-add-card")).toBeNull();
  act(() => {
    add.click();
  });
  expect(queryTestId("availability-add-card")).not.toBeNull();
});

it("renders read-only availability with visible time and accessible type and dates without a button or popover", () => {
  const { slot, date, spoken } = futureSlot();
  mount({ visibleDays: 3, anchorDate: date, readOnly: true, leadSurface: false, slots: [slot] });
  const block = byTestId("availability-block-slot-slot-1");
  expectDisplayBlock(block, spoken, "10:00〜11:00");
  expect(block.className.split(/\s+/)).toEqual(
    expect.arrayContaining([
      "@container",
      "border",
      "border-wire",
      "bg-wire-tint",
      "text-wire-text",
    ]),
  );
  const visible = block.querySelector('[aria-hidden="true"]');
  if (visible === null) throw new Error("the block has no visible line");
  expectStackingTimes(visible, "10:00", "11:00");
  act(() => {
    block.click();
  });
  expect(queryTestId("availability-slot-popover")).toBeNull();
  // Nothing inside the grid is a button: the toolbar's two steps are the calendar's only ones.
  expect(
    [...byTestId("availability-calendar").querySelectorAll("button")].map((button) =>
      button.getAttribute("data-testid"),
    ),
  ).toEqual(["availability-prev", "availability-next"]);
});

it.each([
  { minutes: 30, height: "22.5px", times: ["10:00", "10:30"] },
  { minutes: 15, height: "14px", times: ["10:00", "10:15"] },
] as const)(
  "fits visible lines inside a $minutes minute slot and announces both endpoints in read-only and editable views",
  ({ minutes, height, times }) => {
    const { slot: hour, date } = futureSlot();
    const slot = { ...hour, endsAt: new Date(hour.startsAt.getTime() + minutes * 60_000) };
    const spoken = `${jaAvailability.slotPopover.title} ${formatSlotLabel(slot.startsAt, slot.endsAt, "Asia/Tokyo", "ja", "〜")}`;
    const [start, end] = times;
    expect(spoken).toContain(start);
    expect(spoken).toContain(end);

    mount({ visibleDays: 3, anchorDate: date, readOnly: true, leadSurface: false, slots: [slot] });
    const shown = byTestId("availability-block-slot-slot-1");
    // The box counts its lines from the height the block states.
    expect(shown.style.getPropertyValue("--blk-h")).toBe(height);
    expectDisplayBlock(shown, spoken, `${start}〜${end}`);
    const visible = shown.querySelector('[aria-hidden="true"]');
    if (visible === null) throw new Error("the block has no visible line");
    expectStackingTimes(visible, start, end);
    act(() => {
      root.unmount();
    });
    container.remove();

    mount({ visibleDays: 3, anchorDate: date, slots: [slot] });
    const pressable = byTestId("availability-block-slot-slot-1");
    expect(pressable.tagName).toBe("BUTTON");
    expect(pressable.style.getPropertyValue("--blk-h")).toBe(height);
    expect(pressable.getAttribute("aria-label")).toBe(spoken);
    expect(pressable.textContent).toBe(`${start}〜${end}`);
    expectStackingTimes(pressable, start, end);
  },
);

it("keeps confirmed and proposed interviews distinct and inert in readOnly mode", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-19T12:00:00+09:00") });
  try {
    const confirmed = confirmedInterview({ label: "Interview — SRE(Yoshino Himuro)" });
    const proposed = confirmedInterview({
      id: "77777777-7777-4777-8777-777777777777",
      startsAt: new Date("2026-08-20T10:00:00+09:00"),
      endsAt: new Date("2026-08-20T11:00:00+09:00"),
      status: "proposed",
    });
    mount({
      visibleDays: 3,
      anchorDate: "2026-08-19",
      readOnly: true,
      leadSurface: false,
      interviews: [confirmed, proposed],
    });
    const confirmedBlock = byTestId(`availability-block-interview-${confirmed.id}`);
    expectDisplayBlock(
      confirmedBlock,
      `Interview — SRE(Yoshino Himuro) ${formatSlotLabel(confirmed.startsAt, confirmed.endsAt, "Asia/Tokyo", "ja", "〜")}`,
      "Interview — SRE(Yoshino Himuro)",
    );
    expect(confirmedBlock.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["bg-wire-solid", "text-wire-on-solid"]),
    );
    // A name the caller passed alone is one run of text in the whole-lines box.
    expect(interviewNames(confirmedBlock)).toEqual({
      wide: "Interview — SRE(Yoshino Himuro)",
      narrow: null,
    });
    const proposedBlock = byTestId(`availability-block-interview-${proposed.id}`);
    expectDisplayBlock(
      proposedBlock,
      `${jaAvailability.blocks.proposed} ${formatSlotLabel(proposed.startsAt, proposed.endsAt, "Asia/Tokyo", "ja", "〜")}`,
      jaAvailability.blocks.proposed,
    );
    // The default name carries its state word for a narrow block.
    expect(interviewNames(proposedBlock)).toEqual({
      wide: jaAvailability.blocks.proposed,
      narrow: jaAvailability.blocks.proposedShort,
    });
    // The proposed face is the other arm: its own text colour, never the solid fill.
    expect(proposedBlock.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["border", "text-fg"]),
    );
    expect(proposedBlock.className.split(/\s+/)).not.toContain("bg-wire-solid");
    for (const block of [confirmedBlock, proposedBlock]) {
      act(() => {
        block.click();
      });
      expect(queryTestId("availability-interview-popover")).toBeNull();
    }
  } finally {
    vi.useRealTimers();
  }
});

it("opens respective popovers from named availability and interview buttons when editable", () => {
  const { slot, date, spoken } = futureSlot();
  const interview = confirmedInterview({
    startsAt: new Date(slot.startsAt.getTime() + 2 * 3_600_000),
    endsAt: new Date(slot.startsAt.getTime() + 3 * 3_600_000),
  });
  mount({ visibleDays: 3, anchorDate: date, slots: [slot], interviews: [interview] });
  const slotBlock = byTestId("availability-block-slot-slot-1");
  const interviewBlock = byTestId(`availability-block-interview-${interview.id}`);
  for (const block of [slotBlock, interviewBlock]) {
    expect(block.tagName).toBe("BUTTON");
    expect(block.getAttribute("type")).toBe("button");
    expect(block.className.split(/\s+/)).toEqual(expect.arrayContaining(FOCUS_RING_WORDS));
    expect(block.querySelector(".sr-only")).toBeNull();
  }
  expect(slotBlock.getAttribute("aria-label")).toBe(spoken);
  expect(slotBlock.textContent).toBe("10:00〜11:00");
  expect(slotBlock.className.split(/\s+/)).toContain("@container");
  expectStackingTimes(slotBlock, "10:00", "11:00");
  expect(interviewNames(interviewBlock)).toEqual({
    wide: jaAvailability.blocks.confirmed,
    narrow: jaAvailability.blocks.confirmedShort,
  });
  expect(interviewBlock.getAttribute("aria-label")).toBe(
    `${jaAvailability.blocks.confirmed} ${formatSlotLabel(interview.startsAt, interview.endsAt, "Asia/Tokyo", "ja", "〜")}`,
  );
  act(() => {
    slotBlock.click();
  });
  expect(queryTestId("availability-slot-popover")).not.toBeNull();
  act(() => {
    interviewBlock.click();
  });
  expect(queryTestId("availability-interview-popover")).not.toBeNull();
});

// ---- The hour ruler takes its width from its labels ------------------------

it("sizes the time column to its ticks and shares the column formula between weekdays and the grid", () => {
  mount({ visibleDays: 3, readOnly: true, leadSurface: false });
  const heads = byTestId("availability-day-heads");
  const grid = byTestId("availability-scroll-region").firstElementChild as HTMLElement;
  const formula = "minmax(44px, max-content) repeat(3, 1fr)";
  expect(heads.style.getPropertyValue("--cal-grid")).toBe(formula);
  expect(grid.style.getPropertyValue("--cal-grid")).toBe(formula);
  for (const face of [heads, grid]) {
    expect(face.className.split(/\s+/)).toContain("grid-cols-(--cal-grid)");
  }

  const ruler = grid.firstElementChild as HTMLElement;
  expect(ruler.className.split(/\s+/)).toEqual(
    expect.arrayContaining(["relative", "text-legend", "tabular-nums"]),
  );
  const [gridSizer, ...drawn] = [...ruler.children];
  const headSizer = heads.firstElementChild;
  // The drawn labels keep today's place: out of flow, 8px from the column's right.
  expect(drawn.length).toBe(23);
  for (const label of drawn) {
    expect(label.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["absolute", "right-2", "px-0.5", "bg-surface"]),
    );
  }
  // The copy that sizes the column, the same in both grids: in flow, unseen,
  // no height, every label on its own line, with the drawn label's padding
  // and the 8px to its right.
  for (const sizer of [headSizer, gridSizer]) {
    if (!sizer) throw new Error("the ruler column has no sizing copy");
    expect(sizer.getAttribute("aria-hidden")).toBe("true");
    expect(sizer.className.split(/\s+/).sort()).toEqual(
      [
        "block",
        "h-0",
        "invisible",
        "overflow-hidden",
        "pl-0.5",
        "pr-2.5",
        "tabular-nums",
        "text-left",
        "text-legend",
        "whitespace-pre",
      ].sort(),
    );
    expect(sizer.children.length).toBe(0);
    const copied = new Set((sizer.textContent ?? "").split("\n"));
    for (const label of drawn) expect(copied.has(label.textContent ?? "")).toBe(true);
  }
  expect(headSizer?.outerHTML).toBe(gridSizer?.outerHTML);

  act(() => {
    root.unmount();
  });
  container.remove();
  mount();
  expect(byTestId("availability-day-heads").style.getPropertyValue("--cal-grid")).toBe(
    "minmax(44px, max-content) repeat(7, 1fr)",
  );
});

// ---- A narrow block's interview name (D-318) --------------------------------

it.each([
  { name: "editable view", readOnly: false },
  { name: "read-only view", readOnly: true },
] as const)(
  "$name fits whole interview lines and provides status or custom short text for narrow blocks without changing announcements",
  ({ readOnly }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-19T12:00:00+09:00") });
    try {
      const day = (hour: number) =>
        new Date(`2026-08-20T${String(hour).padStart(2, "0")}:00:00+09:00`);
      const id = (n: number) => `7777777${n}-7777-4777-8777-777777777777`;
      const proposed = confirmedInterview({
        id: id(1),
        status: "proposed",
        startsAt: day(9),
        endsAt: day(10),
      });
      const confirmed = confirmedInterview({ id: id(2), startsAt: day(11), endsAt: day(12) });
      const named = confirmedInterview({
        id: id(3),
        startsAt: day(13),
        endsAt: day(14),
        label: "Interview — SRE(Yoshino Himuro)",
        shortLabel: "Yoshino Himuro",
      });
      const proposedNamed = confirmedInterview({
        id: id(4),
        status: "proposed",
        startsAt: day(15),
        endsAt: day(16),
        label: "Interview — SRE(Yoshino Himuro)",
        shortLabel: "Yoshino Himuro",
      });
      // An empty short name is no short name.
      const empty = confirmedInterview({
        id: id(6),
        startsAt: day(19),
        endsAt: day(20),
        label: "Interview — SRE(Yoshino Himuro)",
        shortLabel: "",
      });
      const alone = confirmedInterview({
        id: id(5),
        startsAt: day(17),
        endsAt: day(18),
        label: "Interview — SRE(Yoshino Himuro)",
      });
      mount({
        visibleDays: 3,
        anchorDate: "2026-08-19",
        readOnly,
        leadSurface: !readOnly,
        interviews: [proposed, confirmed, named, proposedNamed, alone, empty],
      });
      const cases = [
        [proposed, jaAvailability.blocks.proposed, jaAvailability.blocks.proposedShort],
        [confirmed, jaAvailability.blocks.confirmed, jaAvailability.blocks.confirmedShort],
        [named, "Interview — SRE(Yoshino Himuro)", "Yoshino Himuro"],
        [proposedNamed, "Interview — SRE(Yoshino Himuro)", "Yoshino Himuro"],
        [alone, "Interview — SRE(Yoshino Himuro)", null],
        [empty, "Interview — SRE(Yoshino Himuro)", null],
      ] as const;
      // The two states' words differ: a narrow block still says which it is.
      expect(jaAvailability.blocks.proposedShort).not.toBe(jaAvailability.blocks.confirmedShort);
      for (const [interview, wide, narrow] of cases) {
        const block = byTestId(`availability-block-interview-${interview.id}`);
        expect(block.className.split(/\s+/)).toContain("@container");
        expect(interviewNames(block)).toEqual({ wide, narrow });
        const spoken = `${wide} ${formatSlotLabel(interview.startsAt, interview.endsAt, "Asia/Tokyo", "ja", "〜")}`;
        if (readOnly) {
          expect(block.querySelector(".sr-only")?.textContent).toBe(spoken);
          expect(
            block.querySelector(".slot-whole-lines")?.parentElement?.getAttribute("aria-hidden"),
          ).toBe("true");
        } else {
          expect(block.getAttribute("aria-label")).toBe(spoken);
        }
      }
    } finally {
      vi.useRealTimers();
    }
  },
);

// ---- A name that does not fit its block (D-323) ------------------------------

/**
 * jsdom lays nothing out, so the fit is planted: the room's and the copy's
 * heights by the full name the copy carries, and an observer whose turn the
 * test takes by hand.
 */
function plantNameHeights(heights: Map<string, { room: number; copy: number }>): {
  observed: () => Element[];
  turn: () => void;
  restore: () => void;
} {
  const original = HTMLElement.prototype.getBoundingClientRect;
  const rect = (height: number) =>
    ({ top: 0, left: 0, right: 0, bottom: height, width: 0, height, x: 0, y: 0 }) as DOMRect;
  HTMLElement.prototype.getBoundingClientRect = function planted(this: HTMLElement) {
    const copy = this.hasAttribute("data-name-room") ? this.firstElementChild : this;
    const planted = heights.get(copy?.getAttribute("data-name") ?? "");
    if (planted === undefined || !(this.hasAttribute("data-name-room") || this === copy)) {
      return original.call(this);
    }
    return rect(this.hasAttribute("data-name-room") ? planted.room : planted.copy);
  };
  const observers: { callback: () => void; targets: Set<Element> }[] = [];
  class PlantedObserver {
    private readonly entry: { callback: () => void; targets: Set<Element> };
    constructor(callback: () => void) {
      this.entry = { callback, targets: new Set() };
      observers.push(this.entry);
    }
    observe(target: Element) {
      this.entry.targets.add(target);
    }
    unobserve(target: Element) {
      this.entry.targets.delete(target);
    }
    disconnect() {
      this.entry.targets.clear();
    }
  }
  vi.stubGlobal("ResizeObserver", PlantedObserver);
  return {
    observed: () => observers.flatMap((entry) => [...entry.targets]),
    turn: () => {
      for (const entry of observers) if (entry.targets.size > 0) entry.callback();
    },
    restore: () => {
      HTMLElement.prototype.getBoundingClientRect = original;
      vi.unstubAllGlobals();
    },
  };
}

it.each([
  { name: "editable view", readOnly: false },
  { name: "read-only view", readOnly: true },
] as const)(
  "$name switches between short and full labels as space changes while keeping the full accessible name and popover",
  ({ readOnly }) => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-08-19T12:00:00+09:00") });
    const LINE = 18;
    const longName = "Interview — Product Engineer(Rikka Candidate)";
    // Two whole lines of room in every block; each name's copy is as tall as planted.
    const heights = new Map([
      [jaAvailability.blocks.proposed, { room: 2 * LINE, copy: 3 * LINE }],
      [jaAvailability.blocks.confirmed, { room: 2 * LINE, copy: 2 * LINE }],
      [longName, { room: 2 * LINE, copy: 3 * LINE }],
      ["Interview — SRE(Yoshino Himuro)", { room: 2 * LINE, copy: LINE }],
    ]);
    const planted = plantNameHeights(heights);
    try {
      const day = (hour: number) =>
        new Date(`2026-08-20T${String(hour).padStart(2, "0")}:00:00+09:00`);
      const id = (n: number) => `8888888${n}-8888-4888-8888-888888888888`;
      const proposed = confirmedInterview({
        id: id(1),
        status: "proposed",
        startsAt: day(9),
        endsAt: day(10),
      });
      const confirmed = confirmedInterview({ id: id(2), startsAt: day(11), endsAt: day(12) });
      const long = confirmedInterview({
        id: id(3),
        startsAt: day(13),
        endsAt: day(14),
        label: longName,
        shortLabel: "Rikka Candidate",
      });
      const longProposed = confirmedInterview({
        id: id(4),
        status: "proposed",
        startsAt: day(15),
        endsAt: day(16),
        label: longName,
        shortLabel: "Rikka Candidate",
      });
      const short = confirmedInterview({
        id: id(5),
        startsAt: day(17),
        endsAt: day(18),
        label: "Interview — SRE(Yoshino Himuro)",
        shortLabel: "Yoshino Himuro",
      });
      // No short form: nothing reads this name, whatever its height would be.
      const alone = confirmedInterview({
        id: id(6),
        startsAt: day(19),
        endsAt: day(20),
        label: longName,
      });
      const empty = confirmedInterview({
        id: id(7),
        startsAt: day(21),
        endsAt: day(22),
        label: longName,
        shortLabel: "",
      });
      mount({
        visibleDays: 3,
        anchorDate: "2026-08-19",
        readOnly,
        leadSurface: !readOnly,
        interviews: [proposed, confirmed, long, longProposed, short, alone, empty],
      });
      const block = (interview: CalendarInterview) =>
        byTestId(`availability-block-interview-${interview.id}`);
      const cases = [
        [proposed, jaAvailability.blocks.proposed, jaAvailability.blocks.proposedShort, false],
        [confirmed, jaAvailability.blocks.confirmed, jaAvailability.blocks.confirmedShort, true],
        [long, longName, "Rikka Candidate", false],
        [longProposed, longName, "Rikka Candidate", false],
        [short, "Interview — SRE(Yoshino Himuro)", "Yoshino Himuro", true],
      ] as const;
      const expectFaces = (fitOf: (wide: string, first: boolean) => boolean) => {
        for (const [interview, wide, narrow, first] of cases) {
          // The fit is already read when the block is first drawn (no observer turn yet).
          expect(interviewNames(block(interview), fitOf(wide, first))).toEqual({ wide, narrow });
          const spoken = `${wide} ${formatSlotLabel(interview.startsAt, interview.endsAt, "Asia/Tokyo", "ja", "〜")}`;
          if (readOnly) {
            expect(block(interview).querySelector(".sr-only")?.textContent).toBe(spoken);
          } else {
            expect(block(interview).getAttribute("aria-label")).toBe(spoken);
          }
        }
        for (const interview of [alone, empty]) {
          expect(interviewNames(block(interview))).toEqual({ wide: longName, narrow: null });
        }
      };
      expectFaces((_wide, first) => first);
      // Only the names with a short form are watched: a room and a copy each.
      expect(planted.observed().length).toBe(cases.length * 2);

      // The grid grows: every name now fits. Nothing changes until the observer's turn.
      for (const entry of heights.values()) entry.copy = LINE;
      expectFaces((_wide, first) => first);
      act(() => planted.turn());
      expectFaces(() => true);

      // A reader widens letter spacing: the short SRE name stops fitting too, the rest stay.
      const sre = heights.get("Interview — SRE(Yoshino Himuro)");
      if (sre === undefined) throw new Error("the SRE name has no planted height");
      sre.copy = 3 * LINE;
      act(() => planted.turn());
      expectFaces((wide) => wide !== "Interview — SRE(Yoshino Himuro)");

      // A narrow block lays the copy out not at all: the container query alone decides.
      for (const entry of heights.values()) entry.room = 0;
      act(() => planted.turn());
      expectFaces(() => true);

      if (!readOnly) {
        // The popover says the full name whatever the block draws.
        sre.room = 2 * LINE;
        act(() => planted.turn());
        expect(interviewNames(block(short), false).narrow).toBe("Yoshino Himuro");
        act(() => {
          block(short).click();
        });
        expect(byTestId("availability-interview-popover").textContent).toContain(
          "Interview — SRE(Yoshino Himuro)",
        );
      }

      act(() => {
        root.unmount();
      });
      expect(planted.observed()).toEqual([]);
      container.remove();
      mount();
    } finally {
      planted.restore();
      vi.useRealTimers();
    }
  },
);

// One Escape can produce a second keydown after composition ends. Neither event should cancel
// the draft.
it.each([
  ["Chrome", "chrome", 27],
  ["Safari", "safari", 27],
  ["Safari(229)", "safari", 229],
] as const)(
  "ignores Escape after Japanese IME composition (%s sequence) and cancels the draft slot on the next Escape",
  async (_name, shape, code) => {
    mount();
    act(() => {
      byTestId("availability-add-button").click();
    });
    act(() => byTestId("availability-card-date").focus());

    await pressImeEscape(shape, { code });
    expect(queryTestId("availability-add-card")).not.toBeNull();

    await waitPastSamePressWindow();
    act(() => {
      byTestId("availability-card-date").dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });
    expect(queryTestId("availability-add-card")).toBeNull();
  },
);
