// @vitest-environment jsdom
import { mountWithPreparation } from "../testing/auth-entry";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  Outlet,
  type RouteObject,
  RouterProvider,
  useActionData,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { byTestId } from "../components/kept-read.test-helper";
import { LandingFocus } from "../components/landing-focus";
import { NavigationProgress } from "../components/navigation-progress";
import { RouteErrorContent } from "../components/shell/route-error";
import { jaTestInstance } from "../i18n/test-instance";
import { clearLastSend } from "../lib/transport-failure";
import jaAuth from "../locales/ja/auth.json";
import jaCommon from "../locales/ja/common.json";
import { setInputValue } from "../testing/ime-interaction-test-utils";
import type { Route } from "./+types/signin";
import SignIn, { clientAction } from "./signin";

vi.mock("../edition-web-fragment-table", () => import("../testing/auth-entry"));

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const MAIL_FAILED = "Could not send the email. Try again later.";

/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
/** When set, the next magic-link post is refused with the mail-failure 502. */
let refuseNext = false;
/** When set, the next post waits on this gate before it is answered. */
let holdNext: Promise<void> | null = null;
/** When set, the next post is answered with this instead of the intent's own answer. */
let nextAnswer: unknown = null;

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData();
  const props = { loaderData, actionData, params: {} };
  return <SignIn {...(props as unknown as Route.ComponentProps)} />;
}

async function mount(
  initialEntry = "/signin",
  options: { challengeCookie?: boolean; google?: boolean; root?: boolean } = {},
): Promise<void> {
  const signinRoute: RouteObject = {
    path: "/signin",
    Component: PageHarness,
    loader: ({ request }) => ({
      metaTitle: "x",
      magicLink: true,
      google: options.google ?? false,
      facebook: false,
      linkedin: false,
      // The continuation landing's challenge read, ?restart=1 escape
      // included — the real loader's derivation shape (last-4 only).
      challenge:
        new URL(request.url).searchParams.get("restart") !== "1" &&
        (options.challengeCookie ?? false)
          ? {
              phoneLast4: "5678",
              expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
              smsAvailable: true,
              sendError: null,
            }
          : null,
    }),
    action: async ({ request }) => {
      const form = await request.formData();
      // A name sent more than once (the six code boxes) reads joined in
      // order, as the real action reads `code`.
      const body: Record<string, string> = {};
      for (const name of new Set(form.keys())) {
        body[name] = form
          .getAll(name)
          .filter((value) => typeof value === "string")
          .join("");
      }
      actionBodies.push(body);
      if (holdNext !== null) {
        const gate = holdNext;
        holdNext = null;
        await gate;
      }
      if (nextAnswer !== null) {
        const answer = nextAnswer;
        nextAnswer = null;
        return answer;
      }
      if (refuseNext) {
        refuseNext = false;
        return data({ error: MAIL_FAILED, intent: body.intent }, { status: 502 });
      }
      if (body.intent === "signin") {
        // The 2FA account's first factor passed: the challenge response.
        return { step: "challenge" as const };
      }
      if (body.intent === "resend-otp") {
        return {
          resentAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
          step: "challenge" as const,
        };
      }
      if (body.intent === "sms-code" || body.intent === "backup-code") {
        return data(
          { error: "The verification code is incorrect.", step: "challenge" as const },
          {
            status: 401,
          },
        );
      }
      if (body.intent === "signup" || body.intent === "resend-verification") {
        return { verificationSent: true, sentTo: body.email, intent: body.intent };
      }
      return { magicLinkSent: true, sentTo: body.email, intent: body.intent };
    },
  };
  router = createMemoryRouter(
    // The root layout's scrim and landing, as in `root.tsx`, when a case
    // reads what the page does under a navigation.
    options.root === true
      ? [
          {
            Component: () => (
              <>
                <NavigationProgress />
                <LandingFocus />
                <Outlet />
              </>
            ),
            children: [signinRoute],
          },
        ]
      : [signinRoute],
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
  actionBodies = [];
  refuseNext = false;
  holdNext = null;
  nextAnswer = null;
  vi.useRealTimers();
});

