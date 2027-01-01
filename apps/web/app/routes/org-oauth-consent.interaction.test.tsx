// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useActionData } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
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

const LOADER_DATA = {
  metaTitle: "Authorize connection — matchwire",
  clientName: "Codex",
  organizationName: "Example Corp",
  staffName: "Taro Recruiter",
  staffEmail: "taro@example.com",
  seat: "evaluator",
  screen: "shown",
  scopes: ["evaluation:read", "evaluation:write", "offline_access"],
  addedScopeLabels: {},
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
          await receive(request);
          return data({ error: REFUSED }, { status: 400 });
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

it("keeps the selected reads through a failed submission and retries with the same choice", async () => {
  await mount();
  const read = container.querySelector<HTMLInputElement>('input[value="read"]');
  const full = container.querySelector<HTMLInputElement>('input[value="full"]');
  if (!read || !full) throw new Error("missing choices");
  expect(full.checked).toBe(true);
  const row = () => container.querySelector('[data-testid="org-oauth-scope-evaluation_write"]');
  await pressFocused("org-oauth-consent-scopes-toggle");
  await act(async () => read.click());
  expect(row()).toBeNull();
  await act(async () => full.click());
  expect(row()).not.toBeNull();
  await act(async () => read.click());
  expect(hand("org-oauth-consent-scopes-toggle").textContent).toContain("2件");
  expect(
    container.querySelector('[data-testid="org-oauth-scope-offline_access"]')?.textContent,
  ).toBe("アプリは再確認なしで接続を更新できます。");
  const release = hold();
  await pressFocused("org-oauth-consent-approve");
  expect(read.disabled).toBe(true);
  await release();
  expect(read.checked).toBe(true);
  expect(row()).toBeNull();
  await pressFocused("org-oauth-consent-approve");
  expect(actionBodies.map((body) => body.tier)).toEqual(["read", "read"]);
});
