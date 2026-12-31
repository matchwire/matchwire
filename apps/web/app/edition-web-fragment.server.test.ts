import { testEeLoadedFragmentPoint, testEeTextPoint } from "@matchwire/edition/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadWebFragment, webFragmentText } from "./edition-web-fragment.server";
import testEeText from "./testing/edition-web-fragment-text-fixture.server";

/**
 * What a page's loader gets for a point that loads, and the sentence server
 * code gets from a text point. The function tables stand in for the two
 * builds: empty, as the file itself is, and holding a function, as a build
 * pointed at a module answers it.
 */

const table = vi.hoisted(() => ({
  loads: {} as Record<string, unknown>,
  texts: {} as Record<string, unknown>,
}));
vi.mock("./edition-web-fragment-functions.server", () => ({
  get editionWebFragmentLoads() {
    return table.loads;
  },
  get editionWebFragmentTexts() {
    return table.texts;
  },
}));

const POINT = testEeLoadedFragmentPoint;

beforeEach(() => {
  table.loads = {};
  table.texts = {};
});

describe("loadWebFragment in a build without a module", () => {
  it("answers an object with no key, from the table file as it is", async () => {
    const actual = await vi.importActual<typeof import("./edition-web-fragment-functions.server")>(
      "./edition-web-fragment-functions.server",
    );
    // Not vacuous: the file's own table is the one in use, and it is empty.
    expect(actual.editionWebFragmentLoads).toStrictEqual({});
    table.loads = actual.editionWebFragmentLoads;
    expect(await loadWebFragment(POINT, { seed: 2 })).toStrictEqual({});
  });
});

describe("loadWebFragment with a `load` at the point", () => {
  it("answers the data under the point's id and no other key, having handed over the page's own arguments", async () => {
    const data = { count: 3 };
    const load = vi.fn(async (_args: { seed: number }) => data);
    table.loads = { [POINT.id]: load };
    const args = { seed: 2 };
    const answer = await loadWebFragment(POINT, args);
    expect(answer).toStrictEqual({ "test-ee.loaded-fragment": { count: 3 } });
    expect((answer as Record<string, unknown>)[POINT.id]).toBe(data);
    expect(load.mock.calls).toHaveLength(1);
    expect(load.mock.calls[0]).toHaveLength(1);
    expect(load.mock.calls[0]?.[0]).toBe(args);
  });

  it("takes a `load` that answers at once", async () => {
    table.loads = { [POINT.id]: ({ seed }: { seed: number }) => ({ count: seed }) };
    expect(await loadWebFragment(POINT, { seed: 5 })).toStrictEqual({ [POINT.id]: { count: 5 } });
  });

  it.each([
    ["null", null],
    ["nothing", undefined],
  ])("answers an object with no key when the `load` answers %s", async (_name, nothing) => {
    table.loads = { [POINT.id]: async () => nothing };
    expect(await loadWebFragment(POINT, { seed: 2 })).toStrictEqual({});
  });

  it.each([
    ["zero", 0],
    ["an empty string", ""],
    ["false", false],
  ])("keeps data that is merely falsy: %s", async (_name, data) => {
    table.loads = { [POINT.id]: async () => data };
    expect(await loadWebFragment(POINT, { seed: 2 })).toStrictEqual({ [POINT.id]: data });
  });

  it("throws what the `load` throws, the same error", async () => {
    const failure = new Error("test-ee load failed");
    table.loads = {
      [POINT.id]: async () => {
        throw failure;
      },
    };
    await expect(loadWebFragment(POINT, { seed: 2 })).rejects.toBe(failure);
  });

  it("does not call the `load` of another point", async () => {
    const other = vi.fn();
    table.loads = { "test-ee.other-place": other };
    expect(await loadWebFragment(POINT, { seed: 2 })).toStrictEqual({});
    expect(other).not.toHaveBeenCalled();
  });

  it("holds the arguments written in a call to what the point declares: no less, and none beside", async () => {
    table.loads = { [POINT.id]: async () => null };
    // @ts-expect-error — the point's `load` receives a `seed`.
    expect(await loadWebFragment(POINT, { viewer: "someone" })).toStrictEqual({});
    // @ts-expect-error — and only a `seed`: `viewer` is not among what the point declares.
    expect(await loadWebFragment(POINT, { seed: 2, viewer: "someone" })).toStrictEqual({});
  });
});

