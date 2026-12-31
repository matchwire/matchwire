// @vitest-environment jsdom
import {
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  type CandidateNotificationPreferenceKind,
  NOTIFICATION_PREFERENCE_DEFAULTS,
  type NotificationExternalChannel,
} from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useLoaderData } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { Toaster } from "../ui/toast";
import { NotificationsSettings, type NotificationsSettingsData } from "./notifications-settings";
import { toastWords } from "../../testing/toast-words";
import { unpressable } from "../../testing/unpressable";

/**
 * The push-column gate against a real (memory) router and a mocked browser
 * push surface: an unsubscribed browser renders every push toggle as an
 * honest operable OFF with the reason line, operating one launches the
 * shared subscribe flow and chains that kind's preference write only on
 * success, denial and failure write nothing, and a subscribed browser
 * passes straight through to the plain preference toggles. The server
 * contract stays pinned by the resource route's integration suite — the
 * stub here records the `_action` traffic to prove what the client sends.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// base64url("test-vapid-key") — must decode, subscribe() feeds it to atob.
const VAPID_KEY = "dGVzdC12YXBpZC1rZXk"; // betterleaks:allow
const BROWSER_ENDPOINT = "https://push.example.com/this-browser";
const DENIED_NOTE =
  "通知がブラウザ側でブロックされています。ブラウザの設定から許可すると受け取れます。";
const ERROR_STATE = "購読の登録に失敗しました。もう一度お試しください。";

let container: HTMLElement;
let root: Root;

/** Every `_action` POST the stub route receives, in arrival order. */
let actionLog: Array<Record<string, string>>;
/** A gate the next action waits on before answering — holds the shared fetcher in flight. */
let hold: Promise<void> | null = null;
/** While true the stub answers as the wire's `clientAction` does for a cut-off POST. */
let lineDown = false;
/** The server-side state the stub loader serves (actions mutate it). */
let serverData: NotificationsSettingsData;

interface FakePushSubscription {
  endpoint: string;
  toJSON: () => { keys?: { p256dh?: string; auth?: string } };
  unsubscribe: () => Promise<boolean>;
}

let browserSubscription: FakePushSubscription | null;
let permissionResult: Promise<NotificationPermission>;

function makeBrowserSubscription(): FakePushSubscription {
  return {
    endpoint: BROWSER_ENDPOINT,
    toJSON: () => ({ keys: { p256dh: "test-p256dh", auth: "test-auth" } }),
    unsubscribe: async () => {
      browserSubscription = null;
      return true;
    },
  };
}

const requestPermission = vi.fn(() => permissionResult);
const pushManagerSubscribe = vi.fn(async (): Promise<FakePushSubscription> => {
  browserSubscription = makeBrowserSubscription();
  return browserSubscription;
});
const registration = {
  pushManager: {
    getSubscription: async () => browserSubscription,
    subscribe: pushManagerSubscribe,
  },
};
const swRegister = vi.fn(async () => registration);
const swGetRegistration = vi.fn(async () => registration);

