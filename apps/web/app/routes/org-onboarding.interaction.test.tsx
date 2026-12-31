// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  Outlet,
  redirect,
  replace,
  RouterProvider,
  useActionData,
  useLoaderData,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { Toaster } from "../components/ui/toast";
import { jaTestInstance } from "../i18n/test-instance";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/org-onboarding";
import OrgOnboarding, { shouldRevalidate } from "./org-onboarding";
import { settleOverlayOpenFocus } from "../components/ui/overlay-open-focus.test-helper";

/**
 * The admin's waiver on /org/onboarding is an organization-wide policy
 * change, so it is confirmed in place before anything is sent: pressing
 * Waive and continue opens the question with focus on Back, backing out
 * (button or Escape) sends nothing and returns focus to the trigger, and
 * Waive posts ONCE on the page's fetcher with the `_panel` marker. The
 * completion is one toast and the page then navigates to the destination
 * the action named. The loader here redirects the moment the policy is off,
 * synchronously — the worst case for the toast: without the route's
 * `shouldRevalidate` that redirect unmounts the page before the completion
 * is ever rendered, and no toast appears.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Server-side policy — the loader redirects once the requirement is off. */
let required = true;
/** When set, the action refuses with this 403 body instead. */
let refusal: string | null = null;
/** When set, `enable-2fa` answers with this field-bound 400 instead. */
let fieldRefusal: string | null = null;
/** When set, `enable-2fa` answers with this field-less 401 (a wrong password) instead. */
let wrongPassword: string | null = null;
/** The step the loader reports. */
let step: "password" | "2fa" = "2fa";
/** Whether the loader says the start asks for the password. */
let startAsksPassword = true;
/** Whether the loader says the person holds a password. */
let hasCredential = true;
/** When set, `change-password` answers with this field-bound 400 instead. */
let passwordRefusal: { error: string; field: string } | null = null;
/** How often the page's loader ran (the first load included). */
let loaderRuns = 0;
/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
/** When set, the next post waits on this gate before it is answered. */
let holdNext: Promise<void> | null = null;

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  const props = { loaderData, actionData, params: {} };
  return <OrgOnboarding {...(props as unknown as Route.ComponentProps)} />;
}

async function mount({ isAdmin }: { isAdmin: boolean }): Promise<void> {
  router = createMemoryRouter(
    [
      {
        path: "/",
        // The toast outlet lives in the root layout and outlives the page.
        element: (
          <>
            <Outlet />
            <Toaster />
          </>
        ),
        children: [
          {
            path: "org/onboarding",
            Component: PageHarness,
            shouldRevalidate,
            loader: () => {
              loaderRuns += 1;
              if (!required) throw redirect("/jobs?via=loader");
              return {
                metaTitle: "x",
                email: "admin@example.com",
                orgName: "Verification Ltd.",
                step,
                twoFactorStartAsksPassword: startAsksPassword,
                hasCredential,
                isAdmin,
                passwordChanged: false,
              };
            },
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
              if (body.intent === "change-password") {
                if (passwordRefusal !== null) return data(passwordRefusal, { status: 400 });
                // A completed change redirects back here; the loader decides the step.
                step = "2fa";
                return replace("/org/onboarding?returnTo=%2Fjobs");
              }
              if (body.intent === "enable-2fa") {
                if (fieldRefusal !== null) {
                  return data({ error: fieldRefusal, field: "password" }, { status: 400 });
                }
                if (wrongPassword !== null) return data({ error: wrongPassword }, { status: 401 });
                return { totpUri: "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP", backupCodes: [] };
              }
              if (refusal !== null) return data({ error: refusal }, { status: 403 });
              required = false;
              return { waived: true, destination: "/jobs" };
            },
          },
          { path: "jobs", element: <p data-testid="landed">Jobs</p> },
        ],
      },
    ],
    { initialEntries: ["/org/onboarding?returnTo=%2Fjobs"] },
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
  required = true;
  refusal = null;
  fieldRefusal = null;
  wrongPassword = null;
  step = "2fa";
  startAsksPassword = true;
  hasCredential = true;
  passwordRefusal = null;
  loaderRuns = 0;
  actionBodies = [];
  holdNext = null;
});

const byTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);

const waivedToasts = (): HTMLElement[] =>
  Array.from(container.querySelectorAll<HTMLElement>("[data-testid='toast']")).filter((node) =>
    node.textContent?.includes("2要素認証の必須を解除しました。"),
  );