const emailInput = (): HTMLInputElement | null =>
  document.querySelector<HTMLInputElement>("[data-testid='magic-link-email']");

const resendButton = (): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>("[data-testid='send-completion-resend']");

async function sendMagicLink(email: string): Promise<void> {
  await act(async () => {
    byTestId("magic-link-toggle")?.click();
  });
  const input = emailInput();
  if (input === null) throw new Error("magic-link email input missing");
  input.value = email;
  await act(async () => {
    byTestId("magic-link-submit")?.click();
  });
}

const signupEmailInput = (): HTMLInputElement | null =>
  document.querySelector<HTMLInputElement>("[data-testid='signup-email']");

/** Fill the register arm and submit its navigation form. */
async function submitSignup(email: string): Promise<void> {
  const address = signupEmailInput();
  const password = document.querySelector<HTMLInputElement>("[data-testid='signup-password']");
  if (address === null || password === null) throw new Error("signup form inputs missing");
  address.value = email;
  password.value = "long-enough-password-1";
  await act(async () => {
    byTestId("signup-submit")?.click();
  });
}

function expectOneMagicLinkPost() {
  expect(actionBodies).toHaveLength(1);
  expect(actionBodies[0]?.intent).toBe("magic-link");
  expect(actionBodies[0]?.email).toBe("person@example.com");
}

function expectResendSuccessState() {
  expect(byTestId("send-completion")).not.toBeNull();
  expect(resendButton()?.disabled).toBe(true);
  expect(resendButton()?.textContent).toContain("60");
}

describe("magic link submission uses a fetcher to show the sent state", () => {
  it("AC2: submission renders SendCompletion without navigation or URL changes", async () => {
    await mount();
    const before = router.state.location;

    await sendMagicLink("person@example.com");

    // No navigation: same location semantics (path, search, history key).
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.search).toBe(before.search);
    expect(router.state.location.key).toBe(before.key);
    // ONE post carrying the magic-link intent and the typed address.
    expectOneMagicLinkPost();
    // The sent state replaced the disclosure block — independent rendering.
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("send-completion-address")?.textContent).toContain(
      "person@example.com宛にメールを送信しました。",
    );
    expect(emailInput()).toBeNull();
    expect(byTestId("magic-link-toggle")).toBeNull();
    // The rest of the surface stays: the password form's solid button.
    expect(byTestId("signin-submit")).not.toBeNull();
  });

  it("AC3: resend POSTs the same email again and restarts the 60-second countdown with remaining seconds and reactivation", async () => {
    vi.useFakeTimers();
    await mount();
    await sendMagicLink("person@example.com");

    // The window arms on entering the sent state: disabled + remaining seconds.
    expect(resendButton()?.disabled).toBe(true);
    expect(resendButton()?.textContent).toContain("60");
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    expect(resendButton()?.textContent).toContain("59");
    // 60 seconds after the send, the button re-enables with the plain label.
    await act(async () => {
      vi.advanceTimersByTime(59_000);
    });
    expect(resendButton()?.disabled).toBe(false);
    expect(resendButton()?.textContent).toBe("メールを再送する");

    await act(async () => {
      resendButton()?.click();
    });

    // The re-POST carried the SAME address via the hidden field.
    expect(actionBodies).toHaveLength(2);
    expect(actionBodies[1]?.intent).toBe("magic-link");
    expect(actionBodies[1]?.email).toBe("person@example.com");
    // Success keeps the sent state and re-arms the window.
    expectResendSuccessState();
  });

  it("AC4: one edit action restores the form with the previous address ready for correction", async () => {
    await mount();
    const before = router.state.location;
    await sendMagicLink("typo@exapmle.com");
    expect(byTestId("send-completion")).not.toBeNull();

    await act(async () => {
      byTestId("send-completion-change-address")?.click();
    });

    // Back to the form state in place: no navigation, disclosure open,
    // the typed address prefilled for correction instead of a blank retype.
    expect(router.state.location.key).toBe(before.key);
    expect(byTestId("send-completion")).toBeNull();
    expect(byTestId("magic-link-toggle")?.getAttribute("aria-expanded")).toBe("true");
    expect(emailInput()?.value).toBe("typo@exapmle.com");
  });

  it("a new submission clears the address correction prefill so a later resend failure cannot restore an old typo", async () => {
    vi.useFakeTimers();
    await mount();
    await sendMagicLink("typo@exapmle.com");
    await act(async () => {
      byTestId("send-completion-change-address")?.click();
    });
    expect(emailInput()?.value).toBe("typo@exapmle.com");
    const input = emailInput();
    if (input === null) throw new Error("magic-link email input missing");
    input.value = "person@example.com";
    await act(async () => {
      byTestId("magic-link-submit")?.click();
    });
    expect(byTestId("send-completion-address")?.textContent).toContain("person@example.com");
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });

    refuseNext = true;
    await act(async () => {
      resendButton()?.click();
    });

    // Back on the form after the refusal: the superseded typo prefill is gone.
    expect(byTestId("send-completion")).toBeNull();
    expect(byTestId("signin-error")).not.toBeNull();
    expect(emailInput()?.value).toBe("");
  });

  it("resend refusal restores the form and existing error Banner without claiming success", async () => {
    vi.useFakeTimers();
    await mount();
    await sendMagicLink("person@example.com");
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(resendButton()?.disabled).toBe(false);

    refuseNext = true;
    await act(async () => {
      resendButton()?.click();
    });

    expect(byTestId("send-completion")).toBeNull();
    expect(byTestId("signin-error")?.textContent).toContain(MAIL_FAILED);
    expect(byTestId("magic-link-toggle")).not.toBeNull();
  });
});

