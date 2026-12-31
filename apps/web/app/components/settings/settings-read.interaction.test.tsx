// @vitest-environment jsdom
import { act, type ReactNode, useEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider } from "react-router";
import { timedPass, whileTimedPassRuns } from "../../lib/timed-pass.test-helper";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { guardRead, isReadFailed } from "../../lib/transport-failure";
import { thrownRouteError } from "../shell/route-error-test-fixture";
import { Tabs, TabsContent } from "../ui/tabs";
import { PhoneSettings, type PhoneSettingsData } from "./phone-settings";
import { SecuritySettings, type SecuritySettingsData } from "./security-settings";
import { SettingsTabRead, useSettingsRead } from "./settings-modal-shell";
import { StaffSecuritySettings, type StaffSecuritySettingsData } from "./staff-security-settings";
import { unpressable } from "../../testing/unpressable";

/**
 * The settings vessel's read seat, through the real (memory) router
 * (D-295): the stubbed wires answer through the same `guardRead` the real
 * routes' `clientLoader`s do, and fail the way a dropped line does.
 * `useSettingsRead` hands a tab body only content that arrived;
 * `SettingsTabRead` says a failed read in the tab — in the skeleton's place
 * before anything arrived, above the body after — and re-reads from its one
 * hand. The three cards that re-read their tab's wire themselves (the phone
 * card, both realms' passkey add) ride the same keyed fetcher, so a re-read
 * that fails keeps what they show.
 */

const candidateAuth = vi.hoisted(() => ({ addPasskey: vi.fn() }));
const orgAuth = vi.hoisted(() => ({ addPasskey: vi.fn() }));
vi.mock("../../auth/candidate-auth-client", () => ({
  candidateAuthClient: { passkey: { addPasskey: candidateAuth.addPasskey } },
}));
vi.mock("../../auth/org-auth-client", () => ({
  orgAuthClient: { passkey: { addPasskey: orgAuth.addPasskey } },
}));

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const READ_FAILED = "読み込めませんでした。通信を確認して、もう一度お試しください。";
const WIRE_A = "/api/wire-a";
const WIRE_B = "/api/wire-b";

/** What a wire's server does for its next read: answer content, drop like a cut line (`"cut"`), or throw a verdict. */
type Server = () => unknown;

let container: HTMLElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
let servers: Record<string, Server>;
let reads: Record<string, number>;
/** Reads held until released, so the in-flight face can be seen. */
let held: Array<() => void> | null;
/** The same held reads by wire, to let one answer before the other. */
let heldBy: Record<string, () => void>;
/** Every value `useSettingsRead` handed a body, per wire. */
let handed: Record<string, unknown[]>;
let bodyMounts: number;

function wireRoute(path: string) {
  return {
    path,
    loader: () =>
      guardRead(async () => {
        reads[path] = (reads[path] ?? 0) + 1;
        if (held !== null) {
          await new Promise<void>((release) => {
            held?.push(release);
            heldBy[path] = release;
          });
        }
        const answer = servers[path]?.();
        if (answer === "cut") throw new TypeError("Failed to fetch");
        if (typeof answer !== "object" || answer === null || !("content" in answer)) throw answer;
        return answer.content;
      }),
    action: () => ({ ok: true }),
  };
}

async function mount(
  Tab: () => ReactNode,
  first: Record<string, Server>,
  options: { hold?: boolean } = {},
): Promise<void> {
  servers = first;
  reads = {};
  held = options.hold === true ? [] : null;
  heldBy = {};
  handed = {};
  bodyMounts = 0;
  router = createMemoryRouter(
    [
      {
        path: "/page",
        Component: () => (
          <main>
            <input data-testid="elsewhere" />
            {/* The vessel's panel: the same focusable tabpanel the modal draws. */}
            <Tabs value="account">
              <TabsContent value="account" data-testid="panel">
                <Tab />
              </TabsContent>
            </Tabs>
          </main>
        ),
        ErrorBoundary: () => <p data-testid="boundary">Page failed to load</p>,
      },
      wireRoute(WIRE_A),
      wireRoute(WIRE_B),
    ],
    { initialEntries: ["/page"] },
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
  candidateAuth.addPasskey.mockReset();
  orgAuth.addPasskey.mockReset();
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
});

