// @vitest-environment jsdom
import type { EmployerDecision, EmployerScheduleDecision } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AdvanceVerdict } from "../employer-decisions.server";
import { jaTestInstance } from "../i18n/test-instance";
import { formatSlotLabel, formatZonedShortDate } from "../lib/zoned-time";
import { MATCH_FADE_MS } from "../lib/vanishing";
import { type GatedDecisionList, mountGatedDecisionList } from "../testing/gated-decision-list";
import { DecisionCalendarHost } from "./decision-calendar-panel";
import { AMBER_BUTTON_CLASSES } from "./ui/button";
import { DecisionChatHost } from "./decision-chat-panel";
import { JobReferenceOpenerProvider } from "./job-reference-env";
import {
  EmployerDecisionCard,
  MatchedHands,
  useEmployerDecideSend,
  useEmployerDecideSubmission,
} from "./employer-decision-card";
import { settle } from "./kept-read.test-helper";
import { toast } from "./ui/toast";
import { unpressable } from "../testing/unpressable";

type FetcherFace = { state: "idle" | "submitting" | "loading"; data: unknown };
/**
 * A stand-in for the card's decide fetcher, off unless a test turns it on:
 * the real router cannot be made to skip the `submitting` render on demand.
 * The card mounts before its children, so the first fetcher asked for while
 * the stand-in is on is the card's decide fetcher; it is remembered by its real
 * `submit` (stable per fetcher), and every other fetcher sits inert — whichever
 * order later render passes ask in. The memory is one MOUNT's: a test that
 * lets the card unmount and mount again gets a new fetcher, which would sit
 * inert — keep the row on screen while the stand-in is on.
 */
const standIn = vi.hoisted(() => ({
  face: null as FetcherFace | null,
  submit: null as ((...args: unknown[]) => void) | null,
  decideSubmit: null as unknown,
  /**
   * The other mode, for a part drawn alone that asks for MORE than one
   * fetcher: a face per fetcher in the ORDER the mount first asks for them
   * (again told apart by their real `submit`), every face's `submit` the
   * one spy. `null` = off. The same one-mount memory as above.
   */
  ordered: null as FetcherFace[] | null,
  asked: [] as unknown[],
}));

vi.mock("react-router", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-router")>();
  const inert = { state: "idle", data: undefined, submit: () => undefined, load: () => undefined };
  return {
    ...actual,
    useFetcher: ((...args: Parameters<typeof actual.useFetcher>) => {
      const real = actual.useFetcher(...args);
      if (standIn.ordered !== null) {
        let index = standIn.asked.indexOf(real.submit);
        if (index === -1) index = standIn.asked.push(real.submit) - 1;
        const face = standIn.ordered[index];
        return face === undefined ? inert : { ...inert, ...face, submit: standIn.submit };
      }
      if (standIn.face === null) return real;
      standIn.decideSubmit ??= real.submit;
      return real.submit === standIn.decideSubmit
        ? { ...standIn.face, submit: standIn.submit }
        : inert;
    }) as typeof actual.useFetcher,
  };
});

vi.mock("./ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REF = "55555555-5555-4555-8555-555555555555";

const decision = {
  kind: "advance",
  ref: REF,
  waitingSince: new Date(Date.now() - 86_400_000),
  jobId: "22222222-2222-4222-8222-222222222222",
  addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
  subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "Founding Engineer" },
  state: "applied",
  doneSlot: null,
} as unknown as EmployerDecision;

const verdict: AdvanceVerdict = {
  assessment: {
    occupation: "match",
    location: "inside",
    salary: "inside",
    workstyle: "inside",
    employment: "match",
  },
  reading: "positive",
  fit: { kind: "pending" },
  profile: {
    label: "Payments platform backend engineer",
    work: [
      {
        position: "Role 1",
        organization: "Organization 1",
        startDate: "2019-04",
        endDate: "2023-03",
      },
      {
        position: "Role 2",
        organization: "Organization 2",
        startDate: "2015-01",
        endDate: "2019-03",
      },
      {
        position: "Role 3",
        organization: "Organization 3",
        startDate: "2012-04",
        endDate: "2014-12",
      },
    ],
    skills: ["TypeScript"],
  },
};

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let received: Record<string, unknown> | null;
/** What `/org/decisions` answers the next decide POST with. */
let decideAnswer: Record<string, unknown> = { ok: true };

/** The decision panel's window read, answered empty in the viewer's zone. */
const WINDOW_DATA = {
  timeZone: "Asia/Tokyo",
  slots: [],
  interviews: [],
  busy: [],
  unread: false,
  expired: false,
};
/** The chat panel's window read: one candidate bubble in the viewer's zone. */
const CHAT_WINDOW_DATA = {
  window: {
    threadId: "88888888-8888-4888-8888-888888888888",
    candidateName: "Taro Candidate",
    candidatePersonId: null,
    messageCount: 1,
    timeZone: "Asia/Tokyo",
    messages: [
      {
        id: "m1",
        origin: "human",
        body: "I have one question.",
        createdAt: "2026-08-01T10:00:00.000Z",
        senderName: "Taro Candidate",
        senderRole: "candidate",
      },
    ],
  },
};