describe("magic link delivery in signup mode", () => {
  it("signup submission switches to SendCompletion without navigation and the edit address href preserves the mode", async () => {
    await mountWithPreparation(() => mount("/signin?intent=register"));
    const before = router.state.location;

    await sendMagicLink("person@example.com");

    // Same fetcher rails as the login arm: no navigation, one magic-link post.
    expect(router.state.location.key).toBe(before.key);
    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("magic-link");
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("magic-link-toggle")).toBeNull();
    // The register arm's own form stays — the sent state replaced only the
    // disclosure block.
    expect(byTestId("signup-submit")).not.toBeNull();
    // editing the recipient (the no-JS GET) returns to THIS arm with the disclosure open.
    expect(byTestId("send-completion-change-address")?.getAttribute("href")).toBe(
      "/signin?intent=register&magicLink=1",
    );
  });
});

describe("signup completion resend and address correction", () => {
  it("signup switches to SendCompletion and resend POSTs the same email via resend-verification", async () => {
    vi.useFakeTimers();
    await mount("/signin?intent=register");
    await submitSignup("person@example.com");

    // The sent state replaced the signup form — independent rendering.
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("send-completion-address")?.textContent).toContain(
      "person@example.com宛にメールを送信しました。",
    );
    expect(signupEmailInput()).toBeNull();

    // The cooldown arms on entering the sent state: disabled + remaining
    // seconds; 60 seconds later the plain label returns.
    expect(resendButton()?.disabled).toBe(true);
    expect(resendButton()?.textContent).toContain("60");
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(resendButton()?.disabled).toBe(false);

    await act(async () => {
      resendButton()?.click();
    });

    // The re-POST carried the SAME address under the resend intent.
    expect(actionBodies).toHaveLength(2);
    expect(actionBodies[0]?.intent).toBe("signup");
    expect(actionBodies[1]?.intent).toBe("resend-verification");
    expect(actionBodies[1]?.email).toBe("person@example.com");
    // Success keeps the sent state and re-arms the window.
    expectResendSuccessState();
  });

  it("editing the address restores the signup Form with the previous value in one action", async () => {
    await mount("/signin?intent=register");
    await submitSignup("typo@exapmle.com");
    expect(byTestId("send-completion")).not.toBeNull();

    await act(async () => {
      byTestId("send-completion-change-address")?.click();
    });

    // Back to the form state in place: the typed address prefilled for
    // correction instead of a blank retype.
    expect(byTestId("send-completion")).toBeNull();
    expect(signupEmailInput()?.value).toBe("typo@exapmle.com");

    // A corrected re-submit resurfaces the sent state with the NEW address.
    await submitSignup("person@example.com");
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("send-completion-address")?.textContent).toContain(
      "person@example.com宛にメールを送信しました。",
    );
  });

  it("resend refusal restores the signup Form and existing error Banner without claiming success", async () => {
    vi.useFakeTimers();
    await mount("/signin?intent=register");
    await submitSignup("person@example.com");
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(resendButton()?.disabled).toBe(false);

    refuseNext = true;
    await act(async () => {
      resendButton()?.click();
    });

    expect(byTestId("send-completion")).toBeNull();
    expect(byTestId("signin-error")?.textContent).toContain(MAIL_FAILED);
    expect(signupEmailInput()).not.toBeNull();
  });
});