function subscriptionRow(endpoint: string): NotificationsSettingsData["subscriptions"][number] {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    endpoint,
    userAgent: "TestBrowser/1.0",
    createdAt: "2026-08-01T00:00:00.000Z",
    lastUsedAt: null,
    disabledAt: null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  actionLog = [];
  lineDown = false;
  browserSubscription = null;
  permissionResult = Promise.resolve("granted");
  serverData = {
    preferences: Object.fromEntries(
      CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.map((kind) => [
        kind,
        { ...NOTIFICATION_PREFERENCE_DEFAULTS[kind], email: true, push: true },
      ]),
    ) as Record<CandidateNotificationPreferenceKind, Record<NotificationExternalChannel, boolean>>,
    emailConfigured: true,
    pushConfigured: true,
    smsConfigured: false,
    smsPhone: "none",
    vapidPublicKey: VAPID_KEY,
    subscriptions: [],
  };
  Object.defineProperty(window.navigator, "serviceWorker", {
    value: {
      register: swRegister,
      getRegistration: swGetRegistration,
      ready: Promise.resolve(registration),
    },
    configurable: true,
  });
  (window as { PushManager?: unknown }).PushManager = class {};
  Object.defineProperty(window, "Notification", {
    value: { requestPermission },
    configurable: true,
  });
  Object.defineProperty(window.navigator, "userAgent", {
    value: "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0.0.0",
    configurable: true,
  });
  Object.defineProperty(window.navigator, "platform", {
    value: "Linux x86_64",
    configurable: true,
  });
  Object.defineProperty(window.navigator, "maxTouchPoints", {
    value: 0,
    configurable: true,
  });
  Object.defineProperty(window, "matchMedia", {
    value: vi.fn(() => ({ matches: false })),
    configurable: true,
  });
});

afterEach(async () => {
  await drainToasts();
  await act(async () => {
    root.unmount();
  });
  container.remove();
  hold = null;
  Reflect.deleteProperty(window.navigator, "serviceWorker");
  Reflect.deleteProperty(window, "PushManager");
  Reflect.deleteProperty(window, "Notification");
});

async function mount(): Promise<void> {
  const router = createMemoryRouter(
    [
      {
        path: "/host",
        Component: () => {
          const data = useLoaderData() as NotificationsSettingsData;
          return (
            <>
              <NotificationsSettings data={data} action="/api/settings-notifications" />
              <Toaster />
            </>
          );
        },
        loader: () => structuredClone(serverData),
      },
      {
        path: "/api/settings-notifications",
        action: async ({ request }) => {
          const form = await request.formData();
          const entry = Object.fromEntries(
            [...form.entries()].map(([key, value]) => [key, String(value)]),
          );
          actionLog.push(entry);
          if (lineDown) return data({ transportFailed: true as const }, { status: 503 });
          if (hold !== null) {
            const gate = hold;
            hold = null;
            await gate;
          }
          if (entry._action === "set" && entry.channel === "push") {
            serverData.preferences[entry.kind as CandidateNotificationPreferenceKind].push =
              entry.enabled === "true";
          }
          if (entry._action === "subscribe" && entry.endpoint !== undefined) {
            serverData.subscriptions = [
              ...serverData.subscriptions,
              subscriptionRow(entry.endpoint),
            ];
          }
          if (entry._action === "unsubscribe") {
            serverData.subscriptions = serverData.subscriptions.filter(
              (row) => row.endpoint !== entry.endpoint,
            );
          }
          // The real action echoes the saved cell on `set` (the toast's material).
          if (entry._action === "set") {
            return { ok: true, set: { kind: entry.kind, channel: entry.channel } };
          }
          return { ok: true };
        },
      },
    ],
    { initialEntries: ["/host"] },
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

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const toasts = (): string[] =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-testid='toast']")).map((node) =>
    toastWords(node),
  );

/** Close every live toast — the store is module-level and must not leak across tests. */
async function drainToasts(): Promise<void> {
  for (const close of Array.from(
    document.querySelectorAll<HTMLElement>("[data-testid='toast'] > button"),
  )) {
    await act(async () => close.click());
  }
}

async function click(el: HTMLElement | null): Promise<void> {
  if (el === null) throw new Error("click target missing");
  await act(async () => {
    el.click();
  });
}

