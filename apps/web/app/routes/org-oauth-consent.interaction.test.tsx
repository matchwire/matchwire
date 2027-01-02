// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useActionData } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { summarizeGrant } from "../auth/consent-summary";
import { settleOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/org-oauth-consent";
import OrgOAuthConsent from "./org-oauth-consent";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;
/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
/** When set, the next post waits on this gate before it is answered. */
let holdNext: Promise<void> | null = null;

const REFUSED = "Could not complete authorization.";

const SCOPES = ["evaluation:read", "evaluation:write", "offline_access"];

const LOADER_DATA = {
  metaTitle: "Authorize connection — matchwire",
  clientName: "Codex",
  organizationName: "Example Corp",
  staffName: "Taro Recruiter",
  staffEmail: "taro@example.com",
  seat: "evaluator",
  screen: "shown",
  scopes: SCOPES,
  // Composed as the loader composes it.
  summary: summarizeGrant(
    "evaluator",
    SCOPES,
    "ja",
    (key) => jaTestInstance().t(`auth:${key}`),
    (scope) => scope,
  ),
  grant: "client_id=codex&scope=posting%3Awrite&sig=signed",
  returnHost: "claude.ai",
};

function PageHarness() {
  const actionData = useActionData();
  const props = { loaderData: LOADER_DATA, actionData, params: {} };
  return <OrgOAuthConsent {...(props as unknown as Route.ComponentProps)} />;
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/org/oauth/consent",
        Component: PageHarness,
        action: async ({ request }) => {
          const body = await receive(request);
          // As the route answers a failed decision: it names the screen whose
          // approval left the acts out.
          const declined = body._action === "accept" && body.act === undefined ? body.screen : null;
          return data({ error: REFUSED, declined }, { status: 400 });
        },
      },
    ],
    { initialEntries: ["/org/oauth/consent"] },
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

/** The stub action's reading of a post, held at the gate when one is set. */
async function receive(request: Request): Promise<Record<string, string>> {
  const body: Record<string, string> = {};
  for (const [name, value] of (await request.formData()).entries()) {
    if (typeof value === "string") body[name] = value;
  }
  actionBodies.push(body);
  if (holdNext !== null) {
    const gate = holdNext;
    holdNext = null;
    await gate;
  }
  return body;
}

const hand = (testId: string): HTMLButtonElement => {
  const node = container.querySelector(`[data-testid='${testId}']`);
  if (!(node instanceof HTMLButtonElement)) throw new Error(`${testId} missing`);
  return node;
};

/** Hold the next post before its answer; the returned hand lets it go. */
function hold(): () => Promise<void> {
  let open: () => void = () => {};
  holdNext = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    await act(async () => {
      open();
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
}

/** Focus the hand and press it, the way a keyboard press leaves it. */
async function pressFocused(testId: string): Promise<void> {
  hand(testId).focus();
  await act(async () => {
    hand(testId).click();
  });
}

function expectSpinning(testId: string): void {
  expect(hand(testId).getAttribute("aria-busy")).toBe("true");
  expect(hand(testId).getAttribute("aria-disabled")).toBe("true");
  expect(hand(testId).disabled).toBe(false);
}

function expectIdle(testId: string): void {
  expect(hand(testId).getAttribute("aria-busy")).toBeNull();
  expect(hand(testId).getAttribute("aria-disabled")).toBeNull();
  expect(hand(testId).disabled).toBe(false);
}

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  actionBodies = [];
  holdNext = null;
});

