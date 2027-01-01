// @vitest-environment jsdom
import {
  CANDIDATE_NOTIFICATION_PREFERENCE_KINDS,
  type CandidateNotificationPreferenceKind,
} from "@matchwire/schema";
import { act } from "react";
import { useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  Link,
  redirect,
  RouterProvider,
  useLocation,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { shouldRevalidateIgnoringSettings } from "../../lib/settings-revalidate";
import { guardRead } from "../../lib/transport-failure";
import { byTestId } from "../kept-read.test-helper";
import { settingsHref } from "../settings-params";
import { Toaster } from "../ui/toast";
import type { DeliveryEndpointView } from "./delivery-endpoints-list";
import { SettingsModal } from "./settings-modal";
import { settleReturnedFocus } from "../ui/overlay-open-focus.test-helper";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;

/** The shell identity the account tab renders; a test may swap the presign. */
let identityFixture: { name: string | null; avatarUrl: string | null };

/** A candidate page stand-in: the menu trigger, a settings door, the modal. */
function Host() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <main>
      <button ref={triggerRef} type="button" data-testid="menu-trigger">
        menu
      </button>
      <Link
        to={settingsHref(location.pathname, search, "account")}
        preventScrollReset
        data-testid="open-settings"
      >
        Settings
      </Link>
      <SettingsModal returnFocusRef={triggerRef} identity={identityFixture} />
      {/* The “Save” button in the drafting tab triggers the page toast (§1-6). */}
      <Toaster />
    </main>
  );
}

const SUBSCRIPTION_ID = "22222222-2222-4222-8222-222222222222";

const notificationsFixture = {
  preferences: Object.fromEntries(
    CANDIDATE_NOTIFICATION_PREFERENCE_KINDS.map((kind) => [kind, { email: true, push: false }]),
  ) as Record<CandidateNotificationPreferenceKind, { email: boolean; push: boolean }>,
  emailConfigured: true,
  pushConfigured: false,
  vapidPublicKey: null,
  subscriptions: [],
};

/** The push-configured face (VAPID set, one registered browser). */
const pushNotificationsFixture = {
  ...notificationsFixture,
  pushConfigured: true,
  vapidPublicKey: "BFakeVapidKey",
  subscriptions: [
    {
      id: SUBSCRIPTION_ID,
      endpoint: "https://push.example/sub",
      userAgent: "TestBrowser/1.0",
      createdAt: "2026-08-01T00:00:00.000Z",
      lastUsedAt: null,
      disabledAt: null,
    },
  ],
};

const connectionsFixture = {
  calendar: { configured: false, connections: [] },
};

const aiFixture = {
  oauthConnections: [
    {
      clientId: "client-1",
      clientName: "Claude for Hoshino",
      connectedAt: "2026-06-02T00:00:00.000Z",
      permissions: ["View jobs"],
      usable: null,
    },
  ],
  deliveryEndpoints: [] as DeliveryEndpointView[],
  ledger: {
    dormant: false,
    enabled: false,
  },
  replyAssist: { enabled: false },
  mcpUrl: null,
  docsUrls: { claude: null, codex: null },
};

/** What the connections wire reads now, the pending answer of its next send, and how many sends reached it. */
let calendarNow: {
  configured: boolean;
  connections: { id: string; email: string; invalid: boolean }[];
} = connectionsFixture.calendar;
let connectionsSend: Promise<unknown> | null = null;
let connectionSends = 0;
/** What the ai wire reads now: a test's revoke takes rows out of it. */
let aiRows: (typeof aiFixture)["oauthConnections"] = aiFixture.oauthConnections;
/** The delivery endpoints the ai wire reads now: a test's delete or revoke takes rows out of it. */
let aiEndpoints: DeliveryEndpointView[] = [];
/** The fields of every send that reached the ai wire. */
let aiSends: Array<Record<string, string>> = [];
/** The ai stub action's pending answer, when a test holds the send open. */
let aiSend: Promise<unknown> | null = null;
/**
 * A send a test holds open: the stubbed action waits for `release(answer)`.
 * `then` runs before the answer is returned — what the write did to the wire.
 */
let heldSend: { release: (answer: unknown) => void } | null = null;
function holdNextSend(then: () => void = () => {}): Promise<unknown> {
  return new Promise((resolve) => {
    heldSend = {
      release: (answer) => {
        then();
        resolve(answer);
      },
    };
  });
}

const draftingFixture = {
  instructions: {
    match: {
      instruction: "Use a polite tone and mention one goal after joining.",
      isDefault: false,
    },
    outreach: {
      instruction: "Write as the person reaching out. Use at most three sentences.",
      isDefault: true,
    },
  },
  defaults: {
    match:
      "Write as the recipient of a job suggestion. Use at most three sentences. Avoid pitching.",
    outreach: "Write as the person reaching out. Use at most three sentences.",
  },
};
/** What the drafting stub action received, in order. */
let draftingSaves: { moment: string; instruction: string }[] = [];

/** The intents the security tab's action received, in order. */
let securityIntents: string[] = [];
let aiLocale: string | null;
/** Loader run counters: prefetch-once and the underlay veto. */
let loaderCalls: Record<
  "host" | "account" | "notifications" | "connections" | "ai" | "drafting" | "security" | "data",
  number
>;
/** Resolves the deferred notifications read (the skeleton test). */
let releaseNotifications: (() => void) | null;
/** The wires whose next reads drop like a cut line (D-295); none unless a test adds them. */
type Wire = Exclude<keyof typeof loaderCalls, "host">;
const cutWires = new Set<Wire>();
/** What the real routes' `clientLoader` answers for a read that never reached the server. */
const cutRead = () =>
  guardRead(async () => {
    throw new TypeError("Failed to fetch");
  });