/** Flush the launch chain: fetcher submissions + revalidation settle in turns. */
async function settle(): Promise<void> {
  for (let round = 0; round < 3; round += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

function expectGateLifted() {
  const toggle = byTestId("notification-toggle-mutual_interest-push");
  expect(toggle?.getAttribute("aria-checked")).toBe("true");
  expect(toggle?.getAttribute("aria-busy")).toBeNull();
}

describe("push column availability and subscription", () => {
  it("enables all push switches in the off state without a reason above the table when unsubscribed (v7-1)", async () => {
    serverData.preferences.message_received.email = false;
    await mount();
    for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
      const toggle = byTestId(`notification-toggle-${kind}-push`) as HTMLButtonElement | null;
      expect(toggle, kind).not.toBeNull();
      expect(toggle?.getAttribute("aria-checked"), kind).toBe("false");
      expect(unpressable(toggle), kind).toBe(false);
    }
    // v7-1: no above-table reason slot — not even while unsubscribed.
    expect(byTestId("push-gate-note")).toBeNull();
    expect(byTestId("browser-push-state")).toBeNull();
    // The mail column keeps its saved values, ungated.
    expect(
      byTestId("notification-toggle-message_received-email")?.getAttribute("aria-checked"),
    ).toBe("false");
    expect(
      byTestId("notification-toggle-mutual_interest-email")?.getAttribute("aria-checked"),
    ).toBe("true");
    expect(actionLog).toEqual([]);
  });

  it("requests permission, subscribes and sets the selected kind in one busy interaction (AC2)", async () => {
    let grantPermission: (value: NotificationPermission) => void = () => {};
    permissionResult = new Promise((resolve) => {
      grantPermission = resolve;
    });
    await mount();
    await click(byTestId("notification-toggle-mutual_interest-push"));
    // Mid-flight (the permission prompt is up): the operated toggle is busy
    // and the other launch surfaces cannot stack a second flow.
    expect(swRegister).toHaveBeenCalledWith("/sw.js", { scope: "/" });
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(byTestId("notification-toggle-mutual_interest-push")?.getAttribute("aria-busy")).toBe(
      "true",
    );
    expect(
      unpressable(
        byTestId("notification-toggle-interview_schedule_updated-push") as HTMLButtonElement,
      ),
    ).toBe(true);
    expect(unpressable(byTestId("push-subscribe") as HTMLButtonElement)).toBe(true);
    expect(actionLog).toEqual([]);
    await act(async () => {
      grantPermission("granted");
    });
    await settle();
    // One operation, two ordinary actions in order — no compound verb.
    expect(actionLog.map((entry) => entry._action)).toEqual(["subscribe", "set"]);
    expect(actionLog[1]).toMatchObject({
      kind: "mutual_interest",
      channel: "push",
      enabled: "true",
    });
    // The gate lifts: the column shows saved values.
    expectGateLifted();
  });

  it("skips subscribe and set on denial and disables all switches with the reason only in push status (v7-1)", async () => {
    permissionResult = Promise.resolve("denied");
    await mount();
    await click(byTestId("notification-toggle-mutual_interest-push"));
    await settle();
    expect(actionLog).toEqual([]);
    // v7-1: ONE home for the reason — the section state line, no table slot.
    expect(byTestId("push-gate-note")).toBeNull();
    expect(byTestId("browser-push-state")?.textContent).toBe(DENIED_NOTE);
    for (const kind of CANDIDATE_NOTIFICATION_PREFERENCE_KINDS) {
      const toggle = byTestId(`notification-toggle-${kind}-push`) as HTMLButtonElement;
      expect(unpressable(toggle), kind).toBe(true);
      expect(toggle.getAttribute("aria-checked"), kind).toBe("false");
    }
    expect(byTestId("push-subscribe")).toBeNull();
  });

  it("handles pushManager.subscribe errors without saving or adding a reason row and allows retry (AC4/v7-1)", async () => {
    pushManagerSubscribe.mockRejectedValueOnce(new Error("subscribe failed"));
    await mount();
    await click(byTestId("notification-toggle-mutual_interest-push"));
    await settle();
    expect(actionLog).toEqual([]);
    // Distinctly error, not a lingering not_subscribed: the section state
    // line shows the failure copy; no above-table reason slot (v7-1).
    expect(byTestId("browser-push-state")?.textContent).toBe(ERROR_STATE);
    expect(byTestId("push-gate-note")).toBeNull();
    expect(byTestId("browser-push-control")?.className).toContain("space-y-4");
    const toggle = byTestId("notification-toggle-mutual_interest-push") as HTMLButtonElement;
    expect(unpressable(toggle)).toBe(false);
    expect(toggle.getAttribute("aria-busy")).toBeNull();
    // The section still offers the subscribe verb — retry stays possible.
    expect(byTestId("push-subscribe")).not.toBeNull();
  });

  it("saves directly without asking permission when subscribed and restores the gate on unsubscribe (AC5)", async () => {
    browserSubscription = makeBrowserSubscription();
    serverData.subscriptions = [subscriptionRow(BROWSER_ENDPOINT)];
    await mount();
    const toggle = byTestId("notification-toggle-mutual_interest-push");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    await click(toggle);
    await settle();
    expect(actionLog.map((entry) => entry._action)).toEqual(["set"]);
    expect(actionLog[0]).toMatchObject({
      kind: "mutual_interest",
      channel: "push",
      enabled: "false",
    });
    expect(requestPermission).not.toHaveBeenCalled();
    // The saved cell's one completion line (D-152); the row removal below is
    // a verb whose result shows where it was pressed, so it says nothing.
    expect(toasts()).toEqual(["保存しました。"]);
    await drainToasts();
    await click(byTestId("push-unsubscribe"));
    await settle();
    expect(toasts()).toEqual([]);
    expect(byTestId("notification-toggle-mutual_interest-push")?.getAttribute("aria-checked")).toBe(
      "false",
    );
    expect(byTestId("browser-push-state")).toBeNull();
  });

  it("offers home screen installation only in iPhone browser tabs without subscription controls or capability checks", async () => {
    Object.defineProperty(window.navigator, "userAgent", {
      value:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 CriOS/140.0.0.0",
      configurable: true,
    });
    Object.defineProperty(window.navigator, "platform", {
      value: "iPhone",
      configurable: true,
    });
    Object.defineProperty(window.navigator, "maxTouchPoints", {
      value: 5,
      configurable: true,
    });
    Object.defineProperty(window, "matchMedia", {
      value: vi.fn(() => ({ matches: false })),
      configurable: true,
    });

    await mount();

    expect(byTestId("browser-push-state")?.textContent).toContain("ホーム画面");
    expect(byTestId("browser-push-state")?.textContent).not.toContain("16.4");
    expect(byTestId("browser-push-state")?.textContent).not.toContain("Safari");
    expect(byTestId("push-subscribe")).toBeNull();
    expect(swGetRegistration).not.toHaveBeenCalled();
  });
});

describe("shared notification switch progress and confirmation for candidates and staff", () => {
  it("marks only the selected cell busy and disabled, permits adjacent actions and confirms once despite repeated clicks", async () => {
    await mount();
    const pressed = byTestId("notification-toggle-mutual_interest-email") as HTMLButtonElement;
    const siblingRow = byTestId("notification-toggle-message_received-email") as HTMLButtonElement;
    const siblingChannel = byTestId(
      "notification-toggle-mutual_interest-push",
    ) as HTMLButtonElement;
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });

    await click(pressed);
    expect(actionLog).toHaveLength(1);
    expect(actionLog[0]).toMatchObject({
      _action: "set",
      kind: "mutual_interest",
      channel: "email",
    });
    expect(pressed.getAttribute("aria-busy")).toBe("true");
    expect(unpressable(pressed)).toBe(true);
    expect(siblingRow.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(siblingRow)).toBe(false);
    expect(unpressable(siblingChannel)).toBe(false);
    // A disabled button swallows the click: nothing reaches the server.
    await click(pressed);
    expect(actionLog).toHaveLength(1);
    expect(toasts()).toEqual([]);

    await act(async () => {
      release();
    });
    await settle();
    const after = byTestId("notification-toggle-mutual_interest-email") as HTMLButtonElement;
    expect(after.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(after)).toBe(false);
    expect(toasts()).toEqual(["保存しました。"]);
    expect(byTestId("notifications-error")).toBeNull();
  });
});

