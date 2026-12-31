import { act } from "react";
import { vi } from "vitest";
import { guardRead } from "../lib/transport-failure";

/**
 * Importing this module installs an inert `ResizeObserver` for the test file.
 *
 * `readWire` stands in for a wire a decision card's panel or picker reads: a
 * stub server behind the real `guardRead`, as the wire's own `clientLoader`
 * runs it, so a cut line reaches the part as `ReadFailed` and a verdict is
 * thrown on.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

// Radix Popper positions through floating-ui, which observes the anchor with
// ResizeObserver — absent from jsdom, stubbed as inert.
class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
vi.stubGlobal("ResizeObserver", ResizeObserverStub);

/** What the server does for the next read: an answer, a cut line, or `{ thrown }` — a verdict to throw. */
export type ReadAnswer = unknown;
export const CUT = "cut" as const;

export interface ReadWire {
  /** The route's loader: the real guard over the stub server. */
  loader: () => Promise<unknown>;
  /** Every read that reached the wire. */
  count: () => number;
  /** What the next reads answer. */
  answer: (next: ReadAnswer) => void;
  /** Reads wait from here until `release`, so the in-flight face can be seen. */
  hold: () => void;
  release: () => Promise<void>;
}

export function readWire(initial: ReadAnswer): ReadWire {
  let answer = initial;
  let reads = 0;
  let gate: Array<() => void> | null = null;
  const serve = async (): Promise<unknown> => {
    reads += 1;
    const waiting = gate;
    if (waiting !== null) await new Promise<void>((release) => waiting.push(release));
    if (answer === CUT) throw new TypeError("Failed to fetch");
    if (typeof answer === "object" && answer !== null && "thrown" in answer) throw answer.thrown;
    return answer;
  };
  return {
    loader: () => guardRead(serve),
    count: () => reads,
    answer: (next) => {
      answer = next;
    },
    hold: () => {
      gate = [];
    },
    release: async () => {
      const waiting = gate ?? [];
      gate = null;
      await act(async () => {
        for (const release of waiting) release();
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    },
  };
}

export const byTestId = (testId: string): HTMLElement | null =>
  document.querySelector<HTMLElement>(`[data-testid='${testId}']`);

/** Let the router finish what a press started. */
export async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

export async function press(element: HTMLElement | null): Promise<void> {
  if (element === null) throw new Error("nothing to press");
  await act(async () => {
    element.focus();
    element.click();
  });
  await settle();
}

export async function pressEscape(face: HTMLElement | null): Promise<void> {
  if (face === null) throw new Error("no face to close");
  await act(async () => {
    face.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  await settle();
}
