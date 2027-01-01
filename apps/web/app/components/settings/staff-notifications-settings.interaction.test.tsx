// @vitest-environment jsdom
import {
  NOTIFICATION_PREFERENCE_DEFAULTS,
  type NotificationExternalChannel,
  STAFF_NOTIFICATION_PREFERENCE_KINDS,
  type StaffNotificationPreferenceKind,
} from "@matchwire/schema";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useLoaderData } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { Toaster } from "../ui/toast";
import {
  StaffNotificationsSettings,
  type StaffNotificationsSettingsData,
} from "./staff-notifications-settings";
import { toastWords } from "../../testing/toast-words";
import { unpressable } from "../../testing/unpressable";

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

let container: HTMLElement;
let root: Root;

/** Every `_action` POST the stub route receives, in arrival order. */
let actionLog: Array<Record<string, string>>;
/** A gate the next action waits on before answering — holds the shared fetcher in flight. */
let hold: Promise<void> | null = null;
/** The server-side state the stub loader serves (actions mutate it). */
let serverData: StaffNotificationsSettingsData;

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

function subscriptionRow(
  endpoint: string,
): StaffNotificationsSettingsData["subscriptions"][number] {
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
  browserSubscription = null;
  permissionResult = Promise.resolve("granted");
  serverData = {
    rows: STAFF_NOTIFICATION_PREFERENCE_KINDS,
    preferences: Object.fromEntries(
      STAFF_NOTIFICATION_PREFERENCE_KINDS.map((kind) => [
        kind,
        { ...NOTIFICATION_PREFERENCE_DEFAULTS[kind], email: true, push: true },
      ]),
    ) as Record<StaffNotificationPreferenceKind, Record<NotificationExternalChannel, boolean>>,
    addedRows: [],
    emailConfigured: true,
    pushConfigured: true,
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
          const data = useLoaderData() as StaffNotificationsSettingsData;
          return (
            <>
              <StaffNotificationsSettings data={data} action="/api/org-settings-notifications" />
              <Toaster />
            </>
          );
        },
        loader: () => structuredClone(serverData),
      },
      {
        path: "/api/org-settings-notifications",
        action: async ({ request }) => {
          const form = await request.formData();
          const entry = Object.fromEntries(
            [...form.entries()].map(([key, value]) => [key, String(value)]),
          );
          actionLog.push(entry);
          if (hold !== null) {
            const gate = hold;
            hold = null;
            await gate;
          }
          const added = serverData.addedRows.find(({ key }) => key === entry.kind);
          if (added !== undefined) {
            serverData.addedRows = [
              { ...added, [String(entry.channel)]: entry.enabled === "true" },
            ];
          } else if (entry._action === "set" && entry.channel === "push") {
            serverData.preferences[entry.kind as StaffNotificationPreferenceKind].push =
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
            return {
              ok: true,
              set: { kind: entry.kind, channel: entry.channel },
            };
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

describe("a line a loaded module added", () => {
  beforeEach(() => {
    serverData.addedRows = [
      { key: "test_added_row", label: "足した通知", email: true, push: true },
    ];
  });

  it("follows the core rows under the name the server sent, and its switch saves its own key", async () => {
    await mount();
    const rows = [...document.querySelectorAll("[data-testid^='notification-row-']")];
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual(
      [...STAFF_NOTIFICATION_PREFERENCE_KINDS, "test_added_row"].map(
        (kind) => `notification-row-${kind}`,
      ),
    );
    expect(rows.at(-1)?.textContent).toContain("足した通知");
    const email = () => byTestId("notification-toggle-test_added_row-email");
    expect(email()?.getAttribute("aria-label")).toContain("足した通知");
    expect(email()?.getAttribute("aria-checked")).toBe("true");
    await click(email());
    await settle();
    expect(actionLog).toEqual([
      { _action: "set", kind: "test_added_row", channel: "email", enabled: "false" },
    ]);
    expect(email()?.getAttribute("aria-checked")).toBe("false");
  });

  it("draws each channel's own choice in a subscribed browser", async () => {
    browserSubscription = makeBrowserSubscription();
    serverData.subscriptions = [subscriptionRow(BROWSER_ENDPOINT)];
    serverData.addedRows = [
      { key: "test_added_row", label: "足した通知", email: true, push: false },
    ];
    await mount();
    const isOn = (channel: string) =>
      byTestId(`notification-toggle-test_added_row-${channel}`)?.getAttribute("aria-checked");
    expect([isOn("email"), isOn("push")]).toEqual(["true", "false"]);
  });

  it("subscribes this browser and turns the line's push on in one press", async () => {
    await mount();
    await click(byTestId("notification-toggle-test_added_row-push"));
    await settle();
    expect(actionLog.map((entry) => entry._action)).toEqual(["subscribe", "set"]);
    expect(actionLog[1]).toMatchObject({
      kind: "test_added_row",
      channel: "push",
      enabled: "true",
    });
  });
});

describe("shared staff push availability and subscription", () => {
  it("enables ten unsubscribed switches in the off state without a reason above the table (AC5)", async () => {
    await mount();
    for (const kind of STAFF_NOTIFICATION_PREFERENCE_KINDS) {
      const toggle = byTestId(`notification-toggle-${kind}-push`) as HTMLButtonElement | null;
      expect(toggle, kind).not.toBeNull();
      expect(toggle?.getAttribute("aria-checked"), kind).toBe("false");
      expect(unpressable(toggle), kind).toBe(false);
    }
    // v7-1: no above-table reason slot — not even while unsubscribed.
    expect(byTestId("push-gate-note")).toBeNull();
    expect(byTestId("browser-push-state")).toBeNull();
    expect(byTestId("push-subscribe")).not.toBeNull();
    expect(actionLog).toEqual([]);
  });

  it("subscribes and sets the selected kind in one interaction after permission", async () => {
    await mount();
    await click(byTestId("notification-toggle-candidacy_advance_pending-push"));
    await settle();
    expect(swRegister).toHaveBeenCalledWith("/sw.js", { scope: "/" });
    expect(requestPermission).toHaveBeenCalledTimes(1);
    expect(actionLog.map((entry) => entry._action)).toEqual(["subscribe", "set"]);
    expect(actionLog[1]).toMatchObject({
      kind: "candidacy_advance_pending",
      channel: "push",
      enabled: "true",
    });
    const toggle = byTestId("notification-toggle-candidacy_advance_pending-push");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
  });

  it("skips subscription and saving on denial and explains only in the push status row (v7-1)", async () => {
    permissionResult = Promise.resolve("denied");
    await mount();
    await click(byTestId("notification-toggle-mutual_interest-push"));
    await settle();
    expect(actionLog).toEqual([]);
    expect(byTestId("push-gate-note")).toBeNull();
    expect(byTestId("browser-push-state")?.textContent).toBe(DENIED_NOTE);
    for (const kind of STAFF_NOTIFICATION_PREFERENCE_KINDS) {
      const toggle = byTestId(`notification-toggle-${kind}-push`) as HTMLButtonElement;
      expect(unpressable(toggle), kind).toBe(true);
      expect(toggle.getAttribute("aria-checked"), kind).toBe("false");
    }
  });

  it("saves directly when subscribed and returns the column to off on unsubscribe", async () => {
    browserSubscription = makeBrowserSubscription();
    serverData.subscriptions = [subscriptionRow(BROWSER_ENDPOINT)];
    await mount();
    const toggle = byTestId("notification-toggle-message_received-push");
    expect(toggle?.getAttribute("aria-checked")).toBe("true");
    await click(toggle);
    await settle();
    expect(actionLog.map((entry) => entry._action)).toEqual(["set"]);
    expect(actionLog[0]).toMatchObject({
      kind: "message_received",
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
    expect(
      byTestId("notification-toggle-message_received-push")?.getAttribute("aria-checked"),
    ).toBe("false");
    expect(byTestId("browser-push-state")).toBeNull();
  });
});

describe("notification switch progress and confirmation", () => {
  it("marks only the selected cell busy and disabled, permits adjacent actions and confirms once despite repeated clicks", async () => {
    await mount();
    const pressed = byTestId("notification-toggle-mutual_interest-email") as HTMLButtonElement;
    const siblingRow = byTestId("notification-toggle-message_received-email") as HTMLButtonElement;
    const siblingChannel = byTestId(
      "notification-toggle-mutual_interest-push",
    ) as HTMLButtonElement;
    // Idle: neither attribute — the face VRT pins is untouched.
    expect(pressed.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(pressed)).toBe(false);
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
    expect(siblingChannel.getAttribute("aria-busy")).toBeNull();
    expect(unpressable(siblingChannel)).toBe(false);
    // The saved value stays until revalidation (D-170): no optimistic flip.
    expect(pressed.getAttribute("aria-checked")).toBe("true");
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
    // Revalidation re-renders the host with the same answer: no second toast.
    await settle();
    expect(toasts()).toEqual(["保存しました。"]);
    expect(byTestId("notifications-error")).toBeNull();
  });
});

describe("focusing the staff push section when permission denial removes the subscribe action (D-403)", () => {
  it("keeps the spinning action focused during the prompt and focuses the section on denial", async () => {
    let answerPrompt!: (permission: NotificationPermission) => void;
    permissionResult = new Promise((resolve) => {
      answerPrompt = resolve;
    });
    await mount();
    await settle();
    const section = byTestId("push-section");
    const hand = byTestId("push-subscribe");
    if (section === null || hand === null) throw new Error("push section or hand missing");
    expect(
      document.getElementById(section.getAttribute("aria-labelledby") ?? "")?.textContent,
    ).toBe("プッシュ通知");
    hand.focus();
    await click(hand);
    await settle();
    expect(hand.getAttribute("aria-busy")).toBe("true");
    expect(hand.hasAttribute("disabled")).toBe(false);
    expect(document.activeElement).toBe(hand);

    await act(async () => answerPrompt("denied"));
    await settle();
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
    });
    expect(hand.isConnected).toBe(false);
    expect(document.activeElement).toBe(section);
  });
});

describe("spinning only the focused staff browser removal and focusing the push section after removal", () => {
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
});