async function mount(
  initialEntry: string,
  options: {
    hasCredential?: boolean;
    twoFactorEnabled?: boolean;
    passkeys?: { id: string; name: string | null; createdAt: string | null }[];
    eraseRefusal?: "last_admin";
    oauthConnections?: (typeof aiFixture)["oauthConnections"];
    deliveryEndpoints?: DeliveryEndpointView[];
    /** The calendar connections the connections wire reads; without it the calendar env is dark. */
    calendar?: (typeof calendarNow)["connections"];
    push?: boolean;
    deferNotifications?: boolean;
    avatarStorageConfigured?: boolean;
    avatarUrl?: string | null;
    /** Wires whose reads drop like a cut line until a test clears `cutWires`. */
    cut?: Wire[];
  } = {},
): Promise<void> {
  securityIntents = [];
  aiLocale = null;
  loaderCalls = {
    host: 0,
    account: 0,
    notifications: 0,
    connections: 0,
    ai: 0,
    drafting: 0,
    security: 0,
    data: 0,
  };
  releaseNotifications = null;
  aiRows = options.oauthConnections ?? aiFixture.oauthConnections;
  aiEndpoints = options.deliveryEndpoints ?? [];
  aiSends = [];
  aiSend = null;
  calendarNow = { configured: options.calendar !== undefined, connections: options.calendar ?? [] };
  connectionsSend = null;
  connectionSends = 0;
  heldSend = null;
  cutWires.clear();
  for (const wire of options.cut ?? []) cutWires.add(wire);
  draftingSaves = [];
  identityFixture = { name: "Taro Candidate", avatarUrl: options.avatarUrl ?? null };
  const notificationsData = options.push === true ? pushNotificationsFixture : notificationsFixture;
  router = createMemoryRouter(
    [
      {
        path: "/profile",
        Component: Host,
        // The underlay page: its loader must NOT re-run on `?settings=`-only
        // moves — the route exports the shared veto, exactly like the app.
        loader: () => {
          loaderCalls.host += 1;
          return null;
        },
        shouldRevalidate: shouldRevalidateIgnoringSettings,
      },
      { path: "/reports", Component: Host },
      { path: "/signin", Component: () => <div data-testid="signin-page" /> },
      // The settings tab wire, stubbed: the modal reads these through keyed
      // fetchers exactly as it reads the real resource routes.
      {
        path: "/api/settings-account",
        loader: () => {
          loaderCalls.account += 1;
          if (cutWires.has("account")) return cutRead();
          return {
            email: "cand@example.com",
            avatarStorageConfigured: options.avatarStorageConfigured ?? false,
          };
        },
        action: () => ({ ok: true }),
      },
      {
        path: "/api/settings-notifications",
        loader: () => {
          loaderCalls.notifications += 1;
          if (cutWires.has("notifications")) return cutRead();
          if (options.deferNotifications === true) {
            return new Promise((resolve) => {
              releaseNotifications = () => resolve(notificationsData);
            });
          }
          return notificationsData;
        },
        action: () => ({ ok: true }),
      },
      {
        path: "/api/settings-connections",
        loader: () => {
          loaderCalls.connections += 1;
          if (cutWires.has("connections")) return cutRead();
          return { calendar: calendarNow };
        },
        action: () => {
          connectionSends += 1;
          return connectionsSend ?? { ok: true };
        },
      },
      {
        path: "/api/settings-ai",
        loader: ({ request }) => {
          aiLocale = new URL(request.url).searchParams.get("locale");
          loaderCalls.ai += 1;
          if (cutWires.has("ai")) return cutRead();
          return { ...aiFixture, oauthConnections: aiRows, deliveryEndpoints: aiEndpoints };
        },
        action: async ({ request }) => {
          const form = await request.formData();
          aiSends.push(Object.fromEntries([...form].map(([name, value]) => [name, String(value)])));
          return aiSend ?? { ok: true };
        },
      },
      {
        path: "/api/settings-drafting",
        loader: () => {
          loaderCalls.drafting += 1;
          if (cutWires.has("drafting")) return cutRead();
          return draftingFixture;
        },
        action: async ({ request }) => {
          const form = await request.formData();
          const instruction = String(form.get("instruction"));
          // The real wire's refusal (empty after trimming → 400, nothing written).
          if (instruction.trim() === "") {
            return data({ error: "Could not save instructions." }, { status: 400 });
          }
          draftingSaves.push({ moment: String(form.get("moment")), instruction });
          return { ok: true, moment: String(form.get("moment")) };
        },
      },
      {
        path: "/api/settings-security",
        loader: () => {
          loaderCalls.security += 1;
          if (cutWires.has("security")) return cutRead();
          return {
            hasCredential: options.hasCredential ?? true,
            twoFactorStartAsksPassword: options.hasCredential ?? true,
            passkeyRegistration: "ready" as const,
            twoFactorEnabled: options.twoFactorEnabled ?? false,
            passkeys: options.passkeys ?? [],
            sms: {
              configured: true,
              allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
              phone: null,
              enrollment: null,
            },
          };
        },
        action: async ({ request }) => {
          const form = await request.formData();
          const intent = String(form.get("intent") ?? "");
          securityIntents.push(intent);
          if (intent === "start-2fa") {
            return { twoFactorStage: "input" };
          }
          if (intent === "start-2fa-phone") {
            return {
              twoFactorStage: "code",
              sentTo: "+819012345678",
              expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
            };
          }
          if (intent === "activate-2fa") {
            return { activated: true, backupCodes: ["code-one", "code-two"] };
          }
          if (intent === "disable-2fa") return { disabled: true };
          if (intent === "delete-passkey") return { passkeyDeleted: true };
          return { passwordChanged: true };
        },
      },
      {
        path: "/api/settings-data",
        loader: () => {
          loaderCalls.data += 1;
          if (cutWires.has("data")) return cutRead();
          return { name: "Taro Candidate" };
        },
        action: () =>
          options.eraseRefusal === undefined
            ? redirect("/signin")
            : { refused: options.eraseRefusal },
      },
    ],
    { initialEntries: [initialEntry] },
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
  await settleReturnedFocus();
});

async function click(el: HTMLElement | null): Promise<void> {
  if (el === null) throw new Error("click target missing");
  await act(async () => {
    el.click();
  });
}

/** Radix Tabs activates on mousedown, which jsdom's click() does not fire. */
async function pressTab(el: HTMLElement | null): Promise<void> {
  if (el === null) throw new Error("tab target missing");
  await act(async () => {
    el.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    el.click();
  });
}

async function key(target: HTMLElement, keyName: string): Promise<void> {
  await act(async () => {
    // cancelable: real keydown events are — Radix's escape suppression
    // (preventDefault) is a no-op on a non-cancelable synthetic event.
    target.dispatchEvent(
      new KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true }),
    );
  });
}

/** The focus return runs in FocusScope's unmount setTimeout — flush it. */
async function flushFocusReturn(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The opening beat a landing waits (one frame, then a task). */
const beat = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
  });

/** A person on the hand presses it: focus first, then the press. */
async function pressFocused(testId: string): Promise<HTMLElement> {
  const hand = byTestId(testId);
  if (hand === null) throw new Error(`${testId} missing`);
  hand.focus();
  await click(hand);
  return hand;
}

