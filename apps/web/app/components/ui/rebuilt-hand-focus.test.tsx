// @vitest-environment jsdom
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it } from "vitest";
import { useRebuiltHand } from "./rebuilt-hand-focus";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let unmount: () => void = () => {};
afterEach(() => unmount());

/** A page whose hand is rebuilt by its own press, and never built unavailable. */
function Page() {
  const [build, setBuild] = useState(0);
  const rebuilt = useRebuiltHand();
  return (
    <button
      key={build}
      type="button"
      ref={rebuilt.hand}
      onClick={(event) => {
        rebuilt.pressed(event.currentTarget);
        setBuild(build + 1);
      }}
    >
      Save
    </button>
  );
}

it("ignores repeated Enter until keyup even after replacing and enabling the action", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  unmount = () => {
    act(() => root.unmount());
    host.remove();
  };
  act(() => root.render(<Page />));
  const hand = (): HTMLButtonElement => host.querySelector("button") as HTMLButtonElement;
  const pressedHand = hand();
  pressedHand.focus();
  act(() => pressedHand.click());
  expect(hand()).not.toBe(pressedHand);
  expect(document.activeElement).toBe(hand());

  const repeat = (): KeyboardEvent =>
    new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
  const held = repeat();
  hand().dispatchEvent(held);
  expect(held.defaultPrevented).toBe(true);
  hand().dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", bubbles: true }));
  const afterRelease = repeat();
  hand().dispatchEvent(afterRelease);
  expect(afterRelease.defaultPrevented).toBe(false);
});
