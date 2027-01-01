// @vitest-environment jsdom
import { STAFF_NOTIFICATION_PREFERENCE_KINDS } from "@matchwire/schema";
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
import type { ConnectProduct } from "../connect-card";
import { byTestId } from "../kept-read.test-helper";
import { settingsHref } from "../settings-params";
import { StaffSettingsModal, type StaffSettingsShellIdentity } from "./staff-settings-modal";

const moduleTabs = vi.hoisted(() => ({
  tabs: [] as { seat: string; tab: string; label: string; testId: string }[],
  components: {} as Record<string, unknown>,
}));
vi.mock("../../edition-web-tab-table", () => ({
  get editionWebTabs() {
    return moduleTabs.tabs;
  },
}));
vi.mock("../../edition-web-tab-components", () => ({
  get editionWebTabComponents() {
    return moduleTabs.components;
  },
}));

/** A fake panel for the module's tab: one paragraph, no props. */
function TestEeTab() {
  return <p data-testid="test-ee-tab-panel">test-ee</p>;
}

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let identityFixture: StaffSettingsShellIdentity;

/** A staff page stand-in: the menu trigger, the staff settings door, the modal. */
function Host() {
  const location = useLocation();
  const search = new URLSearchParams(location.search);
  const triggerRef = useRef<HTMLButtonElement>(null);
  return (
    <main>
      <button ref={triggerRef} type="button" data-testid="menu-trigger">
        menu
      </button>
      {/* The staff menu door: push, landing on the account tab. */}
      <Link
        to={settingsHref(location.pathname, search, "account")}
        preventScrollReset
        data-testid="open-settings"
      >
        Settings
      </Link>
      <StaffSettingsModal returnFocusRef={triggerRef} identity={identityFixture} />
    </main>
  );
}

let aiLocale: string | null;
/** Loader run counters: prefetch-once and the underlay veto. */
let loaderCalls: Record<
  "host" | "security" | "account" | "data" | "notifications" | "connections" | "ai",
  number
>;
/** Resolves the deferred security read (the skeleton test). */
let releaseSecurity: (() => void) | null;
/** The wires whose next reads drop like a cut line (D-295); none unless a test adds them. */
const cutWires = new Set<Exclude<keyof typeof loaderCalls, "host">>();
/** What the real routes' `clientLoader` answers for a read that never reached the server. */
const cutRead = () =>
  guardRead(async () => {
    throw new TypeError("Failed to fetch");
  });

interface ConnectionsStub {
  isEvaluator: boolean;
  calendar: {
    configured: boolean;
    connections: { id: string; email: string; invalid: boolean }[];
  };
  connectors: {
    provider: "google_drive" | "notion";
    connection: { accountLabel: string; invalid: boolean } | null;
  }[];
}

/** The pending answer of the next connections or ai send, when a test holds it open. */
let pendingSend: Promise<unknown> | null = null;
let connectionSends = 0;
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

const CALENDAR_CONNECTION_ID = "44444444-4444-4444-8444-444444444444";

interface AiStub {
  mcpUrl: string | null;
  docsUrls: Record<ConnectProduct, string | null>;
  oauthConnections: {
    clientId: string;
    clientName: string | null;
    connectedAt: string;
    permissions: string[];
    usable: string[] | null;
  }[];
}

const defaultAi = (): AiStub => ({
  mcpUrl: "https://backend.example/mcp/org",
  docsUrls: { claude: null, codex: null },
  oauthConnections: [
    // Display-only stamp (unit lane): the row date renders, never expires.
    {
      clientId: "client-1",
      clientName: "Claude for Hoshino",
      connectedAt: "2026-06-02T00:00:00.000Z",
      permissions: ["View jobs"],
      usable: null,
    },
  ],
});

/** The default member payload: calendar configured+connected, both providers configured. */
const memberConnections = (): ConnectionsStub => ({
  isEvaluator: false,
  calendar: {
    configured: true,
    connections: [{ id: CALENDAR_CONNECTION_ID, email: "staff@example.com", invalid: false }],
  },
  connectors: [
    {
      provider: "google_drive",
      connection: { accountLabel: "recruit@example.com", invalid: false },
    },
    { provider: "notion", connection: null },
  ],
});