/** The held send answers, the tab re-reads, and the opening beat after it passes. */
async function answerHeld(answer: unknown = { ok: true }): Promise<void> {
  await act(async () => {
    heldSend?.release(answer);
    heldSend = null;
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await beat();
  await beat();
}

const spinning = (hand: HTMLElement | null): boolean =>
  hand?.getAttribute("aria-busy") === "true" &&
  hand.getAttribute("aria-disabled") === "true" &&
  !hand.hasAttribute("disabled");
const outOfReach = (hand: HTMLElement | null): boolean =>
  hand?.hasAttribute("disabled") === true && hand.getAttribute("aria-busy") === null;

function expectNotificationsMountedHidden() {
  const notifications = byTestId("settings-tab-panel-notifications");
  expect(notifications).not.toBeNull();
  expect(notifications?.closest("[hidden]")).not.toBeNull();
}

describe("URL-controlled settings modal (R3)", () => {
  it("pushes ?settings=account without changing the pathname and shows the modal with six tabs", async () => {
    await mount("/profile?panel=x");
    expect(byTestId("settings-modal")).toBeNull();
    await click(byTestId("open-settings"));
    expect(router.state.historyAction).toBe("PUSH");
    expect(router.state.location.pathname).toBe("/profile");
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("settings")).toBe("account");
    expect(params.get("panel")).toBe("x");
    expect(byTestId("settings-modal")).not.toBeNull();
    for (const tab of ["account", "notifications", "connections", "ai", "security", "data"]) {
      expect(byTestId(`settings-tab-${tab}`), tab).not.toBeNull();
    }
    expect(byTestId("settings-tab-general")).toBeNull();
    expect(byTestId("settings-tab-developer")).toBeNull();
    expect(byTestId("settings-tab-panel-account")).not.toBeNull();
    expect(byTestId("account-email")?.textContent).toBe("cand@example.com");
  });

  it("removes only settings via replace on Escape and restores trigger focus", async () => {
    await mount("/profile?panel=x");
    await click(byTestId("open-settings"));
    const modal = byTestId("settings-modal");
    if (modal === null) throw new Error("modal missing");
    await key(modal, "Escape");
    expect(router.state.historyAction).toBe("REPLACE");
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("settings")).toBeNull();
    expect(params.get("panel")).toBe("x");
    expect(byTestId("settings-modal")).toBeNull();
    await flushFocusReturn();
    expect(document.activeElement).toBe(byTestId("menu-trigger"));
  });

  it("closes identically with the close button", async () => {
    await mount("/reports");
    await click(byTestId("open-settings"));
    const close = document.querySelector<HTMLElement>(
      "[data-testid='settings-modal'] [data-testid='dialog-close']",
    );
    expect(close?.textContent).toBe("閉じる");
    await click(close);
    expect(new URLSearchParams(router.state.location.search).get("settings")).toBeNull();
    expect(byTestId("settings-modal")).toBeNull();
    await flushFocusReturn();
    expect(document.activeElement).toBe(byTestId("menu-trigger"));
  });

  it("opens directly by deep link while rendering the underlying page", async () => {
    await mount("/profile?settings=notifications");
    expect(byTestId("settings-modal")).not.toBeNull();
    expect(byTestId("settings-tab-panel-notifications")).not.toBeNull();
    // The page underneath stays rendered.
    expect(byTestId("open-settings")).not.toBeNull();
    expect(router.state.location.pathname).toBe("/profile");
  });

  it("opens the default account tab for legacy ?settings=general bookmarks", async () => {
    await mount("/profile?settings=general&panel=x");
    expect(byTestId("settings-modal")).not.toBeNull();
    expect(byTestId("settings-tab-panel-account")?.closest("[hidden]")).toBeNull();
    expect(byTestId("settings-tab-general")).toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("panel")).toBe("x");
  });

  it("explains invalid values and offers reopening while replacing only the URL", async () => {
    await mount("/profile?settings=bogus&panel=x");
    expect(byTestId("settings-modal")).toBeNull();
    const params = new URLSearchParams(router.state.location.search);
    expect(router.state.historyAction).toBe("REPLACE");
    expect(params.get("settings")).toBeNull();
    expect(params.get("panel")).toBe("x");
    expect(byTestId("settings-invalid-recovery")?.textContent).toContain(
      "アカウント設定から開き直せます",
    );
    await pressTab(
      byTestId("settings-invalid-recovery")?.querySelector<HTMLButtonElement>("button") ?? null,
    );
    expect(byTestId("settings-modal")).not.toBeNull();
    expect(new URLSearchParams(router.state.location.search).get("settings")).toBe("account");
  });

  it("replaces the parameter on tab switch and hides inactive tabs without unmounting", async () => {
    await mount("/profile?settings=notifications");
    expect(byTestId("settings-tab-panel-notifications")).not.toBeNull();
    expect(byTestId("settings-tab-panel-notifications")?.closest("[hidden]")).toBeNull();
    await pressTab(byTestId("settings-tab-connections"));
    expect(router.state.historyAction).toBe("REPLACE");
    expect(new URLSearchParams(router.state.location.search).get("settings")).toBe("connections");
    // Keep-mounted (R4): the notifications body stays in the DOM, hidden with its
    // panel — nothing unmounts, so the frame never sees a blank pass.
    expectNotificationsMountedHidden();
    expect(byTestId("settings-tab-panel-connections")?.closest("[hidden]")).toBeNull();
    await pressTab(byTestId("settings-tab-notifications"));
    expect(byTestId("settings-tab-panel-notifications")?.closest("[hidden]")).toBeNull();
  });
});

function settingsModal() {
  const modal = byTestId("settings-modal");
  if (modal === null) throw new Error("modal missing");
  return modal;
}

function inputValueSetter() {
  const setNativeValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (setNativeValue === undefined) throw new Error("input value setter missing");
  return setNativeValue;
}

