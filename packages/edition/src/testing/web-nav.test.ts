import { describe, expect, it } from "vitest";
import { WEB_NAV_SEAT_ID_FORM, type WebNavItemContribution, webNavSeats } from "../slots/web-nav";
import { oneWebNavItem, testEeNavSeat } from "../testing";

const FIELDS = { route: "test-ee-nav", label: "testEeCatalog:word", testId: "org-nav-test-ee" };

describe("the seat for tests", () => {
  it("is named test-ee.nav, under test-ee/", () => {
    expect(testEeNavSeat).toStrictEqual({ id: "test-ee.nav", under: "test-ee/" });
    expect(WEB_NAV_SEAT_ID_FORM.test(testEeNavSeat.id)).toBe(true);
  });

  it("is not among the seats the web app declares", () => {
    const declared: readonly unknown[] = webNavSeats;
    expect(declared).not.toContain(testEeNavSeat);
    expect(webNavSeats.map((seat) => seat.id).filter((id) => id.startsWith("test-ee"))).toEqual([]);
  });
});

describe("oneWebNavItem", () => {
  it("is the seat's id and the three fields it was given, and nothing else", () => {
    expect(oneWebNavItem(testEeNavSeat, FIELDS)).toStrictEqual({
      seat: "test-ee.nav",
      route: "test-ee-nav",
      label: "testEeCatalog:word",
      testId: "org-nav-test-ee",
    });
  });

  it("carries `visible` only when given one", () => {
    const item = oneWebNavItem(testEeNavSeat, { ...FIELDS, visible: "/abs/visible.server.ts" });
    expect(item).toStrictEqual({
      ...oneWebNavItem(testEeNavSeat, FIELDS),
      visible: "/abs/visible.server.ts",
    });
    expect(oneWebNavItem(testEeNavSeat, { ...FIELDS, visible: undefined })).not.toHaveProperty(
      "visible",
    );
  });

  it("returns a new plain object on every call", () => {
    const one = oneWebNavItem(testEeNavSeat, FIELDS);
    expect(one).not.toBe(oneWebNavItem(testEeNavSeat, FIELDS));
    expect(one).not.toBe(FIELDS);
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type", () => {
    const entry: WebNavItemContribution = oneWebNavItem(testEeNavSeat, FIELDS);
    expect(entry.seat).toBe(testEeNavSeat.id);
  });
});