function mount(
  subject: EmployerDecision = decision,
  options: {
    /** Where the card sits — the `?panel=` doors compare against it. */
    path?: string;
    personPanelHref?: string;
    /** The card sits inside the host's panel: its person door is the panel's hand. */
    personPanelHand?: boolean;
    disabled?: boolean;
    calendarHosted?: boolean;
    chatHosted?: boolean;
  } = {},
): void {
  received = null;
  decideAnswer = { ok: true };
  const path = options.path ?? "/";
  const card = (
    <EmployerDecisionCard
      decision={subject}
      advanceVerdict={verdict}
      disabled={options.disabled ?? false}
      {...(options.personPanelHref !== undefined && { personPanelHref: options.personPanelHref })}
      {...(options.personPanelHand !== undefined && { personPanelHand: options.personPanelHand })}
    />
  );
  router = createMemoryRouter(
    [
      {
        path,
        element:
          options.calendarHosted === true ? (
            <DecisionCalendarHost>{card}</DecisionCalendarHost>
          ) : options.chatHosted === true ? (
            <DecisionChatHost>{card}</DecisionChatHost>
          ) : (
            card
          ),
        // The decide POST lands on `/org/decisions` whichever page hosts the card.
        ...(path === "/org/decisions" && { action: decideAction }),
      },
      ...(path === "/org/decisions" ? [] : [{ path: "/org/decisions", action: decideAction }]),
      { path: "/org/calendar/window", loader: () => WINDOW_DATA },
      { path: "/messages/:threadId/window", loader: () => CHAT_WINDOW_DATA },
      // Full-page destinations the doors may open — inert pages, real navigations.
      { path: "/org/calendar", element: <div data-testid="page-calendar" /> },
      { path: "/candidates/:personId", element: <div data-testid="page-candidate" /> },
      { path: "/messages/:ref", element: <div data-testid="page-thread" /> },
    ],
    { initialEntries: [path] },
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

async function decideAction({ request }: { request: Request }) {
  received = Object.fromEntries((await request.formData()).entries());
  return decideAnswer;
}

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function byTestId(testId: string): HTMLElement {
  // The decline face renders through the ConfirmPopover portal (a sibling of
  // the router container) — query the document so both sides resolve.
  const found = document.querySelector<HTMLElement>(`[data-testid='${testId}']`);
  if (found === null) throw new Error(`${testId} not mounted`);
  return found;
}

describe("deciding while evidence is expanded", () => {
  it("confirms decline through fetcher POST with evidence open and hides the card optimistically without navigating", async () => {
    vi.mocked(toast).mockClear();
    mount();
    // Open the disclosure: the body switches to open and the decision
    // buttons are still there (DOM order held them above the expansion).
    act(() => {
      byTestId("decision-evidence-toggle").click();
    });
    expect(byTestId("decision-evidence-toggle").getAttribute("aria-expanded")).toBe("true");
    expect(byTestId("decision-evidence-body").dataset.state).toBe("open");
    expect(byTestId("decision-evidence-work")).toBeTruthy();

    // The nested “Show all (+n)” opens the remaining rows in place (R6).
    const workMore = byTestId("decision-work-more");
    expect(workMore.getAttribute("aria-expanded")).toBe("false");
    act(() => {
      workMore.click();
    });
    expect(workMore.getAttribute("aria-expanded")).toBe("true");
    const hiddenRows = container.querySelector<HTMLElement>(
      `[id='${workMore.getAttribute("aria-controls")}']`,
    );
    expect(hiddenRows?.dataset.state).toBe("open");
    expect(hiddenRows?.textContent).toContain("Role 3");

    act(() => {
      byTestId("decision-advance-decline").click();
    });
    expect(container.querySelector("[data-confirm-armed]")).toBeNull();
    expect(container.querySelector("[data-confirm-popover]")).toBeNull();
    expect(document.querySelector("[data-confirm-popover]")).not.toBeNull();
    const confirm = byTestId("decision-advance-decline-confirm");
    expect(unpressable(confirm as HTMLButtonElement)).toBe(true);
    act(() => {
      byTestId("decision-decline-kind-requirements_unmet").click();
    });
    expect(unpressable(confirm as HTMLButtonElement)).toBe(false);
    await act(async () => {
      byTestId("decision-advance-decline-confirm").click();
    });

    // The POST went through the /org/decisions fetcher action…
    expect(received).toEqual({
      _action: "decide",
      kind: "advance",
      candidacyId: REF,
      to: "declined",
      declineKind: "requirements_unmet",
    });
    // …the toast keeps the history note — a decline is a transition the
    // staff member's history tab reads…
    expect(vi.mocked(toast).mock.calls.at(-1)?.[0]).toMatchObject({
      title: "見送りを記録しました",
      description: "決めたことは履歴に残ります。",
    });
    // …the card hid optimistically…
    expect(container.querySelector(`[data-testid='decision-card-advance-${REF}']`)).toBeNull();
    // …and no navigation happened (fetcher, not a form navigation).
    expect(router.state.location.pathname).toBe("/");
  });
});

function expectTimingResumeDateMandatory(confirm: HTMLButtonElement) {
  act(() => {
    byTestId("decision-decline-kind-timing_not_now").click();
  });
  expect(byTestId("decision-decline-resume-at")).toBeTruthy();
  expect(unpressable(confirm)).toBe(true);
  act(() => {
    byTestId("decision-decline-resume-preset-6m").click();
  });
  expect((byTestId("decision-decline-resume-at") as HTMLInputElement).value).toMatch(
    /^\d{4}-\d{2}-\d{2}$/,
  );
  expect(unpressable(confirm)).toBe(false);
}

function expectRequirementsUnmetKindSuffices(confirm: HTMLButtonElement) {
  act(() => {
    byTestId("decision-decline-kind-requirements_unmet").click();
  });
  expect(container.querySelector("[data-testid='decision-decline-resume-at']")).toBeNull();
  expect(unpressable(confirm)).toBe(false);
}

describe("decline reason input", () => {
  function setValue(element: HTMLElement, value: string): void {
    // React's controlled inputs need the native setter + input event.
    const proto =
      element instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  }

  it("shows three radio choices, note and conditional timing input with kind-specific requirements in the second popover step", () => {
    mount();
    act(() => {
      byTestId("decision-advance-decline").click();
    });
    // The three kinds and the note render inside the armed confirm.
    for (const kind of ["company_unfit", "requirements_unmet", "timing_not_now"]) {
      expect(byTestId(`decision-decline-kind-${kind}`)).toBeTruthy();
    }
    expect(byTestId("decision-decline-note")).toBeTruthy();
    // The date input exists ONLY once timing is chosen.
    expect(container.querySelector("[data-testid='decision-decline-resume-at']")).toBeNull();
    const confirm = byTestId("decision-advance-decline-confirm") as HTMLButtonElement;
    expect(unpressable(confirm)).toBe(true);

    // company_unfit: the note is mandatory — choosing the kind alone stays disabled.
    act(() => {
      byTestId("decision-decline-kind-company_unfit").click();
    });
    expect(unpressable(confirm)).toBe(true);
    act(() => {
      setValue(byTestId("decision-decline-note"), "Culture mismatch");
    });
    expect(unpressable(confirm)).toBe(false);

    // timing_not_now: the resume date is mandatory; the presets fill it.
    expectTimingResumeDateMandatory(confirm);

    // requirements_unmet: the kind alone suffices (note optional, no date).
    expectRequirementsUnmetKindSuffices(confirm);
  });

  it("includes resumeAt and omits an empty note when confirming timing", async () => {
    mount();
    act(() => {
      byTestId("decision-advance-decline").click();
    });
    act(() => {
      byTestId("decision-decline-kind-timing_not_now").click();
    });
    act(() => {
      byTestId("decision-decline-resume-preset-1y").click();
    });
    await act(async () => {
      byTestId("decision-advance-decline-confirm").click();
    });
    expect(received).toMatchObject({
      _action: "decide",
      kind: "advance",
      candidacyId: REF,
      to: "declined",
      declineKind: "timing_not_now",
    });
    expect(received?.declineResumeAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(received !== null && "declineNote" in received).toBe(false);
  });
});

describe("inline reply form", () => {
  const replyDecision = {
    kind: "reply",
    ref: "88888888-8888-4888-8888-888888888888",
    waitingSince: new Date(Date.now() - 86_400_000),
    jobId: "22222222-2222-4222-8222-222222222222",
    addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
    subject: { candidateName: "Taro Candidate", personId: null, jobTitle: "Founding Engineer" },
    latestMessageAt: new Date(Date.now() - 86_400_000),
    preview: "I have one question.",
  } as unknown as EmployerDecision;

  it("AC13: posts reply, threadId and body to /org/decisions, hides the card optimistically and shows only the title", async () => {
    vi.mocked(toast).mockClear();
    mount(replyDecision);
    const textarea = container.querySelector<HTMLTextAreaElement>(
      '[data-testid="decision-reply-body"]',
    );
    const send = container.querySelector<HTMLButtonElement>('[data-testid="decision-reply-send"]');
    expect(textarea).not.toBeNull();
    expect(unpressable(send)).toBe(true);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, "How about next Tuesday?");
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(unpressable(send)).toBe(false);
    await act(async () => {
      send?.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(received).toEqual({
      _action: "decide",
      kind: "reply",
      threadId: "88888888-8888-4888-8888-888888888888",
      body: "How about next Tuesday?",
    });
    expect(container.querySelector('[data-testid^="decision-card-reply-"]')).toBeNull();
    expect(toast).toHaveBeenCalledTimes(1);
    const options = vi.mocked(toast).mock.calls[0]?.[0];
    expect(options?.title).toBe("返信を送りました");
    expect(options).not.toHaveProperty("description");
    expect(options).not.toHaveProperty("action");
    expect(router.state.location.pathname).toBe("/");
  });

  it("restores the card and draft after network failure with one send error toast", async () => {
    vi.mocked(toast).mockClear();
    mount(replyDecision);
    decideAnswer = { transportFailed: true };
    const body = () =>
      container.querySelector<HTMLTextAreaElement>('[data-testid="decision-reply-body"]');
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(body(), "How about next Tuesday?");
      body()?.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="decision-reply-send"]')?.click();
    });
    await settle();
    expect(container.querySelector('[data-testid^="decision-card-reply-"]')).not.toBeNull();
    expect(body()?.value).toBe("How about next Tuesday?");
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({
      title: "送れませんでした。通信を確認して、もう一度お試しください。",
      variant: "error",
    });
    // The same send again, now answered: the card hides and the held draft lets go.
    decideAnswer = { ok: true };
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-testid="decision-reply-send"]')?.click();
    });
    await settle();
    expect(received).toMatchObject({ kind: "reply", body: "How about next Tuesday?" });
    expect(container.querySelector('[data-testid^="decision-card-reply-"]')).toBeNull();
  });

  const typeInto = async (textarea: HTMLTextAreaElement | null, value: string) => {
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(textarea, value);
      textarea?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("AC5: posts the same reply fields to /org/decisions from the second panel, closing only on success and reporting refusals", async () => {
    vi.mocked(toast).mockClear();
    mount(replyDecision, { chatHosted: true });
    await act(async () => {
      byTestId("decision-open").click();
    });
    await settle();
    const panel = byTestId("decision-chat-panel");
    const textarea = panel.querySelector<HTMLTextAreaElement>(
      '[data-testid="decision-reply-body"]',
    );
    const send = panel.querySelector<HTMLButtonElement>('[data-testid="decision-reply-send"]');
    expect(unpressable(send)).toBe(true);
    await typeInto(textarea, "How about next Tuesday?");
    expect(unpressable(send)).toBe(false);
    await act(async () => {
      send?.click();
    });
    await settle();
    expect(received).toEqual({
      _action: "decide",
      kind: "reply",
      threadId: "88888888-8888-4888-8888-888888888888",
      body: "How about next Tuesday?",
    });
    // The panel closed on ok; the card itself stays until the page loader
    // revalidates it away (the calendar's confirm posture).
    expect(document.querySelector('[data-testid="decision-chat-panel"]')).toBeNull();
    expect(container.querySelector('[data-testid^="decision-card-reply-"]')).not.toBeNull();
    expect(toast).toHaveBeenCalledTimes(1);
    const options = vi.mocked(toast).mock.calls[0]?.[0];
    expect(options?.title).toBe("返信を送りました");
    expect(options).not.toHaveProperty("description");
    expect(options).not.toHaveProperty("action");
    expect(router.state.location.pathname).toBe("/");

    // Refused: the panel stays open and the toast is the error.
    vi.mocked(toast).mockClear();
    decideAnswer = { refused: "reply_body_too_long" };
    await act(async () => {
      byTestId("decision-open").click();
    });
    await settle();
    const again = byTestId("decision-chat-panel");
    await typeInto(
      again.querySelector<HTMLTextAreaElement>('[data-testid="decision-reply-body"]'),
      "Overlong body",
    );
    await act(async () => {
      again.querySelector<HTMLButtonElement>('[data-testid="decision-reply-send"]')?.click();
    });
    await settle();
    expect(document.querySelector('[data-testid="decision-chat-panel"]')).not.toBeNull();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ variant: "error" });
  });
});

