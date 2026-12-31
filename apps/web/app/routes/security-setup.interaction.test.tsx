// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import {
  createMemoryRouter,
  data,
  RouterProvider,
  useActionData,
  useLoaderData,
  useRouteError,
} from "react-router";
import { afterEach, describe, expect, it } from "vitest";
import { RouteErrorContent } from "../components/shell/route-error";
import { jaTestInstance } from "../i18n/test-instance";
import { CANDIDATE_HOME_HREF } from "../lib/candidate-home";
import { clearLastSend } from "../lib/transport-failure";
import jaCommon from "../locales/ja/common.json";
import { QUIET_EXIT_BOX } from "../testing/tag-classes";
import type { Route } from "./+types/security-setup";
import SecuritySetup, { clientAction } from "./security-setup";

declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// The action joins the six code fields in document order.
function sentFields(form: FormData): Record<string, string> {
  const fields: Record<string, string> = {};
  for (const key of new Set(form.keys())) fields[key] = form.getAll(key).map(String).join("");
  return fields;
}

let container: HTMLElement;
let root: Root;

const baseLoaderData = {
  metaTitle: "Account setup — matchwire",
  email: "kanade.mikumo@example.com",
  hasCredential: true,
  twoFactorStartAsksPassword: true,
  allowedCountries: [{ alpha2: "JP", callingCode: "81" }],
  enrollment: null,
  next: CANDIDATE_HOME_HREF,
};

function mount(
  loaderOverrides: Partial<typeof baseLoaderData> = {},
  actionData?: Record<string, unknown>,
): void {
  const props = {
    loaderData: { ...baseLoaderData, ...loaderOverrides },
    actionData,
  } as unknown as Route.ComponentProps;
  const router = createMemoryRouter(
    [{ path: "/security-setup", element: <SecuritySetup {...props} /> }],
    { initialEntries: ["/security-setup"] },
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root.render(
      <I18nextProvider i18n={jaTestInstance()}>
        <RouterProvider router={router} />
      </I18nextProvider>,
    );
  });
}

const queryTestId = (testId: string): HTMLElement | null =>
  container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
const byTestId = (testId: string): HTMLElement => {
  const element = queryTestId(testId);
  if (element === null) throw new Error(`${testId} missing`);
  return element;
};

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("security-setup sheet faces", () => {
  it("start view shows a password field and solid start button, an outlined skip below a divider and quiet sign-out (D-019/D-025/D-026)", () => {
    mount();
    expect(byTestId("security-setup-account").textContent).toBe("kanade.mikumo@example.com");
    expect(queryTestId("security-setup-2fa-password")).not.toBeNull();
    expect(byTestId("security-setup-2fa-start").className).toContain("bg-wire-solid");
    // The equal-footing skip: outline, aimed at the loader's destination.
    const skipLink = byTestId("security-setup-skip");
    expect(skipLink.className).toContain("border-border");
    expect(skipLink.getAttribute("href")).toBe(CANDIDATE_HOME_HREF);
    // The quiet exit keeps its face and is its own coarse hit box (D-273).
    const signOut = byTestId("security-setup-signout");
    const signOutClasses = signOut.className.split(/\s+/);
    for (const token of QUIET_EXIT_BOX) expect(signOutClasses).toContain(token);
    expect(signOutClasses).not.toContain("inline-link");
    expect(signOut.getAttribute("type")).toBe("submit");
    expect(signOut.closest("form")?.getAttribute("action")).toBe("/signout");
    // No stage renders before the start is passed (D-026).
    expect(queryTestId("security-setup-2fa-input-stage")).toBeNull();
    expect(queryTestId("security-setup-2fa-code-stage")).toBeNull();
  });

  it("passwordless accounts can start immediately with an explanation", () => {
    mount({ hasCredential: false });
    expect(queryTestId("security-setup-2fa-password")).toBeNull();
    expect(queryTestId("security-setup-2fa-passwordless-note")).not.toBeNull();
    expect(queryTestId("security-setup-2fa-start")).not.toBeNull();
  });

  it("resumes enrollment from the loader at the code step after reload", () => {
    mount({
      enrollment: {
        stage: "code",
        sentTo: "+819012345678",
        expiresAt: new Date(Date.now() + 600_000).toISOString(),
      } as never,
    });
    expect(queryTestId("security-setup-2fa-code-stage")).not.toBeNull();
    expect(byTestId("security-setup-2fa-sent-to").textContent).toContain("+81 9012345678");
    // The skip block stays until activation succeeds.
    expect(queryTestId("security-setup-skip-block")).not.toBeNull();
  });

  it("completion removes the skip area and leaves backup codes and a solid Next link to the destination (D-021)", () => {
    mount({ next: "/search/x" }, { activated: true, backupCodes: ["4F7K-92MD", "8Q2T-XA61"] });
    expect(queryTestId("security-setup-2fa-activated")).not.toBeNull();
    expect(byTestId("security-setup-backup-codes").textContent).toContain("4F7K-92MD");
    expect(queryTestId("security-setup-skip-block")).toBeNull();
    expect(queryTestId("security-setup-skip")).toBeNull();
    const next = byTestId("security-setup-next");
    // Next and skip share the one destination the loader carried.
    expect(next.getAttribute("href")).toBe("/search/x");
    expect(next.className).toContain("bg-wire-solid");
    // The start face never renders beneath the completion surface.
    expect(queryTestId("security-setup-2fa-start")).toBeNull();
  });
});

