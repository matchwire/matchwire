import { describe, expect, it } from "vitest";
import { WEB_FRAGMENT_POINT_ID_FORM } from "./web-fragments";
import {
  declareWebTabSeat,
  jobSettingsPanelSeat,
  staffSettingsTabSeat,
  WEB_TAB_ID_FORM,
  WEB_TAB_SEAT_ID_FORM,
  type WebTabContribution,
  type WebTabSeatDeclaration,
  webTabSeats,
} from "./web-tabs";

/** A value shaped like a seat: what the walk below picks out of the module's exports. */
function isSeat(value: unknown): value is WebTabSeatDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { realm?: unknown }).realm === "string"
  );
}

describe("declareWebTabSeat", () => {
  it("answers a seat holding its id and its realm, and nothing else", () => {
    expect(declareWebTabSeat("a.b", { realm: "staff" })).toStrictEqual({
      id: "a.b",
      realm: "staff",
    });
  });

  it("returns a new plain object on every call", () => {
    const one = declareWebTabSeat("a.b", { realm: "staff" });
    expect(one).not.toBe(declareWebTabSeat("a.b", { realm: "staff" }));
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it.each(["", "a", "A.b", "a..b", "a.b.", "a b.c"])(
    "checks nothing itself: the malformed id %j is declared without a throw",
    (id) => {
      // Not vacuous: the form the walk holds ids to does refuse this one.
      expect(WEB_TAB_SEAT_ID_FORM.test(id)).toBe(false);
      expect(declareWebTabSeat(id, { realm: "staff" }).id).toBe(id);
    },
  );
});

describe("the forms", () => {
  it("a seat's id is the fragment point's form, by identity", () => {
    expect(WEB_TAB_SEAT_ID_FORM).toBe(WEB_FRAGMENT_POINT_ID_FORM);
  });

  it("a tab's id is one lower-case word of letters, digits and dashes", () => {
    for (const tab of ["developer", "a1", "two-words"])
      expect(WEB_TAB_ID_FORM.test(tab)).toBe(true);
    for (const tab of ["", "Developer", "1a", "a.b", "a b", "-a", "a_b"]) {
      expect(WEB_TAB_ID_FORM.test(tab), tab).toBe(false);
    }
  });
});

describe("webTabSeats", () => {
  it("is exactly the seats this file exports", async () => {
    const module: Record<string, unknown> = await import("./web-tabs");
    const exported = Object.values(module).filter(isSeat);
    expect(new Set(webTabSeats)).toEqual(new Set(exported));
    expect(webTabSeats).toHaveLength(exported.length);
    // Not vacuous: the walk does recognise a seat.
    expect(isSeat(declareWebTabSeat("a.b", { realm: "staff" }))).toBe(true);
    expect(isSeat({ id: "a.b" })).toBe(false);
  });

  it("holds no id twice, and every id in the form", () => {
    const ids = webTabSeats.map((seat) => seat.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => !WEB_TAB_SEAT_ID_FORM.test(id))).toEqual([]);
  });

  it("is the two seats the staff screens render: the settings modal's rail and the job settings rail", () => {
    expect(webTabSeats).toStrictEqual([staffSettingsTabSeat, jobSettingsPanelSeat]);
    expect(staffSettingsTabSeat).toStrictEqual({ id: "staff-settings.tabs", realm: "staff" });
    expect(jobSettingsPanelSeat).toStrictEqual({ id: "job-settings.panels", realm: "staff" });
  });
});

describe("the type a module writes a tab against", () => {
  it("a tab is the four strings and its component's file", () => {
    const tab: WebTabContribution = {
      seat: "staff-settings.tabs",
      tab: "ee-tab",
      label: "eeCatalog:tab",
      testId: "settings-tab-ee-tab",
      component: "/abs/tab.tsx",
    };
    // @ts-expect-error — a tab carries no `load`: its component reads through the module's own routes.
    const loaded: WebTabContribution = { ...tab, load: "/abs/load.server.ts" };
    void loaded;
    // @ts-expect-error — a tab carries no position: it goes after the core tabs in module order.
    const positioned: WebTabContribution = { ...tab, after: "data" };
    void positioned;
  });
});
