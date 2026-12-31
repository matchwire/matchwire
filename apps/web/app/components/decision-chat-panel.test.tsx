// @vitest-environment jsdom
import type { EmployerDecision, EmployerReplyDecision } from "@matchwire/schema";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { WindowSupply } from "../routes/message-thread-window";
import { DecisionChatHost } from "./decision-chat-panel";
import { EmployerDecisionCard } from "./employer-decision-card";
import { byTestId, settle } from "./kept-read.test-helper";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const REF = "88888888-8888-4888-8888-888888888888";
const CANDIDATE = "77777777-7777-4777-8777-777777777777";

const replyDecision = (
  candidateName: string | null = "Taro Candidate",
  latestMessageAt = new Date("2026-08-01T10:00:00.000Z"),
): EmployerReplyDecision =>
  ({
    kind: "reply",
    ref: REF,
    waitingSince: new Date(Date.now() - 86_400_000),
    jobId: "22222222-2222-4222-8222-222222222222",
    addressees: [{ personId: "33333333-3333-4333-8333-333333333333", name: "Interviewer" }],
    subject: { candidateName, personId: CANDIDATE, jobTitle: "Founding Engineer" },
    latestMessageAt,
    preview: "I have one question.",
  }) as unknown as EmployerReplyDecision;

const WINDOW: WindowSupply = {
  window: {
    threadId: REF,
    candidateName: "Taro Candidate",
    candidatePersonId: CANDIDATE,
    messageCount: 5,
    timeZone: "Asia/Tokyo",
    messages: [
      {
        id: "m3",
        origin: "agent",
        body: "Comparing availability.",
        createdAt: "2026-08-01T09:00:00.000Z",
        senderName: "Interviewer",
        senderRole: "employer",
      },
      {
        id: "m4",
        origin: "human",
        body: "Please share your availability next week.",
        createdAt: "2026-08-01T09:30:00.000Z",
        senderName: "Taro Candidate",
        senderRole: "candidate",
      },
      {
        id: "m5",
        origin: "human",
        body: "I have one question.",
        createdAt: "2026-08-01T10:00:00.000Z",
        senderName: "Taro Candidate",
        senderRole: "candidate",
      },
    ],
  },
};

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let windowLoadCount = 0;
/** Swaps the card's decision in place — a re-supplied card after a new arrival. */
let setDecision: ((decision: EmployerDecision) => void) | null = null;

function Host({ initial, disabled }: { initial: EmployerDecision; disabled: boolean }) {
  const [decision, set] = useState(initial);
  setDecision = set;
  return (
    <main>
      <input data-testid="host-input" defaultValue="Draft" />
      <DecisionChatHost>
        <EmployerDecisionCard decision={decision} disabled={disabled} />
      </DecisionChatHost>
    </main>
  );
}

