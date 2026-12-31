// @vitest-environment jsdom
import { mountWithPreparation } from "../testing/auth-entry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useActionData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/org-signup";
import OrgSignup from "./org-signup";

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
/** What the stub action answers; null answers `{ sent: true }`. */
let refusal: { error: string; field: string } | { error: string } | null = null;
/** When set, the next post waits on this gate before it is answered. */
let holdNext: Promise<void> | null = null;
/** When set, the sign-in page's loader waits on this gate (a plain link move in flight). */
let holdSigninLoader: Promise<void> | null = null;

function PageHarness() {
  const actionData = useActionData();
  const props = { loaderData: { metaTitle: "x" }, actionData, params: {} };
  return <OrgSignup {...(props as unknown as Route.ComponentProps)} />;
}

async function mount(): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/org/signup",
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
          return { sent: true, email: body.email };
        },
      },
      {
        path: "/org/signin",
        element: <p data-testid="signin-landed">Log in</p>,
        loader: async () => {
          if (holdSigninLoader !== null) await holdSigninLoader;
          return null;
        },
      },
    ],
    { initialEntries: ["/org/signup"] },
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
  holdSigninLoader = null;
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
    byTestId("org-signup-submit")?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** The field's refusal as the person meets it: the sentence, the links, the flag. */
function expectFieldRefusal(testId: string, sentence: string): void {
  const error = byTestId(`${testId}-error`);
  expect(error?.getAttribute("role")).toBe("alert");
  expect(error?.textContent).toBe(sentence);
  expect(input(testId).getAttribute("aria-invalid")).toBe("true");
  expect(input(testId).getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
}

const COMPANY = "会社名を入力してください。";
const FOUNDER = "氏名を入力してください。";
const EMAIL = "有効なメールアドレスを入力してください。";

describe("empty submissions (AC1 / AC7 / AC9)", () => {
  it("blocks submission with three Japanese field errors and a focused summary without native required", async () => {
    await mount();
    // The entrance frame carries its own hidden locale form; the one that
    // owns the submit is the application form.
    const form = byTestId("org-signup-submit")?.closest("form");
    expect(form?.hasAttribute("novalidate")).toBe(true);
    for (const id of ["org-signup-company", "org-signup-founder", "org-signup-email"]) {
      expect(input(id).required).toBe(false);
    }
    expect(byTestId("org-signup-error-summary")).toBeNull();

    await press();

    expect(actionBodies).toHaveLength(0);
    expectFieldRefusal("org-signup-company", COMPANY);
    expectFieldRefusal("org-signup-founder", FOUNDER);
    expectFieldRefusal("org-signup-email", EMAIL);
    // The browser has no sentence of its own: nothing was `required`.
    expect(input("org-signup-company").validationMessage).toBe("");
    const summary = byTestId("org-signup-error-summary");
    expect(summary?.textContent).toContain("修正が必要な項目が3件あります");
    const items = Array.from(summary?.querySelectorAll("li a") ?? []).map((a) => a.textContent);
    expect(items).toEqual([`会社名: ${COMPANY}`, `氏名: ${FOUNDER}`, `メールアドレス: ${EMAIL}`]);
    expect(document.activeElement).toBe(summary);
    expect(byTestId("org-signup-error")).toBeNull();
  });

  it("clears errors while typing and keeps only the email missing @ in the blocking summary", async () => {
    await mount();
    await press();
    await fill("org-signup-company", "Verification Ltd.");
    expect(byTestId("org-signup-company-error")).toBeNull();
    await fill("org-signup-founder", "Taro Verify");
    await fill("org-signup-email", "nobody");
    expect(byTestId("org-signup-email-error")).toBeNull();

    await press();

    expect(actionBodies).toHaveLength(0);
    expect(byTestId("org-signup-company-error")).toBeNull();
    expect(byTestId("org-signup-founder-error")).toBeNull();
    expectFieldRefusal("org-signup-email", EMAIL);
    expect(byTestId("org-signup-error-summary")?.textContent).toContain(
      "修正が必要な項目が1件あります",
    );

    // Every field filled: the send leaves.
    await fill("org-signup-email", "founder@example.com");
    await press();
    expect(actionBodies).toEqual([
      {
        companyName: "Verification Ltd.",
        founderName: "Taro Verify",
        email: "founder@example.com",
      },
    ]);
    expect(byTestId("org-signup-sent")).not.toBeNull();
  });
});

describe("field-specific action refusals (AC2)", () => {
  it("shows companyName 400 errors inline and in the summary without a banner", async () => {
    refusal = { error: COMPANY, field: "companyName" };
    await mount();
    await fill("org-signup-company", "   ");
    await fill("org-signup-founder", "Taro Verify");
    await fill("org-signup-email", "founder@example.com");
    // The client trims too, so the whitespace name stops here first; the
    // action's answer is reached by a name the client accepts.
    await fill("org-signup-company", "x");
    await press();
    expect(actionBodies).toHaveLength(1);
    expectFieldRefusal("org-signup-company", COMPANY);
    expect(byTestId("org-signup-error-summary")?.querySelector("li a")?.textContent).toBe(
      `会社名: ${COMPANY}`,
    );
    expect(byTestId("org-signup-error")).toBeNull();
  });

  it("reports unscoped delivery failures only in a banner without field or summary errors", async () => {
    refusal = { error: "The email could not be sent. Please try again later." };
    await mount();
    await fill("org-signup-company", "Verification Ltd.");
    await fill("org-signup-founder", "Taro Verify");
    await fill("org-signup-email", "founder@example.com");
    await press();
    expect(byTestId("org-signup-error")?.textContent).toBe(
      "The email could not be sent. Please try again later.",
    );
    expect(byTestId("org-signup-error-summary")).toBeNull();
    expect(byTestId("org-signup-company-error")).toBeNull();
  });
});

describe("spinning Register only on its own submission", () => {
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
    const node = byTestId("org-signup-submit");
    if (!(node instanceof HTMLButtonElement)) throw new Error("org-signup-submit missing");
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
  async function fillAll(): Promise<void> {
    await fill("org-signup-company", "Verification Ltd.");
    await fill("org-signup-founder", "Taro Verify");
    await fill("org-signup-email", "founder@example.com");
  }

  it("retains focus with aria-busy and aria-disabled instead of native disabled while submitting", async () => {
    await mountWithPreparation(mount);
    expectIdle();
    await fillAll();
    const release = hold();
    await pressFocused();

    expect(actionBodies).toHaveLength(1);
    expectSpinning();
    expect(document.activeElement).toBe(hand());

    await release();
  });

  it("reenables the focused control and stops spinning on server refusal", async () => {
    refusal = { error: "The email could not be sent. Please try again later." };
    await mount();
    await fillAll();
    const release = hold();
    await pressFocused();
    await release();

    expect(byTestId("org-signup-error")).not.toBeNull();
    expectIdle();
    expect(document.activeElement).toBe(hand());
  });

  it("uses native disabled without spinning during link navigation", async () => {
    let open: () => void = () => {};
    holdSigninLoader = new Promise<void>((resolve) => {
      open = resolve;
    });
    await mount();
    await act(async () => {
      byTestId("org-signup-to-signin")?.click();
    });

    expect(router.state.navigation.state).toBe("loading");
    expect(hand().getAttribute("aria-busy")).toBeNull();
    expect(hand().disabled).toBe(true);

    await act(async () => {
      open();
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(router.state.location.pathname).toBe("/org/signin");
  });
});