async function press(testId: string): Promise<void> {
  await act(async () => {
    byTestId(testId)?.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe("empty 2FA enrollment submissions", () => {
  it("blocks submission with focused Japanese inline feedback without a banner or native required", async () => {
    await mount({ isAdmin: false });
    const password = byTestId("onboarding-2fa-password") as HTMLInputElement;
    expect(password.required).toBe(false);
    expect(password.closest("form")?.hasAttribute("novalidate")).toBe(true);

    await press("onboarding-2fa-start");

    expect(actionBodies).toHaveLength(0);
    const error = byTestId("onboarding-2fa-password-error");
    expect(error?.getAttribute("role")).toBe("alert");
    expect(error?.textContent).toBe("パスワードを入力してください。");
    expect(password.getAttribute("aria-invalid")).toBe("true");
    expect(password.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
    expect(password.validationMessage).toBe("");
    expect(document.activeElement).toBe(password);
    expect(byTestId("onboarding-error")).toBeNull();

    // Typing clears it; a value leaves for the action.
    await setInputValue(password, "pw");
    expect(byTestId("onboarding-2fa-password-error")).toBeNull();
    await press("onboarding-2fa-start");
    expect(actionBodies).toEqual([{ intent: "enable-2fa", password: "pw" }]);
  });

  it("shows password action errors below the field without a banner", async () => {
    fieldRefusal = "Enter your password.";
    await mount({ isAdmin: false });
    const password = byTestId("onboarding-2fa-password") as HTMLInputElement;
    await setInputValue(password, " ");
    await press("onboarding-2fa-start");
    expect(actionBodies).toHaveLength(1);
    expect(byTestId("onboarding-2fa-password-error")?.textContent).toBe("Enter your password.");
    expect(byTestId("onboarding-error")).toBeNull();
  });
});

describe("omitting the initial field for recently verified new enrollees", () => {
  const RECHECK = "Some time has passed. Enter your current password to continue.";

  it("submits only the enrollment action without a field or hint and displays QR setup in place", async () => {
    startAsksPassword = false;
    await mount({ isAdmin: false });
    expect(container.querySelectorAll("input[type='password']")).toHaveLength(0);
    expect(container.textContent).not.toContain("現在のパスワードを入力して開始します。");

    await press("onboarding-2fa-start");

    expect(actionBodies).toEqual([{ intent: "enable-2fa", passwordField: "absent" }]);
    expect(byTestId("onboarding-2fa-code")).not.toBeNull();
    expect(byTestId("onboarding-2fa-start")).toBeNull();
  });

  it("reveals and focuses a persistent password field with inline guidance after a stale session refusal", async () => {
    startAsksPassword = false;
    fieldRefusal = RECHECK;
    await mount({ isAdmin: false });
    byTestId("onboarding-2fa-start")?.focus();
    await press("onboarding-2fa-start");

    expect(actionBodies).toEqual([{ intent: "enable-2fa", passwordField: "absent" }]);
    const password = byTestId("onboarding-2fa-password") as HTMLInputElement;
    expect(password).not.toBeNull();
    expect(container.textContent).toContain("現在のパスワードを入力して開始します。");
    const error = byTestId("onboarding-2fa-password-error");
    expect(error?.textContent).toBe(RECHECK);
    expect(password.getAttribute("aria-describedby")?.split(" ")).toContain(error?.id);
    expect(document.activeElement).toBe(password);
    expect(byTestId("onboarding-error")).toBeNull();

    // The next answer is no field refusal, and the loader still says "not
    // asked": the field stays, and the empty check guards it again.
    fieldRefusal = null;
    wrongPassword = "The current password is incorrect.";
    await setInputValue(password, "pw");
    await press("onboarding-2fa-start");
    expect(actionBodies).toHaveLength(2);
    expect(actionBodies[1]).toEqual({ intent: "enable-2fa", password: "pw" });
    expect(byTestId("onboarding-error")?.textContent).toBe("The current password is incorrect.");
    const kept = byTestId("onboarding-2fa-password") as HTMLInputElement;
    expect(kept).not.toBeNull();
    await setInputValue(kept, "");
    await press("onboarding-2fa-start");
    expect(actionBodies).toHaveLength(2);
    expect(byTestId("onboarding-2fa-password-error")?.textContent).toBe(
      "パスワードを入力してください。",
    );
  });
});

describe("omitting unusable 2FA password fields for passwordless users", () => {
  const NO_START =
    "認証アプリの登録にはパスワードが必要です。このアカウントはシングルサインオンでログインするため、登録できません。";
  const EXIT = "サインアウトしてシングルサインオンでログインし直すと、先へ進めます。";

  it("offers admins an explanation, exit, sign-out and confirmation to waive the requirement without enrollment controls", async () => {
    hasCredential = false;
    await mount({ isAdmin: true });
    expect(container.querySelectorAll("input[type='password']")).toHaveLength(0);
    expect(byTestId("onboarding-2fa-start")).toBeNull();
    expect(byTestId("onboarding-2fa-start-unavailable")?.textContent).toBe(NO_START);
    expect(byTestId("onboarding-2fa-sso-exit")?.textContent).toBe(EXIT);
    expect(byTestId("onboarding-signout")?.textContent).toBe("サインアウト");
    expect(byTestId("onboarding-member-note")).toBeNull();

    // The toast store outlives a test, so the waiver is opened, not sent:
    // its send is the describe below's.
    await press("onboarding-2fa-waive");
    expect(byTestId("onboarding-2fa-waive-confirm")?.textContent).toBe("解除する");
    expect(actionBodies).toHaveLength(0);
  });

  it("offers members an explanation, exit, administrator guidance and sign-out without enrollment controls", async () => {
    hasCredential = false;
    await mount({ isAdmin: false });
    expect(container.querySelectorAll("input[type='password']")).toHaveLength(0);
    expect(byTestId("onboarding-2fa-start")).toBeNull();
    expect(byTestId("onboarding-2fa-start-unavailable")?.textContent).toBe(NO_START);
    expect(byTestId("onboarding-2fa-sso-exit")?.textContent).toBe(EXIT);
    expect(byTestId("onboarding-member-note")).not.toBeNull();
    expect(byTestId("onboarding-2fa-waive")).toBeNull();
    expect(byTestId("onboarding-signout")).not.toBeNull();
    expect(actionBodies).toHaveLength(0);
  });
});

describe("empty password change submissions", () => {
  const typeInto = (input: HTMLInputElement, value: string): void => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      setter?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("blocks submission with a summary and three field errors without an onboarding-error banner", async () => {
    step = "password";
    await mount({ isAdmin: false });
    const current = byTestId("security-password-current") as HTMLInputElement;
    expect(current.required).toBe(false);
    expect(current.closest("form")?.hasAttribute("novalidate")).toBe(true);

    await press("security-password-change");

    expect(actionBodies).toHaveLength(0);
    const summary = byTestId("security-password-error-summary");
    expect(summary?.querySelectorAll("li")).toHaveLength(3);
    expect(document.activeElement).toBe(summary);
    for (const testId of [
      "security-password-current-error",
      "security-password-new-error",
      "security-password-confirm-error",
    ]) {
      expect(byTestId(testId)?.textContent).toBe("パスワードを入力してください。");
    }
    expect(byTestId("onboarding-error")).toBeNull();
  });

  it("shows currentPassword errors below the field instead of in a banner", async () => {
    step = "password";
    passwordRefusal = { error: "Enter your password.", field: "currentPassword" };
    await mount({ isAdmin: false });
    typeInto(byTestId("security-password-current") as HTMLInputElement, " ");
    typeInto(byTestId("security-password-new") as HTMLInputElement, "next pw 123");
    typeInto(byTestId("security-password-confirm") as HTMLInputElement, "next pw 123");

    await press("security-password-change");

    expect(actionBodies).toHaveLength(1);
    expect(byTestId("security-password-current-error")?.textContent).toBe("Enter your password.");
    expect(byTestId("security-password-error-summary")?.textContent).toContain(
      "現在のパスワード: Enter your password.",
    );
    expect(byTestId("onboarding-error")).toBeNull();
  });
});

describe("confirming removal of mandatory 2FA during onboarding", () => {
  it("opens the question with removal and Back actions and focuses Back without sending", async () => {
    await mount({ isAdmin: true });
    expect(byTestId("onboarding-2fa-waive-question")).toBeNull();

    await press("onboarding-2fa-waive");

    expect(byTestId("onboarding-2fa-waive-question")?.textContent).toBe(
      "この組織の全スタッフについて、2要素認証の必須を解除します。すでに登録している人の2要素認証はそのまま残ります。",
    );
    expect(byTestId("onboarding-2fa-waive-confirm")?.textContent).toBe("解除する");
    const cancel = container.querySelector<HTMLElement>("[data-confirm-cancel='true']");
    expect(cancel?.textContent).toBe("戻る");
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(cancel);
    expect(actionBodies).toHaveLength(0);
    expect(router.state.location.pathname).toBe("/org/onboarding");
  });

  it("closes on Back and restores trigger focus without changing policy", async () => {
    await mount({ isAdmin: true });
    await press("onboarding-2fa-waive");

    await act(async () => {
      container.querySelector<HTMLElement>("[data-confirm-cancel='true']")?.click();
    });

    expect(byTestId("onboarding-2fa-waive-question")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("onboarding-2fa-waive"));
    expect(actionBodies).toHaveLength(0);
    expect(required).toBe(true);
  });

  it("closes on Escape and restores trigger focus", async () => {
    await mount({ isAdmin: true });
    await press("onboarding-2fa-waive");

    await settleOverlayOpenFocus();
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
      );
    });

    expect(byTestId("onboarding-2fa-waive-question")).toBeNull();
    await settleOverlayOpenFocus();
    expect(document.activeElement).toBe(byTestId("onboarding-2fa-waive"));
    expect(actionBodies).toHaveLength(0);
  });

  it("keeps onboarding open and shows refusal in a top banner without a toast until the next response", async () => {
    refusal = "Only administrators can change organization settings.";
    await mount({ isAdmin: true });
    // The toast store is module-level and outlives a test: count from here.
    const toastsBefore = waivedToasts().length;
    await press("onboarding-2fa-waive");
    await press("onboarding-2fa-waive-confirm");

    expect(byTestId("onboarding-error")?.textContent).toBe(
      "Only administrators can change organization settings.",
    );
    expect(waivedToasts()).toHaveLength(toastsBefore);
    expect(router.state.location.pathname).toBe("/org/onboarding");
    expect(required).toBe(true);
    // The confirmation stays open on the refusal, so the reason and the
    // hand it refused are read together.
    expect(byTestId("onboarding-2fa-waive-confirm")).not.toBeNull();

    // The other rail answers next (registration starts): the waiver's old
    // refusal must not sit over a page that has moved on.
    (byTestId("onboarding-2fa-password") as HTMLInputElement).value = "pw";
    await press("onboarding-2fa-start");
    expect(byTestId("onboarding-totp-qr")).not.toBeNull();
    expect(byTestId("onboarding-error")).toBeNull();
  });

  it("submits the marked removal once, shows one toast and follows the response destination independently of revalidation", async () => {
    await mount({ isAdmin: true });
    const toastsBefore = waivedToasts().length;
    await press("onboarding-2fa-waive");
    await press("onboarding-2fa-waive-confirm");

    expect(actionBodies).toEqual([{ intent: "waive-2fa-requirement", _panel: "1" }]);
    expect(required).toBe(false);
    expect(waivedToasts()).toHaveLength(toastsBefore + 1);
    expect(router.state.location.pathname).toBe("/jobs");
    // The page's own navigation, not the loader's redirect.
    expect(router.state.location.search).toBe("");
    expect(loaderRuns).toBe(1);
    expect(byTestId("landed")).not.toBeNull();
  });
});

describe("spinning onboarding controls only during their own submissions", () => {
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
  let handId = "onboarding-2fa-start";
  const hand = (): HTMLButtonElement => {
    const node = byTestId(handId);
    if (!(node instanceof HTMLButtonElement)) throw new Error(`${handId} missing`);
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
  const typeInto = (testId: string, value: string): void => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    act(() => {
      const node = byTestId(testId);
      setter?.call(node, value);
      node?.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("retains enrollment focus with aria-busy and aria-disabled without native disabled", async () => {
    handId = "onboarding-2fa-start";
    await mount({ isAdmin: false });
    expectIdle();
    typeInto("onboarding-2fa-password", "pw");
    const release = hold();
    await pressFocused();

    expect(actionBodies).toEqual([{ intent: "enable-2fa", password: "pw" }]);
    expectSpinning();
    expect(document.activeElement).toBe(hand());

    await release();
  });

  it("stops spinning and restores the focused enrollment control after refusal", async () => {
    handId = "onboarding-2fa-start";
    wrongPassword = "Incorrect password.";
    await mount({ isAdmin: false });
    typeInto("onboarding-2fa-password", "pw");
    const release = hold();
    await pressFocused();
    await release();

    expect(byTestId("onboarding-error")?.textContent).toBe("Incorrect password.");
    expectIdle();
    expect(document.activeElement).toBe(hand());
  });

  it("uses aria-busy and aria-disabled without native disabled during change-password submission", async () => {
    handId = "security-password-change";
    step = "password";
    passwordRefusal = { error: "Enter your password.", field: "currentPassword" };
    await mount({ isAdmin: false });
    expectIdle();
    typeInto("security-password-current", "current pw 123");
    typeInto("security-password-new", "next pw 123");
    typeInto("security-password-confirm", "next pw 123");
    const release = hold();
    await pressFocused();

    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("change-password");
    expectSpinning();
    expect(document.activeElement).toBe(hand());

    await release();
    expectIdle();
  });
});
