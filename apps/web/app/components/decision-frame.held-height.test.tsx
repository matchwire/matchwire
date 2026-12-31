// @vitest-environment jsdom
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DecisionFrame } from "./decision-frame";

/**
 * The lengths the frame's rail hands to itself. A rail with a rest counts
 * each inside the part it belongs to: the hands' height from the top of the
 * part to hold to the foot of the last box drawn in it, where the rest
 * starts (that part's box and the rail's gap, not rounded), and the whole
 * down to the foot of the last box drawn in the rest. jsdom lays nothing
 * out, so the rail's rectangle is `RAIL`, the two parts' are `held` and
 * `REST`, and every other box's is its `data-box="top,bottom"`; an element
 * without one has no box. The rest's boxes are read 40px above where the
 * flow puts them: a part held apart from the other is not where the flow
 * put it, and no length may be counted across the two.
 */

declare global {
  // React 19 requires this flag for `act` outside a test renderer.
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

const RAIL = { top: 100, bottom: 1300.25 } as const;
let held: readonly [number, number] = [100, 960.5];
const REST = [932, 1260.25] as const;
const GAP = "12px";

let host: HTMLElement;
let root: Root;

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  held = [100, 960.5];
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    const part = this.hasAttribute("data-rail-held-part")
      ? held
      : this.hasAttribute("data-rail-rest-part")
        ? REST
        : null;
    const [top = 0, bottom = 0] =
      this.tagName === "ASIDE"
        ? [RAIL.top, RAIL.bottom]
        : (part ?? (this.getAttribute("data-box") ?? "").split(",").map(Number));
    const drawn = this.hasAttribute("data-box") || this.tagName === "ASIDE" || part !== null;
    return new DOMRect(0, top, drawn ? 300 : 0, bottom - top);
  });
  const computed = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) =>
    element.tagName === "ASIDE"
      ? ({ rowGap: GAP } as CSSStyleDeclaration)
      : computed(element, pseudo),
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function lengths(): string[] {
  const style = host.querySelector("aside")?.style;
  return ["--page-rail-height", "--page-rail-rest-start", "--page-rail-whole-height"].map(
    (property) => style?.getPropertyValue(property) ?? "",
  );
}

function handed(rail: ReactNode, railRest?: ReactNode): string[] {
  act(() =>
    root.render(
      <DecisionFrame railLabel="Decision" rail={rail} railRest={railRest}>
        <p>body</p>
      </DecisionFrame>,
    ),
  );
  return lengths();
}

const REST_CARD = <section data-box="932,1260.25">rest</section>;

it("measures action height, remainder start and total height within their rail sections", () => {
  expect(
    handed(
      <>
        <section data-box="100,700">match</section>
        <section data-box="712,960.5">hands</section>
      </>,
      REST_CARD,
    ),
  ).toEqual(["861px", "872.5px", "1201px"]);
});

it("finds the last box inside a boxless wrapper and skips hidden and collapsed subtrees", () => {
  expect(
    handed(
      <>
        <section data-box="100,300">match</section>
        <div>
          <section data-box="312,500">hands</section>
          <section>hidden</section>
        </div>
        <div data-box="512,512">
          <section data-box="512,900">folded away</section>
        </div>
      </>,
      REST_CARD,
    )[0],
  ).toBe("400px");
});

it("uses the entire rail for action height when the sticky section is empty", () => {
  expect(handed(<section>hidden</section>, REST_CARD)).toEqual(["1201px", "872.5px", "1201px"]);
});

it("ends total height at the sticky section when the remainder is empty", () => {
  expect(handed(<section data-box="100,960.5">hands</section>, <section>hidden</section>)).toEqual([
    "861px",
    "872.5px",
    "861px",
  ]);
});

it("reports only total rail height without a remainder", () => {
  expect(handed(<section data-box="100,1300.25">hands</section>)).toEqual(["1201px", "", ""]);
});

it("updates the remainder offset immediately on growth but delays sticky height until interaction ends", () => {
  let grew = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(changed: () => void) {
        grew = changed;
      }
      observe() {}
      disconnect() {}
    },
  );
  handed(<section data-box="100,960.5">hands</section>, REST_CARD);
  host.querySelector("aside")?.dispatchEvent(new Event("pointerenter"));
  held = [100, 1000.5];
  grew();
  expect(lengths()).toEqual(["861px", "912.5px", "1201px"]);
  document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(lengths()).toEqual(["861px", "912.5px", "1241px"]);
});
