// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useActionData, useLoaderData } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { byTestId } from "../components/kept-read.test-helper";
import { jaTestInstance } from "../i18n/test-instance";
import type { Route } from "./+types/reset-password";
import ResetPassword from "./reset-password";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

/** Every action body the route received, in arrival order. */
let actionBodies: Record<string, string>[] = [];
let actionResponses: Array<Record<string, unknown> | Promise<Record<string, unknown>>> = [];
let initialActionData: Record<string, unknown> | undefined;

let router: ReturnType<typeof createMemoryRouter>;
let container: HTMLElement;
let root: Root;

function PageHarness() {
  const loaderData = useLoaderData();
  const actionData = useActionData() ?? initialActionData;
  const props = { loaderData, actionData, params: {} };
  return <ResetPassword {...(props as unknown as Route.ComponentProps)} />;
}

async function mount(
  initialEntry = "/reset-password",
  options: {
    initialAction?: Record<string, unknown>;
    responses?: Array<Record<string, unknown> | Promise<Record<string, unknown>>>;
  } = {},
): Promise<void> {
  initialActionData = options.initialAction;
  actionResponses = [...(options.responses ?? [])];
  router = createMemoryRouter(
    [
      {
        path: "/reset-password",
        Component: PageHarness,
        loader: ({ request }) => {
          const url = new URL(request.url);
          return {
            metaTitle: "x",
            token: url.searchParams.get("token"),
            invalidToken: url.searchParams.get("error") === "INVALID_TOKEN",
          };
        },
        action: async ({ request }) => {
          const form = await request.formData();
          const body: Record<string, string> = {};
          for (const [name, value] of form.entries()) {
            if (typeof value === "string") body[name] = value;
          }
          actionBodies.push(body);
          return actionResponses.shift() ?? { resetRequestSent: true, sentTo: body.email };
        },
      },
    ],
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
  actionResponses = [];
  initialActionData = undefined;
  vi.useRealTimers();
});

const emailInput = (): HTMLInputElement | null =>
  document.querySelector<HTMLInputElement>("[data-testid='reset-email']");

const resendButton = (): HTMLButtonElement | null =>
  document.querySelector<HTMLButtonElement>("[data-testid='send-completion-resend']");

async function submitRequest(email: string): Promise<void> {
  const input = emailInput();
  if (input === null) throw new Error("reset email input missing");
  input.value = email;
  await act(async () => {
    byTestId("reset-request-submit")?.click();
  });
}

function expectOneRequestPost() {
  expect(actionBodies).toHaveLength(1);
  expect(actionBodies[0]?.intent).toBe("request");
  expect(actionBodies[0]?.email).toBe("person@example.com");
}

describe("fetcher submission replaces the request form with SendCompletion", () => {
  it("fetcher success after hydrating a failed document POST clears the error and shows completion alone", async () => {
    await mount("/reset-password", {
      initialAction: { error: "Previous send error", email: "person@example.com" },
      responses: [{ resetRequestSent: true, sentTo: "person@example.com" }],
    });
    expect(byTestId("reset-error")?.textContent).toContain("Previous send error");
    expect(emailInput()?.value).toBe("person@example.com");

    await submitRequest("person@example.com");

    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("reset-error")).toBeNull();
  });

  it("fresh failure or success after an invalid token displays only the latest response", async () => {
    await mount("/reset-password?error=INVALID_TOKEN", {
      responses: [
        { error: "Email delivery failed", email: "person@example.com" },
        { resetRequestSent: true, sentTo: "person@example.com" },
      ],
    });
    expect(byTestId("reset-error")?.textContent).toContain("リンク");

    await submitRequest("person@example.com");
    expect(byTestId("reset-error")?.textContent).toContain("Email delivery failed");
    expect(byTestId("reset-error")?.textContent).not.toContain("リンク");
    expect(emailInput()?.value).toBe("person@example.com");

    await submitRequest("person@example.com");
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("reset-error")).toBeNull();
  });

  it("shows SendCompletion without navigation or URL change", async () => {
    await mount();
    const before = router.state.location;

    await submitRequest("person@example.com");

    // No navigation: same location semantics (path, search, history key).
    expect(router.state.location.pathname).toBe(before.pathname);
    expect(router.state.location.search).toBe(before.search);
    expect(router.state.location.key).toBe(before.key);
    // ONE post carrying the request intent and the typed address.
    expectOneRequestPost();
    // The sent state replaced the request form — independent rendering.
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("send-completion-address")?.textContent).toContain(
      "person@example.com宛にメールを送信しました。",
    );
    expect(emailInput()).toBeNull();
  });

  it("disables resend during countdown and restarts the window by posting the same email after sixty seconds", async () => {
    vi.useFakeTimers();
    await mount();
    await submitRequest("person@example.com");

    // The window arms on entering the sent state: disabled + remaining seconds.
    expect(resendButton()?.disabled).toBe(true);
    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    await act(async () => {
      vi.advanceTimersByTime(59_000);
    });
    expect(resendButton()?.disabled).toBe(false);

    await act(async () => {
      resendButton()?.click();
    });

    // The re-POST carried the SAME address via the hidden field.
    expect(actionBodies).toHaveLength(2);
    expect(actionBodies[1]?.intent).toBe("request");
    expect(actionBodies[1]?.email).toBe("person@example.com");
    // Success keeps the sent state and re-arms the window.
    expect(byTestId("send-completion")).not.toBeNull();
    expect(resendButton()?.disabled).toBe(true);
  });

  it("editing the recipient restores the form and preserves the entered address in one step", async () => {
    await mount();
    const before = router.state.location;
    await submitRequest("typo@exapmle.com");
    expect(byTestId("send-completion")).not.toBeNull();

    await act(async () => {
      byTestId("send-completion-change-address")?.click();
    });

    // Back to the form state in place: no navigation, the typed address
    // prefilled for correction instead of a blank retype.
    expect(router.state.location.key).toBe(before.key);
    expect(byTestId("send-completion")).toBeNull();
    expect(emailInput()?.value).toBe("typo@exapmle.com");

    // A corrected re-submit resurfaces the sent state with the NEW address.
    await submitRequest("person@example.com");
    expect(byTestId("send-completion")).not.toBeNull();
    expect(byTestId("send-completion-address")?.textContent).toContain(
      "person@example.com宛にメールを送信しました。",
    );
  });
});

