// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useActionData } from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/org-signup-verify";
import OrgSignupVerify from "./org-signup-verify";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;
let actionBodies: Record<string, string>[] = [];
let refusal: { error: string; field: string } | { error: string } | null = null;
/** When set, the next post waits on this gate before it is answered. */
let holdNext: Promise<void> | null = null;

const PENDING = { companyName: "Verification Ltd.", email: "founder@example.com" };

function PageHarness() {
  const actionData = useActionData();
  const props = { loaderData: { metaTitle: "x", pending: PENDING }, actionData, params: {} };
  return <OrgSignupVerify {...(props as unknown as Route.ComponentProps)} />;
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/org/signup/verify",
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
          if (refusal !== null) return data(refusal, { status: 400 });
          return null;
        },
      },
    ],
    { initialEntries: ["/org/signup/verify?token=tok"] },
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
  refusal = null;
  holdNext = null;
});

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const input = (testId: string): HTMLInputElement => {
  const node = byTestId(testId);
  if (!(node instanceof HTMLInputElement)) throw new Error(`${testId} missing`);
  return node;
};

async function fill(testId: string, value: string): Promise<void> {
  await setInputValue(input(testId), value);
}

async function press(): Promise<void> {
  await act(async () => {
    byTestId("org-signup-verify-submit")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function expectFieldRefusal(testId: string, sentence: string): void {
  const error = byTestId(`${testId}-error`);
  expect(error?.getAttribute("role")).toBe("alert");
  expect(error?.textContent).toBe(sentence);
  expect(input(testId).getAttribute("aria-invalid")).toBe("true");
  expect(input(testId).getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
}

const REQUIRED = "パスワードを入力してください。";
const TOO_SHORT = "パスワードは8文字以上にしてください。";
const MISMATCH = "新しいパスワード（確認）が一致しません。";

describe("empty submissions (AC3 / AC7 / AC9)", () => {
  it("blocks submission with two Japanese password errors and a focused summary while retaining minLength without native required", async () => {
    await mount();
    const form = byTestId("org-signup-verify-submit")?.closest("form");
    expect(form?.hasAttribute("novalidate")).toBe(true);
    expect(input("org-signup-verify-password").required).toBe(false);
    expect(input("org-signup-verify-password-confirm").required).toBe(false);
    expect(input("org-signup-verify-password").minLength).toBe(8);

    await press();

    expect(actionBodies).toHaveLength(0);
    expectFieldRefusal("org-signup-verify-password", REQUIRED);
    expectFieldRefusal("org-signup-verify-password-confirm", REQUIRED);
    expect(input("org-signup-verify-password").validationMessage).toBe("");
    const summary = byTestId("org-signup-verify-error-summary");
    expect(summary?.textContent).toContain("修正が必要な項目が2件あります");
    expect(document.activeElement).toBe(summary);
    expect(byTestId("org-signup-verify-error")).toBeNull();
  });

  it("requires at least eight characters inline and submits once both passwords are valid", async () => {
    await mount();
    await fill("org-signup-verify-password", "short");
    await fill("org-signup-verify-password-confirm", "short");
    await press();
    expect(actionBodies).toHaveLength(0);
    expectFieldRefusal("org-signup-verify-password", TOO_SHORT);
    expect(byTestId("org-signup-verify-password-confirm-error")).toBeNull();
    expect(byTestId("org-signup-verify-error-summary")?.textContent).toContain(
      "修正が必要な項目が1件あります",
    );

    await fill("org-signup-verify-password", "long-enough-1");
    expect(byTestId("org-signup-verify-password-error")).toBeNull();
    await fill("org-signup-verify-password-confirm", "long-enough-1");
    await press();
    expect(actionBodies).toEqual([{ password: "long-enough-1", passwordConfirm: "long-enough-1" }]);
  });
});

describe("action refusals (AC3)", () => {
  it("shows passwordConfirm 400 errors inline and in the summary without a banner", async () => {
    refusal = { error: REQUIRED, field: "passwordConfirm" };
    await mount();
    await fill("org-signup-verify-password", "long-enough-1");
    await fill("org-signup-verify-password-confirm", "long-enough-1");
    await press();
    expect(actionBodies).toHaveLength(1);
    expectFieldRefusal("org-signup-verify-password-confirm", REQUIRED);
    expect(byTestId("org-signup-verify-error-summary")?.querySelector("li a")?.textContent).toBe(
      `パスワード(確認): ${REQUIRED}`,
    );
    expect(byTestId("org-signup-verify-error")).toBeNull();
  });

  it("keeps confirmation mismatch errors in the banner without field attribution", async () => {
    refusal = { error: MISMATCH };
    await mount();
    await fill("org-signup-verify-password", "long-enough-1");
    await fill("org-signup-verify-password-confirm", "long-enough-2");
    await press();
    expect(byTestId("org-signup-verify-error")?.textContent).toBe(MISMATCH);
    expect(byTestId("org-signup-verify-error-summary")).toBeNull();
    expect(byTestId("org-signup-verify-password-confirm-error")).toBeNull();
  });
});

describe("spinning the completion action only during its submission", () => {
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
  const hand = (): HTMLButtonElement => {
    const node = byTestId("org-signup-verify-submit");
    if (!(node instanceof HTMLButtonElement)) throw new Error("org-signup-verify-submit missing");
    return node;
  };
  /** Focus the hand and press it, the way a keyboard press leaves it. */
  async function pressFocused(): Promise<void> {
    hand().focus();
    await act(async () => {
      hand().click();
    });
  }
  function expectSpinning(): void {
    expect(hand().getAttribute("aria-busy")).toBe("true");
    expect(hand().getAttribute("aria-disabled")).toBe("true");
    expect(hand().disabled).toBe(false);
  }
  function expectIdle(): void {
    expect(hand().getAttribute("aria-busy")).toBeNull();
    expect(hand().getAttribute("aria-disabled")).toBeNull();
    expect(hand().disabled).toBe(false);
  }

  it("retains focus with aria-busy and aria-disabled instead of native disabled while submitting", async () => {
    await mount();
    expectIdle();
    await fill("org-signup-verify-password", "long-enough-1");
    await fill("org-signup-verify-password-confirm", "long-enough-1");
    const release = hold();
    await pressFocused();

    expect(actionBodies).toHaveLength(1);
    expectSpinning();
    expect(document.activeElement).toBe(hand());

    await release();
  });

  it("reenables the focused control and stops spinning on server refusal", async () => {
    refusal = { error: MISMATCH };
    await mount();
    await fill("org-signup-verify-password", "long-enough-1");
    await fill("org-signup-verify-password-confirm", "long-enough-2");
    const release = hold();
    await pressFocused();
    await release();

    expect(byTestId("org-signup-verify-error")?.textContent).toBe(MISMATCH);
    expectIdle();
    expect(document.activeElement).toBe(hand());
  });
});