function expectOnePrimaryButton() {
  const solids = document.querySelectorAll("button.bg-wire-solid");
  expect(solids.length).toBe(1);
  expect(solids[0]?.getAttribute("data-testid")).toBe("signin-sms-submit");
}

describe("/signin TOTP step", () => {
  /** Fill the login arm and submit its navigation form. */
  async function submitSignin(): Promise<void> {
    const address = document.querySelector<HTMLInputElement>("[data-testid='signin-email']");
    const password = document.querySelector<HTMLInputElement>("[data-testid='signin-password']");
    if (address === null || password === null) throw new Error("signin form inputs missing");
    address.value = "guarded@example.com";
    password.value = "long-enough-password-1";
    await act(async () => {
      byTestId("signin-submit")?.click();
    });
  }

  it("password success with twoFactorPending replaces sign-in controls with six SMS inputs, resend and a backup option", async () => {
    await mount("/signin");
    expect(byTestId("signin-passkey")).not.toBeNull();
    await submitSignin();
    // The challenge step replaces the entrance forms entirely.
    expect(byTestId("signin-sms-code")).not.toBeNull();
    expect(byTestId("signin-email")).toBeNull();
    // D-024: the six-box OTP input.
    expect(byTestId("signin-sms-code")?.querySelectorAll("input").length).toBe(6);
    // EXACTLY one primary on the step: the solid sign-in button (the solid
    // face is the `bg-wire-solid` class — Button emits no data-variant).
    expectOnePrimaryButton();
  });

  it("the SMS and backup-code toggle uses client state and resend and backup forms carry the correct intents", async () => {
    await mount("/signin");
    await submitSignin();
    await act(async () => {
      byTestId("signin-sms-resend")?.click();
    });
    expect(actionBodies[actionBodies.length - 1]?.intent).toBe("resend-otp");
    await act(async () => {
      byTestId("signin-use-backup-code")?.click();
    });
    expect(byTestId("signin-backup-code")).not.toBeNull();
    expect(byTestId("signin-sms-code")).toBeNull();
    const backupInput = document.querySelector<HTMLInputElement>(
      "[data-testid='signin-backup-code']",
    );
    if (backupInput === null) throw new Error("backup input missing");
    backupInput.value = "backup-code-1";
    await act(async () => {
      byTestId("signin-backup-submit")?.click();
    });
    expect(actionBodies[actionBodies.length - 1]?.intent).toBe("backup-code");
    // The refusal keeps the step (server-driven) and shows the fixed copy.
    expect(byTestId("signin-error")?.textContent).toContain("The verification code is incorrect.");
    await act(async () => {
      byTestId("signin-use-sms")?.click();
    });
    expect(byTestId("signin-sms-code")).not.toBeNull();
  });

  it("a GET with a pending cookie shows only the last four digits and a restart link to normal sign-in", async () => {
    await mount("/signin?returnTo=%2Fdecisions", { challengeCookie: true });
    expect(byTestId("signin-sms-code")).not.toBeNull();
    expect(byTestId("signin-email")).toBeNull();
    // R7: the destination line carries the LAST 4 DIGITS only.
    expect(byTestId("signin-sms-sent-to")?.textContent).toContain("末尾5678");
    const restart = byTestId("signin-challenge-restart");
    expect(restart?.getAttribute("href")).toBe("/signin?restart=1&returnTo=%2Fdecisions");
    await act(async () => {
      restart?.click();
    });
    // The escape hatch re-runs the loader with restart=1: normal entrance.
    expect(byTestId("signin-sms-code")).toBeNull();
    expect(byTestId("signin-email")).not.toBeNull();
  });
});

