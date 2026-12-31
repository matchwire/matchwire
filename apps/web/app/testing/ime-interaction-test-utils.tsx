import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, vi } from "vitest";
import { COMPOSITION_END_GUARD_MS } from "../components/search/ime-guard";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

export interface EnterFacts {
  isComposing?: boolean;
  keyCode?: number;
}

/** Mount one interaction scenario and always dispose its real DOM root. */
export async function withMountedDom(
  node: ReactNode,
  run: (container: HTMLElement) => Promise<void>,
): Promise<void> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(node));
    await run(container);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
}

export function inputByTestId(container: HTMLElement, testId: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`[data-testid='${testId}']`);
  if (input === null) throw new Error(`${testId} input missing`);
  return input;
}

/** React controlled inputs need the native value setter plus an input event. */
export async function setInputValue(input: HTMLInputElement, value: string): Promise<void> {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export async function pressEnter(
  input: HTMLInputElement,
  facts: EnterFacts = {},
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key: "Enter",
    bubbles: true,
    cancelable: true,
    isComposing: facts.isComposing ?? false,
  });
  if (facts.keyCode !== undefined) {
    Object.defineProperty(event, "keyCode", { get: () => facts.keyCode });
  }
  await act(async () => input.dispatchEvent(event));
  return event;
}

export async function endComposition(input: HTMLInputElement): Promise<void> {
  await act(async () => {
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });
}

interface ImeEnterContract {
  view: () => ReactNode;
  inputTestId: string;
  value: string;
  reset?: () => void;
  assertBlocked?: (container: HTMLElement, input: HTMLInputElement) => void;
  assertAllowed: (container: HTMLElement, input: HTMLInputElement) => void;
  afterKeyDown?: (event: KeyboardEvent, facts: EnterFacts, container: HTMLElement) => void;
}

/**
 * Run the four spec-defined mounts: composing Chrome, keyCode 229, Safari's
 * post-composition window (plus its expiry), and a composition-free Enter.
 */
export async function expectImeEnterContract(contract: ImeEnterContract): Promise<void> {
  const mountAndPressEnter = async (
    facts: EnterFacts,
    assertion: "blocked" | "allowed",
  ): Promise<KeyboardEvent> => {
    contract.reset?.();
    let pressed: KeyboardEvent | undefined;
    await withMountedDom(contract.view(), async (container) => {
      const input = inputByTestId(container, contract.inputTestId);
      await setInputValue(input, contract.value);
      pressed = await pressEnter(input, facts);
      contract.afterKeyDown?.(pressed, facts, container);
      if (assertion === "blocked") {
        expect(input.value).toBe(contract.value);
        contract.assertBlocked?.(container, input);
      } else {
        contract.assertAllowed(container, input);
      }
    });
    if (pressed === undefined) throw new Error("Enter was not dispatched");
    return pressed;
  };

  await mountAndPressEnter({ isComposing: true }, "blocked");
  expect((await mountAndPressEnter({ keyCode: 229 }, "blocked")).defaultPrevented).toBe(true);

  contract.reset?.();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(1_000);
  try {
    await withMountedDom(contract.view(), async (container) => {
      const input = inputByTestId(container, contract.inputTestId);
      await setInputValue(input, contract.value);
      await endComposition(input);
      const windowExpiry = 1_000 + COMPOSITION_END_GUARD_MS;
      vi.setSystemTime(windowExpiry - 1);
      const commit = await pressEnter(input);
      contract.afterKeyDown?.(commit, {}, container);
      expect(commit.defaultPrevented).toBe(true);
      expect(input.value).toBe(contract.value);
      contract.assertBlocked?.(container, input);

      vi.setSystemTime(windowExpiry);
      const deliberate = await pressEnter(input);
      contract.afterKeyDown?.(deliberate, {}, container);
      contract.assertAllowed(container, input);
    });
  } finally {
    vi.useRealTimers();
  }

  expect((await mountAndPressEnter({}, "allowed")).defaultPrevented).toBe(true);
}