async function mount(
  decision: EmployerDecision = replyDecision(),
  options: { disabled?: boolean; answer?: "window" | "notFound" } = {},
): Promise<void> {
  windowLoadCount = 0;
  router = createMemoryRouter(
    [
      {
        path: "/org/decisions",
        element: <Host initial={decision} disabled={options.disabled ?? false} />,
      },
      {
        path: "/messages/:threadId/window",
        loader: () => {
          windowLoadCount += 1;
          return options.answer === "notFound"
            ? data({ window: null } satisfies WindowSupply, { status: 404 })
            : WINDOW;
        },
      },
      { path: "/messages/:threadId", element: <div data-testid="page-thread" /> },
    ],
    { initialEntries: ["/org/decisions?tab=all"] },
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

async function openChat(): Promise<HTMLElement> {
  const door = byTestId("decision-open");
  if (door === null) throw new Error("door missing");
  // Keyboard-first: focus the door so the close's focus return has its
  // real anchor (mouse clicks never focus buttons in jsdom).
  await act(async () => {
    door.focus();
    door.click();
  });
  await settle();
  return door;
}

async function pressEscape(): Promise<void> {
  const face = byTestId("decision-chat-panel");
  if (face === null) throw new Error("panel missing");
  await act(async () => {
    face.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
}

describe("chat SlideOver", () => {
  it("AC4: opens a second panel with title, expand, three labeled messages and reply form, preserving the URL and reusing data after Escape", async () => {
    await mount();
    expect(byTestId("decision-open")?.tagName).toBe("BUTTON");
    await openChat();
    expect(windowLoadCount).toBe(1);
    const panel = byTestId("decision-chat-panel");
    expect(panel).not.toBeNull();
    expect(byTestId("decision-chat-title")?.textContent).toBe("Taro Candidateさんとのチャット");
    expect(panel?.querySelector("[data-testid='slide-over-expand']")?.getAttribute("href")).toBe(
      `/messages/${REF}`,
    );
    expect(byTestId("decision-chat-body")?.getAttribute("aria-busy")).toBe("false");
    const bubbles = byTestId("decision-chat-messages")?.querySelectorAll("li") ?? [];
    expect([...bubbles].map((li) => li.getAttribute("data-testid"))).toEqual([
      "message-m3",
      "message-m4",
      "message-m5",
    ]);
    expect(byTestId("message-m3")?.textContent).toContain("代理人AI");
    expect(byTestId("message-m3")?.textContent).toContain("Comparing availability.");
    expect(byTestId("message-m5")?.textContent).toContain("Taro Candidateさん");
    expect(byTestId("message-m5")?.textContent).toContain("I have one question.");
    // The card's SAME form, inside the panel — with its own textarea id.
    const body = panel?.querySelector<HTMLTextAreaElement>("[data-testid='decision-reply-body']");
    expect(body?.id).toBe(`decision-chat-reply-body-${REF}`);
    expect(panel?.querySelector("[data-testid='decision-reply-send']")).not.toBeNull();
    expect(panel?.querySelector("[data-testid='rewrite-button']")).not.toBeNull();
    expect(byTestId("decision-chat-not-mine")).toBeNull();
    // The URL never moved.
    expect(router.state.location.pathname).toBe("/org/decisions");
    expect(router.state.location.search).toBe("?tab=all");

    await pressEscape();
    expect(byTestId("decision-chat-panel")).toBeNull();
    await openChat();
    expect(windowLoadCount).toBe(1);
    expect(byTestId("decision-chat-body")?.getAttribute("aria-busy")).toBe("false");
    expect(byTestId("message-m5")).not.toBeNull();
  });

  it("R2: reloads the same ref when latestMessageAt advances to avoid stale messages", async () => {
    await mount(replyDecision("Taro Candidate", new Date("2026-08-01T10:00:00.000Z")));
    await openChat();
    expect(windowLoadCount).toBe(1);
    await pressEscape();
    await act(async () => {
      setDecision?.(replyDecision("Taro Candidate", new Date("2026-08-01T12:00:00.000Z")));
    });
    await openChat();
    expect(windowLoadCount).toBe(2);
  });

  it("AC4: uses a generic chat title for a departed candidate with no name", async () => {
    await mount(replyDecision(null));
    await openChat();
    expect(byTestId("decision-chat-title")?.textContent).toBe("チャット");
  });

  it("AC6: shows three messages and an explanation instead of a form when awaiting the other party", async () => {
    await mount(replyDecision(), { disabled: true });
    // The door itself is never disabled: looking is free.
    expect((byTestId("decision-open") as HTMLButtonElement).disabled).toBe(false);
    await openChat();
    const panel = byTestId("decision-chat-panel");
    expect(byTestId("decision-chat-messages")?.querySelectorAll("li")).toHaveLength(3);
    expect(panel?.querySelector("[data-testid='decision-reply-body']")).toBeNull();
    expect(panel?.querySelector("[data-testid='decision-reply-send']")).toBeNull();
    expect(byTestId("decision-chat-not-mine")?.textContent).toBe(
      "この判断に回答できるのは、依頼を受けた人だけです。",
    );
  });

  it("AC7: shows not found without a form for a null window and preserves the host DOM", async () => {
    await mount(replyDecision(), { answer: "notFound" });
    await openChat();
    expect(byTestId("decision-chat-panel")).not.toBeNull();
    expect(byTestId("decision-chat-not-found")?.textContent).toBe("チャットが見つかりません。");
    expect(byTestId("decision-chat-messages")).toBeNull();
    expect(
      byTestId("decision-chat-panel")?.querySelector("[data-testid='decision-reply-body']"),
    ).toBeNull();
    // The host — its input and the card — survived (no error boundary).
    expect(byTestId("host-input")).not.toBeNull();
    expect(byTestId(`decision-card-reply-${REF}`)).not.toBeNull();
  });

  it("AC8: closes only the second panel on Escape and restores focus to Open chat", async () => {
    await mount();
    const door = await openChat();
    expect(byTestId("decision-chat-panel")).not.toBeNull();
    await pressEscape();
    expect(byTestId("decision-chat-panel")).toBeNull();
    expect(byTestId(`decision-card-reply-${REF}`)).not.toBeNull();
    // Radix's FocusScope restores on a macrotask after unmount — wait one tick.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(document.activeElement).toBe(door);
  });
});
