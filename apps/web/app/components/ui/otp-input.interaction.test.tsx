// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OtpInput } from "./otp-input";

/**
 * Backspace on the six code boxes: it steps focus back only from an EMPTY
 * box that has a box before it; a filled box, or the first box, keeps focus.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function draw(value: string): HTMLInputElement[] {
  act(() => {
    root.render(<OtpInput value={value} onChange={() => {}} boxLabel={(n) => `Digit ${n}`} />);
  });
  return Array.from(container.querySelectorAll("input"));
}

function backspaceIn(box: HTMLInputElement | undefined): void {
  if (box === undefined) throw new Error("box not mounted");
  act(() => {
    box.focus();
    box.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true }));
  });
}

describe("Backspace in OtpInput", () => {
  it("returns to the first box from an empty second box", () => {
    const boxes = draw("1");
    backspaceIn(boxes[1]);
    expect(document.activeElement).toBe(boxes[0]);
  });

  it("keeps focus in a filled second box", () => {
    const boxes = draw("12");
    backspaceIn(boxes[1]);
    expect(document.activeElement).toBe(boxes[1]);
  });

  it("keeps focus in an empty first box", () => {
    const boxes = draw("");
    backspaceIn(boxes[0]);
    expect(document.activeElement).toBe(boxes[0]);
  });
});