describe("settings modal lazy account reads (R3/R4)", () => {
  it("runs service worker detection only on the active tab and unmounts all tabs on close", async () => {
    // Hidden panels remain mounted. Only the active tab may start the probe.
    const getRegistration = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window.navigator, "serviceWorker", {
      value: { getRegistration },
      configurable: true,
    });
    (window as { PushManager?: unknown }).PushManager = class {};
    try {
      await mount("/profile?settings=connections", { push: true });
      expect(byTestId("settings-tab-panel-connections")).not.toBeNull();
      // The notifications body IS mounted (prefetched), but hidden — and its
      // push control has not probed the service worker.
      expectNotificationsMountedHidden();
      expect(byTestId("browser-push-control")).not.toBeNull();
      expect(getRegistration).not.toHaveBeenCalled();
      // Activation runs the probe.
      await pressTab(byTestId("settings-tab-notifications"));
      expect(byTestId("settings-tab-panel-notifications")?.closest("[hidden]")).toBeNull();
      expect(getRegistration).toHaveBeenCalled();
      expect(byTestId("push-subscribe")?.className).toContain("bg-wire-solid");
      // Closing unmounts every panel — nothing keeps probing.
      const modal = settingsModal();
      await key(modal, "Escape");
      expect(byTestId("settings-tab-panel-connections")).toBeNull();
      expect(byTestId("settings-tab-panel-notifications")).toBeNull();
      expect(byTestId("browser-push-control")).toBeNull();
    } finally {
      Reflect.deleteProperty(window.navigator, "serviceWorker");
      Reflect.deleteProperty(window, "PushManager");
    }
  });

  it("shows the security form with credentials and explanatory text otherwise", async () => {
    await mount("/profile?settings=security");
    expect(byTestId("settings-tab-panel-security")).not.toBeNull();
    expect(byTestId("security-password-current")).not.toBeNull();
    expect(byTestId("security-password-no-credential")).toBeNull();
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await mount("/profile?settings=security", { hasCredential: false });
    expect(byTestId("security-password-no-credential")).not.toBeNull();
    expect(byTestId("security-password-current")).toBeNull();
  });

  it("requires password reentry for credential accounts and shows one-time backup codes after SMS activation", async () => {
    await mount("/profile?settings=security");
    // Off state: the enable form with the password re-entry.
    expect(byTestId("security-2fa-status")?.textContent).toBe("未登録");
    const passwordField = byTestId("security-2fa-password");
    expect(passwordField).not.toBeNull();
    expect(byTestId("security-2fa-passwordless-note")).toBeNull();
    if (passwordField instanceof HTMLInputElement) passwordField.value = "current password 1";
    await click(byTestId("security-2fa-start"));
    // No number on file: the input stage with the contact-use switch (D-013,
    // default ON). The authenticator-app surface never appears (D-017).
    expect(byTestId("security-2fa-input-stage")).not.toBeNull();
    const contactUse = byTestId("security-2fa-contact-use");
    expect(contactUse instanceof HTMLInputElement && contactUse.checked).toBe(true);
    expect(byTestId("security-totp-qr")).toBeNull();
    const numberField = byTestId("security-2fa-number-input");
    if (numberField instanceof HTMLInputElement) numberField.value = "9012345678";
    await click(byTestId("security-2fa-send-code"));
    // Code stage: destination + resend + six boxes + the result verb.
    expect(byTestId("security-2fa-code-stage")).not.toBeNull();
    expect(byTestId("security-2fa-sent-to")?.textContent).toContain("+81 9012345678");
    expect(byTestId("security-2fa-resend")).not.toBeNull();
    expect(byTestId("security-2fa-code")?.querySelectorAll("input").length).toBe(6);
    // Backup codes are NOT shown yet — they arrive with activation.
    expect(byTestId("security-backup-codes")).toBeNull();
    // jsdom has no DataTransfer: walk the six boxes with per-box input
    // events (the auto-advance path) instead of the paste path.
    const setNativeValue = inputValueSetter();
    for (const [index, digit] of [..."123456"].entries()) {
      await act(async () => {
        const box = byTestId("security-2fa-code")?.querySelectorAll("input")[index];
        if (box === undefined) throw new Error(`otp box ${index} missing`);
        setNativeValue.call(box, digit);
        box.dispatchEvent(new Event("input", { bubbles: true }));
      });
    }
    await click(byTestId("security-2fa-activate"));
    // Activated: the code stage yields to the ON state + success banner +
    // the show-once codes with both saving hands.
    expect(byTestId("security-2fa-activated")).not.toBeNull();
    expect(byTestId("security-2fa-status")?.textContent).toBe("有効");
    expect(byTestId("security-2fa-code-stage")).toBeNull();
    expect(byTestId("security-backup-codes")?.textContent).toBe("code-one\ncode-two");
    expect(byTestId("security-backup-codes-copy")).not.toBeNull();
    expect(byTestId("security-backup-codes-download")?.getAttribute("download")).toBe(
      "matchwire-backup-codes.txt",
    );
    // The completion surface owns the section: no "disable" sits under codes
    // the person is being told to save.
    expect(byTestId("security-2fa-disable")).toBeNull();
    // Each fetcher ACTION revalidates the keyed read (start + send + activate).
    expect(loaderCalls.security).toBe(4);
  });

  it("explains and allows passwordless setup without reentry", async () => {
    await mount("/profile?settings=security", { hasCredential: false });
    expect(byTestId("security-2fa-password")).toBeNull();
    expect(byTestId("security-2fa-passwordless-note")).not.toBeNull();
    await click(byTestId("security-2fa-start"));
    expect(byTestId("security-2fa-input-stage")).not.toBeNull();
  });

  it("shows deactivation for active 2FA and returns to the off state afterward", async () => {
    await mount("/profile?settings=security", { twoFactorEnabled: true });
    expect(byTestId("security-2fa-status")?.textContent).toBe("有効");
    const passwordField = byTestId("security-2fa-disable-password");
    expect(passwordField).not.toBeNull();
    if (passwordField instanceof HTMLInputElement) passwordField.value = "current password 1";
    await click(byTestId("security-2fa-disable"));
    expect(byTestId("security-2fa-disabled")).not.toBeNull();
    expect(byTestId("security-2fa-status")?.textContent).toBe("未登録");
  });

  it("lists passkeys with two-step deletion and an empty message (D-315)", async () => {
    const PASSKEY_ID = "33333333-3333-4333-8333-333333333333";
    await mount("/profile?settings=security", {
      passkeys: [{ id: PASSKEY_ID, name: "MacBook Touch ID", createdAt: null }],
    });
    expect(byTestId("passkey-empty")).toBeNull();
    expect(byTestId("passkey-list")?.textContent).toContain("MacBook Touch ID");
    expect(byTestId("passkey-add")).not.toBeNull();
    // Pressing the verb only opens the question: nothing is sent, the row stays.
    await click(byTestId(`passkey-delete-${PASSKEY_ID}`));
    expect(document.querySelector("[data-confirm-armed]")?.textContent).toContain(
      "このパスキーを削除しますか?",
    );
    expect(byTestId("security-passkey-deleted")).toBeNull();
    expect(securityIntents).toEqual([]);
    expect(loaderCalls.security).toBe(1);
    expect(byTestId("passkey-list")?.textContent).toContain("MacBook Touch ID");
    await click(byTestId(`passkey-delete-confirm-${PASSKEY_ID}`));
    expect(securityIntents).toEqual(["delete-passkey"]);
    expect(byTestId("security-passkey-deleted")?.textContent).toBe("パスキーを削除しました。");
    // The delete action revalidated the keyed read (the stub still reports
    // the row — refresh mechanics, not list contents, are what this pins).
    expect(loaderCalls.security).toBe(2);
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await mount("/profile?settings=security");
    expect(byTestId("passkey-empty")).not.toBeNull();
  });

  it("closes only passkey confirmation on Escape and dismisses it on tab departure (D-315)", async () => {
    const PASSKEY_ID = "33333333-3333-4333-8333-333333333333";
    await mount("/profile?settings=security", {
      passkeys: [{ id: PASSKEY_ID, name: null, createdAt: "2026-02-03T01:00:00.000Z" }],
    });
    await click(byTestId(`passkey-delete-${PASSKEY_ID}`));
    const cancel = document.querySelector<HTMLElement>("[data-confirm-cancel]");
    if (cancel === null) throw new Error("cancel missing");
    await key(cancel, "Escape");
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    expect(byTestId("settings-modal")).not.toBeNull();
    await click(byTestId(`passkey-delete-${PASSKEY_ID}`));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    await pressTab(byTestId("settings-tab-account"));
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    expect(securityIntents).toEqual([]);
    await key(settingsModal(), "Escape");
    expect(byTestId("settings-modal")).toBeNull();
  });

  it("links export to /profile/export and redirects to /signin after two-step deletion", async () => {
    await mount("/profile?settings=data");
    const exportLink = byTestId("privacy-export-link");
    expect(byTestId("data-export-heading")?.textContent).toBe("エクスポート");
    expect(byTestId("data-account-closure-heading")?.textContent).toBe("退会");
    expect(exportLink?.getAttribute("href")).toBe("/profile/export");
    expect(exportLink?.tagName).toBe("A");
    // Two-step: the first click only arms; nothing navigates yet.
    await click(byTestId("delete-start"));
    expect(router.state.location.pathname).toBe("/profile");
    expect(byTestId("delete-confirm")).not.toBeNull();
    // The confirm submit follows the action's redirect to /signin.
    await click(byTestId("delete-confirm"));
    expect(router.state.location.pathname).toBe("/signin");
    expect(byTestId("signin-page")).not.toBeNull();
  });

  it("keeps the session on last_admin refusal with a modal banner linking to /org/members", async () => {
    await mount("/profile?settings=data", { eraseRefusal: "last_admin" });
    await click(byTestId("delete-start"));
    await click(byTestId("delete-confirm"));
    // No navigation: the refusal renders inside the modal.
    expect(router.state.location.pathname).toBe("/profile");
    expect(byTestId("settings-modal")).not.toBeNull();
    expect(byTestId("delete-error")).not.toBeNull();
    expect(byTestId("delete-error-org-members-link")?.getAttribute("href")).toBe("/org/members");
  });
});

describe("settings modal AI tab and connections fallback", () => {
  it("opens ?settings=ai with an unframed guide and list while leaving the ledger on the coordinator tab", async () => {
    await mount("/profile?settings=ai");
    expect(aiLocale).toBe("ja");
    expect(byTestId("settings-tab-panel-ai")).not.toBeNull();
    expect(byTestId("settings-tab-panel-ai")?.closest("[hidden]")).toBeNull();
    const guide = byTestId("ai-connect-guide");
    expect(guide).not.toBeNull();
    // Frameless: the guide is a bare section, not the candidate card frame.
    expect(guide?.className).not.toContain("shadow-card");
    expect(guide?.className).not.toContain("border");
    // All seven panels are force-mounted, so an unscoped query would find
    // the coordinator panel's ledger: pin its ABSENCE inside this panel and
    // its presence inside the coordinator's.
    const aiPanel = byTestId("settings-tab-panel-ai");
    expect(aiPanel?.querySelector("[data-testid='delegation-ledger']")).toBeNull();
    expect(aiPanel?.querySelector("[data-testid='ledger-item-slots']")).toBeNull();
    const coordinatorPanel = byTestId("settings-tab-panel-coordinator");
    expect(coordinatorPanel).not.toBeNull();
    expect(coordinatorPanel?.querySelector("[data-testid='delegation-ledger']")).not.toBeNull();
    expect(byTestId("mcp-url-pending")).not.toBeNull();
  });
});