describe("spins only the selected consent action", () => {
  it("spins cancel and disables authorization without progress", async () => {
    await mount();
    expectIdle("org-oauth-consent-deny");
    expectIdle("org-oauth-consent-approve");
    const release = hold();
    await pressFocused("org-oauth-consent-deny");

    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?._action).toBe("deny");
    expectSpinning("org-oauth-consent-deny");
    expect(document.activeElement).toBe(hand("org-oauth-consent-deny"));
    expect(hand("org-oauth-consent-approve").getAttribute("aria-busy")).toBeNull();
    expect(hand("org-oauth-consent-approve").disabled).toBe(true);

    await release();
  });

  it("spins authorization and disables cancel without progress", async () => {
    await mount();
    const release = hold();
    await pressFocused("org-oauth-consent-approve");

    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?._action).toBe("accept");
    expectSpinning("org-oauth-consent-approve");
    expect(document.activeElement).toBe(hand("org-oauth-consent-approve"));
    expect(hand("org-oauth-consent-deny").getAttribute("aria-busy")).toBeNull();
    expect(hand("org-oauth-consent-deny").disabled).toBe(true);

    await release();
  });

  it("restores both controls after rejection and retains focus on the selected action", async () => {
    await mount();
    const release = hold();
    await pressFocused("org-oauth-consent-approve");
    await release();

    expectIdle("org-oauth-consent-approve");
    expectIdle("org-oauth-consent-deny");
    expect(document.activeElement).toBe(hand("org-oauth-consent-approve"));
  });
});

describe("the switch decides what an approval sends and what the permission list holds", () => {
  const actSwitch = (): HTMLInputElement => {
    const node = container.querySelector("[data-testid='org-oauth-consent-act']");
    if (!(node instanceof HTMLInputElement)) throw new Error("switch missing");
    return node;
  };
  /** The list opens over the card, in a layer of the document. */
  const list = () => document.querySelector("[data-testid='org-oauth-consent-scopes']");
  const part = (name: string) =>
    document.querySelector(`[data-testid='org-oauth-consent-scopes-${name}']`)?.textContent ?? null;
  async function openList(): Promise<void> {
    await pressFocused("org-oauth-consent-scopes-toggle");
    await settleOverlayOpenFocus();
  }
  async function closeList(): Promise<void> {
    const close = document.querySelector("[data-testid='dialog-close']");
    if (!(close instanceof HTMLElement)) throw new Error("close missing");
    await act(async () => close.click());
    await settleOverlayOpenFocus();
  }

  it("sends act=on while the switch is on, and no such field once it is off", async () => {
    await mount();
    expect(actSwitch().checked).toBe(true);
    await pressFocused("org-oauth-consent-approve");
    await act(async () => actSwitch().click());
    expect(actSwitch().checked).toBe(false);
    await pressFocused("org-oauth-consent-approve");
    await pressFocused("org-oauth-consent-deny");
    expect(actionBodies.map((body) => [body._action, body.act])).toEqual([
      ["accept", "on"],
      ["accept", undefined],
      ["deny", undefined],
    ]);
  });

  it("keeps the switch off through a failed submission, and the retry sends the same answer", async () => {
    await mount();
    await act(async () => actSwitch().click());
    const release = hold();
    await pressFocused("org-oauth-consent-approve");
    await release();
    expect(container.querySelector("[role='alert']")?.textContent).toContain(REFUSED);
    expect(actSwitch().checked).toBe(false);
    await pressFocused("org-oauth-consent-approve");
    expect(actionBodies.map((body) => body.act)).toEqual([undefined, undefined]);
  });

  it("the list opens over the card and holds what the approving button grants", async () => {
    await mount();
    expect(list()).toBeNull();
    await openList();
    // The card stays where it is: the decision is still in the document.
    expect(hand("org-oauth-consent-approve")).toBeTruthy();
    expect(document.querySelector("[role='dialog']")?.textContent).toContain("権限の一覧");
    expect(part("views")).toBe("閲覧依頼された評価と候補者の情報");
    expect(part("acts")).toBe("自分の代わりの操作担当の候補者の評価とコメントを保存する");
    // Two parts stand side by side from the width that holds them.
    expect(list()?.className).toContain("sm:grid-cols-2");
    expect(list()?.querySelectorAll("ul.list-disc")).toHaveLength(2);
    await closeList();
    expect(list()).toBeNull();

    await act(async () => actSwitch().click());
    await openList();
    expect(part("views")).toBe("閲覧依頼された評価と候補者の情報");
    expect(part("acts")).toBeNull();
    expect(list()?.className).not.toContain("sm:grid");
    await closeList();

    await act(async () => actSwitch().click());
    await openList();
    expect(part("acts")).toBe("自分の代わりの操作担当の候補者の評価とコメントを保存する");
  });
});