const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

function must<T extends HTMLElement = HTMLElement>(testId: string): T {
  const element = byTestId(testId);
  if (element === null) throw new Error(`${testId} missing`);
  return element as T;
}

/** True when `later` comes after `earlier` in document order. */
const follows = (earlier: Node, later: Node): boolean =>
  (earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;

async function until(seen: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!seen()) {
    if (Date.now() > deadline) throw new Error(`${what} never happened`);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 40));
  });
}

async function click(testId: string): Promise<void> {
  await act(async () => {
    must(testId).click();
  });
}

/** React's inputs need the native setter + input event. */
async function type(element: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    element.focus();
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const content =
  (value: unknown): Server =>
  () => ({ content: value });
const cut: Server = () => "cut";

const banner = () => byTestId("settings-read-failed-account");
const retry = () => must<HTMLButtonElement>("settings-read-failed-account-retry");

/** A tab body that shows what it was handed and holds something typed. */
function ProbeBody({ label }: { label: string }) {
  useEffect(() => {
    bodyMounts += 1;
  }, []);
  return (
    <section data-testid="body">
      <span data-testid="body-label">{label}</span>
      <input data-testid="body-draft" defaultValue="" />
    </section>
  );
}

function record(wire: string, value: unknown): void {
  handed[wire] = [...(handed[wire] ?? []), value];
}

function OneWireTab() {
  const a = useSettingsRead<{ label: string }>(WIRE_A);
  record(WIRE_A, a);
  return (
    <SettingsTabRead tab="account" wires={[WIRE_A]}>
      {a === undefined ? undefined : <ProbeBody label={a.label} />}
    </SettingsTabRead>
  );
}

/** A tab that reads two wires and waits for both (the coordinator tab's shape). */
function TwoWireTab() {
  const a = useSettingsRead<{ label: string }>(WIRE_A);
  const b = useSettingsRead<{ label: string }>(WIRE_B);
  record(WIRE_A, a);
  record(WIRE_B, b);
  return (
    <SettingsTabRead tab="account" wires={[WIRE_A, WIRE_B]}>
      {a === undefined || b === undefined ? undefined : (
        <ProbeBody label={`${a.label}+${b.label}`} />
      )}
    </SettingsTabRead>
  );
}

describe("settings tab read states (D-295)", () => {
  it("shows skeletons while waiting without content or errors", async () => {
    await mount(OneWireTab, { [WIRE_A]: content({ label: "One" }) }, { hold: true });
    const releases = held ?? [];
    await until(() => releases.length === 1, "the held read");
    expect(byTestId("settings-skeleton-account")).not.toBeNull();
    expect(banner()).toBeNull();
    expect(byTestId("body")).toBeNull();
    await act(async () => {
      for (const release of releases) release();
    });
    await until(() => byTestId("body") !== null, "the body");
    expect(byTestId("settings-skeleton-account")).toBeNull();
  });

  it("replaces skeletons with a banner and never forwards failure as content", async () => {
    await mount(OneWireTab, { [WIRE_A]: cut });
    await until(() => banner() !== null, "the banner");
    expect(banner()?.getAttribute("role")).toBe("alert");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(retry().textContent).toBe("もう一度読み込む");
    expect(byTestId("settings-skeleton-account")).toBeNull();
    expect(byTestId("body")).toBeNull();
    expect(byTestId("boundary")).toBeNull();
    expect(handed[WIRE_A]?.every((value) => value === undefined)).toBe(true);
    // No loop: a failed read is read again only from the hand.
    await settle();
    expect(reads[WIRE_A]).toBe(1);
  });

  it("retries the failed source once while busy and disabled and focuses the restored tab panel", async () => {
    await mount(OneWireTab, { [WIRE_A]: cut });
    await until(() => banner() !== null, "the banner");

    servers[WIRE_A] = content({ label: "Arrived" });
    held = [];
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held?.length === 1, "the re-read");
    expect(reads[WIRE_A]).toBe(2);
    expect(retry().getAttribute("aria-busy")).toBe("true");
    expect(unpressable(retry())).toBe(true);

    await act(async () => {
      for (const release of held ?? []) release();
    });
    await until(() => banner() === null, "the banner to go");
    expect(must("body-label").textContent).toBe("Arrived");
    expect(document.activeElement).toBe(must("panel"));
    expect(reads[WIRE_A]).toBe(2);
  });

  it("replaces the banner and focuses the new retry control on repeated failure", async () => {
    await mount(OneWireTab, { [WIRE_A]: cut });
    await until(() => banner() !== null, "the banner");
    const first = banner();
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => reads[WIRE_A] === 2 && banner() !== first, "the second failure");
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retry());
    expect(byTestId("settings-skeleton-account")).toBeNull();
  });

  it("retains mounted input below a refresh error until successful retry updates content", async () => {
    await mount(OneWireTab, { [WIRE_A]: content({ label: "First item" }) });
    await until(() => byTestId("body") !== null, "the body");
    const body = must("body");
    const draft = must<HTMLInputElement>("body-draft");
    await type(draft, "Draft");
    expect(bodyMounts).toBe(1);

    // A save elsewhere makes the router read every open wire again; this one is cut.
    servers[WIRE_A] = cut;
    await act(async () => {
      await router.revalidate();
    });
    await until(() => banner() !== null, "the banner");
    expect(must("body")).toBe(body);
    expect(must<HTMLInputElement>("body-draft").value).toBe("Draft");
    expect(must("body-label").textContent).toBe("First item");
    expect(bodyMounts).toBe(1);
    expect(follows(must("settings-read-failed-account"), body)).toBe(true);
    // Still the tab's first element: what pins it changes no reading order (D-334).
    expect(must("panel").firstElementChild).toBe(
      must("settings-read-failed-account").parentElement,
    );
    expect(byTestId("settings-skeleton-account")).toBeNull();
    expect(byTestId("boundary")).toBeNull();
    expect((handed[WIRE_A] ?? []).some((value) => isReadFailed(value))).toBe(false);
    expect(handed[WIRE_A]?.at(-1)).toEqual({ label: "First item" });

    // The person goes on typing while the re-read runs: the focus is theirs.
    servers[WIRE_A] = content({ label: "Updated" });
    await click("settings-read-failed-account-retry");
    await act(async () => {
      draft.focus();
    });
    await until(() => banner() === null, "the banner to go");
    expect(must("body")).toBe(body);
    expect(must("body-label").textContent).toBe("Updated");
    expect(must<HTMLInputElement>("body-draft").value).toBe("Draft");
    expect(bodyMounts).toBe(1);
    expect(document.activeElement).toBe(draft);
  });

  it("shows one banner for either failed request and retries only the failed one", async () => {
    await mount(TwoWireTab, { [WIRE_A]: content({ label: "Alpha" }), [WIRE_B]: cut });
    await until(() => banner() !== null, "the banner");
    expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);
    expect(byTestId("body")).toBeNull();
    expect(byTestId("settings-skeleton-account")).toBeNull();
    expect(reads).toEqual({ [WIRE_A]: 1, [WIRE_B]: 1 });

    servers[WIRE_B] = content({ label: "Beta" });
    await click("settings-read-failed-account-retry");
    await until(() => byTestId("body") !== null, "the body");
    expect(banner()).toBeNull();
    expect(must("body-label").textContent).toBe("Alpha+Beta");
    expect(reads).toEqual({ [WIRE_A]: 1, [WIRE_B]: 2 });
  });

  it("shows one banner and retries both requests when both fail", async () => {
    await mount(TwoWireTab, { [WIRE_A]: cut, [WIRE_B]: cut });
    await until(() => banner() !== null && reads[WIRE_B] === 1, "the banner");
    await settle();
    expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);

    servers[WIRE_A] = content({ label: "Alpha" });
    servers[WIRE_B] = content({ label: "Beta" });
    await click("settings-read-failed-account-retry");
    await until(() => byTestId("body") !== null, "the body");
    expect(banner()).toBeNull();
    expect(reads).toEqual({ [WIRE_A]: 2, [WIRE_B]: 2 });
  });

  it("keeps the first banner when the two initial requests fail in reverse order", async () => {
    await mount(TwoWireTab, { [WIRE_A]: cut, [WIRE_B]: cut }, { hold: true });
    await until(() => held?.length === 2, "both first reads");
    await act(async () => {
      heldBy[WIRE_B]?.();
    });
    await until(() => banner() !== null, "the banner");
    const first = banner();
    expect(unpressable(retry())).toBe(false);
    await act(async () => {
      retry().focus();
    });

    await act(async () => {
      heldBy[WIRE_A]?.();
    });
    await settle();
    expect(banner()).toBe(first);
    expect(document.activeElement).toBe(retry());
    expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);
    expect(reads).toEqual({ [WIRE_A]: 1, [WIRE_B]: 1 });
  });

  it("replaces the banner once after both retries fail and focuses the new enabled action", async () => {
    await mount(TwoWireTab, { [WIRE_A]: cut, [WIRE_B]: cut });
    await until(() => banner() !== null && reads[WIRE_B] === 1, "the banner");
    await settle();
    const first = banner();

    held = [];
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held?.length === 2, "both re-reads");
    // The first wire fails again while the second is still on its way.
    await act(async () => {
      heldBy[WIRE_A]?.();
    });
    await settle();
    expect(banner()).toBe(first);
    expect(unpressable(retry())).toBe(true);

    await act(async () => {
      heldBy[WIRE_B]?.();
    });
    await until(() => banner() !== first, "the redraw");
    const second = banner();
    await settle();
    expect(banner()).toBe(second);
    expect(unpressable(retry())).toBe(false);
    expect(document.activeElement).toBe(retry());
    expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);
    expect(reads).toEqual({ [WIRE_A]: 2, [WIRE_B]: 2 });
  });

  it("replaces the banner once and focuses retry when only the second retry fails", async () => {
    await mount(TwoWireTab, { [WIRE_A]: cut, [WIRE_B]: cut });
    await until(() => banner() !== null && reads[WIRE_B] === 1, "the banner");
    await settle();
    const first = banner();

    servers[WIRE_A] = content({ label: "Alpha" });
    held = [];
    await act(async () => {
      retry().focus();
      retry().click();
    });
    await until(() => held?.length === 2, "both re-reads");
    // The first wire arrives; the Banner now speaks for the second, still on its way.
    await act(async () => {
      heldBy[WIRE_A]?.();
    });
    await settle();
    expect(banner()).toBe(first);
    expect(unpressable(retry())).toBe(true);
    expect(byTestId("body")).toBeNull();

    await act(async () => {
      heldBy[WIRE_B]?.();
    });
    await until(() => banner() !== first, "the redraw");
    const second = banner();
    await settle();
    expect(banner()).toBe(second);
    expect(unpressable(retry())).toBe(false);
    expect(document.activeElement).toBe(retry());
    expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);
    expect(byTestId("body")).toBeNull();
    expect(byTestId("settings-skeleton-account")).toBeNull();
  });

  it("silently preserves visible tab content and draft input on failed polls and updates on success", async () => {
    await mount(TwoWireTab, {
      [WIRE_A]: content({ label: "Alpha" }),
      [WIRE_B]: content({ label: "Beta" }),
    });
    await until(() => byTestId("body") !== null, "the body");
    const body = must("body");
    await type(must<HTMLInputElement>("body-draft"), "Draft");

    servers[WIRE_A] = cut;
    servers[WIRE_B] = cut;
    await timedPass(router);
    await timedPass(router);
    expect(reads).toEqual({ [WIRE_A]: 3, [WIRE_B]: 3 });
    expect(banner()).toBeNull();
    expect(document.querySelector("[role='alert']")).toBeNull();
    expect(byTestId("settings-skeleton-account")).toBeNull();
    expect(must("body")).toBe(body);
    expect(must<HTMLInputElement>("body-draft").value).toBe("Draft");
    expect(bodyMounts).toBe(1);
    expect((handed[WIRE_A] ?? []).some((value) => isReadFailed(value))).toBe(false);

    servers[WIRE_A] = content({ label: "New alpha" });
    servers[WIRE_B] = content({ label: "Beta" });
    await timedPass(router);
    expect(must("body-label").textContent).toBe("New alpha+Beta");
    expect(must("body")).toBe(body);
    expect(banner()).toBeNull();
    expect(byTestId("boundary")).toBeNull();
  });

  it("preserves the manual refresh banner unchanged on subsequent poll failure", async () => {
    await mount(OneWireTab, { [WIRE_A]: content({ label: "First item" }) });
    await until(() => byTestId("body") !== null, "the body");
    servers[WIRE_A] = cut;
    await act(async () => {
      await router.revalidate();
    });
    await until(() => banner() !== null, "the banner");
    const first = banner();
    await timedPass(router);
    await timedPass(router);
    expect(banner()).toBe(first);
    expect(document.querySelectorAll("[role='alert']")).toHaveLength(1);
  });

  it("announces unavailable empty tabs once and restores content automatically on successful polling", async () => {
    await mount(OneWireTab, { [WIRE_A]: cut });
    await until(() => banner() !== null, "the banner");
    const first = banner();
    await timedPass(router);
    await timedPass(router);
    expect(reads[WIRE_A]).toBe(3);
    expect(banner()).toBe(first);

    servers[WIRE_A] = content({ label: "Arrived" });
    await timedPass(router);
    await until(() => banner() === null, "the banner to go");
    expect(must("body-label").textContent).toBe("Arrived");
  });

  it("replaces the banner and focuses retry on manual failure during polling even with existing content", async () => {
    await mount(OneWireTab, { [WIRE_A]: content({ label: "First item" }) });
    await until(() => byTestId("body") !== null, "the body");
    servers[WIRE_A] = cut;
    await act(async () => {
      await router.revalidate();
    });
    await until(() => banner() !== null, "the banner");
    const first = banner();
    await whileTimedPassRuns(router, async () => {
      await act(async () => {
        retry().focus();
        retry().click();
      });
      await until(() => banner() !== null && banner() !== first, "the Banner drawn anew");
    });
    expect(banner()?.textContent).toContain(READ_FAILED);
    expect(document.activeElement).toBe(retry());
    expect(must("body-label").textContent).toBe("First item");
  });

  it("forwards 401 reads to the error boundary", async () => {
    const unauthorized = await thrownRouteError({ error: "unauthorized" }, { status: 401 });
    await mount(OneWireTab, { [WIRE_A]: () => unauthorized });
    await until(() => byTestId("boundary") !== null, "the boundary");
    expect(banner()).toBeNull();
  });
});