const SLOT = "44444444-4444-4444-8444-444444444444";
const PERSON = "77777777-7777-4777-8777-777777777777";

const scheduleDecision = {
  kind: "schedule",
  ref: "11111111-1111-4111-8111-111111111111",
  waitingSince: new Date(Date.now() - 86_400_000),
  jobId: "22222222-2222-4222-8222-222222222222",
  addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
  subject: { candidateName: "Taro Candidate", personId: PERSON, jobTitle: "Founding Engineer" },
  slots: [
    {
      slotId: SLOT,
      startsAt: new Date(Date.now() + 10 * 86_400_000),
      endsAt: new Date(Date.now() + 10 * 86_400_000 + 3_600_000),
    },
  ],
} as unknown as EmployerScheduleDecision;

describe("propagating disabled state to the calendar SlideOver", () => {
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

  const panelButton = (testId: string): HTMLButtonElement => {
    const panel = byTestId("decision-calendar-panel");
    const found = panel.querySelector<HTMLButtonElement>(`[data-testid='${testId}']`);
    if (found === null) throw new Error(`${testId} not in the panel`);
    return found;
  };

  it("AC1: disables confirmation and rescheduling outside the user's turn and explains below the agreed slot", async () => {
    mount(scheduleDecision, { calendarHosted: true, disabled: true });
    await act(async () => {
      byTestId("decision-open").click();
    });
    await settle();
    expect(byTestId("decision-calendar-panel")).toBeTruthy();
    expect(unpressable(panelButton(`decision-schedule-confirm-${SLOT}`))).toBe(true);
    expect(unpressable(panelButton("decision-schedule-repropose"))).toBe(true);
    const note = byTestId("decision-calendar-not-mine");
    expect(note.textContent).toBe("この判断に回答できるのは、依頼を受けた人だけです。");
    // Directly under the agreed line, before the verbs.
    const agreed = byTestId("decision-calendar-agreed");
    expect(agreed.nextElementSibling).toBe(note);
    expect(
      (note.compareDocumentPosition(panelButton("decision-schedule-repropose")) &
        Node.DOCUMENT_POSITION_FOLLOWING) !==
        0,
    ).toBe(true);
  });

  it("AC1: enables both actions without an explanation on the user's turn", async () => {
    mount(scheduleDecision, { calendarHosted: true, disabled: false });
    await act(async () => {
      byTestId("decision-open").click();
    });
    await settle();
    expect(unpressable(panelButton(`decision-schedule-confirm-${SLOT}`))).toBe(false);
    expect(unpressable(panelButton("decision-schedule-repropose"))).toBe(false);
    expect(document.querySelector("[data-testid='decision-calendar-not-mine']")).toBeNull();
  });
});

