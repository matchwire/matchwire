// @vitest-environment jsdom
import { act, type FormEvent } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { createMemoryRouter, RouterProvider, useFetcher } from "react-router";
import { afterEach, expect, it } from "vitest";
import { jaTestInstance } from "../../i18n/test-instance";
import { usePressedHand } from "../../lib/use-in-page-save";
import { inputByTestId, setInputValue } from "../../testing/ime-interaction-test-utils";
import { RefusalSection } from "./refusal-section";

/**
 * “Add” empties its own field as it sends, so it is unavailable from that
 * press on. The person who pressed it with the focus on it keeps their place
 * (no native `disabled`) until they move on. jsdom leaves the focus on a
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

/** The host page's one rail, as `/privacy` hands it down (D-363). */
function Host() {
  const fetcher = useFetcher();
  const busy = fetcher.state !== "idle";
  const { pressed, press } = usePressedHand(busy);
  const submitHand = (hand: string) => (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return false;
    void fetcher.submit(event.currentTarget, { method: "post" });
    press(hand);
    return true;
  };
  return <RefusalSection rows={[]} busy={busy} pressed={pressed} submitHand={submitHand} />;
}

async function mount(): Promise<void> {
  posts = 0;
  answers = [];
  const router = createMemoryRouter(
    [
      {
        path: "/privacy",
        action: async () => {
          posts += 1;
          await new Promise<void>((resolve) => answers.push(resolve));
          return { ok: true };
        },
        HydrateFallback: () => null,
        Component: Host,
      },
      {
        path: "/api/organizations",
        loader: () => ({ hits: [{ id: "org-1", name: "Company A" }] }),
      },
    ],
    { initialEntries: ["/privacy"] },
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
});

function byTestId<T extends HTMLElement = HTMLElement>(id: string): T {
  const node = container.querySelector<T>(`[data-testid='${id}']`);
  if (node === null) throw new Error(`missing ${id}`);
  return node;
}

const hand = () => byTestId<HTMLButtonElement>("refusals-add");

/** Type a name and pick the settled candidate (the picker's 300ms debounce, on the real clock). */
async function pickCompany(): Promise<void> {
  await setInputValue(inputByTestId(container, "refusals-picker-input"), "Company A");
  const deadline = Date.now() + 3000;
  while (container.querySelector("[data-testid='refusals-picker-option-0']") === null) {
    if (Date.now() > deadline) throw new Error("picker option never settled");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
  }
  await act(async () => byTestId("refusals-picker-option-0").click());
}

async function answer(): Promise<void> {
  await act(async () => {
    answers.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

it("an add pressed with the focus keeps it after the send, and lets go when the person moves on", async () => {
  await mount();
  await pickCompany();
  await act(async () => {
    hand().focus();
    hand().click();
  });
  expect(posts).toBe(1);
  expect(hand().getAttribute("aria-busy")).toBe("true");
  expect(hand().hasAttribute("disabled")).toBe(false);
  expect(document.activeElement).toBe(hand());

  await answer();
  expect(hand().hasAttribute("aria-busy")).toBe(false);
  expect(hand().hasAttribute("disabled")).toBe(false);
  expect(hand().getAttribute("aria-disabled")).toBe("true");
  expect(document.activeElement).toBe(hand());

  await act(async () => inputByTestId(container, "refusals-picker-input").focus());
  expect(hand().hasAttribute("disabled")).toBe(true);
  expect(hand().hasAttribute("aria-disabled")).toBe(false);
});

it("an add pressed without the focus has nothing to keep", async () => {
  await mount();
  await pickCompany();
  await act(async () => inputByTestId(container, "refusals-picker-input").focus());
  await act(async () => hand().click());
  expect(posts).toBe(1);
  await answer();
  expect(hand().hasAttribute("disabled")).toBe(true);
  expect(hand().hasAttribute("aria-disabled")).toBe(false);
});
