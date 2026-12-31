import { describe, expect, it } from "vitest";
import { WEB_TAB_SEAT_ID_FORM, type WebTabContribution, webTabSeats } from "../slots/web-tabs";
import { oneWebTab, testEeTabSeat } from "../testing";

const FIELDS = {
  tab: "test-ee",
  label: "testEeCatalog:word",
  testId: "settings-tab-test-ee",
  component: "/abs/tab.tsx",
};

describe("the seat for tests", () => {
  it("is named test-ee.tabs, on the staff realm", () => {
    expect(testEeTabSeat).toStrictEqual({ id: "test-ee.tabs", realm: "staff" });
    expect(WEB_TAB_SEAT_ID_FORM.test(testEeTabSeat.id)).toBe(true);
  });

  it("is not among the seats the web app declares", () => {
    const declared: readonly unknown[] = webTabSeats;
    expect(declared).not.toContain(testEeTabSeat);
    expect(webTabSeats.map((seat) => seat.id).filter((id) => id.startsWith("test-ee"))).toEqual([]);
  });
});

describe("oneWebTab", () => {
  it("is the seat's id and the four fields it was given, and nothing else", () => {
    expect(oneWebTab(testEeTabSeat, FIELDS)).toStrictEqual({
      seat: "test-ee.tabs",
      tab: "test-ee",
      label: "testEeCatalog:word",
      testId: "settings-tab-test-ee",
      component: "/abs/tab.tsx",
    });
  });

  it("returns a new plain object on every call", () => {
    const one = oneWebTab(testEeTabSeat, FIELDS);
    expect(one).not.toBe(oneWebTab(testEeTabSeat, FIELDS));
    expect(one).not.toBe(FIELDS);
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type", () => {
    const entry: WebTabContribution = oneWebTab(testEeTabSeat, FIELDS);
    expect(entry.seat).toBe(testEeTabSeat.id);
  });
});
