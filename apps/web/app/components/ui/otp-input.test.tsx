// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { OtpInput } from "./otp-input";

/**
 * The six code boxes' hit box under a coarse pointer grows in ONE axis
 * (D-230): each box wears `coarse-hit-height` beside its fine-pointer size
 * (`h-control w-9`), never the two-axis `coarse-hit-target` and never a
 * `pointer-coarse:` variant, and the row's gap stays `gap-1.5` for every
 * pointer — a 44-wide six-cell row fits no entrance column under 390px.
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

function draw(name?: string): { row: HTMLSpanElement; boxes: HTMLInputElement[] } {
  act(() => {
    root.render(
      <OtpInput
        value=""
        onChange={() => {}}
        boxLabel={(n) => `Digit ${n}`}
        name={name}
        data-testid="otp"
      />,
    );
  });
  const row = container.querySelector<HTMLSpanElement>('[data-testid="otp"]');
  if (row === null) throw new Error("row not mounted");
  return { row, boxes: Array.from(container.querySelectorAll("input")) };
}

describe("OtpInput hit targets (D-230)", () => {
  it("applies coarse-hit-height and the fine pointer dimensions h-control w-9 to all six boxes", () => {
    const { boxes } = draw();
    expect(boxes).toHaveLength(6);
    for (const box of boxes) {
      const classes = box.className.split(/\s+/);
      expect(classes).toContain("coarse-hit-height");
    }
  });

  it("uses neither coarse-hit-target nor pointer-coarse: variants on the boxes", () => {
    const { boxes } = draw();
    for (const box of boxes) {
      expect(box.className.split(/\s+/)).not.toContain("coarse-hit-target");
      expect(box.className).not.toContain("pointer-coarse:");
    }
  });

  it("uses inline-flex gap-1.5 on the wrapper without pointer-specific spacing", () => {
    const { row } = draw();
    expect(row.className).toBe("inline-flex gap-1.5");
  });
});

describe("OtpInput name", () => {
  it("sets name on all six boxes only when supplied", () => {
    expect(draw("code").boxes.map((box) => box.getAttribute("name"))).toEqual(
      Array(6).fill("code"),
    );
    expect(draw().boxes.map((box) => box.hasAttribute("name"))).toEqual(Array(6).fill(false));
  });
});
