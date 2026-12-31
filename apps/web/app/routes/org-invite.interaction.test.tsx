// @vitest-environment jsdom
import { mountWithPreparation } from "../testing/auth-entry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useActionData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/org-invite";
import OrgInvite from "./org-invite";

vi.mock("../edition-web-fragment-table", () => import("../testing/auth-entry"));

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

const INVITATION = {
  organizationName: "Aoba Instruments Ltd.",
  email: "invitee@example.com",
  role: "evaluator" as const,
};
const REFUSED = "Could not accept this invitation.";

function PageHarness() {
  const actionData = useActionData();
  const props = {
    loaderData: { invitation: INVITATION, metaTitle: "Invitation" },
    actionData,
    params: {},
  };
  return <OrgInvite {...(props as unknown as Route.ComponentProps)} />;
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/org/invite",
        Component: PageHarness,
        action: async ({ request }) => {
          await receive(request);
          return data({ error: REFUSED }, { status: 400 });
        },
      },
    ],
    { initialEntries: ["/org/invite?token=tok"] },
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

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const hand = (testId: string): HTMLButtonElement => {
  const node = byTestId(testId);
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

function fillAll(): void {
  const name = byTestId("org-invite-name");
  const password = byTestId("org-invite-password");
  if (!(name instanceof HTMLInputElement) || !(password instanceof HTMLInputElement)) {
    throw new Error("invite form inputs missing");
  }
  name.value = "Taro Verify";
  password.value = "long-enough-password-1";
}

describe("invitation acceptance spins only during its own submission", () => {
  it("retains focus with aria-busy and aria-disabled instead of native disabled while submitting", async () => {
    await mountWithPreparation(mount);
    expectIdle("org-invite-submit");
    fillAll();
    const release = hold();
    await pressFocused("org-invite-submit");

    expect(actionBodies).toEqual([{ name: "Taro Verify", password: "long-enough-password-1" }]);
    expectSpinning("org-invite-submit");
    expect(document.activeElement).toBe(hand("org-invite-submit"));

    await release();
  });

  it("reenables the focused control and stops spinning on server refusal", async () => {
    await mount();
    fillAll();
    const release = hold();
    await pressFocused("org-invite-submit");
    await release();

    expect(byTestId("org-invite-error")?.textContent).toBe(REFUSED);
    expectIdle("org-invite-submit");
    expect(document.activeElement).toBe(hand("org-invite-submit"));
  });
});
