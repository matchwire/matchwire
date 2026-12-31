// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { formatSlotLabel, zonedCalendarDate } from "../lib/zoned-time";
import jaAvailability from "../locales/ja/availability.json";
import {
  AvailabilityCalendar,
  type CalendarInterview,
  type CalendarSlot,
} from "./availability-calendar";

/**
 * An interview drawn over an availability slot. The interview's name does not
 * mix with what lies under it — the proposed block's ground lets nothing
 * through — and the slot draws its times in the longest stretch no interview
 * covers, or not at all; what is read aloud and the popover say the times
 * either way. A slot with no interview over it is the block it always was.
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

let container: HTMLElement;
let root: Root;

type CalendarProps = Partial<Parameters<typeof AvailabilityCalendar>[0]>;

function mount(props: CalendarProps): void {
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
            visibleDays={3}
            anchorDate={DAY}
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

function unmount(): void {
  act(() => {
    root.unmount();
  });
  container.remove();
}

afterEach(unmount);

function queryTestId(testId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
}

function byTestId(testId: string): HTMLElement {
  const element = queryTestId(testId);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
}

/** 10:00 in Tokyo, three weeks out: ahead of the clock whenever this runs. */
const BASE = (() => {
  const at = new Date();
  at.setUTCDate(at.getUTCDate() + 21);
  at.setUTCHours(1, 0, 0, 0);
  return at;
})();
const DAY = zonedCalendarDate(BASE, "Asia/Tokyo");
const HOUR_MS = 3_600_000;
/** The grid draws an hour as 45px, and a slot's border is 1px. */
const HOUR_PX = 45;
const BORDER_PX = 1;

const at = (hours: number) => new Date(BASE.getTime() + hours * HOUR_MS);

function slotOf(fromHour: number, toHour: number): CalendarSlot {
  return { id: "slot-1", startsAt: at(fromHour), endsAt: at(toHour) };
}

function interviewOf(
  fromHour: number,
  toHour: number | null,
  status: CalendarInterview["status"],
  id = "66666666-6666-4666-8666-666666666666",
): CalendarInterview {
  return { id, startsAt: at(fromHour), endsAt: toHour === null ? null : at(toHour), status };
}

/** Where the slot draws its times, in px inside its border — or null when it draws none. */
function placedTimes(): { top: number; height: number; text: string } | null {
  const holder = queryTestId("availability-slot-times-slot-1");
  if (holder === null) return null;
  expect(holder.getAttribute("aria-hidden")).toBe("true");
  expect(holder.parentElement).toBe(byTestId("availability-block-slot-slot-1"));
  return {
    top: Number.parseFloat(holder.style.getPropertyValue("--free-top")),
    height: Number.parseFloat(holder.style.getPropertyValue("--free-h")),
    text: holder.textContent ?? "",
  };
}

const FACES = [
  { name: "Editable view", readOnly: false },
  { name: "Read-only view", readOnly: true },
] as const;
const STATES = ["proposed", "confirmed"] as const;