describe("webFragmentText in a build without a module", () => {
  it("answers null, from the table file as it is", async () => {
    const actual = await vi.importActual<typeof import("./edition-web-fragment-functions.server")>(
      "./edition-web-fragment-functions.server",
    );
    // Not vacuous: the file's own table is the one in use, and it is empty.
    expect(actual.editionWebFragmentTexts).toStrictEqual({});
    table.texts = actual.editionWebFragmentTexts;
    expect(webFragmentText(testEeTextPoint, { code: "test-ee-known" })).toBeNull();
  });
});

describe("webFragmentText with a function at the point", () => {
  it("answers the function's sentence, having handed over the caller's own arguments", () => {
    const text = vi.fn((_args: { code: string }) => "A sentence.");
    table.texts = { [testEeTextPoint.id]: text };
    const args = { code: "test-ee-known" };
    expect(webFragmentText(testEeTextPoint, args)).toBe("A sentence.");
    expect(text.mock.calls).toHaveLength(1);
    expect(text.mock.calls[0]).toHaveLength(1);
    expect(text.mock.calls[0]?.[0]).toBe(args);
  });

  it("answers null when the function has no words for the case", () => {
    table.texts = { [testEeTextPoint.id]: testEeText };
    expect(webFragmentText(testEeTextPoint, { code: "test-ee-known" })).toBe(
      "test-ee-text-fixture: test-ee-known",
    );
    expect(webFragmentText(testEeTextPoint, { code: "test-ee-other" })).toBeNull();
  });

  it("answers the empty sentence as the sentence it is", () => {
    table.texts = { [testEeTextPoint.id]: () => "" };
    expect(webFragmentText(testEeTextPoint, { code: "test-ee-known" })).toBe("");
  });

  it.each([
    ["a number", 7, "number"],
    ["an object", { sentence: "A sentence." }, "object"],
    ["nothing", undefined, "undefined"],
    ["a promise of a sentence", Promise.resolve("A sentence."), "a promise"],
  ])("throws when the function answers %s, naming the point", (_name, answer, named) => {
    table.texts = { [testEeTextPoint.id]: () => answer };
    const ask = () => webFragmentText(testEeTextPoint, { code: "test-ee-known" });
    expect(ask).toThrow('The fragment at the text point "test-ee.text" answered neither');
    expect(ask).toThrow(`(${named})`);
  });

  it("throws what the function throws, the same error", () => {
    const failure = new Error("test-ee text failed");
    table.texts = {
      [testEeTextPoint.id]: () => {
        throw failure;
      },
    };
    expect(() => webFragmentText(testEeTextPoint, { code: "test-ee-known" })).toThrow(failure);
  });

  it("does not ask the function of another point, nor a `load` under the same id", () => {
    const other = vi.fn();
    table.texts = { "test-ee.other-place": other };
    table.loads = { [testEeTextPoint.id]: other };
    expect(webFragmentText(testEeTextPoint, { code: "test-ee-known" })).toBeNull();
    expect(other).not.toHaveBeenCalled();
  });

  it("holds the arguments written in a call to what the point declares: no less, and none beside", () => {
    // @ts-expect-error — the point's function receives a `code`.
    expect(webFragmentText(testEeTextPoint, { reason: "test-ee-known" })).toBeNull();
    // @ts-expect-error — and only a `code`: `locale` is not among what the point declares.
    expect(webFragmentText(testEeTextPoint, { code: "test-ee-known", locale: "ja" })).toBeNull();
  });
});
