// @vitest-environment jsdom
import type { EmployerReplyDecision } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { WindowSupply } from "../routes/message-thread-window";
import { DecisionChatHost } from "./decision-chat-panel";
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
import { toast } from "./ui/toast";
import { unpressable } from "../testing/unpressable";

vi.mock("./ui/toast", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./ui/toast")>();
  return { ...actual, toast: vi.fn() };
});

/**
 * The reply card's chat panel when its read fails the way a dropped line
 * does, through the real (memory) router and the wire's real guard (D-295):
 * the panel stays open over the page and says the one sentence where the
 * messages go, with the one hand that reads again; messages already shown
 * stay, with the reply typed under them, when a later re-read fails; a
 * failure while closed says nothing and the next opening reads once. The
 * thread that is not there is still said as not there, and a verdict (401)
 * still reaches the page's boundary.
 */

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";

const REF = "88888888-8888-4888-8888-888888888888";

const decisionAt = (latestMessageAt: string) =>
  ({ ...decision, latestMessageAt: new Date(latestMessageAt) }) as unknown as EmployerReplyDecision;

const decision = {
  kind: "reply",
  ref: REF,
  waitingSince: new Date(Date.now() - 86_400_000),
  jobId: "22222222-2222-4222-8222-222222222222",
  addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
  subject: {
    candidateName: "Taro Candidate",
    personId: "77777777-7777-4777-8777-777777777777",
    jobTitle: "Founding Engineer",
  },
  latestMessageAt: new Date("2026-08-01T10:00:00.000Z"),
  preview: "I have one question.",
} as unknown as EmployerReplyDecision;

const windowOf = (body: string): WindowSupply => ({
  window: {
    threadId: REF,
    candidateName: "Taro Candidate",
    candidatePersonId: "77777777-7777-4777-8777-777777777777",
    messageCount: 1,
    timeZone: "Asia/Tokyo",
    messages: [
      {
        id: "m1",
        origin: "human",
        body,
        createdAt: "2026-08-01T10:00:00.000Z",
        senderName: "Taro Candidate",
        senderRole: "candidate",
      },
    ],
  } as unknown as NonNullable<WindowSupply["window"]>,
});

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let wire: ReadWire;
/** The reply's send waits here until released, so the panel can be closed and opened under it. */
let releaseSend: (() => void) | null = null;
/** Swaps the card's decision in place — a card supplied again after a new arrival, a read of its own. */
let setDecision: (next: EmployerReplyDecision) => void = () => undefined;

function Page() {
  const [shown, set] = useState(decision);
  setDecision = set;
  return (
    <main>
      <input data-testid="host-input" defaultValue="Draft" />
      <DecisionChatHost>
        <EmployerDecisionCard decision={shown} disabled={false} />
      </DecisionChatHost>
    </main>
  );
}

