// @vitest-environment jsdom
import type { EmployerScheduleDecision } from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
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
import { PANEL_LATENCY_BUDGET_MS } from "./panel-latency";
import { thrownRouteError } from "./shell/route-error-test-fixture";
import { settleOverlayOpenFocus } from "./ui/overlay-open-focus.test-helper";
import { unpressable } from "../testing/unpressable";

/**
 * The schedule card's calendar panel when its read fails the way a dropped
 * line does, through the real (memory) router and the wire's real guard
 * (D-295): the panel stays open, the agreed line, the deciding verbs and the
 * note are drawn whatever the read did, and the one sentence with the one
 * hand that reads again stands where the grid goes; a grid already shown
 * stays under the Banner; a failure while closed says nothing, breaks
 * nothing, and the next opening reads once.
 */

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

const SLOT = "44444444-4444-4444-8444-444444444444";
const DAY_MS = 86_400_000;
const startsAt = new Date(Date.now() + 10 * DAY_MS);

const decision = {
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
  slots: [{ slotId: SLOT, startsAt, endsAt: new Date(startsAt.getTime() + 3_600_000) }],
} as unknown as EmployerScheduleDecision;

/** The wire's answer: an empty supply, or one confirmed interview on the agreed day. */
const supply = (interviewId?: string) => ({
  timeZone: "Asia/Tokyo",
  slots: [],
  interviews:
    interviewId === undefined
      ? []
      : [
          {
            id: interviewId,
            startsAt: new Date(startsAt.getTime() + 2 * 3_600_000).toISOString(),
            endsAt: new Date(startsAt.getTime() + 3 * 3_600_000).toISOString(),
            jobTitle: "Founding Engineer",
            candidateName: "Another Candidate",
          },
        ],
  busy: [],
  unread: false,
  expired: false,
});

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
            <input data-testid="host-input" defaultValue="Draft" />
            <DecisionCalendarHost>
              <EmployerDecisionCard decision={decision} disabled={false} />
            </DecisionCalendarHost>
          </main>
        ),
        errorElement: <p data-testid="page-boundary" />,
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
const openCalendar = () => press(byTestId("decision-open"));
const closeCalendar = () => pressEscape(panel());
const banner = () => byTestId("decision-calendar-read-failed");
const retryButton = () =>
  byTestId("decision-calendar-read-failed-retry") as HTMLButtonElement | null;
const body = () => byTestId("decision-calendar-body");
const grid = () => inPanel("availability-calendar");

/** The head and the note are drawn whatever the read did. */
function expectHeadAndNote(): void {
  expect(byTestId("decision-calendar-title")?.textContent).toBe("カレンダー");
  expect(byTestId("decision-calendar-agreed")?.textContent).not.toBe("");
  expect(inPanel(`decision-schedule-confirm-${SLOT}`)).not.toBeNull();
  expect(inPanel("decision-schedule-repropose")).not.toBeNull();
  expect(byTestId("decision-calendar-note")).not.toBeNull();
}

async function revalidate(): Promise<void> {
  await act(async () => {
    await router.revalidate();
  });
  await settle();
}

async function pastTheLatencyBudget(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, PANEL_LATENCY_BUDGET_MS + 50));
  });
}

describe("schedule panel network failures (D-295)", () => {
  it("AC7: keeps the page and panel open with a retry banner below decision controls, then shows the calendar and focuses Close", async () => {
    await mount(CUT);
    await openCalendar();
    expect(wire.count()).toBe(1);
    expectHeadAndNote();
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    await pastTheLatencyBudget();
    expect(byTestId("panel-pending")).toBeNull();
    expect(grid()).toBeNull();
    // The Banner sits where the grid goes: after the head, before the note.
    const head = byTestId("decision-calendar-head");
    expect(head?.nextElementSibling).toBe(banner());
    expect(banner()?.nextElementSibling).toBe(byTestId("decision-calendar-note"));
    expect((byTestId("host-input") as HTMLInputElement).value).toBe("Draft");
    expect(byTestId("page-boundary")).toBeNull();
    expect(wire.count()).toBe(1);

    await settleOverlayOpenFocus();
    wire.answer(supply());
    wire.hold();
    await press(retryButton());
    expect(unpressable(retryButton())).toBe(true);
    await wire.release();
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(grid()).not.toBeNull();
    expectHeadAndNote();
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
  });

  it("AC7: replaces the banner and focuses the new retry action on repeated failure", async () => {
    await mount(CUT);
    await openCalendar();
    await settleOverlayOpenFocus();
    const first = banner();
    await press(retryButton());
    expect(wire.count()).toBe(2);
    expect(banner()).not.toBe(first);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retryButton());
    expectHeadAndNote();
  });

  it("AC7: preserves the calendar below a sticky refresh error and updates it on recovery", async () => {
    await mount(supply());
    await openCalendar();
    const shown = grid();
    expect(shown).not.toBeNull();

    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(grid()).toBe(shown);
    // In the header's notice seat, pinned with Close (D-334); the body keeps the head, the grid and the note.
    expect(byTestId("slide-over-notice")?.contains(banner())).toBe(true);
    expect(body()?.contains(banner())).toBe(false);
    expect(byTestId("decision-calendar-head")?.nextElementSibling).toBe(shown);
    expectHeadAndNote();

    wire.answer(supply("i1"));
    await revalidate();
    expect(banner()).toBeNull();
    expect(grid()).toBe(shown);
    // The interview's full name, the candidate's name for a block that is
    // narrow or cannot hold the full one (D-318, D-323), and the wordless room
    // the fit is read in.
    expect(
      [
        ...(inPanel("availability-block-interview-i1")?.querySelectorAll(
          ".slot-whole-lines > span",
        ) ?? []),
      ].map((run) => run.textContent),
    ).toEqual(["面接 — Founding Engineer(Another Candidate)", "Another Candidate", ""]);
  });

  it("AC7/AC9: hides failures while closed and starts one fresh read without the old banner on reopening", async () => {
    await mount(supply());
    await openCalendar();
    await closeCalendar();
    expect(panel()).toBeNull();
    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(byTestId("page-boundary")).toBeNull();
    expect(banner()).toBeNull();

    wire.hold();
    await openCalendar();
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(grid()).not.toBeNull();
    await wire.release();
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(grid()).not.toBeNull();
    await pastTheLatencyBudget();
    expect(wire.count()).toBe(3);

    await closeCalendar();
    wire.answer(supply("i2"));
    await openCalendar();
    expect(wire.count()).toBe(4);
    expect(banner()).toBeNull();
    expect(inPanel("availability-block-interview-i2")).not.toBeNull();
    await closeCalendar();
    await openCalendar();
    expect(wire.count()).toBe(4);
  });

  it("AC9: tolerates repeated failures while closed without data and shows loading without a banner on reopening", async () => {
    await mount(CUT);
    await openCalendar();
    expect(banner()).not.toBeNull();
    await closeCalendar();
    await revalidate();
    expect(byTestId("page-boundary")).toBeNull();
    const before = wire.count();
    wire.answer(supply());
    wire.hold();
    await openCalendar();
    expect(wire.count()).toBe(before + 1);
    expect(banner()).toBeNull();
    expect(body()?.getAttribute("aria-busy")).toBe("true");
    expectHeadAndNote();
    await wire.release();
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    expect(grid()).not.toBeNull();
  });

  it("sends a definitive server error (400) to the page boundary", async () => {
    await mount({ thrown: await thrownRouteError({ error: "invalid_window" }, { status: 400 }) });
    await openCalendar();
    expect(byTestId("page-boundary")).not.toBeNull();
    expect(banner()).toBeNull();
  });
});
