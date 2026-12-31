// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useKeptHand } from "./kept-hand";

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let forget: () => void;

/** A face with one hand that remembers its press, and what is kept. */
function Face({ withHand }: { withHand: boolean }) {
  const hand = useKeptHand<string>();
  forget = hand.forget;
  return createElement(
    "div",
    { "data-kept": hand.kept ?? "" },
    withHand
      ? createElement("button", {
          type: "button",
          id: "hand",
          onClick: (event: { currentTarget: HTMLElement }) => hand.keep("a", event.currentTarget),
          onBlur: (event: { currentTarget: HTMLElement }) => hand.release("a", event.currentTarget),
        })
      : null,
    createElement("button", { type: "button", id: "other" }),
  );
}

async function render(withHand = true): Promise<void> {
  await act(async () => root.render(createElement(Face, { withHand })));
}

function button(id: string): HTMLButtonElement {
  const node = container.querySelector<HTMLButtonElement>(`#${id}`);
  if (node === null) throw new Error(`missing ${id}`);
  return node;
}

const kept = (): string | undefined => container.querySelector("div")?.dataset.kept;

async function pressWithTheFocus(): Promise<void> {
  await act(async () => {
    button("hand").focus();
    button("hand").click();
  });
}

beforeEach(async () => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await render();
});

afterEach(async () => {
  vi.useRealTimers();
  await act(async () => root.unmount());
  container.remove();
});

it("forgets on the face's word: an answer that left the hand available", async () => {
  await pressWithTheFocus();
  await act(async () => forget());
  expect(kept()).toBe("");
  expect(document.activeElement).toBe(button("hand"));
});

it("keeps nothing of a hand taken off the page, which hears no blur", async () => {
  await pressWithTheFocus();
  await render(false);
  expect(kept()).toBe("");
});

// The timers are held still in the two tests below so that only the path
// under test can let go: the landing (`focusin`), or the next task.
it("lets go once the focus has landed on the neighbour", async () => {
  await pressWithTheFocus();
  expect(kept()).toBe("a");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => button("other").focus());
  expect(kept()).toBe("");
});

// A real Tab runs the blur's own updates before the focus moves on; redrawn
// then, the face changes under a document whose focus is on `body`, and the
// side panel's focus trap pulls the Tab onto its box. The release
// waits for the focus to land, or for the next task when it lands nowhere.
it("does not let go while the blur is still running: a focus that lands nowhere is let go a task later", async () => {
  await pressWithTheFocus();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(async () => button("hand").blur());
  expect(document.activeElement).toBe(document.body);
  expect(kept()).toBe("a");
  await act(async () => {
    vi.runAllTimers();
  });
  expect(kept()).toBe("");
});