describe("sign-in submission disconnects before a decision", () => {
  let failing = false;
  let verdict: () => unknown = () => null;
  let served: Record<string, string>[] = [];

  async function mountGuarded(): Promise<void> {
    function Boundary() {
      return <RouteErrorContent error={useRouteError()} homeHref="/" />;
    }
    router = createMemoryRouter(
      [
        {
          path: "/signin",
          Component: PageHarness,
          ErrorBoundary: Boundary,
          loader: () => ({
            metaTitle: "x",
            magicLink: true,
            google: false,
            facebook: false,
            linkedin: false,
            challenge: null,
          }),
          // The framework's seat: the route's real `clientAction` over a
          // `serverAction` the dropped line cuts off.
          action: ({ request, params, context }) =>
            clientAction({
              request,
              params,
              context,
              serverAction: async () => {
                const body: Record<string, string> = {};
                for (const [name, value] of (await request.formData()).entries()) {
                  if (typeof value === "string") body[name] = value;
                }
                served.push(body);
                if (failing) throw new TypeError("Failed to fetch");
                return verdict();
              },
            } as unknown as Parameters<typeof clientAction>[0]),
        },
      ],
      { initialEntries: ["/signin"] },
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

  /** Let the router settle a submission before asserting (real timers). */
  async function flush(): Promise<void> {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  afterEach(() => {
    served = [];
    failing = false;
    // The page's cut-off send is module state: the next mount starts clean.
    clearLastSend();
  });

  it("password step shows send-failed as role=alert without a home link or signin-error, retains title and email and switches to signin-error on the next refusal", async () => {
    failing = true;
    await mountGuarded();
    const email = document.querySelector<HTMLInputElement>("[data-testid='signin-email']");
    const password = document.querySelector<HTMLInputElement>("[data-testid='signin-password']");
    if (email === null || password === null) throw new Error("sign-in form inputs missing");
    email.value = "person@example.com";
    password.value = "long-enough-password-1";
    const submit = async () => {
      await act(async () => {
        byTestId("signin-submit")?.click();
      });
      await flush();
    };
    await submit();

    expect(served).toHaveLength(1);
    expect(served[0]?.intent).toBe("signin");
    expect(served[0]?.email).toBe("person@example.com");
    expect(document.body.textContent).not.toContain(jaCommon.error.backHome);
    const banner = byTestId("send-failed");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
    // The step and what was typed in it stay (D-248): no server Banner, the
    // sign-in title (not the SMS challenge), the address as typed.
    expect(byTestId("signin-error")).toBeNull();
    expect(document.querySelector("h1")?.textContent).toBe(jaAuth.signin.title);
    expect(byTestId("signin-sms-code")).toBeNull();
    expect(email.value).toBe("person@example.com");
    expect(byTestId("signin-submit")).not.toBeNull();

    failing = false;
    verdict = () => ({ error: MAIL_FAILED, intent: "signin" });
    await submit();
    expect(served).toHaveLength(2);
    expect(byTestId("send-failed")).toBeNull();
    expect(byTestId("signin-error")?.textContent).toContain(MAIL_FAILED);
  });

  it("successful email link submission after a disconnected password request clears the banner and shows completion", async () => {
    failing = true;
    await mountGuarded();
    const email = document.querySelector<HTMLInputElement>("[data-testid='signin-email']");
    const password = document.querySelector<HTMLInputElement>("[data-testid='signin-password']");
    if (email === null || password === null) throw new Error("sign-in form inputs missing");
    email.value = "person@example.com";
    password.value = "long-enough-password-1";
    await act(async () => {
      byTestId("signin-submit")?.click();
    });
    await flush();
    expect(served).toHaveLength(1);
    expect(byTestId("send-failed")).not.toBeNull();

    // The line is back: the magic-link hand (a fetcher, not the navigation
    // form) reaches a verdict. The navigation's actionData still holds the
    // cut-off answer; the page's Banner reads the last cut-off send (D-248).
    failing = false;
    verdict = () => ({ magicLinkSent: true, sentTo: "person@example.com", intent: "magic-link" });
    await sendMagicLink("person@example.com");
    await flush();
    expect(served).toHaveLength(2);
    expect(served[1]?.intent).toBe("magic-link");
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("send-failed")).toBeNull();
    expect(byTestId("signin-error")).toBeNull();
  });

  it("a disconnected magic-link resend preserves the sent view with address and resend action and shows one banner", async () => {
    vi.useFakeTimers();
    verdict = () => ({ magicLinkSent: true, sentTo: "person@example.com", intent: "magic-link" });
    await mountGuarded();
    await sendMagicLink("person@example.com");
    expect(byTestId("send-completion")).not.toBeNull();
    await act(async () => {
      vi.advanceTimersByTime(60_000);
    });
    expect(resendButton()?.disabled).toBe(false);

    failing = true;
    await act(async () => {
      resendButton()?.click();
    });

    expect(served).toHaveLength(2);
    expect(served[1]?.intent).toBe("magic-link");
    expect(document.body.textContent).not.toContain(jaCommon.error.backHome);
    // The sent face is still the face: the address, the resend hand; the
    // page's one Banner says the resend did not go, nothing else does.
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("send-completion")?.textContent).toContain("person@example.com");
    expect(resendButton()).not.toBeNull();
    expect(emailInput()).toBeNull();
    expect(document.querySelectorAll("[data-testid='send-failed']")).toHaveLength(1);
    expect(byTestId("send-failed")?.getAttribute("role")).toBe("alert");
    expect(byTestId("signin-error")).toBeNull();
  });
});

describe("the selected action spins only during its own submission and retains focus", () => {
  /** Hold the next post before its answer; the returned hand lets it go. */
  function hold(): () => Promise<void> {
    let open: () => void = () => {};
    holdNext = new Promise<void>((resolve) => {
      open = resolve;
    });
    return async () => {
      await act(async () => open());
      await settle();
    };
  }
  /** The router's turns, then one opening beat (`OVERLAY_OPEN_FOCUS_DELAY`). */
  async function settle(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  const hand = (testId: string): HTMLButtonElement => {
    const node = byTestId(testId);
    if (!(node instanceof HTMLButtonElement)) throw new Error(`${testId} missing`);
    return node;
  };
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
  function expectDisabledBeside(testId: string): void {
    expect(hand(testId).getAttribute("aria-busy")).toBeNull();
    expect(hand(testId).disabled).toBe(true);
  }
  function fillSignin(): void {
    const address = document.querySelector<HTMLInputElement>("[data-testid='signin-email']");
    const password = document.querySelector<HTMLInputElement>("[data-testid='signin-password']");
    if (address === null || password === null) throw new Error("signin form inputs missing");
    address.value = "person@example.com";
    password.value = "long-enough-password-1";
  }
  function fillSignup(): void {
    const address = signupEmailInput();
    const password = document.querySelector<HTMLInputElement>("[data-testid='signup-password']");
    if (address === null || password === null) throw new Error("signup form inputs missing");
    address.value = "person@example.com";
    password.value = "long-enough-password-1";
  }
  /** Type the six digits into the SMS code boxes. */
  async function typeSmsCode(): Promise<void> {
    const firstBox = byTestId("signin-sms-code")?.querySelector("input");
    if (firstBox == null) throw new Error("code box missing");
    await setInputValue(firstBox, "123456");
  }

  it("sign-in retains focus during submission with aria-busy and aria-disabled but no native disabled", async () => {
    await mount("/signin");
    fillSignin();
    const release = hold();
    await pressFocused("signin-submit");

    expect(actionBodies).toHaveLength(1);
    expect(actionBodies[0]?.intent).toBe("signin");
    expectSpinning("signin-submit");
    expect(document.activeElement).toBe(hand("signin-submit"));

    await release();
  });

  it("stops spinning and keeps sign-in focus after an incorrect password", async () => {
    await mount("/signin");
    fillSignin();
    nextAnswer = data({ error: "Incorrect email or password.", intent: "signin" }, { status: 401 });
    await pressFocused("signin-submit");
    await settle();

    expect(byTestId("signin-error")?.textContent).toContain("Incorrect email or password.");
    expect(hand("signin-submit").getAttribute("aria-busy")).toBeNull();
    expect(hand("signin-submit").getAttribute("aria-disabled")).toBeNull();
    expect(hand("signin-submit").disabled).toBe(false);
    expect(document.activeElement).toBe(hand("signin-submit"));
  });

  it("SMS resend spins alone and disables sign-in without a spinner", async () => {
    await mount("/signin", { challengeCookie: true });
    await typeSmsCode();
    expect(hand("signin-sms-submit").disabled).toBe(false);
    const release = hold();
    await pressFocused("signin-sms-resend");

    expect(actionBodies[0]?.intent).toBe("resend-otp");
    expectSpinning("signin-sms-resend");
    expect(document.activeElement).toBe(hand("signin-sms-resend"));
    expectDisabledBeside("signin-sms-submit");

    await release();
    expect(hand("signin-sms-resend").getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(hand("signin-sms-resend"));
  });

  it("six-digit SMS sign-in spins alone and disables resend without a spinner", async () => {
    await mount("/signin", { challengeCookie: true });
    await typeSmsCode();
    const release = hold();
    await pressFocused("signin-sms-submit");

    expect(actionBodies[0]?.intent).toBe("sms-code");
    expect(actionBodies[0]?.code).toBe("123456");
    expectSpinning("signin-sms-submit");
    expect(document.activeElement).toBe(hand("signin-sms-submit"));
    expectDisabledBeside("signin-sms-resend");

    // The code is refused: the hand stops spinning with the focus still on it.
    await release();
    expect(byTestId("signin-error")).not.toBeNull();
    expect(hand("signin-sms-submit").getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(hand("signin-sms-submit"));
  });

  it("backup code sign-in spins during its own submission and retains focus on refusal", async () => {
    await mount("/signin", { challengeCookie: true });
    await act(async () => {
      byTestId("signin-use-backup-code")?.click();
    });
    const backupInput = document.querySelector<HTMLInputElement>(
      "[data-testid='signin-backup-code']",
    );
    if (backupInput === null) throw new Error("backup input missing");
    backupInput.value = "backup-code-1";
    const release = hold();
    await pressFocused("signin-backup-submit");

    expect(actionBodies[0]?.intent).toBe("backup-code");
    expectSpinning("signin-backup-submit");
    expect(document.activeElement).toBe(hand("signin-backup-submit"));

    await release();
    expect(byTestId("signin-error")).not.toBeNull();
    expect(hand("signin-backup-submit").getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(hand("signin-backup-submit"));
  });

  it("signup spins during its own submission and keeps focus", async () => {
    await mount("/signin?intent=register");
    fillSignup();
    const release = hold();
    await pressFocused("signup-submit");

    expect(actionBodies[0]?.intent).toBe("signup");
    expectSpinning("signup-submit");
    expect(document.activeElement).toBe(hand("signup-submit"));

    await release();
  });

  it("sending an email link in signup mode disables signup without a spinner", async () => {
    await mount("/signin?intent=register");
    const release = hold();
    await sendMagicLink("person@example.com");

    expect(actionBodies[0]?.intent).toBe("magic-link");
    expectDisabledBeside("signup-submit");

    await release();
  });

  it("after signup switches to completion the completion container receives focus on the next tick", async () => {
    await mount("/signin?intent=register");
    fillSignup();
    await pressFocused("signup-submit");
    await settle();

    expect(byTestId("signup-submit")).toBeNull();
    const box = byTestId("send-completion");
    expect(box).not.toBeNull();
    expect(document.activeElement).toBe(box);
  });

  it("when signup completes under an overlay the container receives focus after the overlay leaves the page and focus stays off the heading", async () => {
    await mount("/signin?intent=register", { root: true });
    fillSignup();
    // What happened, in order: the scrim leaving the page, and every focus
    // move after the answer. Read by order, not by the clock.
    const happened: string[] = [];
    let answered = false;
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.removedNodes) {
          if (node instanceof HTMLElement && node.dataset.testid === "navigation-progress") {
            happened.push("scrim left");
          }
        }
      }
    });
    observer.observe(document.body, { childList: true, subtree: true });
    const onFocus = (event: FocusEvent) => {
      if (!answered || !(event.target instanceof HTMLElement)) return;
      happened.push(`focus ${event.target.dataset.testid ?? event.target.tagName}`);
    };
    document.addEventListener("focusin", onFocus);
    try {
      const release = hold();
      await pressFocused("signup-submit");
      // The send outlasts the scrim's delay: it shows and takes focus.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 250));
      });
      expect(document.activeElement).toBe(byTestId("navigation-progress"));

      answered = true;
      await release();
      expect(byTestId("send-completion")).not.toBeNull();
      // The scrim fades out, leaves, and the beats after it pass, the third
      // arm's included.
      for (
        let waited = 0;
        waited < 3000 && byTestId("navigation-progress") !== null;
        waited += 20
      ) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 20));
        });
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 400));
      });

      expect(happened).toEqual(["scrim left", "focus send-completion"]);
      expect(document.activeElement).toBe(byTestId("send-completion"));
    } finally {
      observer.disconnect();
      document.removeEventListener("focusin", onFocus);
    }
  });

  it("when email link completion returns to the form the new container receives focus on the next tick", async () => {
    await mount("/signin");
    await sendMagicLink("person@example.com");
    const box = byTestId("send-completion");
    expect(box).not.toBeNull();
    // Before the beat nothing has moved the focus.
    expect(document.activeElement).not.toBe(box);

    await settle();

    expect(document.activeElement).toBe(box);
    expect(box?.tagName).toBe("SECTION");
    expect(box?.getAttribute("tabindex")).toBe("-1");
    expect(box?.getAttribute("aria-label")).toBe(byTestId("send-completion-address")?.textContent);
  });

  it("completion respects focus set by the user during the delay", async () => {
    await mount("/signin");
    await sendMagicLink("person@example.com");
    expect(byTestId("send-completion")).not.toBeNull();
    const elsewhere = byTestId("signin-email");
    elsewhere?.focus();
    expect(document.activeElement).toBe(elsewhere);

    await settle();

    expect(document.activeElement).toBe(elsewhere);
  });

  it("social sign-in spins only during its own submission and disables regular sign-in without a spinner", async () => {
    await mount("/signin", { google: true });
    nextAnswer = { error: "Sign-in failed.", intent: "google" };
    const release = hold();
    await pressFocused("google-signin");

    expect(actionBodies[0]?.intent).toBe("google");
    expectSpinning("google-signin");
    expect(document.activeElement).toBe(hand("google-signin"));
    expectDisabledBeside("signin-submit");

    await release();
    expect(hand("google-signin").getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(hand("google-signin"));
  });

  it("regular sign-in disables social sign-in without a spinner", async () => {
    await mount("/signin", { google: true });
    fillSignin();
    const release = hold();
    await pressFocused("signin-submit");

    expectSpinning("signin-submit");
    expectDisabledBeside("google-signin");

    await release();
  });
});
