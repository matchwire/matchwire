// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, data, RouterProvider, useFetcher } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { TRANSPORT_FAILED_STATUS } from "../../lib/transport-failure";
import { NAV_PROGRESS_FOCUS_SINK_ATTR } from "../ui/landing-target";
import { SendCompletion } from "./send-completion";

/**
 * “Resend” after its own send: the answer starts the next 60-second window,
 * which turns the hand off. The person who pressed it with the focus on it
 * keeps their place through the window (no native `disabled`), and the hand
 * is theirs to press again when the window ends. jsdom leaves the focus on a
 * button that gets `disabled`, so the hand is read by its attributes; that
 * the focus stays off `body` is the real browser's to show.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let posts: number;
let answers: Array<() => void>;
let cutOffNext: boolean;

function Host() {
  const fetcher = useFetcher();
  return (
    <SendCompletion
      sentTo="person@example.com"
      note="note"
      fetcher={fetcher}
      resendFields={{ intent: "magic-link", email: "person@example.com" }}
      changeAddressHref="/signin"
    />
  );
}

async function mount(): Promise<void> {
  posts = 0;
  answers = [];
  cutOffNext = false;
  const router = createMemoryRouter(
    [
      {
        path: "/signin",
        action: async () => {
          posts += 1;
          await new Promise<void>((resolve) => answers.push(resolve));
          if (cutOffNext) {
            return data({ transportFailed: true }, { status: TRANSPORT_FAILED_STATUS });
          }
          return { ok: true };
        },
        HydrateFallback: () => null,
        Component: Host,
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

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.useRealTimers();
});

function resend(): HTMLButtonElement {
  const node = container.querySelector<HTMLButtonElement>("[data-testid='send-completion-resend']");
  if (node === null) throw new Error("resend missing");
  return node;
}

async function waitOutTheWindow(): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(60_000);
  });
}

async function pressWithTheFocus(): Promise<void> {
  await act(async () => {
    resend().focus();
    resend().click();
  });
}

async function answer(): Promise<void> {
  await act(async () => {
    answers.shift()?.();
    await vi.advanceTimersByTimeAsync(0);
  });
}

/** The hand that keeps the focus while unavailable: dim by `aria-disabled`, never the native attribute. */
function expectKept(): void {
  expect(resend().hasAttribute("disabled")).toBe(false);
  expect(resend().getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(resend());
}

it("the window a face opens with is the native disabled: nobody pressed the hand", async () => {
  vi.useFakeTimers();
  await mount();
  expect(resend().hasAttribute("disabled")).toBe(true);
  expect(resend().hasAttribute("aria-disabled")).toBe(false);
});

it("a resend pressed with the focus keeps it through the next window, counts on, and is pressable again on the same element", async () => {
  vi.useFakeTimers();
  await mount();
  await waitOutTheWindow();
  const hand = resend();

  await pressWithTheFocus();
  expect(posts).toBe(1);
  expect(resend().getAttribute("aria-busy")).toBe("true");
  expectKept();

  await answer();
  expect(resend().hasAttribute("aria-busy")).toBe(false);
  expect(resend().textContent).toBe("再送まで60秒");
  expectKept();
  await act(async () => {
    vi.advanceTimersByTime(1000);
  });
  expect(resend().textContent).toBe("再送まで59秒");
  expectKept();

  await act(async () => {
    vi.advanceTimersByTime(59_000);
  });
  expect(resend()).toBe(hand);
  expect(resend().hasAttribute("disabled")).toBe(false);
  expect(resend().hasAttribute("aria-disabled")).toBe(false);
  expect(resend().textContent).toBe("メールを再送する");
  expect(document.activeElement).toBe(hand);

  await pressWithTheFocus();
  expect(posts).toBe(2);
});

it("lets go when the person moves the focus: the hand is the native disabled again", async () => {
  vi.useFakeTimers();
  await mount();
  await waitOutTheWindow();
  await pressWithTheFocus();
  await answer();
  expectKept();

  const elsewhere = container.querySelector<HTMLAnchorElement>(
    "[data-testid='send-completion-change-address']",
  );
  await act(async () => elsewhere?.focus());
  expect(resend().hasAttribute("disabled")).toBe(true);
  expect(resend().hasAttribute("aria-disabled")).toBe(false);
});

it("a resend pressed without the focus has nothing to keep", async () => {
  vi.useFakeTimers();
  await mount();
  await waitOutTheWindow();
  await act(async () => resend().click());
  await answer();
  expect(resend().hasAttribute("disabled")).toBe(true);
});

it("a resend cut off starts the window too, and the hand keeps the focus through it", async () => {
  vi.useFakeTimers();
  await mount();
  await waitOutTheWindow();
  cutOffNext = true;
  await pressWithTheFocus();
  await answer();
  expect(resend().textContent).toBe("再送まで60秒");
  expectKept();
});

const FAKE_BEATS: Parameters<typeof vi.useFakeTimers>[0] = {
  toFake: [
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ],
};

/** The navigation scrim as the root draws it: it holds focus until it leaves. */
function scrimHoldingFocus(): HTMLElement {
  const scrim = document.createElement("div");
  scrim.tabIndex = -1;
  scrim.setAttribute(NAV_PROGRESS_FOCUS_SINK_ATTR, "");
  document.body.appendChild(scrim);
  scrim.focus();
  return scrim;
}

async function pass(ms: number): Promise<void> {
  await act(async () => {
    vi.advanceTimersByTime(ms);
  });
}

function box(): HTMLElement {
  const node = container.querySelector<HTMLElement>("[data-testid='send-completion']");
  if (node === null) throw new Error("box missing");
  return node;
}

it("waits while the scrim holds focus, and takes it one beat after the scrim leaves", async () => {
  vi.useFakeTimers(FAKE_BEATS);
  const scrim = scrimHoldingFocus();
  await mount();
  await pass(400);
  expect(document.activeElement).toBe(scrim);
  scrim.remove();
  expect(document.activeElement).toBe(document.body);
  await pass(100);
  expect(document.activeElement).toBe(box());
});

it("leaves a focus the person placed while the scrim was fading", async () => {
  vi.useFakeTimers(FAKE_BEATS);
  const scrim = scrimHoldingFocus();
  await mount();
  await pass(100);
  const elsewhere = document.createElement("input");
  document.body.appendChild(elsewhere);
  try {
    elsewhere.focus();
    await pass(100);
    scrim.remove();
    await pass(400);
    expect(document.activeElement).toBe(elsewhere);
  } finally {
    elsewhere.remove();
  }
});

it("leaves the field the scrim handed focus back to as it left", async () => {
  vi.useFakeTimers(FAKE_BEATS);
  const scrim = scrimHoldingFocus();
  await mount();
  await pass(100);
  const field = document.createElement("input");
  document.body.appendChild(field);
  try {
    scrim.remove();
    field.focus();
    await pass(400);
    expect(document.activeElement).toBe(field);
  } finally {
    field.remove();
  }
});

it("stops waiting for a scrim that never leaves and takes focus as today", async () => {
  vi.useFakeTimers(FAKE_BEATS);
  const scrim = scrimHoldingFocus();
  try {
    await mount();
    await pass(500);
    expect(document.activeElement).toBe(scrim);
    await pass(2000);
    expect(document.activeElement).toBe(box());
  } finally {
    scrim.remove();
  }
});