const PHONE: PhoneSettingsData = {
  smsConfigured: true,
  allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
  phone: null,
  contactUse: true,
  twoFactorEnabled: false,
  deleteAsksPassword: false,
  pending: null,
};

const CANDIDATE_SECURITY: SecuritySettingsData = {
  hasCredential: true,
  twoFactorStartAsksPassword: true,
  passkeyRegistration: "ready",
  twoFactorEnabled: false,
  passkeys: [{ id: "passkey-1", name: "Local key", createdAt: null }],
  sms: {
    configured: true,
    allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
    phone: null,
    enrollment: null,
  },
};

const STAFF_SECURITY: StaffSecuritySettingsData = {
  twoFactorEnabled: false,
  twoFactorRequired: false,
  hasCredential: true,
  twoFactorStartAsksPassword: true,
  backupCodesRemaining: null,
  passkeys: [{ id: "passkey-1", name: "Local key", createdAt: null }],
};

function PhoneTab() {
  const data = useSettingsRead<PhoneSettingsData>(WIRE_A);
  return (
    <SettingsTabRead tab="account" wires={[WIRE_A]}>
      {data === undefined ? undefined : <PhoneSettings data={data} action={WIRE_A} />}
    </SettingsTabRead>
  );
}

function CandidateSecurityTab() {
  const data = useSettingsRead<SecuritySettingsData>(WIRE_A);
  return (
    <SettingsTabRead tab="account" wires={[WIRE_A]}>
      {data === undefined ? undefined : <SecuritySettings data={data} action={WIRE_A} />}
    </SettingsTabRead>
  );
}

