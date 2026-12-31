// @vitest-environment jsdom
import { mountWithPreparation } from "../testing/auth-entry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useActionData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/org-signin";
import OrgSignIn from "./org-signin";

vi.mock("../edition-web-fragment-table", () => import("../testing/auth-entry"));

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const WRONG_PASSWORD = "Incorrect email or password.";
const WRONG_CODE = "The verification code is incorrect.";

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;
/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
/** When set, the next post waits on this gate before it is answered. */
let holdNext: Promise<void> | null = null;
/** When set, the password step is refused instead of moving to the code step. */
let refusePassword = false;
/** What the loader says about a single sign-on that came back refused. */
let ssoError: false | "failed" | "invitationRequired" = false;

function PageHarness() {
  const actionData = useActionData();
  const props = {
    loaderData: { metaTitle: "x", ssoError, selfSignupEnabled: false },
    actionData,
    params: {},
  };
  return <OrgSignIn {...(props as unknown as Route.ComponentProps)} />;
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/org/signin",
        Component: PageHarness,
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          actionBodies.push(body);
          if (holdNext !== null) {
            const gate = holdNext;
            holdNext = null;
            await gate;
          }
          // The real action's answer shapes: the server drives the step.
          if (body.intent === "identify") return { step: "password" as const, email: body.email };
          if (body.intent === "password") {
            if (refusePassword) {
              return data(
                { error: WRONG_PASSWORD, step: "password" as const, email: body.email },
                { status: 401 },
              );
            }
            return { step: "totp" as const };
          }
          return data({ error: WRONG_CODE, step: "totp" as const }, { status: 401 });
        },
      },
    ],
    { initialEntries: ["/org/signin"] },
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
  actionBodies = [];
  holdNext = null;
  refusePassword = false;
  ssoError = false;
});

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const hand = (testId: string): HTMLButtonElement => {
  const node = byTestId(testId);
  if (!(node instanceof HTMLButtonElement)) throw new Error(`${testId} missing`);
  return node;
};

async function fill(testId: string, value: string): Promise<void> {
  const node = byTestId(testId);
  if (!(node instanceof HTMLInputElement)) throw new Error(`${testId} missing`);
  await setInputValue(node, value);
}

/** Let the router settle a submission. */
async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Focus the hand and press it, the way a keyboard press leaves it. */
async function pressFocused(testId: string): Promise<void> {
  hand(testId).focus();
  await act(async () => {
    hand(testId).click();
  });
}

/** Hold the next post before its answer; the returned hand lets it go. */
function hold(): () => Promise<void> {
  let open: () => void = () => {};
  holdNext = new Promise<void>((resolve) => {
    open = resolve;
  });
  return async () => {
    await act(async () => open());
    await flush();
  };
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

async function toPasswordStep(): Promise<void> {
  await fill("org-signin-email", "staff@example.com");
  await act(async () => {
    hand("org-signin-continue").click();
  });
  await flush();
  expect(byTestId("org-signin-password")).not.toBeNull();
}

async function toTotpStep(): Promise<void> {
  await toPasswordStep();
  await fill("org-signin-password", "long-enough-password-1");
  await act(async () => {
    hand("org-signin-submit").click();
  });
  await flush();
  expect(byTestId("org-signin-totp-code")).not.toBeNull();
}

describe("a single sign-on that came back refused", () => {
  it("tells the person to ask for an invitation when an invitation resolves the refusal", async () => {
    ssoError = "invitationRequired";
    await mountWithPreparation(mount);
    expect(byTestId("org-signin-sso-error")?.textContent).toBe(
      "このメールアドレスではSSOログインを利用できません。所属する組織の管理者に招待を依頼してください。",
    );
  });

  it("keeps the sentence that asks to try again for every other refusal, and shows none without a refusal", async () => {
    ssoError = "failed";
    await mountWithPreparation(mount);
    expect(byTestId("org-signin-sso-error")?.textContent).toBe(
      "SSOログインに失敗しました。もう一度お試しください。",
    );
    await act(async () => {
      root.unmount();
    });
    container.remove();
    ssoError = false;
    await mountWithPreparation(mount);
    expect(byTestId("org-signin-sso-error")).toBeNull();
  });
});

describe("keeping staff sign-in actions focused and spinning only on their own submissions", () => {
  it("retains Continue focus with aria-busy and aria-disabled without native disabled", async () => {
    await mountWithPreparation(mount);
    expectIdle("org-signin-continue");
    await fill("org-signin-email", "staff@example.com");
    const release = hold();
    await pressFocused("org-signin-continue");

    expect(actionBodies).toEqual([{ email: "staff@example.com", intent: "identify" }]);
    expectSpinning("org-signin-continue");
    expect(document.activeElement).toBe(hand("org-signin-continue"));

    await release();
  });

  it("keeps Sign in focused and spinning during password submission", async () => {
    await mount();
    await toPasswordStep();
    expectIdle("org-signin-submit");
    await fill("org-signin-password", "long-enough-password-1");
    const release = hold();
    await pressFocused("org-signin-submit");

    expect(actionBodies[1]?.intent).toBe("password");
    expectSpinning("org-signin-submit");
    expect(document.activeElement).toBe(hand("org-signin-submit"));

    await release();
  });

  it("stops spinning and keeps sign-in focus after an incorrect password", async () => {
    refusePassword = true;
    await mount();
    await toPasswordStep();
    await fill("org-signin-password", "wrong-password-1");
    await pressFocused("org-signin-submit");
    await flush();

    expect(byTestId("org-signin-error")?.textContent).toBe(WRONG_PASSWORD);
    expectIdle("org-signin-submit");
    expect(document.activeElement).toBe(hand("org-signin-submit"));
  });

  it("focuses the verification field on entering the code step", async () => {
    await mount();
    await toPasswordStep();
    await fill("org-signin-password", "long-enough-password-1");
    await pressFocused("org-signin-submit");
    await flush();

    const code = byTestId("org-signin-totp-code");
    expect(code).not.toBeNull();
    expect(document.activeElement).toBe(code);
  });

  it("spins on code submission and retains focus on refusal", async () => {
    await mount();
    await toTotpStep();
    expectIdle("org-signin-totp-submit");
    await fill("org-signin-totp-code", "123456");
    const release = hold();
    await pressFocused("org-signin-totp-submit");

    expect(actionBodies[2]).toMatchObject({ intent: "totp", code: "123456" });
    expectSpinning("org-signin-totp-submit");
    expect(document.activeElement).toBe(hand("org-signin-totp-submit"));

    await release();
    expect(byTestId("org-signin-error")?.textContent).toBe(WRONG_CODE);
    expectIdle("org-signin-totp-submit");
    expect(document.activeElement).toBe(hand("org-signin-totp-submit"));
  });

  it("spins on backup code submission and retains focus on refusal", async () => {
    await mount();
    await toTotpStep();
    await act(async () => {
      hand("org-signin-use-backup-code").click();
    });
    expectIdle("org-signin-backup-submit");
    await fill("org-signin-backup-code", "backup-code-1");
    const release = hold();
    await pressFocused("org-signin-backup-submit");

    expect(actionBodies[2]).toMatchObject({ intent: "backup-code", code: "backup-code-1" });
    expectSpinning("org-signin-backup-submit");
    expect(document.activeElement).toBe(hand("org-signin-backup-submit"));

    await release();
    expect(byTestId("org-signin-error")?.textContent).toBe(WRONG_CODE);
    expectIdle("org-signin-backup-submit");
    expect(document.activeElement).toBe(hand("org-signin-backup-submit"));
  });
});