describe("card without a scheduled date (D-139)", () => {
  const JOB = "22222222-2222-4222-8222-222222222222";
  const STARTS_AT = new Date("2026-07-16T03:00:00.000Z");
  const CANCELLED_AT = new Date("2026-07-11T01:00:00.000Z");
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const slotLabel = formatSlotLabel(STARTS_AT, null, zone, "ja", "〜");
  const dateLabel = formatZonedShortDate(CANCELLED_AT, zone, "ja");
  const noSchedule = (
    cancelled: Partial<NonNullable<EmployerScheduleDecision["cancelled"]>> = {},
  ): EmployerScheduleDecision =>
    ({
      ...scheduleDecision,
      waitingSince: CANCELLED_AT,
      slots: [],
      cancelled: {
        startsAt: STARTS_AT,
        cancelledAt: CANCELLED_AT,
        cancelledBy: "candidate",
        actorName: null,
        candidateAvailabilityNote: "Weekdays between noon and 2 pm",
        ...cancelled,
      },
    }) as unknown as EmployerScheduleDecision;
  const cardId = `decision-card-schedule-${scheduleDecision.ref}`;

  it("shows the cancellation, quoted note and candidate link without confirmation or rescheduling controls", async () => {
    mount(noSchedule(), { path: "/org/decisions", calendarHosted: true });
    expect(byTestId("decision-no-schedule-brief").textContent).toBe(
      "Taro Candidateさんとの面談の日程がありません。新しい候補日を出すか、見送るかを決めます。",
    );
    expect(byTestId("decision-schedule-cancelled-fact").textContent).toBe(
      `${slotLabel}の面談はTaro Candidateさんが${dateLabel}に取り消しました`,
    );
    expect(byTestId("decision-schedule-availability-note").textContent).toBe(
      "Taro Candidateさんの都合のいい時間帯: 「Weekdays between noon and 2 pm」",
    );
    // No slot to confirm, nothing to repropose.
    expect(container.querySelector("[data-testid^='decision-schedule-confirm-']")).toBeNull();
    expect(container.querySelector("[data-testid='decision-schedule-repropose']")).toBeNull();
    // The door is the person's information — never the calendar, even where
    // a host would stack it (no slot anchors the 3-day window).
    const door = byTestId("decision-open");
    expect(door.tagName).toBe("A");
    expect(door.getAttribute("href")).toBe(`/candidates/${PERSON}?job=${JOB}`);
    expect(door.textContent).toBe("候補者の情報を開く");
    await act(async () => {
      door.click();
    });
    await settle();
    expect(router.state.location.pathname).toBe(`/candidates/${PERSON}`);
    expect(document.querySelector("[data-testid='decision-calendar-panel']")).toBeNull();
  });

  it("shows cancellation with or without a staff name and omits the quote when no note exists", () => {
    mount(noSchedule({ cancelledBy: "employer", actorName: "Minoru Sato" }));
    expect(byTestId("decision-schedule-cancelled-fact").textContent).toBe(
      `${slotLabel}の面談はMinoru Satoさんが${dateLabel}に取り消しました`,
    );
    act(() => {
      root.unmount();
    });
    container.remove();

    mount(
      noSchedule({ cancelledBy: "employer", actorName: null, candidateAvailabilityNote: null }),
    );
    expect(byTestId("decision-schedule-cancelled-fact").textContent).toBe(
      `${slotLabel}の面談を${dateLabel}に取り消しました`,
    );
    expect(
      container.querySelector("[data-testid='decision-schedule-availability-note']"),
    ).toBeNull();
  });

  it("links date proposals to the room field and posts schedule/decline after two-step confirmation with optimistic dismissal", async () => {
    vi.mocked(toast).mockClear();
    mount(noSchedule(), { path: "/org/decisions" });
    const propose = byTestId("decision-schedule-propose");
    expect(propose.tagName).toBe("A");
    expect(propose.getAttribute("href")).toBe(
      `/jobs/${JOB}/pipeline/${scheduleDecision.ref}#propose-slot`,
    );
    expect(propose.textContent).toBe("候補日を出す");
    // A transition wears the brand solid, never the decision color (§9: no amber on links).
    expect(propose.classList.contains("bg-wire-solid")).toBe(true);
    for (const cls of AMBER_BUTTON_CLASSES) expect(propose.classList.contains(cls)).toBe(false);
    // The order of the hands: Suggest dates before Decline.
    const pass = byTestId("decision-schedule-pass");
    expect(pass.textContent).toBe("見送る");
    expect((propose.compareDocumentPosition(pass) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0).toBe(
      true,
    );

    act(() => {
      pass.click();
    });
    const confirm = byTestId("decision-schedule-pass-confirm") as HTMLButtonElement;
    expect(confirm.textContent).toBe("見送りを確定する");
    expect(unpressable(confirm)).toBe(true);
    act(() => {
      byTestId("decision-decline-kind-requirements_unmet").click();
    });
    expect(unpressable(confirm)).toBe(false);
    await act(async () => {
      confirm.click();
    });
    expect(received).toEqual({
      _action: "decide",
      kind: "schedule",
      scheduleOp: "decline",
      candidacyId: scheduleDecision.ref,
      declineKind: "requirements_unmet",
    });
    expect(vi.mocked(toast).mock.calls.at(-1)?.[0]).toMatchObject({
      title: "見送りを記録しました",
      description: "決めたことは履歴に残ります。",
    });
    expect(container.querySelector(`[data-testid='${cardId}']`)).toBeNull();
    expect(router.state.location.pathname).toBe("/org/decisions");
  });

  it("allows nonrecipients to open the proposal and detail links but prevents declining", () => {
    mount(noSchedule(), { disabled: true });
    expect(unpressable(byTestId("decision-schedule-pass") as HTMLButtonElement)).toBe(true);
    expect(byTestId("decision-schedule-propose").getAttribute("href")).toContain("#propose-slot");
    expect(byTestId("decision-open").getAttribute("href")).toBe(`/candidates/${PERSON}?job=${JOB}`);
  });
});

describe("preventScrollReset on Open and person chips", () => {
  const advanceWithPerson = {
    ...decision,
    subject: { ...decision.subject, personId: PERSON },
  } as unknown as EmployerDecision;
  const replyDecision = {
    kind: "reply",
    ref: "88888888-8888-4888-8888-888888888888",
    waitingSince: new Date(Date.now() - 86_400_000),
    jobId: "22222222-2222-4222-8222-222222222222",
    addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
    subject: { candidateName: "Taro Candidate", personId: PERSON, jobTitle: "Founding Engineer" },
    latestMessageAt: new Date(Date.now() - 86_400_000),
    preview: "I have one question.",
  } as unknown as EmployerDecision;

  async function clickAndSettle(testId: string): Promise<void> {
    await act(async () => {
      byTestId(testId).click();
    });
    await settle();
  }

  it("AC8: preserves scroll for same-page candidate panels but not full room navigation", async () => {
    mount(advanceWithPerson, { path: "/org/decisions", personPanelHref: "/org/decisions?panel=x" });
    await clickAndSettle("decision-open");
    expect(router.state.location.pathname).toBe("/org/decisions");
    expect(router.state.location.search).toBe("?panel=x");
    expect(router.state.preventScrollReset).toBe(true);
    act(() => {
      root.unmount();
    });
    container.remove();

    mount(advanceWithPerson, { path: "/org/decisions" });
    await clickAndSettle("decision-open");
    expect(router.state.location.pathname).toBe(`/candidates/${PERSON}`);
    expect(router.state.preventScrollReset).toBe(false);
  });

  it("AC8: omits preventScrollReset for thread and calendar page links", async () => {
    mount(replyDecision, { path: "/org/decisions" });
    await clickAndSettle("decision-open");
    expect(router.state.location.pathname).toBe(`/messages/${replyDecision.ref}`);
    expect(router.state.preventScrollReset).toBe(false);
    act(() => {
      root.unmount();
    });
    container.remove();

    mount(scheduleDecision, { path: "/org/decisions" });
    await clickAndSettle("decision-open");
    expect(router.state.location.pathname).toBe("/org/calendar");
    expect(router.state.preventScrollReset).toBe(false);
  });

  it("AC8: preserves scroll on person chip panel links only", async () => {
    mount(advanceWithPerson, { path: "/org/decisions", personPanelHref: "/org/decisions?panel=x" });
    await clickAndSettle("person-ref-chip");
    expect(router.state.location.search).toBe("?panel=x");
    expect(router.state.preventScrollReset).toBe(true);
    act(() => {
      root.unmount();
    });
    container.remove();

    mount(advanceWithPerson, { path: "/org/decisions" });
    await clickAndSettle("person-ref-chip");
    expect(router.state.location.pathname).toBe(`/candidates/${PERSON}`);
    expect(router.state.preventScrollReset).toBe(false);
  });

  it.each(["decision-open", "person-ref-chip"])(
    "marks only person links inside panel cards (%s) and leaves list links unmarked",
    async (doorTestId) => {
      mount(advanceWithPerson, {
        path: "/org/decisions",
        personPanelHref: "/org/decisions?panel=x",
        personPanelHand: true,
      });
      await clickAndSettle(doorTestId);
      expect(router.state.location.search).toBe("?panel=x");
      expect(router.state.location.state).toEqual({ mwPanelHandMove: true });
      expect(router.state.preventScrollReset).toBe(true);
      act(() => {
        root.unmount();
      });
      container.remove();

      mount(advanceWithPerson, {
        path: "/org/decisions",
        personPanelHref: "/org/decisions?panel=x",
      });
      await clickAndSettle(doorTestId);
      expect(router.state.location.search).toBe("?panel=x");
      expect(router.state.location.state).toBeNull();
      expect(router.state.preventScrollReset).toBe(true);
    },
  );
});

function expectMatchedPassToast() {
  const passed = vi.mocked(toast).mock.calls.at(-1)?.[0];
  expect(passed?.title).toBe("Taro Candidateさんを見送ったと記録しました");
  expect(passed).not.toHaveProperty("description");
  expect(passed?.action).toBeDefined();
}

function clearStandIn() {
  standIn.face = null;
  standIn.submit = null;
  standIn.decideSubmit = null;
}

/**
 * The fold holds for the whole SEND — the candidate card's twin
 * (`decision-card.interaction.test.tsx`, the last describe): from the press
 * until the hand's fetcher is back to idle carrying this answer. A page
 * re-read that lands in between hands the card a fresh object under the same
 * key, and the card must not stand on it. Real router, read and POST at gates.
 */
describe("keeps the row collapsed until the action and subsequent refresh complete", () => {
  const MATCHED_REF = "77777777-7777-4777-8777-777777777777";
  const matchedDecision = (): EmployerDecision =>
    ({
      kind: "matched",
      ref: MATCHED_REF,
      waitingSince: new Date("2026-08-01T10:00:00.000Z"),
      jobId: "88888888-8888-4888-8888-888888888888",
      addressees: [{ personId: "11111111-1111-4111-8111-111111111111", name: "Hana Recruiter" }],
      subject: {
        candidateName: "Taro Candidate",
        personId: "99999999-9999-4999-8999-999999999999",
        jobTitle: "Founding Engineer",
      },
      identified: true,
      origin: { kind: "matched", at: new Date("2026-08-01T10:00:00.000Z") },
      interestArrivedAt: null,
      note: null,
      fit: { salary: "fit", workstyle: "near", occupation: "out", location: "none" },
    }) as unknown as EmployerDecision;
  const cardTestId = `decision-card-matched-${MATCHED_REF}`;

  let list: GatedDecisionList<EmployerDecision>;
  const onDecided = vi.fn();

  async function mountList(first: EmployerDecision): Promise<void> {
    vi.mocked(toast).mockClear();
    onDecided.mockClear();
    list = mountGatedDecisionList<EmployerDecision>({
      path: "/org/decisions",
      entries: [first],
      keyOf: (entry) => `${entry.kind}:${entry.ref}`,
      renderCard: (entry) => (
        <JobReferenceOpenerProvider value={() => undefined}>
          <EmployerDecisionCard decision={entry} onDecided={onDecided} />
        </JobReferenceOpenerProvider>
      ),
    });
    // The file's `afterEach` unmounts these.
    root = list.root;
    container = list.container;
    await list.flush();
  }

  afterEach(() => {
    clearStandIn();
  });

  const mounted = (): boolean => document.querySelector(`[data-testid='${cardTestId}']`) !== null;
  const countHands = (): number =>
    document.querySelectorAll("[data-testid='decision-matched-pass']").length;
  function pass(): void {
    act(() => {
      byTestId("decision-matched-pass").click();
    });
  }

  it("keeps a new same-key row collapsed during POST and fade-out with no actions and just one request", async () => {
    await mountList(matchedDecision());
    expect(mounted()).toBe(true);
    list.holdPosts();
    list.holdReads();

    pass();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(mounted()).toBe(false);

    // The poll's re-read lands while the POST is still out.
    await list.revalidate();
    expect(list.countHeldReads()).toBe(1);
    await list.releaseRead([matchedDecision()]);
    expect(mounted()).toBe(false);
    expect(countHands()).toBe(0);
    expect(list.posts).toHaveLength(1);

    // The answer, then its own re-read drops the row: the fade fold hands
    // back the LAST row it saw — the one the poll brought mid-send.
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(1);
    expect(mounted()).toBe(false);
    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(countHands()).toBe(0);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(list.posts).toHaveLength(1);
  });

  it("stays collapsed when a pre-submit read arrives between the response and its refresh", async () => {
    await mountList(matchedDecision());
    list.holdPosts();
    list.holdReads();

    pass();
    await list.flush();
    // The stale read starts while the POST is out …
    await list.revalidate();
    expect(list.countHeldReads()).toBe(1);
    // … the answer returns and starts its own re-read …
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(2);
    expect(toast).toHaveBeenCalledTimes(1);
    // … and the stale read lands first.
    await list.releaseRead([matchedDecision()]);
    expect(mounted()).toBe(false);
    expect(countHands()).toBe(0);

    await list.releaseRead([]);
    expect(mounted()).toBe(false);
    expect(list.posts).toHaveLength(1);
    expect(toast).toHaveBeenCalledTimes(1);
  });

  it("posts a single decline with a title and Undo, keeping the row collapsed until a new row for the same pair arrives", async () => {
    await mountList(matchedDecision());

    // The answer's re-read hands the same row back: the hide stands.
    pass();
    await list.flush();
    expect(list.posts).toHaveLength(1);
    expect(list.posts[0]).toMatchObject({
      _action: "decide",
      kind: "matched",
      op: "pass",
      ref: MATCHED_REF,
    });
    expect(mounted()).toBe(false);
    // A pass on a matched candidate is no decided record: the title and the
    // undo, no history note.
    expectMatchedPassToast();

    // The undo's re-read carries the pair again.
    list.setEntries([matchedDecision()]);
    await list.revalidate();
    expect(mounted()).toBe(true);
    expect(countHands()).toBe(1);
  });

  it("shows the card immediately when the response refresh returns a new row for the same pair", async () => {
    await mountList(matchedDecision());
    list.holdReads();

    pass();
    await list.flush();
    expect(list.countHeldReads()).toBe(1);
    expect(mounted()).toBe(false);
    await list.releaseRead([matchedDecision()]);
    expect(mounted()).toBe(true);
    expect(countHands()).toBe(1);
  });

  it("keeps one toast while retrying after refusal and fires the success toast and onDecided once", async () => {
    await mountList(matchedDecision());
    list.setAnswer({ refused: "no_open_card" });

    pass();
    await list.flush();
    expect(mounted()).toBe(true);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ variant: "error" });

    list.holdPosts();
    pass();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(mounted()).toBe(false);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onDecided).not.toHaveBeenCalled();

    await list.releasePost({ ok: true });
    expect(toast).toHaveBeenCalledTimes(2);
    expect(vi.mocked(toast).mock.calls[1]?.[0]).not.toMatchObject({ variant: "error" });
    expect(onDecided).toHaveBeenCalledTimes(1);
    expect(mounted()).toBe(false);
    expect(list.posts).toHaveLength(2);
  });

  it("shows one toast and stays collapsed until idle even when loading skips the submitting state", async () => {
    standIn.face = { state: "idle", data: undefined };
    const submit = vi.fn();
    standIn.submit = submit;
    await mountList(matchedDecision());

    pass();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(mounted()).toBe(false);

    standIn.face = { state: "loading", data: { ok: true } };
    await list.redraw();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onDecided).toHaveBeenCalledTimes(1);

    // A read lands while the answer's re-read is still out: a fresh row, same pair.
    list.setEntries([matchedDecision()]);
    await list.revalidate();
    expect(mounted()).toBe(false);

    standIn.face = { state: "idle", data: standIn.face.data };
    await list.redraw();
    await list.redraw();
    expect(mounted()).toBe(false);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onDecided).toHaveBeenCalledTimes(1);

    // The send is over: the next fresh row of the pair stands.
    list.setEntries([matchedDecision()]);
    await list.revalidate();
    expect(mounted()).toBe(true);
  });

  it("delivers the second response once even when the caller handles refusals inline", async () => {
    const claimed = vi.fn();
    const onOk = vi.fn();
    // The screening decision card's shape: the refusal lands under the fields, and the
    // next press clears it — a render of its own, before the router moves.
    function ClaimingSeat() {
      const [errors, setErrors] = useState<number[]>([]);
      const decide = useEmployerDecideSubmission({
        onOk,
        onRefused: (refusal) => {
          claimed(refusal.refused);
          setErrors([0]);
          return true;
        },
      });
      return (
        <button
          type="button"
          data-testid="claiming-send"
          data-errors={errors.length}
          onClick={() => {
            setErrors([]);
            decide({ kind: "advance", ref: REF }, { decidedLabel: "Sent", entersLog: true });
          }}
        />
      );
    }
    vi.mocked(toast).mockClear();
    list = mountGatedDecisionList<EmployerDecision>({
      path: "/org/decisions",
      entries: [matchedDecision()],
      keyOf: (entry) => `${entry.kind}:${entry.ref}`,
      renderCard: () => <ClaimingSeat />,
    });
    root = list.root;
    container = list.container;
    await list.flush();
    list.setAnswer({ refused: "required_unanswered", missingIndices: [0] });

    act(() => {
      byTestId("claiming-send").click();
    });
    await list.flush();
    expect(claimed).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalled();

    list.holdPosts();
    act(() => {
      byTestId("claiming-send").click();
    });
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    // The first refusal is still what the fetcher shows; it is not this answer.
    expect(claimed).toHaveBeenCalledTimes(1);
    expect(byTestId("claiming-send").dataset.errors).toBe("0");

    await list.releasePost({ ok: true });
    expect(claimed).toHaveBeenCalledTimes(1);
    expect(onOk).toHaveBeenCalledTimes(1);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ title: "Sent" });
  });
});

