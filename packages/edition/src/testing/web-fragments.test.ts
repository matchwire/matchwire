import { describe, expect, it } from "vitest";
import {
  WEB_FRAGMENT_POINT_ID_FORM,
  type WebFragmentContribution,
  webFragmentPoints,
} from "../slots/web-fragments";
import {
  oneWebFragment,
  oneWebText,
  testEeFragmentPoint,
  testEeLoadedFragmentPoint,
  testEeTextPoint,
} from "../testing";

describe("the points for tests", () => {
  it("are one that does not load and one that does, named test-ee.*", () => {
    expect(testEeFragmentPoint).toStrictEqual({
      id: "test-ee.fragment",
      kind: "fragment",
      load: false,
    });
    expect(testEeLoadedFragmentPoint).toStrictEqual({
      id: "test-ee.loaded-fragment",
      kind: "fragment",
      load: true,
    });
    expect(WEB_FRAGMENT_POINT_ID_FORM.test(testEeFragmentPoint.id)).toBe(true);
    expect(WEB_FRAGMENT_POINT_ID_FORM.test(testEeLoadedFragmentPoint.id)).toBe(true);
  });

  it("include one of the text kind", () => {
    expect(testEeTextPoint).toStrictEqual({ id: "test-ee.text", kind: "text", load: false });
    expect(WEB_FRAGMENT_POINT_ID_FORM.test(testEeTextPoint.id)).toBe(true);
  });

  it("are not among the points the web app declares", () => {
    const declared: readonly unknown[] = webFragmentPoints;
    expect(declared).not.toContain(testEeFragmentPoint);
    expect(declared).not.toContain(testEeLoadedFragmentPoint);
    expect(declared).not.toContain(testEeTextPoint);
    expect(
      webFragmentPoints.map((point) => point.id).filter((id) => id.startsWith("test-ee")),
    ).toEqual([]);
  });
});

describe("oneWebFragment", () => {
  it("is the point's id and the component file it was given, and nothing else", () => {
    expect(
      oneWebFragment(testEeFragmentPoint, { component: "/abs/test-ee-fragment.tsx" }),
    ).toStrictEqual({ point: "test-ee.fragment", component: "/abs/test-ee-fragment.tsx" });
  });

  it("carries the load file beside the component when given one: three keys", () => {
    expect(
      oneWebFragment(testEeLoadedFragmentPoint, {
        component: "/abs/test-ee-fragment.tsx",
        load: "/abs/test-ee-fragment-load.ts",
      }),
    ).toStrictEqual({
      point: "test-ee.loaded-fragment",
      component: "/abs/test-ee-fragment.tsx",
      load: "/abs/test-ee-fragment-load.ts",
    });
  });

  it("returns a new plain object on every call", () => {
    const files = { component: "/abs/test-ee-fragment.tsx" };
    const one = oneWebFragment(testEeFragmentPoint, files);
    expect(one).not.toBe(oneWebFragment(testEeFragmentPoint, files));
    expect(one).not.toBe(files);
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type", () => {
    const entry: WebFragmentContribution = oneWebFragment(testEeFragmentPoint, {
      component: "/abs/test-ee-fragment.tsx",
    });
    expect(entry).not.toHaveProperty("load");
  });
});

describe("oneWebText", () => {
  it("is the point's id and the file it was given under `text`, and nothing else", () => {
    expect(oneWebText(testEeTextPoint, "/abs/test-ee-text.ts")).toStrictEqual({
      point: "test-ee.text",
      text: "/abs/test-ee-text.ts",
    });
  });

  it("returns a new plain object on every call", () => {
    const one = oneWebText(testEeTextPoint, "/abs/test-ee-text.ts");
    expect(one).not.toBe(oneWebText(testEeTextPoint, "/abs/test-ee-text.ts"));
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type, with no component", () => {
    const entry: WebFragmentContribution = oneWebText(testEeTextPoint, "/abs/test-ee-text.ts");
    expect(entry).not.toHaveProperty("component");
    expect(entry).not.toHaveProperty("load");
  });
});