describe.each(FACES)("$name", ({ readOnly }) => {
  const face = { readOnly, leadSurface: !readOnly };

  it("makes proposed interviews opaque without changing borders, text or confirmed interviews", () => {
    const proposed = interviewOf(0, 1, "proposed");
    const confirmed = interviewOf(2, 3, "confirmed", "77777777-7777-4777-8777-777777777777");
    mount({ ...face, interviews: [proposed, confirmed] });
    const proposedWords = byTestId(`availability-block-interview-${proposed.id}`).className.split(
      /\s+/,
    );
    // The tint is drawn over the surface, never alone as the ground.
    expect(proposedWords).toEqual(
      expect.arrayContaining([
        "bg-surface",
        "bg-linear-to-b",
        "from-amber-tint",
        "to-amber-tint",
        "border",
        "border-amber",
        "text-fg",
      ]),
    );
    expect(proposedWords).not.toContain("bg-amber-tint");
    const confirmedWords = byTestId(`availability-block-interview-${confirmed.id}`).className.split(
      /\s+/,
    );
    expect(confirmedWords).toEqual(expect.arrayContaining(["bg-wire-solid", "text-wire-on-solid"]));
    for (const word of ["border", "bg-surface", "bg-linear-to-b"]) {
      expect(confirmedWords).not.toContain(word);
    }
  });

  describe.each(STATES)("%s interview overlapping a two-hour slot", (status) => {
    it("places the time in the second hour when the first is occupied", () => {
      mount({ ...face, slots: [slotOf(0, 2)], interviews: [interviewOf(0, 1, status)] });
      expect(placedTimes()).toEqual({
        top: HOUR_PX - BORDER_PX,
        height: HOUR_PX - BORDER_PX,
        text: "10:00〜12:00",
      });
    });

    it("places the time in the first hour when the second is occupied", () => {
      mount({ ...face, slots: [slotOf(0, 2)], interviews: [interviewOf(1, 2, status)] });
      expect(placedTimes()).toEqual({
        top: 0,
        height: HOUR_PX - BORDER_PX,
        text: "10:00〜12:00",
      });
    });

    it("chooses the earlier half hour when the middle hour is occupied", () => {
      mount({ ...face, slots: [slotOf(0, 2)], interviews: [interviewOf(0.5, 1.5, status)] });
      expect(placedTimes()).toEqual({
        top: 0,
        height: HOUR_PX / 2 - BORDER_PX,
        text: "10:00〜12:00",
      });
    });

    it("hides the visible time on an exact overlap without changing the announcement", () => {
      const slot = slotOf(0, 2);
      mount({ ...face, slots: [slot], interviews: [interviewOf(0, 2, status)] });
      expect(placedTimes()).toBeNull();
      const block = byTestId("availability-block-slot-slot-1");
      const spoken = `${jaAvailability.slotPopover.title} ${formatSlotLabel(slot.startsAt, slot.endsAt, "Asia/Tokyo", "ja", "〜")}`;
      if (readOnly) {
        expect(block.querySelector(".sr-only")?.textContent).toBe(spoken);
        expect(block.querySelector('[aria-hidden="true"]')).toBeNull();
      } else {
        expect(block.getAttribute("aria-label")).toBe(spoken);
        // No times are drawn; the two edge handles are all the block holds.
        expect(block.textContent).toBe("");
        expect(queryTestId("availability-resize-start-slot-1")).not.toBeNull();
        expect(queryTestId("availability-resize-end-slot-1")).not.toBeNull();
        act(() => {
          block.click();
        });
        expect(queryTestId("availability-slot-popover")).not.toBeNull();
      }
    });

    it("treats an interview with no end as one hour", () => {
      mount({ ...face, slots: [slotOf(0, 2)], interviews: [interviewOf(0, null, status)] });
      expect(placedTimes()?.top).toBe(HOUR_PX - BORDER_PX);
    });
  });

  it("places the time in the middle hour of three when the first and last are occupied", () => {
    mount({
      ...face,
      slots: [slotOf(0, 3)],
      interviews: [
        interviewOf(0, 1, "proposed"),
        interviewOf(2, 3, "confirmed", "77777777-7777-4777-8777-777777777777"),
      ],
    });
    expect(placedTimes()).toEqual({
      top: HOUR_PX - BORDER_PX,
      height: HOUR_PX,
      text: "10:00〜13:00",
    });
  });

  it("places the time in the longest gap outside the union of overlapping interviews", () => {
    mount({
      ...face,
      slots: [slotOf(0, 3)],
      interviews: [
        interviewOf(0, 1, "proposed"),
        interviewOf(0.5, 1.5, "confirmed", "77777777-7777-4777-8777-777777777777"),
      ],
    });
    expect(placedTimes()).toEqual({
      top: 1.5 * HOUR_PX - BORDER_PX,
      height: 1.5 * HOUR_PX - BORDER_PX,
      text: "10:00〜13:00",
    });
  });

  it("places times independently across midnight and preserves the unaffected day", () => {
    // 22:00 to 02:00, with the interview in the hour before midnight.
    mount({ ...face, slots: [slotOf(12, 16)], interviews: [interviewOf(13, 14, "proposed")] });
    const blocks = [
      ...container.querySelectorAll<HTMLElement>("[data-testid='availability-block-slot-slot-1']"),
    ];
    expect(blocks.length).toBe(2);
    const [first, second] = blocks;
    const holder = first?.querySelector<HTMLElement>(
      "[data-testid='availability-slot-times-slot-1']",
    );
    expect(holder?.style.getPropertyValue("--free-top")).toBe("0px");
    expect(holder?.style.getPropertyValue("--free-h")).toBe(`${HOUR_PX - BORDER_PX}px`);
    expect(holder?.textContent).toBe("22:00〜24:00");
    expect(second?.querySelector("[data-testid^='availability-slot-times-']")).toBeNull();
    // The display block also holds the spoken line; the drawn times end it.
    expect(second?.textContent?.endsWith("00:00〜02:00")).toBe(true);
    expect(second?.querySelector(":scope > .my-auto") !== null).toBe(readOnly);
  });

  it("ignores pointer events on the time container and keeps the three time elements with overflow outside the box", () => {
    mount({ ...face, slots: [slotOf(0, 2)], interviews: [interviewOf(0, 1, "proposed")] });
    const holder = byTestId("availability-slot-times-slot-1");
    expect(holder.className.split(/\s+/)).toEqual(
      expect.arrayContaining([
        "pointer-events-none",
        "absolute",
        "inset-x-0",
        "flex",
        "flex-col",
        "flex-wrap",
        "justify-center",
        "overflow-clip",
      ]),
    );
    const [first, times, ...rest] = [...holder.children];
    expect(rest).toEqual([]);
    // The empty first item is what lets the times wrap out whole.
    expect(first?.childNodes.length).toBe(0);
    expect(first?.className).toBe("w-full");
    // In a narrow block the times give up the padding and sit in the middle
    // of the whole inside, as the times of a slot nothing lies on do (D-318).
    expect(times?.className).toBe("w-full px-1.5 @max-slot-stack:px-0 @max-slot-stack:text-center");
    expect([...(times?.children ?? [])].map((part) => [part.className, part.textContent])).toEqual([
      ["whitespace-nowrap @max-slot-stack:block", "10:00"],
      ["@max-slot-stack:hidden", "〜"],
      ["whitespace-nowrap @max-slot-stack:block", "12:00"],
    ]);
  });

  it("preserves unaffected slots across adjacent or distant interviews and thick agreed-slot borders", () => {
    const slots = [slotOf(0, 2)];
    mount({ ...face, slots });
    const alone = byTestId("availability-block-slot-slot-1").outerHTML;
    expect(alone).not.toContain("availability-slot-times-");
    const others: CalendarProps[] = [
      { interviews: [interviewOf(24, 25, "proposed")] },
      { interviews: [interviewOf(2, 3, "confirmed")] },
      { interviews: [interviewOf(-1, 0, "proposed")] },
      { highlight: [{ id: "agreed", start: at(0), end: at(1) }] },
    ];
    for (const other of others) {
      unmount();
      mount({ ...face, slots, ...other });
      expect(byTestId("availability-block-slot-slot-1").outerHTML).toBe(alone);
    }
  });
});