describe("code submission disconnects before a decision", () => {
  const typeInto = (input: HTMLInputElement, value: string): void => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const flush = async (): Promise<void> => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  afterEach(() => {
    clearLastSend();
  });

  it("shows send-failed in security-setup-error without a home link, preserves the code step and digits, then clears the banner and shows completion on activation", async () => {
    let failing = true;
    const received: Record<string, unknown>[] = [];
    function Boundary() {
      return <RouteErrorContent error={useRouteError()} homeHref="/" />;
    }
    function Page() {
      const loaderData = useLoaderData();
      const actionData = useActionData();
      const props = { loaderData, actionData, params: {} };
      return <SecuritySetup {...(props as unknown as Route.ComponentProps)} />;
    }
    const router = createMemoryRouter(
      [
        {
          path: "/security-setup",
          Component: Page,
          ErrorBoundary: Boundary,
          loader: () => ({ ...baseLoaderData, enrollment: null }),
          // The framework's seat: the route's real `clientAction` over a
          // `serverAction` the dropped line cuts off.
          action: ({ request, params, context }) =>
            clientAction({
              request,
              params,
              context,
              serverAction: async () => {
                const body = sentFields(await request.formData());
                received.push(body);
                if (body.intent === "start-2fa") {
                  return {
                    twoFactorStage: "code" as const,
                    sentTo: "+819012345678",
                    expiresAt: new Date(Date.now() + 600_000).toISOString(),
                  };
                }
                if (failing) throw new TypeError("Failed to fetch");
                return { activated: true as const, backupCodes: [] };
              },
            } as unknown as Parameters<typeof clientAction>[0]),
        },
      ],
      { initialEntries: ["/security-setup"] },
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
    await flush();

    // Into the code stage through the answer, the way the walk reaches it.
    const password = byTestId("security-setup-2fa-password") as HTMLInputElement;
    password.value = "long-enough-password-1";
    await act(async () => byTestId("security-setup-2fa-start").click());
    await flush();
    expect(received).toEqual([{ intent: "start-2fa", password: "long-enough-password-1" }]);
    expect(queryTestId("security-setup-2fa-code-stage")).not.toBeNull();

    const firstBox = byTestId("security-setup-2fa-code").querySelector("input");
    if (firstBox === null) throw new Error("code box missing");
    typeInto(firstBox, "123456");
    const digits = () =>
      Array.from(byTestId("security-setup-2fa-code").querySelectorAll("input"))
        .map((box) => box.value)
        .join("");
    expect(digits()).toBe("123456");
    const activate = async () => {
      await act(async () => byTestId("security-setup-2fa-activate").click());
      await flush();
    };
    await activate();

    expect(received[1]).toEqual({ intent: "activate-2fa", code: "123456" });
    expect(container.textContent).not.toContain(jaCommon.error.backHome);
    const banner = queryTestId("send-failed");
    expect(banner?.getAttribute("role")).toBe("alert");
    expect(banner?.textContent).toContain(jaCommon.error.sendFailed);
    // The stage and what was typed in it stay (D-248): no server Banner,
    // the code stage still open, the six digits still there, no completion.
    expect(queryTestId("security-setup-error")).toBeNull();
    expect(queryTestId("security-setup-2fa-code-stage")).not.toBeNull();
    expect(digits()).toBe("123456");
    expect(queryTestId("security-setup-2fa-activated")).toBeNull();

    failing = false;
    await activate();
    expect(received).toHaveLength(3);
    expect(queryTestId("send-failed")).toBeNull();
    expect(queryTestId("security-setup-2fa-activated")).not.toBeNull();
    expect(queryTestId("security-setup-2fa-code-stage")).toBeNull();
  });
});

describe("only the selected SMS action spins and keeps focus among the three actions", () => {
  let answer: unknown;
  let release: () => void;
  const received: Record<string, unknown>[] = [];

  /** The sheet over an action that waits for `release()` and then answers `answer`. */
  async function mountHeld(enrollment: unknown): Promise<void> {
    received.length = 0;
    function Page() {
      const props = { loaderData: useLoaderData(), actionData: useActionData(), params: {} };
      return <SecuritySetup {...(props as unknown as Route.ComponentProps)} />;
    }
    const router = createMemoryRouter(
      [
        {
          path: "/security-setup",
          Component: Page,
          loader: () => ({ ...baseLoaderData, enrollment }),
          action: async ({ request }) => {
            received.push(sentFields(await request.formData()));
            await new Promise<void>((resolve) => {
              release = resolve;
            });
            return answer;
          },
        },
      ],
      { initialEntries: ["/security-setup"] },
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
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  const typeInto = (input: HTMLInputElement, value: string): void => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const press = (hand: HTMLElement): Promise<void> =>
    act(async () => {
      hand.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  /** A person on the hand presses it: focus first, then the press. */
  async function pressFocused(testId: string): Promise<HTMLElement> {
    const hand = byTestId(testId);
    hand.focus();
    await press(hand);
    return hand;
  }
  async function answerWith(data: unknown): Promise<void> {
    answer = data;
    await act(async () => {
      release();
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  const spinning = (hand: HTMLElement): boolean =>
    hand.getAttribute("aria-busy") === "true" &&
    hand.getAttribute("aria-disabled") === "true" &&
    !hand.hasAttribute("disabled");
  const outOfReach = (testId: string): boolean =>
    byTestId(testId).hasAttribute("disabled") &&
    byTestId(testId).getAttribute("aria-busy") === null;

  it("code step shows a spinner only on resend during resend and only on activation during activation", async () => {
    await mountHeld({
      stage: "code",
      sentTo: "+819012345678",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    });
    const firstBox = byTestId("security-setup-2fa-code").querySelector("input");
    if (firstBox === null) throw new Error("code box missing");
    typeInto(firstBox, "123456");
    const resend = await pressFocused("security-setup-2fa-resend");
    expect(spinning(resend)).toBe(true);
    expect(document.activeElement).toBe(resend);
    expect(outOfReach("security-setup-2fa-activate")).toBe(true);
    await answerWith({ error: "Try again later." });
    expect(resend.getAttribute("aria-busy")).toBeNull();
    expect(document.activeElement).toBe(resend);

    const activate = await pressFocused("security-setup-2fa-activate");
    expect(spinning(activate)).toBe(true);
    expect(document.activeElement).toBe(activate);
    expect(outOfReach("security-setup-2fa-resend")).toBe(true);
  });

  it("phone step keeps focus on the spinning send code button during submission and ignores a second press", async () => {
    await mountHeld(null);
    typeInto(byTestId("security-setup-2fa-password") as HTMLInputElement, "current-password");
    await press(byTestId("security-setup-2fa-start"));
    await answerWith({ twoFactorStage: "input" });
    typeInto(byTestId("security-setup-2fa-number-input") as HTMLInputElement, "9012345678");
    received.length = 0;
    const send = await pressFocused("security-setup-2fa-send-code");
    expect(received).toEqual([expect.objectContaining({ intent: "start-2fa-phone" })]);
    expect(spinning(send)).toBe(true);
    expect(document.activeElement).toBe(send);
    await press(send);
    expect(received).toHaveLength(1);
  });
});

describe("the start button spins only during its own submission", () => {
  let actionGate: Promise<void> | null = null;
  let homeGate: Promise<void> | null = null;
  let received: Record<string, unknown>[] = [];
  let router: ReturnType<typeof createMemoryRouter>;

  afterEach(() => {
    actionGate = null;
    homeGate = null;
    received = [];
  });

  async function mountWithAction(): Promise<void> {
    function Page() {
      const loaderData = useLoaderData();
      const actionData = useActionData();
      const props = { loaderData, actionData, params: {} };
      return <SecuritySetup {...(props as unknown as Route.ComponentProps)} />;
    }
    router = createMemoryRouter(
      [
        {
          path: "/security-setup",
          Component: Page,
          loader: () => ({ ...baseLoaderData, enrollment: null }),
          action: async ({ request }) => {
            received.push(sentFields(await request.formData()));
            if (actionGate !== null) await actionGate;
            return { error: "Incorrect password." };
          },
        },
        {
          path: CANDIDATE_HOME_HREF,
          element: <p data-testid="home-landed">Home</p>,
          loader: async () => {
            if (homeGate !== null) await homeGate;
            return null;
          },
        },
      ],
      { initialEntries: ["/security-setup"] },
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
    await flush();
  }
  const flush = async (): Promise<void> => {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  function gate(): { held: Promise<void>; open: () => Promise<void> } {
    let resolveGate: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      resolveGate = resolve;
    });
    return {
      held,
      open: async () => {
        await act(async () => resolveGate());
        await flush();
      },
    };
  }
  const hand = () => byTestId("security-setup-2fa-start") as HTMLButtonElement;
  async function pressFocused(): Promise<void> {
    (byTestId("security-setup-2fa-password") as HTMLInputElement).value = "long-enough-password-1";
    hand().focus();
    await act(async () => hand().click());
  }

  it("retains focus with aria-busy and aria-disabled instead of native disabled while submitting", async () => {
    const { held, open } = gate();
    actionGate = held;
    await mountWithAction();
    expect(hand().getAttribute("aria-busy")).toBeNull();
    expect(hand().getAttribute("aria-disabled")).toBeNull();
    await pressFocused();

    expect(received).toEqual([{ intent: "start-2fa", password: "long-enough-password-1" }]);
    expect(hand().getAttribute("aria-busy")).toBe("true");
    expect(hand().getAttribute("aria-disabled")).toBe("true");
    expect(hand().disabled).toBe(false);
    expect(document.activeElement).toBe(hand());

    await open();
  });

  it("after an incorrect password the button stops spinning, becomes available again and retains focus", async () => {
    await mountWithAction();
    await pressFocused();
    await flush();

    expect(queryTestId("security-setup-error")?.textContent).toContain("Incorrect password.");
    expect(hand().getAttribute("aria-busy")).toBeNull();
    expect(hand().getAttribute("aria-disabled")).toBeNull();
    expect(hand().disabled).toBe(false);
    expect(document.activeElement).toBe(hand());
  });

  it("skip link navigation disables the button without a spinner", async () => {
    const { held, open } = gate();
    homeGate = held;
    await mountWithAction();
    await act(async () => byTestId("security-setup-skip").click());

    expect(router.state.navigation.state).toBe("loading");
    expect(hand().getAttribute("aria-busy")).toBeNull();
    expect(hand().disabled).toBe(true);

    await open();
    expect(router.state.location.pathname).toBe(CANDIDATE_HOME_HREF);
  });
});

describe("recent authentication hides the start field until refusal", () => {
  const RECHECK = "Some time has passed. Enter your current password to continue.";
  let received: Record<string, unknown>[] = [];
  let answers: unknown[] = [];

  afterEach(() => {
    received = [];
    answers = [];
  });

  async function mountRecent(asks: boolean): Promise<void> {
    function Page() {
      const props = { loaderData: useLoaderData(), actionData: useActionData(), params: {} };
      return <SecuritySetup {...(props as unknown as Route.ComponentProps)} />;
    }
    const router = createMemoryRouter(
      [
        {
          path: "/security-setup",
          Component: Page,
          loader: () => ({ ...baseLoaderData, twoFactorStartAsksPassword: asks }),
          action: async ({ request }) => {
            received.push(sentFields(await request.formData()));
            return answers.shift();
          },
        },
      ],
      { initialEntries: ["/security-setup"] },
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
    await flush();
  }
  const flush = async (): Promise<void> => {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const press = async (): Promise<void> => {
    const hand = byTestId("security-setup-2fa-start");
    hand.focus();
    await act(async () => hand.click());
    await flush();
  };
  const typeInto = (input: HTMLInputElement, value: string): void => {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };

  it("omits the field, hints and notes and opens phone input inline without submitting a password", async () => {
    answers = [{ twoFactorStage: "input" }];
    await mountRecent(false);
    expect(queryTestId("security-setup-2fa-password")).toBeNull();
    expect(queryTestId("security-setup-2fa-passwordless-note")).toBeNull();
    expect(container.textContent).not.toContain("現在のパスワードを入力して");
    await press();
    expect(received).toEqual([{ intent: "start-2fa" }]);
    expect(queryTestId("security-setup-2fa-input-stage")).not.toBeNull();
  });

  it("refusal without a field reveals the focused field with an inline message that clears on typing", async () => {
    answers = [data({ error: RECHECK, field: "password" }, { status: 400 })];
    await mountRecent(false);
    await press();
    const field = byTestId("security-setup-2fa-password") as HTMLInputElement;
    expect(byTestId("security-setup-2fa-password-error").textContent).toBe(RECHECK);
    expect(field.getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe(field);
    // Under the field, never in the band; the start did not pass.
    expect(queryTestId("security-setup-error")).toBeNull();
    expect(queryTestId("security-setup-2fa-input-stage")).toBeNull();
    typeInto(field, "x");
    expect(queryTestId("security-setup-2fa-password-error")).toBeNull();
  });

  it("after the field appears, an incorrect password keeps it visible and shows a banner", async () => {
    answers = [
      data({ error: RECHECK, field: "password" }, { status: 400 }),
      data({ error: "Incorrect password." }, { status: 400 }),
    ];
    await mountRecent(false);
    await press();
    typeInto(byTestId("security-setup-2fa-password") as HTMLInputElement, "wrong-password-1");
    await press();
    expect(received[1]).toEqual({ intent: "start-2fa", password: "wrong-password-1" });
    expect(queryTestId("security-setup-2fa-password")).not.toBeNull();
    expect(queryTestId("security-setup-error")?.textContent).toContain("Incorrect password.");
    expect(queryTestId("security-setup-2fa-password-error")).toBeNull();
  });

  it("submitting the empty field prevents submission, shows an inline message and focuses the field", async () => {
    await mountRecent(true);
    await press();
    expect(received).toEqual([]);
    const field = byTestId("security-setup-2fa-password");
    expect(byTestId("security-setup-2fa-password-error").textContent).toBe(
      "パスワードを入力してください。",
    );
    expect(document.activeElement).toBe(field);
    expect(queryTestId("security-setup-error")).toBeNull();
  });
});