async function mount(first: unknown): Promise<void> {
  wire = readWire(first);
  router = createMemoryRouter(
    [
      {
        path: "/org/decisions",
        element: <Page />,
        action: async () => {
          await new Promise<void>((release) => {
            releaseSend = release;
          });
          return { ok: true };
        },
        errorElement: <p data-testid="page-boundary" />,
      },
      { path: "/messages/:threadId/window", loader: wire.loader },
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

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const openChat = () => press(byTestId("decision-open"));
const closeChat = () => pressEscape(byTestId("decision-chat-panel"));
const banner = () => byTestId("decision-chat-read-failed");
const retryButton = () => byTestId("decision-chat-read-failed-retry") as HTMLButtonElement | null;
const body = () => byTestId("decision-chat-body");
const replyBox = () =>
  byTestId("decision-chat-panel")?.querySelector<HTMLTextAreaElement>(
    "[data-testid='decision-reply-body']",
  ) ?? null;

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

describe("conversation panel network failures (D-295)", () => {
  it("AC5: keeps the panel and page open with an error instead of messages, then focuses Close on recovery", async () => {
    await mount(CUT);
    await openChat();
    expect(wire.count()).toBe(1);
    expect(byTestId("decision-chat-title")?.textContent).toBe("Taro Candidateさんとのチャット");
    expect(byTestId("slide-over-expand")?.getAttribute("href")).toBe(`/messages/${REF}`);
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(retryButton()?.textContent).toBe("もう一度読み込む");
    // Nothing is shown yet, so the Banner stands in the body, not in the pinned band.
    expect(body()?.contains(banner())).toBe(true);
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    await pastTheLatencyBudget();
    expect(byTestId("panel-pending")).toBeNull();
    expect(byTestId("decision-chat-not-found")).toBeNull();
    expect(replyBox()).toBeNull();
    expect((byTestId("host-input") as HTMLInputElement).value).toBe("Draft");
    expect(byTestId("page-boundary")).toBeNull();
    // Standing still reads nothing.
    expect(wire.count()).toBe(1);

    await settleOverlayOpenFocus();
    wire.answer(windowOf("I have one question."));
    wire.hold();
    await press(retryButton());
    expect(unpressable(retryButton())).toBe(true);
    expect(retryButton()?.getAttribute("aria-busy")).toBe("true");
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    await wire.release();
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(byTestId("message-m1")?.textContent).toContain("I have one question.");
    expect(replyBox()).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("slide-over-close"));
  });

  it("AC5: repeats the alert after another failure and preserves user focus on recovery", async () => {
    await mount(CUT);
    await openChat();
    await settleOverlayOpenFocus();
    const first = banner();
    await press(retryButton());
    expect(wire.count()).toBe(2);
    expect(banner()).not.toBe(first);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retryButton());

    wire.answer(windowOf("Received."));
    wire.hold();
    await press(retryButton());
    const expand = byTestId("slide-over-expand");
    await act(async () => {
      expand?.focus();
    });
    await wire.release();
    expect(banner()).toBeNull();
    expect(document.activeElement).toBe(expand);
  });

  it("AC5: still reports a missing chat after an earlier failure", async () => {
    await mount(CUT);
    await openChat();
    wire.answer({ window: null } satisfies WindowSupply);
    await press(retryButton());
    expect(banner()).toBeNull();
    expect(byTestId("decision-chat-not-found")?.textContent).toBe("チャットが見つかりません。");
  });

  it("AC6: shows a sticky refresh error without remounting the draft reply and clears it on recovery", async () => {
    await mount(windowOf("I have one question."));
    await openChat();
    const box = replyBox();
    if (box === null) throw new Error("no reply box");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(box, "Understood");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });

    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    expect(replyBox()).toBe(box);
    expect(box.value).toBe("Understood");
    const messages = byTestId("decision-chat-messages");
    expect(messages?.textContent).toContain("I have one question.");
    // In the header's notice seat, pinned with Close (D-334) — not in the body that scrolls.
    expect(byTestId("slide-over-notice")?.contains(banner())).toBe(true);
    // A re-read nobody pressed for that fails again is the same outage: the Banner is not drawn anew.
    const spoken = banner();
    await revalidate();
    expect(wire.count()).toBe(3);
    expect(banner()).toBe(spoken);
    expect(replyBox()).toBe(box);

    wire.answer(windowOf("I will follow up."));
    await revalidate();
    expect(banner()).toBeNull();
    expect(byTestId("message-m1")?.textContent).toContain("I will follow up.");
    expect(replyBox()).toBe(box);
    expect(box.value).toBe("Understood");
  });

  it("AC9: ignores errors while closed and reads once without stale errors on reopening", async () => {
    await mount(windowOf("I have one question."));
    await openChat();
    await closeChat();
    expect(byTestId("decision-chat-panel")).toBeNull();
    wire.answer(CUT);
    await revalidate();
    expect(wire.count()).toBe(2);
    expect(byTestId("page-boundary")).toBeNull();
    expect(banner()).toBeNull();
    expect((byTestId("host-input") as HTMLInputElement).value).toBe("Draft");

    // The opening reads once more; what arrived before is shown meanwhile, without the Banner.
    wire.hold();
    await openChat();
    expect(wire.count()).toBe(3);
    expect(banner()).toBeNull();
    expect(byTestId("message-m1")?.textContent).toContain("I have one question.");
    // Still cut: now this opening was told.
    await wire.release();
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(byTestId("message-m1")).not.toBeNull();
    await pastTheLatencyBudget();
    expect(wire.count()).toBe(3);

    // Closed over a failure that was told, the next opening reads once again — and this time arrives.
    await closeChat();
    wire.answer(windowOf("Received."));
    await openChat();
    expect(wire.count()).toBe(4);
    expect(banner()).toBeNull();
    expect(byTestId("message-m1")?.textContent).toContain("Received.");
    // Content that arrived is not re-read by an opening.
    await closeChat();
    await openChat();
    expect(wire.count()).toBe(4);
  });

  it("AC9: shows loading without a banner on reopening a failed empty panel", async () => {
    await mount(CUT);
    await openChat();
    expect(banner()).not.toBeNull();
    await closeChat();
    wire.answer(windowOf("Received."));
    wire.hold();
    await openChat();
    expect(wire.count()).toBe(2);
    expect(banner()).toBeNull();
    expect(body()?.getAttribute("aria-busy")).toBe("true");
    await wire.release();
    expect(body()?.getAttribute("aria-busy")).toBe("false");
    expect(byTestId("message-m1")?.textContent).toContain("Received.");
  });

  it("AC9: discards stale content and errors when new messages change the read", async () => {
    await mount(windowOf("I have one question."));
    await openChat();
    await closeChat();
    await act(async () => {
      setDecision(decisionAt("2026-08-01T12:00:00.000Z"));
    });
    // The new read fails: the Banner alone, never the three messages of the read before.
    wire.answer(CUT);
    await openChat();
    expect(wire.count()).toBe(2);
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(byTestId("decision-chat-messages")).toBeNull();
    expect(replyBox()).toBeNull();
    wire.answer(windowOf("Here is a new message."));
    await press(retryButton());
    expect(banner()).toBeNull();
    expect(byTestId("message-m1")?.textContent).toContain("Here is a new message.");
  });

  it("announces the reply result after closing and reopening with changed data before the response", async () => {
    vi.mocked(toast).mockClear();
    await mount(windowOf("I have one question."));
    await openChat();
    const box = replyBox();
    if (box === null) throw new Error("no reply box");
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(box, "Understood");
      box.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(
      byTestId("decision-chat-panel")?.querySelector<HTMLElement>(
        "[data-testid='decision-reply-send']",
      ) ?? null,
    );
    expect(releaseSend).not.toBeNull();
    await closeChat();
    await act(async () => {
      setDecision(decisionAt("2026-08-01T12:00:00.000Z"));
    });
    await openChat();
    expect(toast).not.toHaveBeenCalled();
    await act(async () => {
      releaseSend?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await settle();
    const told = vi.mocked(toast).mock.calls.map(([options]) => options.variant ?? "done");
    expect(told).toEqual(["done"]);
  });

  it("sends a definitive server error (401) to the page boundary", async () => {
    await mount({ thrown: await thrownRouteError(null, { status: 401 }) });
    await openChat();
    expect(byTestId("page-boundary")).not.toBeNull();
    expect(banner()).toBeNull();
  });
});