function StaffSecurityTab() {
  const data = useSettingsRead<StaffSecuritySettingsData>(WIRE_A);
  return (
    <SettingsTabRead tab="account" wires={[WIRE_A]}>
      {data === undefined ? undefined : <StaffSecuritySettings data={data} action={WIRE_A} />}
    </SettingsTabRead>
  );
}

describe("failed refreshes initiated by cards (D-295)", () => {
  it("keeps the phone card mounted under a banner after successful submission and failed refresh", async () => {
    await mount(PhoneTab, { [WIRE_A]: content(PHONE) });
    await until(() => byTestId("phone-settings") !== null, "the phone card");
    const card = must("phone-settings");
    await type(must<HTMLInputElement>("phone-number-input"), "9012345678");

    servers[WIRE_A] = cut;
    await click("phone-send-code");
    await until(() => banner() !== null, "the banner");
    await settle();

    expect(must("phone-settings")).toBe(card);
    expect(byTestId("phone-input-stage")).not.toBeNull();
    expect(follows(must("settings-read-failed-account"), card)).toBe(true);
    expect(document.querySelectorAll("[data-testid='settings-read-failed-account']")).toHaveLength(
      1,
    );
    expect(byTestId("settings-skeleton-account")).toBeNull();
    expect(byTestId("boundary")).toBeNull();

    // Reading again shows the stage the send moved the card to.
    servers[WIRE_A] = content({
      ...PHONE,
      pending: {
        phone: "+819012345678",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
        resendsRemaining: 3,
      },
    });
    await click("settings-read-failed-account-retry");
    await until(() => byTestId("phone-code-stage") !== null, "the code stage");
    expect(banner()).toBeNull();
    expect(must("phone-settings")).toBe(card);
  });

  it("preserves candidate passkeys and registration confirmation under a refresh error", async () => {
    candidateAuth.addPasskey.mockResolvedValue({ data: {}, error: null });
    await mount(CandidateSecurityTab, { [WIRE_A]: content(CANDIDATE_SECURITY) });
    await until(() => byTestId("passkey-list") !== null, "the passkey list");
    const list = must("passkey-list");

    servers[WIRE_A] = cut;
    await click("passkey-add");
    await until(() => banner() !== null, "the banner");

    expect(must("passkey-list")).toBe(list);
    expect(list.textContent).toContain("Local key");
    expect(must("passkey-add-message").textContent).toContain("パスキーを登録しました。");
    expect(follows(must("settings-read-failed-account"), list)).toBe(true);
    expect(byTestId("boundary")).toBeNull();
    expect(reads[WIRE_A]).toBe(2);

    servers[WIRE_A] = content({
      ...CANDIDATE_SECURITY,
      passkeys: [
        ...CANDIDATE_SECURITY.passkeys,
        { id: "passkey-2", name: "Added key", createdAt: null },
      ],
    });
    await click("settings-read-failed-account-retry");
    await until(() => must("passkey-list").textContent?.includes("Added key") === true, "the row");
    expect(banner()).toBeNull();
    expect(must("passkey-list")).toBe(list);
    expect(reads[WIRE_A]).toBe(3);
  });

  it("preserves staff passkeys and registration confirmation under a refresh error", async () => {
    orgAuth.addPasskey.mockResolvedValue({ data: {}, error: null });
    await mount(StaffSecurityTab, { [WIRE_A]: content(STAFF_SECURITY) });
    await until(() => byTestId("passkey-list") !== null, "the passkey list");
    const list = must("passkey-list");

    servers[WIRE_A] = cut;
    await click("passkey-add");
    await until(() => banner() !== null, "the banner");

    expect(must("passkey-list")).toBe(list);
    expect(list.textContent).toContain("Local key");
    expect(must("passkey-add-message").textContent).toContain("パスキーを登録しました。");
    expect(follows(must("settings-read-failed-account"), list)).toBe(true);
    expect(byTestId("boundary")).toBeNull();
    expect(reads[WIRE_A]).toBe(2);
  });
});