async function mount(
  initialEntry: string,
  options: {
    twoFactorEnabled?: boolean;
    twoFactorRequired?: boolean;
    hasCredential?: boolean;
    passkeys?: { id: string; name: string | null; createdAt: string | null }[];
    deferSecurity?: boolean;
    avatarStorageConfigured?: boolean;
    avatarUrl?: string | null;
    timeZone?: string | null;
    orgOnly?: boolean;
    eraseRefusal?: "last_admin";
    eraseRefusalOrgs?: string[];
    connections?: ConnectionsStub;
    ai?: AiStub;
    /** Wires whose reads drop like a cut line until a test clears `cutWires`. */
    cut?: (typeof ALL_TABS)[number][];
  } = {},
): Promise<void> {
  aiLocale = null;
  loaderCalls = {
    host: 0,
    security: 0,
    account: 0,
    data: 0,
    notifications: 0,
    connections: 0,
    ai: 0,
  };
  releaseSecurity = null;
  pendingSend = null;
  connectionSends = 0;
  heldSend = null;
  cutWires.clear();
  for (const wire of options.cut ?? []) cutWires.add(wire);
  identityFixture = { name: "Hana Staff", avatarUrl: options.avatarUrl ?? null };
  const securityData = {
    twoFactorEnabled: options.twoFactorEnabled ?? false,
    twoFactorRequired: options.twoFactorRequired ?? false,
    hasCredential: options.hasCredential ?? true,
    twoFactorStartAsksPassword: true,
    backupCodesRemaining: null,
    passkeys: options.passkeys ?? [],
  };
  const accountData = {
    email: "staff@example.com",
    avatarStorageConfigured: options.avatarStorageConfigured ?? false,
    timeZone: options.timeZone ?? null,
    name: "Hana Staff",
  };
  const dataData = {
    name: "Hana Staff",
    orgOnly: options.orgOnly ?? true,
    connections: { ending: [], staying: [] },
  };
  const notificationsData = {
    rows: STAFF_NOTIFICATION_PREFERENCE_KINDS,
    preferences: Object.fromEntries(
      STAFF_NOTIFICATION_PREFERENCE_KINDS.map((kind) => [kind, { email: true, push: true }]),
    ),
    addedRows: [],
    emailConfigured: true,
    pushConfigured: false,
    vapidPublicKey: null,
    subscriptions: [],
  };
  router = createMemoryRouter(
    [
      {
        path: "/company",
        Component: Host,
        // The underlay page: its loader must NOT re-run on `?settings=`-only
        // moves — staff-shell children export the shared veto,
        // exactly like the app's distribution.
        loader: () => {
          loaderCalls.host += 1;
          return null;
        },
        shouldRevalidate: shouldRevalidateIgnoringSettings,
      },
      {
        // The security tab's wire, stubbed: the modal reads it through the
        // keyed fetcher exactly as it reads the real resource route.
        path: "/api/org-settings-security",
        loader: () => {
          loaderCalls.security += 1;
          if (cutWires.has("security")) return cutRead();
          if (options.deferSecurity === true) {
            return new Promise((resolve) => {
              releaseSecurity = () => resolve(securityData);
            });
          }
          return securityData;
        },
        action: async ({ request }) => {
          const form = await request.formData();
          const intent = String(form.get("intent") ?? "");
          if (intent === "enable-2fa") {
            return { totpUri: "otpauth://totp/matchwire:staff?secret=STUBSECRET&issuer=matchwire" };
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
        path: "/api/org-settings-account",
        loader: () => {
          loaderCalls.account += 1;
          if (cutWires.has("account")) return cutRead();
          return accountData;
        },
        action: () => ({ ok: true }),
      },
      {
        path: "/api/org-settings-notifications",
        loader: () => {
          loaderCalls.notifications += 1;
          if (cutWires.has("notifications")) return cutRead();
          return notificationsData;
        },
        action: () => ({ ok: true }),
      },
      {
        path: "/api/org-settings-connections",
        loader: () => {
          loaderCalls.connections += 1;
          if (cutWires.has("connections")) return cutRead();
          return options.connections ?? memberConnections();
        },
        action: () => {
          connectionSends += 1;
          return pendingSend ?? { ok: true };
        },
      },
      {
        path: "/api/org-settings-ai",
        loader: ({ request }) => {
          aiLocale = new URL(request.url).searchParams.get("locale");
          loaderCalls.ai += 1;
          if (cutWires.has("ai")) return cutRead();
          return options.ai ?? defaultAi();
        },
        action: () => pendingSend ?? { ok: true },
      },
      {
        path: "/api/org-settings-data",
        loader: () => {
          loaderCalls.data += 1;
          if (cutWires.has("data")) return cutRead();
          return dataData;
        },
        action: async ({ request }) => {
          if (options.eraseRefusal === undefined) return redirect("/org/signin");
          const verb = (await request.formData()).get("_action");
          return verb === "erase-person"
            ? { refused: options.eraseRefusal, orgs: options.eraseRefusalOrgs ?? [] }
            : { refused: options.eraseRefusal };
        },
      },
      {
        path: "/org/signin",
        Component: () => <div data-testid="org-signin-page" />,
      },
      {
        path: "/org/members",
        Component: () => <div data-testid="org-members-page" />,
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
});

/** True when `later` comes after `earlier` in document order. */
const follows = (earlier: Node, later: Node): boolean =>
  (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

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

const ALL_TABS = ["account", "notifications", "connections", "ai", "security", "data"] as const;

/** The rail's divider: exactly one, aria-hidden decoration, immediately before `tab`. */
function expectDividerBefore(tab: string) {
  const dividers = document.querySelectorAll("[data-testid='settings-tab-divider']");
  expect(dividers).toHaveLength(1);
  const divider = dividers[0] as HTMLElement;
  expect(divider.getAttribute("aria-hidden")).toBe("true");
  expect(divider.nextElementSibling).toBe(byTestId(tab));
}

function expectNoDivider() {
  expect(document.querySelectorAll("[data-testid='settings-tab-divider']")).toHaveLength(0);
}

describe("staff settings modal URL-controlled opening and closing (AC1)", () => {
  it("pushes ?settings=account without changing the pathname and renders all six core tabs", async () => {
    await mount("/company?panel=x");
    expect(byTestId("settings-modal")).toBeNull();
    await click(byTestId("open-settings"));
    expect(router.state.historyAction).toBe("PUSH");
    expect(router.state.location.pathname).toBe("/company");
    const params = new URLSearchParams(router.state.location.search);
    expect(params.get("settings")).toBe("account");
    expect(params.get("panel")).toBe("x");
    expect(byTestId("settings-modal")).not.toBeNull();
    for (const tab of ALL_TABS) {
      expect(byTestId(`settings-tab-${tab}`), tab).not.toBeNull();
    }
    expect(byTestId("settings-tab-general")).toBeNull();
    expect(byTestId("settings-tab-panel-account")).not.toBeNull();
    expect(byTestId("settings-tab-panel-account")?.closest("[hidden]")).toBeNull();
    expectNoDivider();
    expect(byTestId("settings-tab-developer")).toBeNull();
  });

  it("shares the candidate wide layout and vertical rail from sm upward", async () => {
    await mount("/company?settings=security");
    // jsdom cannot measure layout; the class contract pins the shared vessel
    // (the literals mirror settings-modal.interaction.test.tsx — one frame,
    // two realms) and the real geometry is pinned by VRT.
    const card = byTestId("settings-modal")?.firstElementChild as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card?.className).toContain("sm:max-w-4xl");
    expect(card?.className).toContain("sm:h-(--spacing-settings-modal)");
    expect(card?.className).toContain("sm:flex-none");
    expect(card?.className).not.toContain("sm:flex-initial");
    // Below sm the width is vw-based: the gutter-shrunk fixed containing
    // block must not narrow the full-screen face (w-screen, not w-full).
    expect(card?.className).toContain("w-screen");
    expect(card?.className).toContain("sm:w-full");
    const tablist = document.querySelector("[role='tablist']");
    expect(tablist?.getAttribute("aria-orientation")).toBe("vertical");
    expect(tablist?.className).toContain("sm:flex-col");
    expect(tablist?.className).toContain("sm:bg-surface-2");
  });

  it("removes only settings via replace on Escape and restores trigger focus", async () => {
    await mount("/company?panel=x");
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
    await mount("/company?settings=security");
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

  it("removes invalid values via replace while staying closed and preserving other parameters", async () => {
    await mount("/company?settings=bogus&panel=x");
    expect(byTestId("settings-modal")).toBeNull();
    const params = new URLSearchParams(router.state.location.search);
    expect(router.state.historyAction).toBe("REPLACE");
    expect(params.get("settings")).toBeNull();
    expect(params.get("panel")).toBe("x");
  });

  it("replaces the parameter on tab switch and hides inactive tabs without unmounting", async () => {
    await mount("/company?settings=security");
    expect(byTestId("settings-tab-panel-security")?.closest("[hidden]")).toBeNull();
    await pressTab(byTestId("settings-tab-account"));
    expect(router.state.historyAction).toBe("REPLACE");
    expect(new URLSearchParams(router.state.location.search).get("settings")).toBe("account");
    const security = byTestId("settings-tab-panel-security");
    expect(security).not.toBeNull();
    expect(security?.closest("[hidden]")).not.toBeNull();
    expect(byTestId("settings-tab-panel-account")?.closest("[hidden]")).toBeNull();
  });
});

describe("staff settings modal document title", () => {
  it("updates the settings title with the active tab and restores the original title on close", async () => {
    document.title = "Jobs — matchwire";
    await mount("/company");
    await click(byTestId("open-settings"));
    expect(document.title).toBe("設定 — アカウント — matchwire");
    await pressTab(byTestId("settings-tab-security"));
    expect(document.title).toBe("設定 — セキュリティ — matchwire");
    await key(settingsModal(), "Escape");
    expect(byTestId("settings-modal")).toBeNull();
    expect(document.title).toBe("Jobs — matchwire");
  });

  it("preserves a page title changed independently before closing", async () => {
    document.title = "Jobs — matchwire";
    await mount("/company?settings=account");
    expect(document.title).toBe("設定 — アカウント — matchwire");
    // A navigation's <Meta> wrote the next page's title while the modal was open.
    document.title = "Candidates — matchwire";
    await key(settingsModal(), "Escape");
    expect(document.title).toBe("Candidates — matchwire");
  });
});

/** The six wire counters, asserted together (no placeholders — AC2). */
const WIRES = ["account", "notifications", "connections", "ai", "security", "data"] as const;

function settingsModal() {
  const modal = byTestId("settings-modal");
  if (modal === null) throw new Error("modal missing");
  return modal;
}

function confirmCancel() {
  const cancel = document.querySelector<HTMLElement>("[data-confirm-cancel]");
  if (cancel === null) throw new Error("cancel missing");
  return cancel;
}

describe("staff settings modal reads across six live tabs (AC2/AC8)", () => {
  it("renders all six tabs with one initial request per source", async () => {
    await mount("/company?settings=account");
    for (const tab of ALL_TABS) {
      await pressTab(byTestId(`settings-tab-${tab}`));
    }
    // Representative real bodies at both ends of the rail.
    await pressTab(byTestId("settings-tab-notifications"));
    expect(byTestId("notifications-table")).not.toBeNull();
    await pressTab(byTestId("settings-tab-ai"));
    expect(byTestId("ai-connect-guide")).not.toBeNull();
    // Six wires, prefetched once on open; the tab walk refetched nothing.
    for (const wire of WIRES) {
      expect(loaderCalls[wire], wire).toBe(1);
    }
  });

  it("loads each tab once per opening without refetching on revisit and refreshes on reopening", async () => {
    await mount("/company?panel=x");
    for (const wire of WIRES) {
      expect(loaderCalls[wire], wire).toBe(0);
    }
    await click(byTestId("open-settings"));
    for (const wire of WIRES) {
      expect(loaderCalls[wire], wire).toBe(1);
    }
    // Visiting and revisiting tabs never refetches (keep-mounted fetchers).
    for (const tab of [...ALL_TABS, "ai", "connections", "account"] as const) {
      await pressTab(byTestId(`settings-tab-${tab}`));
    }
    for (const wire of WIRES) {
      expect(loaderCalls[wire], wire).toBe(1);
    }
    const modal = settingsModal();
    await key(modal, "Escape");
    await click(byTestId("open-settings"));
    for (const wire of WIRES) {
      expect(loaderCalls[wire], wire).toBe(2);
    }
  });

  it("shows the security skeleton until the form arrives without a blank state", async () => {
    await mount("/company?settings=security", { deferSecurity: true });
    expect(byTestId("settings-skeleton-security")).not.toBeNull();
    expect(byTestId("security-password-current")).toBeNull();
    await act(async () => {
      releaseSecurity?.();
    });
    expect(byTestId("settings-skeleton-security")).toBeNull();
    expect(byTestId("security-password-current")).not.toBeNull();
    // No confirm retype: the candidate tab's exact face (one experience
    // across realms) — the retype lives only on /org/onboarding.
    expect(byTestId("security-password-confirm")).toBeNull();
  });

  it("disarms passkey deletion confirmation on one Escape or tab departure", async () => {
    const PASSKEY_ID = "33333333-3333-4333-8333-333333333333";
    await mount("/company?settings=security", {
      passkeys: [{ id: PASSKEY_ID, name: "MacBook Touch ID", createdAt: null }],
    });
    expect(byTestId("passkey-empty")).toBeNull();
    expect(byTestId("passkey-list")?.textContent).toContain("MacBook Touch ID");
    const passkeyRow = byTestId(`passkey-delete-${PASSKEY_ID}`)?.closest("li");
    expect(passkeyRow?.className.split(" ")).toContain("flex-wrap");
    expect(passkeyRow?.firstElementChild?.className.split(" ")).toContain("flex-1");
    await click(byTestId(`passkey-delete-${PASSKEY_ID}`));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    // The open strip takes the row's next line at full width instead of
    // squeezing the row's text (docs/design/README.md §8).
    expect(passkeyRow?.querySelector("[data-confirm-armed]")?.className.split(" ")).toContain(
      "w-full",
    );
    const modal = settingsModal();
    // Escape dispatched from the armed face: the Confirm disarms, the modal stays.
    const cancel = confirmCancel();
    await key(cancel, "Escape");
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    expect(byTestId("settings-modal")).not.toBeNull();
    // Re-arm, then leave the tab: keep-mounted panels must not hide an armed
    // confirm where it would swallow the next Escape.
    await click(byTestId(`passkey-delete-${PASSKEY_ID}`));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    await pressTab(byTestId("settings-tab-account"));
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    await key(modal, "Escape");
    expect(byTestId("settings-modal")).toBeNull();
  });

  it("submits confirmed passkey deletion via fetcher, shows completion and refreshes the keyed read", async () => {
    const PASSKEY_ID = "33333333-3333-4333-8333-333333333333";
    await mount("/company?settings=security", {
      passkeys: [{ id: PASSKEY_ID, name: "MacBook Touch ID", createdAt: null }],
    });
    await click(byTestId(`passkey-delete-${PASSKEY_ID}`));
    await click(byTestId(`passkey-delete-confirm-${PASSKEY_ID}`));
    expect(byTestId("security-passkey-deleted")).not.toBeNull();
    // The delete action revalidated the keyed read (the stub still reports
    // the row — refresh mechanics, not list contents, are what this pins).
    expect(loaderCalls.security).toBe(2);
  });
});

describe("reusing candidate components on the staff account page (AC1)", () => {
  it("shows the signed-in staff email and time zone without avatars when storage is absent", async () => {
    await mount("/company?settings=account");
    expect(byTestId("account-profile-heading")?.textContent).toBe("プロフィール");
    expect(byTestId("account-identity")).not.toBeNull();
    expect(byTestId("account-email")?.textContent).toBe("staff@example.com");
    // The time zone section: its ONE home since /org/availability retired.
    expect(byTestId("account-time-zone")).not.toBeNull();
    expect(byTestId("account-time-zone-select")).not.toBeNull();
    expect(byTestId("account-time-zone-save")).not.toBeNull();
    // Unconfigured storage omits the avatar block entirely (never disabled).
    expect(byTestId("avatar-settings")).toBeNull();
    expect(byTestId("avatar-change")).toBeNull();
  });

  it("shows the avatar section using the returned image URL when storage is available", async () => {
    await mount("/company?settings=account", {
      avatarStorageConfigured: true,
      avatarUrl: "https://signed.example/avatars/p/avatar.jpg",
    });
    expect(byTestId("avatar-settings")).not.toBeNull();
    expect(byTestId("avatar-settings-image")?.getAttribute("src")).toBe(
      "https://signed.example/avatars/p/avatar.jpg",
    );
  });

  it("places the prefilled full name between email and avatar without headings, notes or split fields", async () => {
    await mount("/company?settings=account", {
      avatarStorageConfigured: true,
      avatarUrl: "https://signed.example/avatars/p/avatar.jpg",
    });
    const identity = byTestId("account-identity");
    const nameRow = byTestId("account-name");
    const avatar = byTestId("avatar-settings");
    expect(nameRow).not.toBeNull();
    expect(identity?.nextElementSibling).toBe(nameRow);
    expect(
      nameRow !== null &&
        avatar !== null &&
        (nameRow.compareDocumentPosition(avatar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);
    const input = byTestId("account-name-input");
    expect(input).toBeInstanceOf(HTMLInputElement);
    if (input instanceof HTMLInputElement) {
      expect(input.value).toBe("Hana Staff");
      expect(input.name).toBe("name");
    }
    expect(byTestId("account-name-save")).not.toBeNull();
    expect(byTestId("account-name-current")).toBeNull();
    expect(byTestId("account-family-name")).toBeNull();
    expect(byTestId("account-given-name")).toBeNull();
    expect(container.textContent).not.toContain("現在の氏名");
  });

  it("selects the saved time zone or defaults to device detection", async () => {
    await mount("/company?settings=account", { timeZone: "Asia/Tokyo" });
    const select = byTestId("account-time-zone-select");
    expect(select).toBeInstanceOf(HTMLSelectElement);
    if (select instanceof HTMLSelectElement) {
      expect(select.value).toBe("Asia/Tokyo");
    }
  });
});

function expectOperationRowAboveEnumeration(consequences: HTMLElement | null) {
  const startRow = byTestId("leave-start");
  expect(startRow).not.toBeNull();
  if (startRow !== null && consequences !== null) {
    expect(
      (startRow.compareDocumentPosition(consequences) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
    ).toBe(true);
  }
}

function expectRefusedAgain() {
  expect(document.querySelector("[data-confirm-armed]")).toBeNull();
  expect(byTestId("erase-blocked")).not.toBeNull();
  expect(document.activeElement).toBe(byTestId("erase-person-start"));
}

describe("staff data settings for self-deletion only (AC2)", () => {
  it("shows consequences and retained information without export and redirects to /org/signin after two-stage deletion", async () => {
    await mount("/company?settings=data");
    // A staff member has no personal export corpus — no export rows at all.
    expect(byTestId("privacy-export-link")).toBeNull();
    expect(byTestId("data-section-export")).toBeNull();
    // The honest enumeration and the remains paragraph, always visible.
    const consequences = byTestId("delete-consequences");
    expect(consequences).not.toBeNull();
    // The candidate order VERBATIM (build-time ruling): the operation row
    // sits ABOVE the enumeration — the two realms' data tabs read identically.
    expectOperationRowAboveEnumeration(consequences);
    expect(consequences?.textContent).toContain("削除されるもの");
    expect(consequences?.textContent).toContain(
      "サインイン情報（パスワード・2要素認証・パスキー）",
    );
    expect(consequences?.textContent).toContain("進行中のセッション");
    expect(consequences?.textContent).toContain("組織のメンバーシップ（ロールや割当）");
    expect(consequences?.textContent).toContain(
      "通知設定などの各種設定のうち、個人の席に属するもの",
    );
    expect(consequences?.textContent).toContain("残るもの");
    expect(consequences?.textContent).toContain(
      "求人・選考・面接の記録など組織の業務記録は、組織の資産として残りますが、サインインとの結びつきは失われます。",
    );
    // No banner on open, whoever the viewer is.
    expect(byTestId("delete-error")).toBeNull();
    expect(byTestId("erase-blocked")).toBeNull();
    // Two steps: arming writes nothing, the confirm follows the redirect.
    await click(byTestId("leave-start"));
    expect(router.state.location.pathname).toBe("/company");
    expect(byTestId("leave-confirm")).not.toBeNull();
    await click(byTestId("leave-confirm"));
    expect(router.state.location.pathname).toBe("/org/signin");
    expect(byTestId("org-signin-page")).not.toBeNull();
  });

  it("disarms confirmation on Escape or tab departure without closing the modal", async () => {
    await mount("/company?settings=data");
    await click(byTestId("leave-start"));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    const cancel = document.querySelector<HTMLElement>("[data-confirm-cancel]");
    if (cancel === null) throw new Error("cancel missing");
    await key(cancel, "Escape");
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    expect(byTestId("settings-modal")).not.toBeNull();
    // Re-arm, leave the tab: the keep-mounted panel must disarm what it left.
    await click(byTestId("leave-start"));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    await pressTab(byTestId("settings-tab-account"));
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    const modal = settingsModal();
    await key(modal, "Escape");
    expect(byTestId("settings-modal")).toBeNull();
  });

  it("shows a membership departure refusal only between the first heading and row while keeping the modal open", async () => {
    await mount("/company?settings=data", { eraseRefusal: "last_admin" });
    expect(byTestId("delete-error")).toBeNull();
    expect(byTestId("erase-blocked")).toBeNull();
    await click(byTestId("leave-start"));
    await click(byTestId("leave-confirm"));
    // No redirect: the modal stays and the session with it.
    expect(router.state.location.pathname).toBe("/company");
    expect(byTestId("settings-modal")).not.toBeNull();
    const section = byTestId("leave-section");
    const heading = section?.querySelector("h2") ?? null;
    const banner = byTestId("delete-error");
    const row = byTestId("leave-start");
    const isSectionIncomplete =
      section === null || heading === null || banner === null || row === null;
    if (isSectionIncomplete) {
      throw new Error("refused seat section incomplete");
    }
    expect(section.contains(banner)).toBe(true);
    expect(follows(heading, banner)).toBe(true);
    expect(follows(banner, row)).toBe(true);
    expect(banner.textContent).toContain("この組織の最後の管理者のため");
    expect(byTestId("delete-error-org-members-link")?.getAttribute("href")).toBe("/org/members");
    expect(byTestId("delete-consequences")).not.toBeNull();
    expect(byTestId("erase-blocked")).toBeNull();
    // The refusal closes the armed confirmation and returns focus to the verb.
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it("shows a named permanent deletion refusal only between the second heading and row", async () => {
    await mount("/company?settings=data", {
      eraseRefusal: "last_admin",
      eraseRefusalOrgs: ["Alpha Inc.", "Beta Inc."],
    });
    await click(byTestId("erase-person-start"));
    await click(byTestId("erase-person-confirm"));
    expect(router.state.location.pathname).toBe("/company");
    expect(byTestId("settings-modal")).not.toBeNull();
    const section = byTestId("erase-person-section");
    const heading = section?.querySelector("h2") ?? null;
    const banner = byTestId("erase-blocked");
    const row = byTestId("erase-person-start");
    const isSectionIncomplete =
      section === null || heading === null || banner === null || row === null;
    if (isSectionIncomplete) {
      throw new Error("refused erasure section incomplete");
    }
    expect(section.contains(banner)).toBe(true);
    expect(follows(heading, banner)).toBe(true);
    expect(follows(banner, row)).toBe(true);
    expect(banner.textContent).toContain("Alpha Inc.、Beta Inc.");
    expect(byTestId("erase-blocked-org-members-link")?.getAttribute("href")).toBe("/org/members");
    expect(byTestId("erase-consequences")).not.toBeNull();
    expect(byTestId("delete-error")).toBeNull();
    expect(document.querySelector("[data-confirm-armed]")).toBeNull();
    expect(document.activeElement).toBe(row);
    // Pressing again is refused again: the same answer, the row still there.
    await click(byTestId("erase-person-start"));
    await click(byTestId("erase-person-confirm"));
    expectRefusedAgain();
  });

  it("uses a generic introduction for deletion refusals without an organization name", async () => {
    await mount("/company?settings=data", { eraseRefusal: "last_admin", eraseRefusalOrgs: [] });
    await click(byTestId("erase-person-start"));
    await click(byTestId("erase-person-confirm"));
    const banner = byTestId("erase-blocked");
    expect(banner?.textContent?.startsWith("この組織の最後の管理者のため")).toBe(true);
    expect(banner?.textContent).not.toContain("で唯一の管理者のため");
    expect(byTestId("erase-person-start")).not.toBeNull();
  });
});

function expectFaceOnlyChild(face: HTMLElement | null) {
  const panel = byTestId("settings-tab-panel-connections");
  expect(panel?.children.length).toBe(1);
  expect(panel?.firstElementChild).toBe(face);
}

describe("staff connections for calendars and external sources (AC3)", () => {
  it("shows members both sections with accurate row status and sharing notes", async () => {
    await mount("/company?settings=connections");
    expect(byTestId("connections-calendar-group")).not.toBeNull();
    expect(byTestId(`calendar-connection-${CALENDAR_CONNECTION_ID}`)).not.toBeNull();
    expect(byTestId(`calendar-disconnect-${CALENDAR_CONNECTION_ID}`)).not.toBeNull();
    expect(byTestId("calendar-connect-another")?.closest("form")?.getAttribute("action")).toBe(
      "/org/settings/connections/google-calendar/start",
    );
    // Sources: one row per CONFIGURED provider — connected shows the
    // account, unconnected the honest line + connect (document POST).
    expect(byTestId("sources-group")).not.toBeNull();
    expect(byTestId("sources-shared-note")?.textContent).toBe("この接続は組織で共有されます。");
    // Under the heading only the shared-asset line stands (D-185): the
    // heading and the provider rows say what the retired lead sentence said.
    const sourcesHeading = Array.from(byTestId("sources-group")?.querySelectorAll("h2") ?? []).find(
      (h2) => h2.textContent === "外部ソース",
    );
    expect(sourcesHeading).toBeDefined();
    const underHeading = Array.from(sourcesHeading?.parentElement?.querySelectorAll("p") ?? []);
    expect(underHeading.map((p) => p.dataset.testid)).toEqual(["sources-shared-note"]);
    expect(byTestId("settings-tab-panel-connections")?.textContent).not.toContain(
      "取り込み元をつなげます",
    );
    expect(byTestId("source-row-google_drive")?.textContent).toContain("recruit@example.com");
    expect(byTestId("source-row-notion")?.textContent).toContain("未接続です。");
    expect(byTestId("source-connect-notion")?.closest("form")?.getAttribute("action")).toBe(
      "/org/settings/connector-start",
    );
    // The connected provider offers no connect verb, the unconnected no disconnect.
    expect(byTestId("source-connect-google_drive")).toBeNull();
    expect(byTestId("source-disconnect-start-notion")).toBeNull();
  });

  it("requires confirmation before disconnecting an external source via fetcher and showing a banner", async () => {
    await mount("/company?settings=connections");
    await click(byTestId("source-disconnect-start-google_drive"));
    expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
    // The open strip takes the row's next line at full width instead of
    // squeezing the row's text (docs/design/README.md §8).
    expect(
      byTestId("source-row-google_drive")
        ?.querySelector("[data-confirm-armed]")
        ?.className.split(" "),
    ).toContain("w-full");
    // The strip opens inside the button set, which stops being a box while
    // it holds one: the strip lays out as the row's own child.
    const set = byTestId("source-actions-google_drive");
    expect(set?.querySelector("[data-confirm-armed]")).not.toBeNull();
    expect(set?.className.split(" ")).toContain("has-data-confirm-armed:contents");
    expect(byTestId("sources-disconnected-banner")).toBeNull();
    await click(byTestId("source-disconnect-submit-google_drive"));
    expect(byTestId("sources-disconnected-banner")).not.toBeNull();
  });

  it("offers the connection flow again for invalid sources", async () => {
    const data = memberConnections();
    data.connectors = [
      {
        provider: "google_drive",
        connection: { accountLabel: "recruit@example.com", invalid: true },
      },
    ];
    await mount("/company?settings=connections", { connections: data });
    expect(byTestId("source-invalid-google_drive")).not.toBeNull();
    expect(byTestId("source-reconnect-google_drive")?.closest("form")?.getAttribute("action")).toBe(
      "/org/settings/connector-start",
    );
    // The unconfigured provider's row does not exist at all (dark posture).
    expect(byTestId("source-row-notion")).toBeNull();
  });

  it("omits both sections for reviewers with empty responses", async () => {
    await mount("/company?settings=connections", {
      connections: {
        isEvaluator: true,
        calendar: { configured: false, connections: [] },
        connectors: [],
      },
    });
    expect(byTestId("settings-tab-panel-connections")?.closest("[hidden]")).toBeNull();
    expect(byTestId("connections-calendar-group")).toBeNull();
    expect(byTestId("sources-group")).toBeNull();
    // The unavailable face is a deployment fact; for an evaluator the empty
    // wire is a role fact, so the face stays away (D-185).
    expect(byTestId("connections-calendar-unavailable")).toBeNull();
  });

  it("omits the calendar section without calendar configuration", async () => {
    const data = memberConnections();
    data.calendar = { configured: false, connections: [] };
    await mount("/company?settings=connections", { connections: data });
    expect(byTestId("connections-calendar-group")).toBeNull();
    expect(byTestId("sources-group")).not.toBeNull();
    // A configured source still renders, so the unavailable face does not.
    expect(byTestId("connections-calendar-unavailable")).toBeNull();
  });

  it("shows members the candidate unavailability guidance when neither calendars nor external sources are available (D-185)", async () => {
    const data = memberConnections();
    data.calendar = { configured: false, connections: [] };
    data.connectors = [];
    await mount("/company?settings=connections", { connections: data });
    const face = byTestId("connections-calendar-unavailable");
    expect(face).not.toBeNull();
    expect(face?.textContent).toContain("カレンダー連携は利用できません");
    expect(face?.textContent).toContain("この環境ではカレンダー連携が設定されていません");
    expect(byTestId("connections-calendar-group")).toBeNull();
    expect(byTestId("sources-group")).toBeNull();
    // The face is the panel's only child — no blank tab, no second element.
    expectFaceOnlyChild(face);
  });

  it("posts the first calendar connection to the staff start route as a document request (OQ2)", async () => {
    const data = memberConnections();
    data.calendar = { configured: true, connections: [] };
    await mount("/company?settings=connections", { connections: data });
    const connect = byTestId("calendar-connect");
    expect(connect).not.toBeNull();
    expect(connect?.closest("form")?.getAttribute("action")).toBe(
      "/org/settings/connections/google-calendar/start",
    );
  });

  it("shows one-time connected and connector_error banners", async () => {
    await mount("/company?settings=connections&connected=google_drive");
    expect(byTestId("sources-connected-banner")?.textContent).toBe("Google Driveに接続しました。");
    await act(async () => {
      root.unmount();
    });
    container.remove();
    await mount("/company?settings=connections&connector_error=denied");
    expect(byTestId("sources-error-banner")?.textContent).toBe(
      "プロバイダ側で接続が許可されませんでした。",
    );
  });
});

describe("staff external source disconnection progress and focus", () => {
  const bothConnected = (): ConnectionsStub => ({
    ...memberConnections(),
    connectors: [
      {
        provider: "google_drive",
        connection: { accountLabel: "recruit@example.com", invalid: false },
      },
      { provider: "notion", connection: { accountLabel: "Hiring team", invalid: false } },
    ],
  });

  it("spins only the focused confirmation, disables other rows and focuses the section instead of Connect on removal", async () => {
    const connections = bothConnected();
    await mount("/company?settings=connections", { connections });
    await click(byTestId("source-disconnect-start-google_drive"));
    await beat();
    pendingSend = holdNextSend(() => {
      connections.connectors = [
        { provider: "google_drive", connection: null },
        connections.connectors[1] as ConnectionsStub["connectors"][number],
      ];
    });
    const confirm = await pressFocused("source-disconnect-submit-google_drive");
    expect(spinning(confirm)).toBe(true);
    expect(document.activeElement).toBe(confirm);
    expect(outOfReach(byTestId("source-disconnect-start-notion"))).toBe(true);

    await answerHeld();
    expect(confirm.isConnected).toBe(false);
    expect(byTestId("source-connect-google_drive")).not.toBeNull();
    const section = byTestId("sources-group");
    const heading = section?.querySelector("h2");
    expect(section?.getAttribute("aria-labelledby")).toBe(heading?.id);
    expect(document.activeElement).toBe(section);
    expect(byTestId("source-disconnect-start-notion")?.hasAttribute("disabled")).toBe(false);
  });

  it("stops spinning and keeps focus on the action after refusal", async () => {
    await mount("/company?settings=connections", {
      connections: bothConnected(),
    });
    await click(byTestId("source-disconnect-start-notion"));
    await click(byTestId("source-disconnect-start-google_drive"));
    await beat();
    pendingSend = holdNextSend();
    const confirm = await pressFocused("source-disconnect-submit-google_drive");
    expect(spinning(confirm)).toBe(true);
    // The other row's open question waits out the section's one send.
    expect(outOfReach(byTestId("source-disconnect-submit-notion"))).toBe(true);
    await answerHeld(data({ error: "Could not disconnect." }, { status: 400 }));
    expect(byTestId("sources-disconnect-error")).not.toBeNull();
    expect(confirm.isConnected).toBe(true);
    expect(confirm.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(confirm);
  });
});

describe("staff calendar disconnection progress and focus", () => {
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
  const wire = (connections: ConnectionsStub["calendar"]["connections"]): ConnectionsStub => ({
    ...memberConnections(),
    calendar: { configured: true, connections },
  });
  let connections: ConnectionsStub;

  it("spins only the focused action, disables peers, ignores duplicates and focuses the section after removing one of two accounts", async () => {
    connections = wire([first, second]);
    await mount("/company?settings=connections", { connections });
    pendingSend = holdNextSend(() => {
      connections.calendar.connections = [second];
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
    connections = wire([first]);
    await mount("/company?settings=connections", { connections });
    pendingSend = holdNextSend(() => {
      connections.calendar.connections = [];
    });
    await pressFocused(`calendar-disconnect-${first.id}`);
    await answerHeld();
    expect(byTestId("calendar-connect")).not.toBeNull();
    expect(document.activeElement).toBe(byTestId("connections-calendar-group"));
  });

  it("stops spinning and keeps focus on the action after refusal", async () => {
    connections = wire([first, second]);
    await mount("/company?settings=connections", { connections });
    pendingSend = holdNextSend();
    const hand = await pressFocused(`calendar-disconnect-${first.id}`);
    expect(spinning(hand)).toBe(true);
    await answerHeld(data({ error: "Could not disconnect." }, { status: 400 }));
    expect(byTestId("calendar-disconnect-error")).not.toBeNull();
    expect(hand.isConnected).toBe(true);
    expect(hand.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(hand);
  });
});

describe("reuses candidate agent revocation with progress and moves focus to tab content on section removal", () => {
  it("focuses tab content when revoking the last agent removes the section", async () => {
    const ai = defaultAi();
    await mount("/company?settings=ai", { ai });
    expect(aiLocale).toBe("ja");
    await click(byTestId("revoke-start-oauth-client-1"));
    await beat();
    pendingSend = holdNextSend(() => {
      ai.oauthConnections = [];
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

function expectFullWidthArmedStrip(row: HTMLElement | null) {
  expect(document.querySelector("[data-confirm-armed]")).not.toBeNull();
  // The open strip takes the row's next line at full width — the row's
  // text keeps the width it had (docs/design/README.md §8).
  expect(row?.querySelector("[data-confirm-armed]")?.className.split(" ")).toContain("w-full");
}

describe("staff AI agent self-service in Lane A (AC5)", () => {
  it("orders heading, URL copy, instructions, authorization and opening message without a wrapper card, optional chip or preamble (D-108, D-166)", async () => {
    await mount("/company?settings=ai");
    const guide = byTestId("ai-connect-guide");
    expect(guide).not.toBeNull();
    // Frameless: the guide is a bare section, not the candidate card frame.
    expect(guide?.className).not.toContain("shadow-card");
    expect(guide?.className).not.toContain("border");
    expect(byTestId("connections-connect")).toBeNull();
    const heading = guide?.querySelector("h2");
    expect(heading?.textContent).toContain("いつものAIから使う");
    expect(heading?.textContent).not.toContain("任意");
    // Nothing sits between the heading and the body: the staff intro
    // sentence is retired with the candidate's (D-080, D-166).
    expect(heading?.parentElement?.querySelector("p")).toBeNull();
    expect(byTestId("settings-tab-panel-ai")?.textContent).not.toContain(
      "接続すると、matchwireを開かなくても",
    );
    // The employer entrance URL + copy control.
    expect(byTestId("mcp-url")?.textContent).toBe("https://backend.example/mcp/org");
    expect(byTestId("mcp-url-copy")).not.toBeNull();
    expect(byTestId("connect-steps-claude")).not.toBeNull();
    expect(byTestId("connect-cli-note")).toBeNull();
    expect(byTestId("auth-flow")).not.toBeNull();
    expect(byTestId("ready-first-word")).not.toBeNull();
    // The candidate-only delegation note never rides the staff face.
    expect(byTestId("delegation-note")).toBeNull();
    const url = byTestId("mcp-url");
    const steps = byTestId("connect-steps-claude");
    const firstWord = byTestId("ready-first-word");
    expect(
      url && steps && steps.compareDocumentPosition(url) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(
      steps &&
        firstWord &&
        firstWord.compareDocumentPosition(steps) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(byTestId("ready-connect-rail")).toBeNull();
    expect(byTestId("ready-connect-card")).toBeNull();
    expect(container.innerHTML).not.toContain("min-[981px]:");
  });

  it("reuses the connected agent list before guidance with names, dates and two-step revocation", async () => {
    await mount("/company?settings=ai");
    const list = byTestId("ai-oauth-connections");
    const guide = byTestId("ai-connect-guide");
    expect(list).not.toBeNull();
    // The list leads; the guide follows (the candidate tab's order, D-166).
    expect(
      list && guide && guide.compareDocumentPosition(list) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();
    expect(list?.querySelector("h2")?.textContent).toBe("接続しているAI");
    expect(byTestId("ledger-clients-note")?.textContent).toBe(
      "利用規約への同意とアカウントの削除は本人だけができます。接続を失効すると、このアカウントで対象のアプリに与えた同意が取り消され、すべてのセッションで以後の閲覧・操作・接続の更新が止まります。過去の操作や共有済みの情報は取り消せません。",
    );
    const row = byTestId("oauth-connection-row-client-1");
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("Claude for Hoshino");
    expect(row?.textContent).toContain("に接続");
    // Goes in the pull request that supersedes D-166.
    expect(
      [...(byTestId("settings-tab-panel-ai")?.children ?? [])].map((part) => part.tagName),
      "the table of connections is retired (D-166)",
    ).toEqual(["SECTION", "SECTION"]);
    expect(row?.textContent, "the last-used value of a connected AI is retired (D-166)").toMatch(
      /^Claude for Hoshino\d{4}\/\d{2}\/\d{2}に接続許可した権限View jobs失効$/,
    );
    // Armed two-step revoke: the first press writes nothing.
    await click(byTestId("revoke-start-oauth-client-1"));
    expectFullWidthArmedStrip(row);
    expect(byTestId("ai-connections-success")).toBeNull();
    await click(byTestId("revoke-submit-oauth-client-1"));
    expect(byTestId("ai-connections-success")).not.toBeNull();
  });

  it("shows only guidance without an empty list, heading or message when disconnected", async () => {
    const ai = defaultAi();
    ai.oauthConnections = [];
    await mount("/company?settings=ai", { ai });
    const panel = byTestId("settings-tab-panel-ai");
    expect(byTestId("ai-connect-guide")).not.toBeNull();
    expect(byTestId("ai-oauth-connections")).toBeNull();
    expect(byTestId("ai-connections-list")).toBeNull();
    expect(byTestId("ai-connections-empty")).toBeNull();
    expect(byTestId("ai-connections-table")).toBeNull();
    // One heading on the whole panel: the guide's.
    const headings = Array.from(panel?.querySelectorAll("h2") ?? []).map((h) => h.textContent);
    expect(headings).toEqual(["いつものAIから使う"]);
    expect(panel?.textContent).not.toContain("接続の一覧");
    expect(panel?.textContent).not.toContain("まだ接続はありません");
  });
});

describe("three staff 2FA states (AC4)", () => {
  it("offers optional enrollment through QR and manual key followed by one-time backup codes without deactivation", async () => {
    await mount("/company?settings=security");
    expect(byTestId("security-2fa-status")?.textContent).toBe("未登録");
    const passwordField = byTestId("security-2fa-password");
    expect(passwordField).not.toBeNull();
    if (passwordField instanceof HTMLInputElement) passwordField.value = "current password 1";
    await click(byTestId("security-2fa-start"));
    // The enrollment block: a scannable QR plus the typed-key fallback. The
    // otpauth URI is machine wiring and never reaches the person.
    expect(byTestId("security-totp-qr")?.querySelector("svg")).not.toBeNull();
    expect(byTestId("security-totp-secret")?.textContent).toBe("STUB SECR ET");
    expect(container.textContent).not.toContain("otpauth://");
    // Backup codes are NOT shown yet — they arrive with activation.
    expect(byTestId("security-backup-codes")).toBeNull();
    const codeField = byTestId("security-2fa-code");
    expect(codeField).not.toBeNull();
    if (codeField instanceof HTMLInputElement) codeField.value = "123456";
    await click(byTestId("security-2fa-activate"));
    expect(byTestId("security-2fa-activated")).not.toBeNull();
    expect(byTestId("security-2fa-status")?.textContent).toBe("有効");
    expect(byTestId("security-totp-qr")).toBeNull();
    expect(byTestId("security-backup-codes")?.textContent).toBe("code-one\ncode-two");
    // The completion surface owns the section: no disable (and no
    // re-registration) sits under codes the person is being told to save.
    expect(byTestId("security-2fa-disable")).toBeNull();
    expect(byTestId("security-2fa-reenroll")).toBeNull();
    // Each fetcher ACTION revalidates the keyed read (enable + activate).
    expect(loaderCalls.security).toBe(3);
  });

  it("offers deactivation for optional active 2FA and returns to the off state", async () => {
    await mount("/company?settings=security", { twoFactorEnabled: true });
    expect(byTestId("security-2fa-status")?.textContent).toBe("有効");
    expect(byTestId("security-2fa-required-note")).toBeNull();
    const passwordField = byTestId("security-2fa-disable-password");
    expect(passwordField).not.toBeNull();
    if (passwordField instanceof HTMLInputElement) passwordField.value = "current password 1";
    await click(byTestId("security-2fa-disable"));
    expect(byTestId("security-2fa-disabled")).not.toBeNull();
    expect(byTestId("security-2fa-status")?.textContent).toBe("未登録");
  });

  it("P9: explains mandatory 2FA without deactivation and opens QR setup on re-enrollment", async () => {
    await mount("/company?settings=security", { twoFactorEnabled: true, twoFactorRequired: true });
    expect(byTestId("security-2fa-status")?.textContent).toBe("有効");
    // No disable verb exists while the organization requires 2FA.
    expect(byTestId("security-2fa-disable")).toBeNull();
    expect(byTestId("security-2fa-disable-password")).toBeNull();
    expect(byTestId("security-2fa-required-note")?.textContent).toBe(
      "この組織では、組織設定の「認証」で2要素認証が必須になっています。登録し直すと、古い認証アプリのコードは使えなくなります。",
    );
    const reenroll = byTestId("security-2fa-reenroll");
    expect(reenroll?.textContent).toBe("登録し直す");
    const passwordField = byTestId("security-2fa-reenroll-password");
    expect(passwordField).not.toBeNull();
    if (passwordField instanceof HTMLInputElement) passwordField.value = "current password 1";
    await click(reenroll);
    // Re-registration re-runs the enrollment face: QR → activation.
    expect(byTestId("security-totp-qr")?.querySelector("svg")).not.toBeNull();
    expect(byTestId("security-2fa-activate")).not.toBeNull();
  });

  it("explains both missing password controls for passwordless SSO staff and preserves passkey actions", async () => {
    await mount("/company?settings=security", { hasCredential: false });
    const tab = byTestId("security-section-password")?.parentElement;
    expect(tab?.querySelectorAll("input[type='password']")).toHaveLength(0);
    expect(byTestId("security-password-no-credential")?.textContent).toBe(
      "このアカウントはシングルサインオンでログインするため、パスワードは設定されていません。",
    );
    expect(byTestId("security-2fa-status")?.textContent).toBe("未登録");
    expect(byTestId("security-2fa-start-unavailable")?.textContent).toBe(
      "認証アプリの登録にはパスワードが必要です。このアカウントはシングルサインオンでログインするため、登録できません。",
    );
    expect(byTestId("security-2fa-start")).toBeNull();
    expect(byTestId("passkey-add")).not.toBeNull();
  });
});

describe("preventing underlying staff settings revalidation (AC9)", () => {
  it("skips underlying loaders on settings-only opens, closures and tab switches", async () => {
    await mount("/company?panel=x");
    expect(loaderCalls.host).toBe(1);
    await click(byTestId("open-settings"));
    await pressTab(byTestId("settings-tab-data"));
    await pressTab(byTestId("settings-tab-account"));
    const modal = byTestId("settings-modal");
    if (modal === null) throw new Error("modal missing");
    await key(modal, "Escape");
    // Open (push), two switches (replace), close (replace): zero re-runs.
    expect(loaderCalls.host).toBe(1);
    // The veto is scoped to `?settings=`: any other search change keeps the
    // router default and revalidates the page.
    await act(async () => {
      void router.navigate("/company?panel=y");
    });
    expect(loaderCalls.host).toBe(2);
  });
});

describe("EE extension tabs", () => {
  afterEach(() => {
    moduleTabs.tabs = [];
    moduleTabs.components = {};
  });

  function addModuleTab() {
    moduleTabs.tabs = [
      {
        seat: "staff-settings.tabs",
        tab: "test-ee",
        label: "settings:tabs.account",
        testId: "settings-tab-test-ee",
      },
    ];
    moduleTabs.components = { "staff-settings.tabs/test-ee": TestEeTab };
  }

  it("appends module tabs behind one separator and renders the selected component", async () => {
    addModuleTab();
    await mount("/company");
    await click(byTestId("open-settings"));
    const triggers = [
      ...document.querySelectorAll("[data-testid='settings-tablist'] [role='tab']"),
    ].map((el) => el.getAttribute("data-testid"));
    expect(triggers).toEqual([
      ...ALL_TABS.map((tab) => `settings-tab-${tab}`),
      "settings-tab-test-ee",
    ]);
    expectDividerBefore("settings-tab-test-ee");
    expect(byTestId("settings-tab-test-ee")?.textContent).toBe("アカウント");
    // The panel is mounted hidden, its component rendered with no props.
    expect(byTestId("settings-tab-panel-test-ee")?.closest("[hidden]")).not.toBeNull();
    expect(byTestId("test-ee-tab-panel")).not.toBeNull();
    await pressTab(byTestId("settings-tab-test-ee"));
    expect(new URLSearchParams(router.state.location.search).get("settings")).toBe("test-ee");
    expect(byTestId("settings-tab-panel-test-ee")?.closest("[hidden]")).toBeNull();
    expect(byTestId("settings-tab-panel-account")?.closest("[hidden]")).not.toBeNull();
  });

  it("opens a module tab directly via its settings URL", async () => {
    addModuleTab();
    await mount("/company?settings=test-ee");
    expect(byTestId("settings-modal")).not.toBeNull();
    expect(byTestId("settings-tab-panel-test-ee")?.closest("[hidden]")).toBeNull();
    expect(byTestId("settings-invalid-recovery")).toBeNull();
  });

  it("recovers unknown deep links without the extension and shows six core tabs without a separator", async () => {
    await mount("/company?settings=test-ee");
    expect(byTestId("settings-invalid-recovery")).not.toBeNull();
    expect(byTestId("settings-tab-test-ee")).toBeNull();
    expectNoDivider();
  });
});

describe("tab request failures (D-295)", () => {
  const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";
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

  for (const tab of ALL_TABS) {
    it(`${tab}: shows a banner instead of a skeleton without affecting other tabs, retries only the failed source and focuses the restored panel`, async () => {
      await mount(`/company?settings=${tab}`, { cut: [tab] });
      await settleReads();

      const banner = byTestId(`settings-read-failed-${tab}`);
      expect(banner?.getAttribute("role")).toBe("alert");
      expect(banner?.textContent).toContain(READ_FAILED);
      expect(byTestId(`settings-read-failed-${tab}-retry`)?.textContent).toBe("もう一度読み込む");
      expect(banner?.closest("[role='tabpanel']")).toBe(panelOf(tab));
      expect(byTestId(`settings-skeleton-${tab}`)).toBeNull();
      // The frame is as it was: the modal, the rail, the selected tab.
      expect(byTestId("settings-modal")).not.toBeNull();
      expect(byTestId(`settings-tab-${tab}`)?.getAttribute("aria-selected")).toBe("true");
      // Every other tab arrived and says nothing.
      for (const other of ALL_TABS) {
        if (other === tab) continue;
        expect(byTestId(`settings-read-failed-${other}`), other).toBeNull();
        expect(byTestId(`settings-skeleton-${other}`), other).toBeNull();
        expect(panelOf(other).textContent, other).not.toBe("");
      }
      expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);
      // One read per wire: a failed read is not read again by itself.
      for (const wire of ALL_TABS) expect(loaderCalls[wire], wire).toBe(1);

      cutWires.clear();
      // A keyboard press: the hand has the focus when it is pressed.
      byTestId(`settings-read-failed-${tab}-retry`)?.focus();
      await click(byTestId(`settings-read-failed-${tab}-retry`));
      await settleReads();

      expect(byTestId(`settings-read-failed-${tab}`)).toBeNull();
      expect(byTestId(`settings-skeleton-${tab}`)).toBeNull();
      expect(panelOf(tab).textContent).not.toBe("");
      expect(document.activeElement).toBe(panelOf(tab));
      for (const wire of ALL_TABS) expect(loaderCalls[wire], wire).toBe(wire === tab ? 2 : 1);
      expect(byTestId("settings-modal")).not.toBeNull();
    });
  }

  it("keeps the error inside the hidden panel until its tab opens", async () => {
    await mount("/company?settings=account", { cut: ["security"] });
    await settleReads();
    const banner = byTestId("settings-read-failed-security");
    expect(banner).not.toBeNull();
    expect(panelOf("security").hidden).toBe(true);
    expect(byTestId("settings-read-failed-account")).toBeNull();

    await pressTab(byTestId("settings-tab-security"));
    expect(panelOf("security").hidden).toBe(false);
    expect(byTestId("settings-read-failed-security")).toBe(banner);
    expect(loaderCalls.security).toBe(1);
  });

  it("preserves account content and the entered name below a refresh error after saving successfully", async () => {
    await mount("/company?settings=account");
    await settleReads();
    const input = byTestId("account-name-input") as HTMLInputElement;
    const section = byTestId("account-name");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(input, "Hana Staff");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });

    // The save goes through; every settings wire's read after it is cut.
    for (const wire of ALL_TABS) cutWires.add(wire);
    await click(byTestId("account-name-save"));
    await settleReads();
    await settleReads();

    const banner = byTestId("settings-read-failed-account");
    expect(banner?.textContent).toContain(READ_FAILED);
    expect(byTestId("account-name")).toBe(section);
    expect(byTestId("account-name-input")).toBe(input);
    expect(input.value).toBe("Hana Staff");
    if (banner === null || section === null) throw new Error("banner or section missing");
    expect(follows(banner, section)).toBe(true);
    expect(byTestId("settings-skeleton-account")).toBeNull();
    expect(byTestId("settings-modal")).not.toBeNull();
    // Each tab says its own wire; only the open one is not hidden.
    for (const tab of ALL_TABS) {
      expect(byTestId(`settings-read-failed-${tab}`), tab).not.toBeNull();
      expect(panelOf(tab).hidden, tab).toBe(tab !== "account");
    }
  });
});