describe("announcing proposals once even when the submitting render is skipped", () => {
  const PERSON_ID = "99999999-9999-4999-8999-999999999999";
  const JOB_ID = "88888888-8888-4888-8888-888888888888";
  const optionsFace: FetcherFace = {
    state: "idle",
    data: { options: [{ jobId: JOB_ID, title: "Founding Engineer" }], terms: null },
  };
  const refusal = (): FetcherFace["data"] => ({ error: "Cannot propose" });
  const success = (): FetcherFace["data"] => ({
    ok: true,
    proposed: [{ jobId: JOB_ID, state: "waiting" }],
  });
  const onSettled = vi.fn();
  let list: GatedDecisionList<number>;

  async function mountHands(): Promise<void> {
    vi.mocked(toast).mockClear();
    onSettled.mockClear();
    standIn.submit = vi.fn();
    standIn.ordered = [optionsFace, { state: "idle", data: undefined }];
    list = mountGatedDecisionList<number>({
      path: "/org/decisions",
      entries: [1],
      keyOf: (entry) => String(entry),
      renderCard: () => (
        <MatchedHands
          matchedRef={REF}
          personId={PERSON_ID}
          jobId={JOB_ID}
          candidateName="Taro Candidate"
          decide={vi.fn()}
          onSettled={onSettled}
        />
      ),
    });
    root = list.root;
    container = list.container;
    await list.flush();
  }

  /** Show the propose fetcher's next face and let the effects run. */
  async function propose(face: FetcherFace): Promise<void> {
    standIn.ordered = [optionsFace, face];
    await list.redraw();
  }

  afterEach(() => {
    standIn.ordered = null;
    standIn.asked = [];
    standIn.submit = null;
  });

  const countErrorToasts = (): number =>
    vi.mocked(toast).mock.calls.filter(([options]) => options.variant === "error").length;
  const countSuccessToasts = (): number =>
    vi.mocked(toast).mock.calls.filter(([options]) => options.variant !== "error").length;

  it("shows one success toast and calls onSettled once when loading succeeds directly after refusal", async () => {
    await mountHands();
    const refused = refusal();
    await propose({ state: "submitting", data: undefined });
    await propose({ state: "loading", data: refused });
    await propose({ state: "idle", data: refused });
    expect(countErrorToasts()).toBe(1);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({ title: "Cannot propose" });
    expect(onSettled).not.toHaveBeenCalled();

    const ok = success();
    await propose({ state: "loading", data: ok });
    expect(countSuccessToasts()).toBe(0);
    await propose({ state: "idle", data: ok });
    expect(countSuccessToasts()).toBe(1);
    expect(vi.mocked(toast).mock.calls[1]?.[0]).toMatchObject({
      title: "Founding Engineerを提案しました。Taro Candidateさんの決めることに届きます。",
    });
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("shows refusal then success toasts and calls onSettled once when submission renders between them", async () => {
    await mountHands();
    const refused = refusal();
    await propose({ state: "submitting", data: undefined });
    await propose({ state: "loading", data: refused });
    await propose({ state: "idle", data: refused });
    expect(toast).toHaveBeenCalledTimes(1);

    const ok = success();
    await propose({ state: "submitting", data: refused });
    await propose({ state: "loading", data: ok });
    await propose({ state: "idle", data: ok });
    expect(countErrorToasts()).toBe(1);
    expect(countSuccessToasts()).toBe(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("announces first-attempt success once despite skipping submission and repeating idle and loading during refresh", async () => {
    await mountHands();
    const ok = success();
    await propose({ state: "loading", data: ok });
    await propose({ state: "idle", data: ok });
    expect(countSuccessToasts()).toBe(1);
    expect(onSettled).toHaveBeenCalledTimes(1);

    await propose({ state: "loading", data: ok });
    await propose({ state: "idle", data: ok });
    await list.redraw();
    await list.redraw();
    await propose({ state: "loading", data: ok });
    await propose({ state: "idle", data: ok });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it("ignores the first response during the second submission and does not repeat it on idle", async () => {
    await mountHands();
    const refused = refusal();
    await propose({ state: "loading", data: refused });
    await propose({ state: "idle", data: refused });
    expect(toast).toHaveBeenCalledTimes(1);

    await propose({ state: "submitting", data: refused });
    await propose({ state: "loading", data: refused });
    expect(toast).toHaveBeenCalledTimes(1);
    await propose({ state: "idle", data: refused });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(onSettled).not.toHaveBeenCalled();

    // The second send's own answer is what gets told.
    const ok = success();
    await propose({ state: "idle", data: ok });
    expect(countSuccessToasts()).toBe(1);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });
});

describe("disabling both banner actions from decline until the response refresh arrives", () => {
  const PERSON_ID = "99999999-9999-4999-8999-999999999999";
  const JOB_ID = "88888888-8888-4888-8888-888888888888";
  interface Row {
    personId: string;
    ref: string;
  }
  const row = (): Row => ({ personId: PERSON_ID, ref: REF });
  let list: GatedDecisionList<Row>;

  /** The band row's seat: the hook the row reads, feeding the shared hands (`RoomMatchedHands`'s shape). */
  function RowHands({ entry, leaving }: { entry: Row; leaving: boolean }) {
    const { decide, sending } = useEmployerDecideSend({});
    return (
      <MatchedHands
        matchedRef={entry.ref}
        personId={entry.personId}
        jobId={JOB_ID}
        candidateName="Taro Candidate"
        decide={decide}
        sending={sending}
        disabled={leaving}
        testIdSuffix={`-${entry.personId}`}
      />
    );
  }

  async function mountRow(): Promise<void> {
    vi.mocked(toast).mockClear();
    list = mountGatedDecisionList<Row>({
      path: "/org/decisions",
      entries: [row()],
      keyOf: (entry) => entry.personId,
      renderCard: (entry, leaving) => <RowHands entry={entry} leaving={leaving} />,
    });
    // The file's `afterEach` unmounts these.
    root = list.root;
    container = list.container;
    await list.flush();
  }

  afterEach(() => {
    clearStandIn();
  });

  const button = (name: "pass" | "propose"): HTMLButtonElement | null =>
    document.querySelector<HTMLButtonElement>(
      `[data-testid='decision-matched-${name}-${PERSON_ID}']`,
    );
  const standing = (): boolean => button("pass") !== null;
  const leavingRow = (): boolean => document.querySelector("li[data-leaving='true']") !== null;
  const closed = (): boolean => unpressable(button("pass")) && unpressable(button("propose"));
  const open = (): boolean => !unpressable(button("pass")) && !unpressable(button("propose"));
  const busy = (): boolean => button("pass")?.getAttribute("aria-busy") === "true";
  function press(): void {
    act(() => {
      button("pass")?.click();
    });
  }
  const countErrorToasts = (): number =>
    vi.mocked(toast).mock.calls.filter(([options]) => options.variant === "error").length;

  it("AC1: disables both actions immediately, marks decline busy and shows one success toast with Undo for one POST despite repeat clicks", async () => {
    await mountRow();
    expect(open()).toBe(true);
    expect(busy()).toBe(false);
    list.holdPosts();

    press();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(closed()).toBe(true);
    expect(busy()).toBe(true);
    // The pressed hand keeps the focus while it spins, and takes no press;
    // the hand beside it takes neither the focus nor a press.
    button("pass")?.focus();
    expect(document.activeElement).toBe(button("pass"));
    button("propose")?.focus();
    expect(document.activeElement).not.toBe(button("propose"));
    press();
    press();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(list.posts).toHaveLength(1);

    await list.releasePost({ ok: true });
    expect(toast).toHaveBeenCalledTimes(1);
    expect(countErrorToasts()).toBe(0);
    expect(vi.mocked(toast).mock.calls[0]?.[0]).toMatchObject({
      title: "Taro Candidateさんを見送ったと記録しました",
    });
    expect(vi.mocked(toast).mock.calls[0]?.[0]?.action).toBeDefined();
    expect(list.posts).toHaveLength(1);
    // The answer's re-read handed the same row back: the send is over, the hands open.
    expect(standing()).toBe(true);
    expect(open()).toBe(true);
    expect(busy()).toBe(false);
  });

  it("AC2: keeps both actions disabled on a leaving row until fade-out removes it", async () => {
    await mountRow();
    list.holdPosts();
    list.holdReads();

    press();
    await list.flush();
    expect(closed()).toBe(true);
    // The answer is back, its re-read still out: the window is still open.
    await list.releasePost({ ok: true });
    expect(list.countHeldReads()).toBe(1);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(closed()).toBe(true);

    await list.releaseRead([]);
    expect(standing()).toBe(true);
    expect(leavingRow()).toBe(true);
    expect(closed()).toBe(true);

    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, MATCH_FADE_MS + 80));
    });
    expect(standing()).toBe(false);
    expect(list.posts).toHaveLength(1);
  });

  it("AC3: shows one error toast and restores both actions on refusal without leaving decline busy", async () => {
    await mountRow();
    list.setAnswer({ refused: "no_open_card" });

    press();
    await list.flush();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(countErrorToasts()).toBe(1);
    expect(standing()).toBe(true);
    expect(leavingRow()).toBe(false);
    expect(open()).toBe(true);
    expect(busy()).toBe(false);
  });

  it("AC4: retries after refusal with one new POST, disabled actions and one success toast", async () => {
    await mountRow();
    list.setAnswer({ refused: "no_open_card" });
    press();
    await list.flush();
    expect(countErrorToasts()).toBe(1);
    expect(open()).toBe(true);

    list.holdPosts();
    press();
    await list.flush();
    expect(list.countHeldPosts()).toBe(1);
    expect(closed()).toBe(true);
    expect(busy()).toBe(true);
    // The old refusal still shows on the fetcher; it is not this answer.
    expect(toast).toHaveBeenCalledTimes(1);

    await list.releasePost({ ok: true });
    expect(toast).toHaveBeenCalledTimes(2);
    expect(countErrorToasts()).toBe(1);
    expect(vi.mocked(toast).mock.calls[1]?.[0]).toMatchObject({
      title: "Taro Candidateさんを見送ったと記録しました",
    });
    expect(list.posts).toHaveLength(2);
    expect(open()).toBe(true);
  });

  it("AC5: restores both actions when undo returns a new same-key row during or after fade-out", async () => {
    await mountRow();
    list.holdReads();

    press();
    await list.flush();
    expect(list.countHeldReads()).toBe(1);
    await list.releaseRead([]);
    expect(leavingRow()).toBe(true);
    expect(closed()).toBe(true);

    // The undo's re-read inside the fade: a fresh row, same key.
    await list.revalidate();
    expect(list.countHeldReads()).toBe(1);
    await list.releaseRead([row()]);
    expect(standing()).toBe(true);
    expect(leavingRow()).toBe(false);
    expect(open()).toBe(true);
    expect(busy()).toBe(false);

    // Pass again, let the fade finish, then the undo's re-read outside it.
    press();
    await list.flush();
    await list.releaseRead([]);
    expect(leavingRow()).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, MATCH_FADE_MS + 80));
    });
    expect(standing()).toBe(false);
    await list.revalidate();
    await list.releaseRead([row()]);
    expect(standing()).toBe(true);
    expect(leavingRow()).toBe(false);
    expect(open()).toBe(true);
    expect(busy()).toBe(false);
    expect(list.posts).toHaveLength(2);
  });

  it("AC6: stays disabled until idle even when loading with a response skips the submitting render", async () => {
    standIn.face = { state: "idle", data: undefined };
    const submit = vi.fn();
    standIn.submit = submit;
    await mountRow();
    expect(open()).toBe(true);

    press();
    expect(submit).toHaveBeenCalledTimes(1);
    expect(closed()).toBe(true);
    expect(busy()).toBe(true);
    press();
    expect(submit).toHaveBeenCalledTimes(1);

    standIn.face = { state: "loading", data: { ok: true } };
    await list.redraw();
    expect(toast).toHaveBeenCalledTimes(1);
    expect(closed()).toBe(true);
    expect(busy()).toBe(true);
    await list.redraw();
    expect(closed()).toBe(true);

    standIn.face = { state: "idle", data: standIn.face.data };
    await list.redraw();
    expect(open()).toBe(true);
    expect(busy()).toBe(false);
    expect(toast).toHaveBeenCalledTimes(1);
  });
});