describe("send reset link button after activation", () => {
  /** The router's turns, then one opening beat (`OVERLAY_OPEN_FOCUS_DELAY`). */
  async function settle(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
  const hand = () => byTestId("reset-request-submit") as HTMLButtonElement | null;

  it("retains focus while spinning and transfers focus to the completion container when it appears", async () => {
    let release: (value: Record<string, unknown>) => void = () => {};
    await mount("/reset-password", {
      responses: [new Promise((resolve) => (release = resolve))],
    });
    hand()?.focus();
    await submitRequest("staff@example.com");
    expect(hand()?.getAttribute("aria-busy")).toBe("true");
    expect(hand()?.disabled).toBe(false);
    expect(document.activeElement).toBe(hand());
    await act(async () => release({ resetRequestSent: true, sentTo: "staff@example.com" }));
    await settle();
    expect(hand()).toBeNull();
    // The sent face names itself with its sent line and is no Tab stop.
    const box = byTestId("send-completion");
    expect(document.activeElement).toBe(box);
    expect(box?.tagName).toBe("SECTION");
    expect(box?.getAttribute("aria-label")).toBe(byTestId("send-completion-address")?.textContent);
    expect(box?.getAttribute("tabindex")).toBe("-1");
  });

  it("retains focus on the triggering control after refusal", async () => {
    await mount("/reset-password", { responses: [{ error: "Invalid email address" }] });
    hand()?.focus();
    await submitRequest("staff@example.com");
    await settle();
    expect(document.activeElement).toBe(hand());
    expect(hand()?.getAttribute("aria-busy")).toBeNull();
  });

  it("respects focus the user moved before completion", async () => {
    await mount();
    await submitRequest("staff@example.com");
    expect(byTestId("send-completion")).not.toBeNull();
    const elsewhere = byTestId("send-completion-change-address");
    elsewhere?.focus();
    expect(document.activeElement).toBe(elsewhere);

    await settle();

    expect(document.activeElement).toBe(elsewhere);
    expect(document.activeElement).not.toBe(byTestId("send-completion"));
  });
});

describe("change password button on the token form", () => {
  const hand = (): HTMLButtonElement => {
    const node = byTestId("reset-submit");
    if (!(node instanceof HTMLButtonElement)) throw new Error("reset-submit missing");
    return node;
  };
  async function pressFocused(): Promise<void> {
    const input = byTestId("reset-new-password");
    if (!(input instanceof HTMLInputElement)) throw new Error("new password input missing");
    input.value = "long-enough-password-1";
    hand().focus();
    await act(async () => {
      hand().click();
    });
  }
  async function flush(): Promise<void> {
    await act(async () => {
      for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it("retains focus with aria-busy and aria-disabled instead of native disabled while submitting", async () => {
    let release: (value: Record<string, unknown>) => void = () => {};
    await mount("/reset-password?token=tok", {
      responses: [new Promise((resolve) => (release = resolve))],
    });
    expect(hand().getAttribute("aria-busy")).toBeNull();
    expect(hand().getAttribute("aria-disabled")).toBeNull();
    await pressFocused();

    expect(actionBodies).toEqual([
      { intent: "reset", token: "tok", newPassword: "long-enough-password-1" },
    ]);
    expect(hand().getAttribute("aria-busy")).toBe("true");
    expect(hand().getAttribute("aria-disabled")).toBe("true");
    expect(hand().disabled).toBe(false);
    expect(document.activeElement).toBe(hand());

    await act(async () => release({ error: "Could not reset your password." }));
    await flush();
  });

  it("a rejected change stops spinning, restores activation and keeps focus on the button", async () => {
    await mount("/reset-password?token=tok", {
      responses: [{ error: "Could not reset your password." }],
    });
    await pressFocused();
    await flush();

    expect(byTestId("reset-error")?.textContent).toContain("Could not reset your password.");
    expect(hand().getAttribute("aria-busy")).toBeNull();
    expect(hand().getAttribute("aria-disabled")).toBeNull();
    expect(hand().disabled).toBe(false);
    expect(document.activeElement).toBe(hand());
  });
});
