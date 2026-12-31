import { describe, expect, it } from "vitest";
import { WEB_FRAGMENT_POINT_ID_FORM } from "./web-fragments";
import {
  declareWebNavSeat,
  orgSettingsNavSeat,
  WEB_NAV_SEAT_ID_FORM,
  type WebNavItemContribution,
  type WebNavItemVisible,
  type WebNavSeatDeclaration,
  webNavSeats,
} from "./web-nav";

/** A value shaped like a seat: what the walk below picks out of the module's exports. */
function isSeat(value: unknown): value is WebNavSeatDeclaration {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { id?: unknown }).id === "string" &&
    typeof (value as { under?: unknown }).under === "string"
  );
}

/**
 * The form of a seat's `under`: one or more fixed segments of the web route
 * path form, each followed by `/`. A parameter or a splat could not be the
 * place a fixed path starts.
 */
const UNDER_FORM = /^(?:[a-z0-9._-]+\/)+$/;

describe("declareWebNavSeat", () => {
  it("answers a seat holding its id and its `under`, and nothing else", () => {
    expect(declareWebNavSeat("a.b", { under: "a/" })).toStrictEqual({ id: "a.b", under: "a/" });
  });

  it("returns a new plain object on every call", () => {
    const one = declareWebNavSeat("a.b", { under: "a/" });
    expect(one).not.toBe(declareWebNavSeat("a.b", { under: "a/" }));
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
  });

  it.each(["", "a", "A.b", "a..b", "a.b.", "a b.c"])(
    "checks nothing itself: the malformed id %j is declared without a throw",
    (id) => {
      // Not vacuous: the form the walk holds ids to does refuse this one.
      expect(WEB_NAV_SEAT_ID_FORM.test(id)).toBe(false);
      expect(declareWebNavSeat(id, { under: "a/" }).id).toBe(id);
    },
  );
});

describe("the form of a seat's id", () => {
  it("is the fragment point's form, by identity", () => {
    expect(WEB_NAV_SEAT_ID_FORM).toBe(WEB_FRAGMENT_POINT_ID_FORM);
  });
});

describe("webNavSeats", () => {
  it("is exactly the seats this file exports", async () => {
    const module: Record<string, unknown> = await import("./web-nav");
    const exported = Object.values(module).filter(isSeat);
    expect(new Set(webNavSeats)).toEqual(new Set(exported));
    expect(webNavSeats).toHaveLength(exported.length);
    // Not vacuous: the walk does recognise a seat.
    expect(isSeat(declareWebNavSeat("a.b", { under: "a/" }))).toBe(true);
    expect(isSeat({ id: "a.b" })).toBe(false);
  });

  it("holds no id twice, and every id in the form", () => {
    const ids = webNavSeats.map((seat) => seat.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => !WEB_NAV_SEAT_ID_FORM.test(id))).toEqual([]);
  });

  it("every seat's `under` is one or more fixed segments ending in `/`", () => {
    expect(webNavSeats.filter((seat) => !UNDER_FORM.test(seat.under))).toEqual([]);
    // Not vacuous: the form refuses a parameter, a splat, a leading slash and an open end.
    for (const under of ["", "org", "/org/", ":id/", "org/*/", "org//"]) {
      expect(UNDER_FORM.test(under), under).toBe(false);
    }
  });

  it("is the one seat a page renders: the organization settings' navigation, under org/", () => {
    expect(webNavSeats).toStrictEqual([orgSettingsNavSeat]);
    expect(orgSettingsNavSeat).toStrictEqual({ id: "org-settings.nav", under: "org/" });
  });
});

describe("the types a module writes an item against", () => {
  it("an item is the four strings, and `visible` when the module has a condition", () => {
    const item: WebNavItemContribution = {
      seat: "org-settings.nav",
      route: "ee-page",
      label: "eeCatalog:nav.page",
      testId: "org-nav-ee-page",
    };
    const conditional: WebNavItemContribution = { ...item, visible: "/abs/visible.server.ts" };
    void conditional;
    // @ts-expect-error — an item carries no position: it goes after the core items in module order.
    const positioned: WebNavItemContribution = { ...item, after: "org-nav-profile" };
    void positioned;
  });

  it("a `visible` function receives the viewer's role and answers a boolean, at once or promised", async () => {
    const admins: WebNavItemVisible = ({ isAdmin }) => isAdmin;
    const promised: WebNavItemVisible = async ({ isEvaluator }) => !isEvaluator;
    void admins({ isAdmin: true, isEvaluator: false });
    await promised({ isAdmin: false, isEvaluator: true });
    const needsMore = (viewer: { isAdmin: boolean; organizationId: string }): boolean =>
      viewer.isAdmin && viewer.organizationId !== "";
    // @ts-expect-error — a function that needs more than the viewer's role is refused.
    const refused: WebNavItemVisible = needsMore;
    void refused;
  });
});