describe("settings modal focus and progress for revoking connected agents", () => {
  const rows = [
    {
      clientId: "client-1",
      clientName: "Claude for Hoshino",
      connectedAt: "2026-06-02T00:00:00.000Z",
      permissions: ["View jobs"],
      usable: null,
    },
    {
      clientId: "client-2",
      clientName: "Codex for Hoshino",
      connectedAt: "2026-06-03T00:00:00.000Z",
      permissions: ["View jobs"],
      usable: null,
    },
    {
      clientId: "client-3",
      clientName: "ChatGPT for Hoshino",
      connectedAt: "2026-06-04T00:00:00.000Z",
      permissions: ["View jobs"],
      usable: null,
    },
  ];

  it("spins only the focused confirmation, disables other rows and focuses the section after removing one of three agents", async () => {
    await mount("/profile?settings=ai", { oauthConnections: rows });
    // One other row has its question open, one rests on its trigger.
    await click(byTestId("revoke-start-oauth-client-1"));
    await click(byTestId("revoke-start-oauth-client-2"));
    await beat();
    aiSend = holdNextSend(() => {
      aiRows = rows.filter((row) => row.clientId !== "client-2");
    });
    const confirm = await pressFocused("revoke-submit-oauth-client-2");
    expect(spinning(confirm)).toBe(true);
    expect(document.activeElement).toBe(confirm);
    expect(outOfReach(byTestId("revoke-submit-oauth-client-1"))).toBe(true);
    expect(outOfReach(byTestId("revoke-start-oauth-client-3"))).toBe(true);

    await answerHeld({ ok: true, endpointsDeleted: 2 });
    expect(confirm.isConnected).toBe(false);
    // The answer counted the delivery endpoints that went with the app.
    expect(byTestId("ai-connections-success")?.textContent).toBe(
      "接続を失効しました。配信先を2件削除しました。",
    );
    const section = byTestId("ai-oauth-connections");
    expect(section?.getAttribute("aria-label")).toBe("接続しているAI");
    expect(document.activeElement).toBe(section);
    // The row that stays takes presses again.
    expect(byTestId("revoke-start-oauth-client-3")?.hasAttribute("disabled")).toBe(false);
  });

  it("focuses tab content when revoking the last agent removes the section", async () => {
    await mount("/profile?settings=ai");
    await click(byTestId("revoke-start-oauth-client-1"));
    await beat();
    aiSend = holdNextSend(() => {
      aiRows = [];
    });
    const confirm = await pressFocused("revoke-submit-oauth-client-1");
    expect(spinning(confirm)).toBe(true);

    await answerHeld();
    expect(byTestId("ai-oauth-connections")).toBeNull();
    const panel = byTestId("settings-tab-panel-ai")?.closest("[role='tabpanel']");
    expect(panel).not.toBeNull();
    expect(document.activeElement).toBe(panel);
  });
});