describe("network loss before a switch decision", () => {
  it("shows send-failed in notifications-error instead of success and replaces the banner with a toast on recovery", async () => {
    await mount();
    lineDown = true;
    await click(byTestId("notification-toggle-mutual_interest-email"));
    await settle();
    expect(actionLog.map((entry) => entry._action)).toEqual(["set"]);
    const banner = byTestId("send-failed");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain("送れませんでした");
    // The server's own error Banner stays silent (no verdict was reached), and
    // so does the saved toast (nothing was saved).
    expect(byTestId("notifications-error")).toBeNull();
    expect(toasts()).toEqual([]);
    // The pressed cell is back and is its own retry (D-248).
    const toggle = byTestId("notification-toggle-mutual_interest-email") as HTMLButtonElement;
    expect(unpressable(toggle)).toBe(false);
    expect(toggle.getAttribute("aria-busy")).toBeNull();

    lineDown = false;
    await click(toggle);
    await settle();
    expect(actionLog).toHaveLength(2);
    expect(byTestId("send-failed")).toBeNull();
    expect(toasts()).toEqual(["保存しました。"]);
  });
});

describe("focus and progress for subscribing this browser (D-403)", () => {
  const beat = (): Promise<void> =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    });
  const section = (): HTMLElement => {
    const element = byTestId("push-section");
    if (element === null) throw new Error("push section missing");
    return element;
  };
  /** A person on the hand presses it: focus first, then the press. */
  async function pressSubscribe(): Promise<HTMLElement> {
    const hand = byTestId("push-subscribe");
    if (hand === null) throw new Error("subscribe hand missing");
    hand.focus();
    await click(hand);
    return hand;
  }
  const spinning = (hand: HTMLElement): boolean =>
    hand.getAttribute("aria-busy") === "true" &&
    hand.getAttribute("aria-disabled") === "true" &&
    !hand.hasAttribute("disabled");

  it("names the section by its heading and permits only programmatic focus without a ring", async () => {
    await mount();
    await settle();
    const heading = document.getElementById(section().getAttribute("aria-labelledby") ?? "");
    expect(heading?.textContent).toBe("プッシュ通知");
    expect(section().tabIndex).toBe(-1);
    expect(section().hasAttribute("data-list-frame")).toBe(true);
    expect(section().className.split(/\s+/)).toContain("outline-none");
  });

  it("keeps the spinning action focused during permission requests and focuses the section on denial", async () => {
    let answerPrompt!: (permission: NotificationPermission) => void;
    permissionResult = new Promise((resolve) => {
      answerPrompt = resolve;
    });
    await mount();
    await settle();
    const hand = await pressSubscribe();
    await settle();
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(spinning(hand)).toBe(true);
    expect(document.activeElement).toBe(hand);
    // The held hand throws a second press away: one question at a time.
    await click(hand);
    expect(requestPermission).toHaveBeenCalledTimes(1);

    await act(async () => answerPrompt("denied"));
    await settle();
    await beat();
    expect(hand.isConnected).toBe(false);
    expect(byTestId("browser-push-state")?.textContent).toBe(DENIED_NOTE);
    expect(document.activeElement).toBe(section());
  });

  it("restores the focused subscription action after failure", async () => {
    pushManagerSubscribe.mockRejectedValueOnce(new Error("push service unreachable"));
    await mount();
    await settle();
    const hand = await pressSubscribe();
    await settle();
    await beat();
    expect(byTestId("browser-push-state")?.textContent).toBe(ERROR_STATE);
    expect(byTestId("push-subscribe")).toBe(hand);
    expect(hand.getAttribute("aria-busy")).toBeNull();
    expect(hand.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(hand);
  });

  it("focuses the section when subscription or cancellation replaces the button", async () => {
    await mount();
    await settle();
    const hand = await pressSubscribe();
    await settle();
    await beat();
    expect(hand.isConnected).toBe(false);
    const stop = byTestId("push-unsubscribe");
    if (stop === null) throw new Error("unsubscribe hand missing");
    expect(document.activeElement).toBe(section());

    stop.focus();
    await click(stop);
    await settle();
    await beat();
    expect(stop.isConnected).toBe(false);
    expect(byTestId("push-subscribe")).not.toBeNull();
    expect(document.activeElement).toBe(section());
  });

  it("disables the section button without spinning during table-initiated subscription", async () => {
    let answerPrompt!: (permission: NotificationPermission) => void;
    permissionResult = new Promise((resolve) => {
      answerPrompt = resolve;
    });
    await mount();
    await settle();
    await click(byTestId("notification-toggle-mutual_interest-push"));
    await settle();
    const hand = byTestId("push-subscribe");
    expect(hand?.hasAttribute("disabled")).toBe(true);
    expect(hand?.getAttribute("aria-busy")).toBeNull();
    await act(async () => answerPrompt("denied"));
    await settle();
  });
});