describe("settings modal delivery endpoints", () => {
  const connections = [
    {
      clientId: "client-1",
      clientName: "Claude for Hoshino",
      connectedAt: "2026-06-02T00:00:00.000Z",
      permissions: ["View jobs"],
      usable: null,
    },
    {
      clientId: "client-2",
      clientName: "Codex for Hoshino",
      connectedAt: "2026-06-03T00:00:00.000Z",
      permissions: ["View jobs"],
      usable: null,
    },
  ];
  const byFirstApp: DeliveryEndpointView = {
    id: "11111111-1111-4111-8111-111111111111",
    url: "https://hooks.example.com/first",
    registeredAt: "2026-06-05T00:00:00.000Z",
    state: "receiving",
    registrant: { kind: "app", clientId: "client-1", name: "Claude for Hoshino" },
  };
  const alsoByFirstApp: DeliveryEndpointView = {
    ...byFirstApp,
    id: "22222222-2222-4222-8222-222222222222",
    url: "https://hooks.example.com/second",
  };
  const unrecorded: DeliveryEndpointView = {
    id: "33333333-3333-4333-8333-333333333333",
    url: "https://hooks.example.com/unrecorded",
    registeredAt: "2026-06-06T00:00:00.000Z",
    state: "paused",
    registrant: { kind: "unrecorded" },
  };

  it("the revoke question counts the endpoints the app registered, and an app that registered none asks the plain question", async () => {
    await mount("/profile?settings=ai", {
      oauthConnections: connections,
      deliveryEndpoints: [byFirstApp, alsoByFirstApp, unrecorded],
    });
    await click(byTestId("revoke-start-oauth-client-1"));
    await click(byTestId("revoke-start-oauth-client-2"));
    await beat();
    const question = (clientId: string) =>
      byTestId(`oauth-connection-row-${clientId}`)?.querySelector("[role='alertdialog'] p")
        ?.textContent;
    expect(question("client-1")).toBe(
      "このアカウントの全セッションで「Claude for Hoshino」との接続を失効しますか。過去の操作や共有済みの情報は取り消せません。このアプリが登録した配信先2件も削除されます。",
    );
    expect(question("client-2")).toBe(
      "このアカウントの全セッションで「Codex for Hoshino」との接続を失効しますか。過去の操作や共有済みの情報は取り消せません。",
    );
  });

  it("revoking an app takes its endpoints off the list with it and leaves the one with no recorded app", async () => {
    await mount("/profile?settings=ai", {
      oauthConnections: connections,
      deliveryEndpoints: [byFirstApp, unrecorded],
    });
    await click(byTestId("revoke-start-oauth-client-1"));
    await beat();
    aiSend = holdNextSend(() => {
      aiRows = connections.filter((row) => row.clientId !== "client-1");
      aiEndpoints = [unrecorded];
    });
    await pressFocused("revoke-submit-oauth-client-1");
    await answerHeld({ ok: true, endpointsDeleted: 1 });
    expect(aiSends).toEqual([{ _action: "revoke-oauth", clientId: "client-1" }]);
    expect(byTestId("ai-connections-success")?.textContent).toBe(
      "接続を失効しました。配信先を1件削除しました。",
    );
    expect(byTestId(`delivery-endpoint-row-${byFirstApp.id}`)).toBeNull();
    expect(byTestId(`delivery-endpoint-row-${unrecorded.id}`)).not.toBeNull();
  });

  it("spins only the pressed delete, holds the other hands, and focuses the section once the row has left", async () => {
    await mount("/profile?settings=ai", {
      oauthConnections: [],
      deliveryEndpoints: [byFirstApp, unrecorded],
    });
    // No agent is connected, and the endpoints are listed all the same.
    expect(byTestId("ai-oauth-connections")).toBeNull();
    await click(byTestId(`delivery-endpoint-delete-${byFirstApp.id}`));
    await beat();
    expect(aiSends).toEqual([]);
    aiSend = holdNextSend(() => {
      aiEndpoints = [unrecorded];
    });
    const confirm = await pressFocused(`delivery-endpoint-delete-confirm-${byFirstApp.id}`);
    expect(spinning(confirm)).toBe(true);
    expect(document.activeElement).toBe(confirm);
    expect(outOfReach(byTestId(`delivery-endpoint-delete-${unrecorded.id}`))).toBe(true);

    await answerHeld();
    expect(aiSends).toEqual([{ _action: "delete-endpoint", endpointId: byFirstApp.id }]);
    expect(confirm.isConnected).toBe(false);
    expect(byTestId("delivery-endpoints-success")?.textContent).toBe("配信先を削除しました。");
    const section = byTestId("ai-delivery-endpoints");
    expect(section?.getAttribute("aria-label")).toBe("配信先");
    expect(document.activeElement).toBe(section);
    expect(byTestId(`delivery-endpoint-delete-${unrecorded.id}`)?.hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("focuses tab content when deleting the last endpoint removes the section", async () => {
    await mount("/profile?settings=ai", { oauthConnections: [], deliveryEndpoints: [unrecorded] });
    await click(byTestId(`delivery-endpoint-delete-${unrecorded.id}`));
    await beat();
    aiSend = holdNextSend(() => {
      aiEndpoints = [];
    });
    await pressFocused(`delivery-endpoint-delete-confirm-${unrecorded.id}`);
    await answerHeld();
    expect(byTestId("ai-delivery-endpoints")).toBeNull();
    const panel = byTestId("settings-tab-panel-ai")?.closest("[role='tabpanel']");
    expect(panel).not.toBeNull();
    expect(document.activeElement).toBe(panel);
  });
});

describe("settings modal focus and progress on calendar disconnection", () => {
  const first = {
    id: "44444444-4444-4444-8444-444444444444",
    email: "a@example.com",
    invalid: false,
  };
  const second = {
    id: "55555555-5555-4555-8555-555555555555",
    email: "b@example.com",
    invalid: false,
  };

  it("spins only the focused action, disables peers, ignores duplicates and focuses the section after removing one of two accounts", async () => {
    await mount("/profile?settings=connections", { calendar: [first, second] });
    connectionsSend = holdNextSend(() => {
      calendarNow = { configured: true, connections: [second] };
    });
    const hand = await pressFocused(`calendar-disconnect-${first.id}`);
    expect(spinning(hand)).toBe(true);
    expect(document.activeElement).toBe(hand);
    expect(outOfReach(byTestId(`calendar-disconnect-${second.id}`))).toBe(true);
    await click(hand);
    expect(connectionSends).toBe(1);

    await answerHeld();
    expect(connectionSends).toBe(1);
    expect(hand.isConnected).toBe(false);
    const section = byTestId("connections-calendar-group");
    expect(section?.getAttribute("aria-labelledby")).toBe(section?.querySelector("h2")?.id);
    expect(section?.querySelector("h2")?.textContent).toBe("カレンダー");
    expect(section?.className.split(" ")).toContain("outline-none");
    expect(document.activeElement).toBe(section);
    expect(byTestId(`calendar-disconnect-${second.id}`)?.hasAttribute("disabled")).toBe(false);
  });

  it("focuses the remaining section instead of the Google connection action after removing the last account", async () => {
    await mount("/profile?settings=connections", { calendar: [first] });
    connectionsSend = holdNextSend(() => {
      calendarNow = { configured: true, connections: [] };
    });
    await pressFocused(`calendar-disconnect-${first.id}`);
    await answerHeld();
    expect(byTestId("calendar-connect")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("connections-calendar-group"));
  });

  it("stops spinning and keeps focus on the action after refusal", async () => {
    await mount("/profile?settings=connections", { calendar: [first, second] });
    connectionsSend = holdNextSend();
    const hand = await pressFocused(`calendar-disconnect-${first.id}`);
    expect(spinning(hand)).toBe(true);
    await answerHeld(data({ error: "Could not disconnect." }, { status: 400 }));
    expect(byTestId("calendar-disconnect-error")).not.toBeNull();
    expect(hand.isConnected).toBe(true);
    expect(hand.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(hand);
  });
});

describe("settings modal layout and stable tab switching", () => {
  it("uses the approved fixed dimensions without sm:flex-initial", async () => {
    await mount("/profile?settings=notifications");
    const card = byTestId("settings-modal")?.firstElementChild as HTMLElement | null;
    expect(card).not.toBeNull();
    // jsdom cannot measure layout; the class contract carries R2 here and
    // the real geometry is pinned by VRT + the walkthrough.
    expect(card?.className).toContain("sm:max-w-4xl");
    expect(card?.className).toContain("sm:h-(--spacing-settings-modal)");
    expect(card?.className).toContain("sm:flex-none");
    expect(card?.className).not.toContain("sm:flex-initial");
    // Below sm the width is vw-based: the gutter-shrunk fixed containing
    // block must not narrow the full-screen face (w-screen, not w-full).
    expect(card?.className).toContain("w-screen");
    expect(card?.className).toContain("sm:w-full");
  });

  it("uses vertical aria-orientation and the rail variant for the desktop tablist", async () => {
    // jsdom has no matchMedia — the hook falls back to the desktop face.
    await mount("/profile?settings=notifications");
    const tablist = document.querySelector("[role='tablist']");
    expect(tablist?.getAttribute("aria-orientation")).toBe("vertical");
    expect(tablist?.className).toContain("sm:flex-col");
    expect(tablist?.className).toContain("sm:bg-surface-2");
    expect(byTestId("settings-tab-notifications")?.className).toContain(
      "sm:data-[state=active]:bg-wire-tint",
    );
  });

  it("loads seven tabs including /api/settings-ai and /api/settings-drafting in parallel on open and reuses data on revisit", async () => {
    await mount("/profile?panel=x");
    expect(loaderCalls.notifications).toBe(0);
    expect(loaderCalls.account).toBe(0);
    expect(loaderCalls.ai).toBe(0);
    expect(loaderCalls.drafting).toBe(0);
    await click(byTestId("open-settings"));
    // Parallel prefetch on open (R4): every account read fires once.
    expect(loaderCalls).toMatchObject({
      account: 1,
      notifications: 1,
      connections: 1,
      ai: 1,
      drafting: 1,
      security: 1,
      data: 1,
    });
    // Visiting and revisiting tabs never refetches (keep-mounted fetchers).
    for (const tab of [
      "account",
      "notifications",
      "connections",
      "ai",
      "coordinator",
      "security",
      "data",
      "notifications",
      "ai",
      "coordinator",
      "account",
      "data",
    ]) {
      await pressTab(byTestId(`settings-tab-${tab}`));
    }
    expect(loaderCalls).toMatchObject({
      account: 1,
      notifications: 1,
      connections: 1,
      ai: 1,
      drafting: 1,
      security: 1,
      data: 1,
    });
  });

  it("shows skeletons until content arrives without a blank state", async () => {
    await mount("/profile?settings=notifications", { deferNotifications: true });
    // The pending read shows the neutral skeleton inside the panel.
    expect(byTestId("settings-skeleton-notifications")).not.toBeNull();
    expect(byTestId("notifications-table")).toBeNull();
    // Other prefetched tabs already carry content (hidden but mounted).
    expect(byTestId("settings-tab-panel-connections")).not.toBeNull();
    await act(async () => {
      releaseNotifications?.();
    });
    expect(byTestId("settings-skeleton-notifications")).toBeNull();
    expect(byTestId("notifications-table")).not.toBeNull();
  });

  it("reloads on reopening with cache limited to the modal lifetime", async () => {
    await mount("/profile?panel=x");
    await click(byTestId("open-settings"));
    expect(loaderCalls.notifications).toBe(1);
    const modal = byTestId("settings-modal");
    if (modal === null) throw new Error("modal missing");
    await key(modal, "Escape");
    await click(byTestId("open-settings"));
    expect(loaderCalls.notifications).toBe(2);
    expect(loaderCalls.data).toBe(2);
  });

  it("disarms confirmation on tab departure so one Escape closes the modal", async () => {
    await mount("/profile?settings=ai");
    await click(byTestId("revoke-start-oauth-client-1"));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    // Leaving the tab disarms the abandoned confirm (keep-mounted panels
    // must not hide an armed one where it would swallow the next Escape).
    await pressTab(byTestId("settings-tab-notifications"));
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    const modal = byTestId("settings-modal");
    if (modal === null) throw new Error("modal missing");
    await key(modal, "Escape");
    expect(byTestId("settings-modal")).toBeNull();
  });

  it("avoids rerunning underlying route loaders for settings-only opens, closures and switches", async () => {
    await mount("/profile?panel=x");
    expect(loaderCalls.host).toBe(1);
    await click(byTestId("open-settings"));
    await pressTab(byTestId("settings-tab-data"));
    await pressTab(byTestId("settings-tab-security"));
    const modal = byTestId("settings-modal");
    if (modal === null) throw new Error("modal missing");
    await key(modal, "Escape");
    // Open (push), two switches (replace), close (replace): zero re-runs.
    expect(loaderCalls.host).toBe(1);
    // The veto is scoped to `?settings=`: any other search change keeps the
    // router default and revalidates the page.
    await act(async () => {
      void router.navigate("/profile?panel=y");
    });
    expect(loaderCalls.host).toBe(2);
  });
});

describe("settings modal account avatar block", () => {
  it("shows only identity information without avatar controls when storage is unavailable", async () => {
    await mount("/profile?settings=account");
    expect(byTestId("settings-tab-panel-account")).not.toBeNull();
    expect(byTestId("account-email")?.textContent).toBe("cand@example.com");
    expect(byTestId("avatar-settings")).toBeNull();
    expect(byTestId("avatar-change")).toBeNull();
  });

  it("closes only the nested crop dialog on Escape", async () => {
    // jsdom decodes no images: stub the picker's object-URL + Image seam so
    // the crop dialog opens from a real file-input change.
    const RealImage = globalThis.Image;
    class FakeImage {
      naturalWidth = 1024;
      naturalHeight = 768;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      set src(_value: string) {
        this.onload?.();
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;
    const createObjectURL = vi.fn(() => "blob:avatar-crop-test");
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    try {
      await mount("/profile?settings=account", { avatarStorageConfigured: true });
      expect(byTestId("avatar-settings")).not.toBeNull();
      const fileInput = byTestId("avatar-file");
      if (!(fileInput instanceof HTMLInputElement)) throw new Error("file input missing");
      Object.defineProperty(fileInput, "files", {
        value: [new File(["png"], "avatar.png", { type: "image/png" })],
        configurable: true,
      });
      await act(async () => {
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      });
      const viewport = byTestId("avatar-crop-viewport");
      expect(viewport).not.toBeNull();
      if (viewport === null) throw new Error("viewport missing");
      // Escape peels ONE layer: the nested crop dialog closes, the modal stays.
      await key(viewport, "Escape");
      expect(byTestId("avatar-crop-viewport")).toBeNull();
      expect(byTestId("settings-modal")).not.toBeNull();
      expect(revokeObjectURL).toHaveBeenCalledWith("blob:avatar-crop-test");
      // The next Escape closes the modal itself.
      const modal = settingsModal();
      await key(modal, "Escape");
      expect(byTestId("settings-modal")).toBeNull();
    } finally {
      globalThis.Image = RealImage;
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    }
  });

  it("disarms portaled deletion confirmation on tab departure so one Escape closes the modal", async () => {
    await mount("/profile?settings=account", {
      avatarStorageConfigured: true,
      avatarUrl: "https://signed.example/avatars/p/avatar.jpg",
    });
    // The shell-identity presign renders as the block's image.
    expect(byTestId("avatar-settings-image")?.getAttribute("src")).toBe(
      "https://signed.example/avatars/p/avatar.jpg",
    );
    await click(byTestId("avatar-delete-open"));
    expect(byTestId("avatar-delete-confirm")).not.toBeNull();
    // Leaving the tab disarms the portal confirm — hidden panels must never
    // keep an armed face floating over the next tab.
    await pressTab(byTestId("settings-tab-data"));
    expect(byTestId("avatar-delete-confirm")).toBeNull();
    const modal = byTestId("settings-modal");
    if (modal === null) throw new Error("modal missing");
    await key(modal, "Escape");
    expect(byTestId("settings-modal")).toBeNull();
  });
});

describe("settings modal AI coordinator tab", () => {
  it("opens ?settings=coordinator after ai with the ledger followed by two fields using personal and default copy", async () => {
    await mount("/profile?settings=coordinator");
    expect(byTestId("settings-modal")).not.toBeNull();
    const tabs = [...document.querySelectorAll("[data-testid^='settings-tab-']")]
      .map((el) => el.getAttribute("data-testid"))
      .filter((id): id is string => id !== null && !id.startsWith("settings-tab-panel-"));
    expect(tabs.indexOf("settings-tab-coordinator")).toBe(tabs.indexOf("settings-tab-ai") + 1);
    expect(tabs).not.toContain("settings-tab-drafting");
    expect(byTestId("settings-tab-coordinator")?.textContent).toBe("AIコーディネーター");
    const panel = byTestId("settings-tab-panel-coordinator");
    expect(panel?.closest("[hidden]")).toBeNull();
    // The ledger stands above the drafting sections inside this one panel,
    // each under its own h2 (D-160).
    const ledger = panel?.querySelector("[data-testid='delegation-ledger']");
    const drafting = panel?.querySelector("[data-testid='drafting-settings']");
    expect(ledger).not.toBeNull();
    expect(drafting).not.toBeNull();
    expect(
      ledger !== null && ledger !== undefined && drafting !== null && drafting !== undefined
        ? ledger.compareDocumentPosition(drafting) & Node.DOCUMENT_POSITION_FOLLOWING
        : 0,
    ).not.toBe(0);
    // The reply assistance setting stands between them, off for a person who never consented (ADR-0281).
    expect([...(panel?.querySelectorAll("h2") ?? [])].map((h) => h.textContent)).toEqual([
      "AIコーディネーターに任せること",
      "返信の下書き",
      "下書きの書き方",
    ]);
    expect(panel?.querySelector("[data-testid='reply-assist-state']")?.textContent).toBe(
      "用意しない",
    );
    const match = byTestId("drafting-match") as HTMLTextAreaElement;
    const outreach = byTestId("drafting-outreach") as HTMLTextAreaElement;
    expect(match.value).toBe("Use a polite tone and mention one goal after joining.");
    expect(outreach.value).toBe("Write as the person reaching out. Use at most three sentences.");
  });

  it("opens the coordinator tab through the legacy ?settings=drafting alias", async () => {
    await mount("/profile?settings=drafting");
    expect(byTestId("settings-modal")).not.toBeNull();
    expect(byTestId("settings-tab-panel-coordinator")?.closest("[hidden]")).toBeNull();
    expect(byTestId("settings-tab-coordinator")?.getAttribute("aria-selected")).toBe("true");
  });

  it("posts _action=save, moment and instruction with a toast and preserves the text", async () => {
    await mount("/profile?settings=coordinator");
    const match = byTestId("drafting-match") as HTMLTextAreaElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
      setter?.call(match, "Ask about one thing in the interview.");
      match.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await click(byTestId("drafting-save-match"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(draftingSaves).toEqual([
      { moment: "match", instruction: "Ask about one thing in the interview." },
    ]);
    expect((byTestId("drafting-match") as HTMLTextAreaElement).value).toBe(
      "Ask about one thing in the interview.",
    );
    expect(byTestId("toast")?.textContent).toContain("保存しました。");
    // The other section posted nothing.
    expect(draftingSaves.some((save) => save.moment === "outreach")).toBe(false);
  });

  it("restores default text and focuses the field without submitting", async () => {
    await mount("/profile?settings=coordinator");
    await click(byTestId("drafting-reset-match"));
    const match = byTestId("drafting-match") as HTMLTextAreaElement;
    expect(match.value).toBe(
      "Write as the recipient of a job suggestion. Use at most three sentences. Avoid pitching.",
    );
    expect(document.activeElement).toBe(match);
    expect(draftingSaves).toEqual([]);
    expect(loaderCalls.drafting).toBe(1);
  });

  it("clears a refusal banner on reset and shows later refusals", async () => {
    await mount("/profile?settings=coordinator");
    const fill = async (text: string) => {
      const match = byTestId("drafting-match") as HTMLTextAreaElement;
      await act(async () => {
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        setter?.call(match, text);
        match.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    const save = async () => {
      await click(byTestId("drafting-save-match"));
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    };
    await fill("   ");
    await save();
    expect(byTestId("drafting-error-match")?.textContent).toContain("Could not save instructions.");
    expect(draftingSaves).toEqual([]);
    // The refusal was about the replaced text: the reset takes it down.
    await click(byTestId("drafting-reset-match"));
    expect(byTestId("drafting-error-match")).toBeNull();
    expect((byTestId("drafting-match") as HTMLTextAreaElement).value).toBe(
      "Write as the recipient of a job suggestion. Use at most three sentences. Avoid pitching.",
    );
    // A later refusal raises its own Banner again — the dismissal is not sticky.
    await fill("   ");
    await save();
    expect(byTestId("drafting-error-match")).not.toBeNull();
    // The other section never showed one.
    expect(byTestId("drafting-error-outreach")).toBeNull();
  });
});

describe("settings modal tab network failures (D-295)", () => {
  const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";
  const TABS = [
    "account",
    "notifications",
    "connections",
    "ai",
    "coordinator",
    "security",
    "data",
  ] as const;
  const WIRES: Wire[] = [
    "account",
    "notifications",
    "connections",
    "ai",
    "drafting",
    "security",
    "data",
  ];
  /** Each tab with a wire it reads, and the other tab that reads the same wire. */
  const CASES: { tab: (typeof TABS)[number]; cut: Wire; shares?: (typeof TABS)[number] }[] = [
    { tab: "account", cut: "account" },
    { tab: "notifications", cut: "notifications" },
    { tab: "connections", cut: "connections" },
    { tab: "ai", cut: "ai", shares: "coordinator" },
    { tab: "coordinator", cut: "drafting" },
    { tab: "coordinator", cut: "ai", shares: "ai" },
    { tab: "security", cut: "security" },
    { tab: "data", cut: "data" },
  ];
  const panelOf = (tab: string): HTMLElement => {
    const panel = byTestId(`settings-tab-panel-${tab}`)?.closest<HTMLElement>("[role='tabpanel']");
    if (panel === null || panel === undefined) throw new Error(`${tab} panel missing`);
    return panel;
  };
  const settleReads = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  it("covers all seven tabs and seven data sources", () => {
    expect([...new Set(CASES.map((row) => row.tab))]).toEqual([...TABS]);
    expect([...new Set(CASES.map((row) => row.cut))].sort()).toEqual([...WIRES].sort());
  });

  for (const { tab, cut, shares } of CASES) {
    it(`${tab} (${cut} unavailable): replaces the skeleton with one banner, preserves other tabs and retries only that source before focusing the panel`, async () => {
      await mount(`/profile?settings=${tab}`, { cut: [cut] });
      await settleReads();

      const banner = byTestId(`settings-read-failed-${tab}`);
      expect(banner?.getAttribute("role")).toBe("alert");
      expect(banner?.textContent).toContain(READ_FAILED);
      expect(byTestId(`settings-read-failed-${tab}-retry`)?.textContent).toBe("もう一度読み込む");
      expect(panelOf(tab).querySelectorAll("[role='alert']")).toHaveLength(1);
      expect(byTestId(`settings-skeleton-${tab}`)).toBeNull();
      expect(byTestId("settings-modal")).not.toBeNull();
      expect(byTestId(`settings-tab-${tab}`)?.getAttribute("aria-selected")).toBe("true");
      for (const other of TABS) {
        if (other === tab) continue;
        expect(byTestId(`settings-skeleton-${other}`), other).toBeNull();
        if (other === shares) {
          // The same wire's other tab says it too, in its own hidden panel.
          expect(byTestId(`settings-read-failed-${other}`), other).not.toBeNull();
          expect(panelOf(other).hidden, other).toBe(true);
        } else {
          expect(byTestId(`settings-read-failed-${other}`), other).toBeNull();
          expect(panelOf(other).textContent, other).not.toBe("");
        }
      }
      for (const wire of WIRES) expect(loaderCalls[wire], wire).toBe(1);

      cutWires.clear();
      // A keyboard press: the hand has the focus when it is pressed.
      byTestId(`settings-read-failed-${tab}-retry`)?.focus();
      await click(byTestId(`settings-read-failed-${tab}-retry`));
      await settleReads();

      for (const each of TABS) {
        expect(byTestId(`settings-read-failed-${each}`), each).toBeNull();
        expect(byTestId(`settings-skeleton-${each}`), each).toBeNull();
        expect(panelOf(each).textContent, each).not.toBe("");
      }
      expect(document.activeElement).toBe(panelOf(tab));
      for (const wire of WIRES) expect(loaderCalls[wire], wire).toBe(wire === cut ? 2 : 1);
      expect(byTestId("settings-modal")).not.toBeNull();
    });
  }

  it("shows one banner and retries both coordinator requests when both fail", async () => {
    await mount("/profile?settings=coordinator", { cut: ["ai", "drafting"] });
    await settleReads();
    expect(panelOf("coordinator").querySelectorAll("[role='alert']")).toHaveLength(1);
    expect(byTestId("settings-skeleton-coordinator")).toBeNull();

    cutWires.clear();
    await click(byTestId("settings-read-failed-coordinator-retry"));
    await settleReads();
    expect(byTestId("settings-read-failed-coordinator")).toBeNull();
    expect(byTestId("delegation-ledger")).not.toBeNull();
    expect(byTestId("drafting-settings")).not.toBeNull();
    expect(loaderCalls).toMatchObject({ ai: 2, drafting: 2, account: 1, security: 1 });
  });

  it("preserves draft input under a banner after a later refresh fails", async () => {
    await mount("/profile?settings=coordinator");
    await settleReads();
    const match = byTestId("drafting-match") as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(match, "Draft instruction");
      match.dispatchEvent(new Event("input", { bubbles: true }));
    });

    cutWires.add("drafting");
    await act(async () => {
      await router.revalidate();
    });
    await settleReads();

    const banner = byTestId("settings-read-failed-coordinator");
    expect(banner?.textContent).toContain(READ_FAILED);
    expect(byTestId("drafting-match")).toBe(match);
    expect(match.value).toBe("Draft instruction");
    expect(byTestId("delegation-ledger")).not.toBeNull();
    if (banner === null) throw new Error("banner missing");
    expect(banner.compareDocumentPosition(match) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(byTestId("settings-skeleton-coordinator")).toBeNull();
  });
});