describe("focus and progress when removing a subscribed browser", () => {
  const OTHER_ENDPOINT = "https://push.example.com/other-browser";
  const OTHER_ID = "22222222-2222-4222-8222-222222222222";
  const beat = (): Promise<void> =>
    act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    });
  const removeHand = (id: string): HTMLButtonElement => {
    const hand = byTestId(`push-browser-remove-${id}`);
    if (hand === null) throw new Error("remove hand missing");
    return hand as HTMLButtonElement;
  };
  /** Two registered browsers; the first row's hand is the one a person presses. */
  async function mountTwoRows(): Promise<{ pressed: HTMLButtonElement; other: HTMLButtonElement }> {
    const first = subscriptionRow(BROWSER_ENDPOINT);
    serverData.subscriptions = [first, { ...subscriptionRow(OTHER_ENDPOINT), id: OTHER_ID }];
    await mount();
    await settle();
    return { pressed: removeHand(first.id), other: removeHand(OTHER_ID) };
  }

  it("spins only the focused removal action, disables the others and focuses the section when the row disappears", async () => {
    const { pressed, other } = await mountTwoRows();
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    pressed.focus();
    await click(pressed);
    expect(pressed.getAttribute("aria-busy")).toBe("true");
    expect(pressed.getAttribute("aria-disabled")).toBe("true");
    expect(pressed.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(pressed);
    expect(other.hasAttribute("disabled")).toBe(true);
    expect(other.getAttribute("aria-busy")).toBeNull();
    // The held hand throws a second press away.
    await click(pressed);
    expect(actionLog).toEqual([{ _action: "unsubscribe", endpoint: BROWSER_ENDPOINT }]);

    await act(async () => release());
    await settle();
    await beat();
    expect(pressed.isConnected).toBe(false);
    expect(removeHand(OTHER_ID).hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(byTestId("push-section"));
  });

  it("keeps removal enabled without spinning during a table switch submission", async () => {
    const { pressed, other } = await mountTwoRows();
    let release!: () => void;
    hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    await click(byTestId("notification-toggle-mutual_interest-email") as HTMLButtonElement);
    for (const hand of [pressed, other]) {
      expect(hand.getAttribute("aria-busy")).toBeNull();
      expect(hand.hasAttribute("disabled")).toBe(false);
    }
    await act(async () => release());
    await settle();
  });

  it("retains the row and restores its focused action on network loss", async () => {
    const { pressed } = await mountTwoRows();
    lineDown = true;
    pressed.focus();
    await click(pressed);
    await settle();
    await beat();
    expect(pressed.isConnected).toBe(true);
    expect(pressed.getAttribute("aria-busy")).toBeNull();
    expect(pressed.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(pressed);
  });
});
