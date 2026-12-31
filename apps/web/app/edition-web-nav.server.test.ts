import { testEeNavSeat } from "@matchwire/edition/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { visibleEditionNavItems } from "./edition-web-nav.server";
import visibleToAdmins from "./testing/edition-web-nav-visible-fixture.server";

/**
 * Which items a viewer is shown at a seat. The two tables stand in for the
 * two builds: empty, as the files themselves are, and holding items, as a
 * build pointed at a module answers them.
 */

const table = vi.hoisted(() => ({
  items: [] as readonly {
    seat: string;
    route: string;
    to: string;
    label: string;
    testId: string;
  }[],
  visibility: {} as Record<string, unknown>,
}));
vi.mock("./edition-web-nav-table", () => ({
  get editionWebNavItems() {
    return table.items;
  },
}));
vi.mock("./edition-web-nav-functions.server", () => ({
  get editionWebNavVisibility() {
    return table.visibility;
  },
}));

const SEAT = testEeNavSeat;
const item = (route: string, seat = SEAT.id) => ({
  seat,
  route,
  to: `/test-ee/${route}`,
  label: "testEeCatalog:word",
  testId: `org-nav-${route}`,
});
const ADMIN = { isAdmin: true, isEvaluator: false };
const MEMBER = { isAdmin: false, isEvaluator: false };

beforeEach(() => {
  table.items = [];
  table.visibility = {};
});

describe("visibleEditionNavItems in a build without a module", () => {
  it("answers no item, from the table files as they are", async () => {
    const items =
      await vi.importActual<typeof import("./edition-web-nav-table")>("./edition-web-nav-table");
    const functions = await vi.importActual<typeof import("./edition-web-nav-functions.server")>(
      "./edition-web-nav-functions.server",
    );
    // Not vacuous: the files' own tables are the ones in use, and they are empty.
    expect(items.editionWebNavItems).toStrictEqual([]);
    expect(functions.editionWebNavVisibility).toStrictEqual({});
    table.items = items.editionWebNavItems;
    table.visibility = functions.editionWebNavVisibility;
    expect(await visibleEditionNavItems(SEAT, ADMIN)).toStrictEqual([]);
  });
});

describe("visibleEditionNavItems with items at the seat", () => {
  it("answers an item without `visible` for every viewer, in the module's order, and only the seat's", async () => {
    table.items = [item("one"), item("other", "test-ee.other-seat"), item("two")];
    expect(await visibleEditionNavItems(SEAT, MEMBER)).toStrictEqual(["one", "two"]);
    expect(await visibleEditionNavItems(SEAT, { isAdmin: false, isEvaluator: true })).toStrictEqual(
      ["one", "two"],
    );
  });

  it("answers an item whose `visible` says true, having handed over the viewer's role", async () => {
    const visible = vi.fn((_viewer: { isAdmin: boolean }) => true);
    table.items = [item("one")];
    table.visibility = { one: visible };
    expect(await visibleEditionNavItems(SEAT, ADMIN)).toStrictEqual(["one"]);
    expect(visible.mock.calls).toHaveLength(1);
    expect(visible.mock.calls[0]).toHaveLength(1);
    expect(visible.mock.calls[0]?.[0]).toBe(ADMIN);
  });

  it("leaves out an item whose `visible` says false, as a promise too, and keeps the others' order", async () => {
    table.items = [item("one"), item("two"), item("three")];
    table.visibility = { one: async () => false, two: visibleToAdmins };
    expect(await visibleEditionNavItems(SEAT, MEMBER)).toStrictEqual(["three"]);
    expect(await visibleEditionNavItems(SEAT, ADMIN)).toStrictEqual(["two", "three"]);
  });

  it("takes a promised true", async () => {
    table.items = [item("one")];
    table.visibility = { one: async () => true };
    expect(await visibleEditionNavItems(SEAT, MEMBER)).toStrictEqual(["one"]);
  });

  it.each([
    ["a number", 1, "number"],
    ["a string", "yes", "string"],
    ["an object", { visible: true }, "object"],
    ["nothing", undefined, "undefined"],
    ["null", null, "null"],
  ])("throws when the function answers %s, naming the route", async (_name, answer, named) => {
    table.items = [item("one")];
    table.visibility = { one: () => answer };
    const ask = visibleEditionNavItems(SEAT, ADMIN);
    await expect(ask).rejects.toThrow(
      'The `visible` of the navigation item for the route "one" answered neither true nor false',
    );
    await expect(ask).rejects.toThrow(`(${named})`);
  });

  it("throws what the function throws, the same error", async () => {
    const failure = new Error("test-ee visible failed");
    table.items = [item("one")];
    table.visibility = {
      one: () => {
        throw failure;
      },
    };
    await expect(visibleEditionNavItems(SEAT, ADMIN)).rejects.toBe(failure);
  });

  it("does not ask the function of a route no item at the seat has", async () => {
    const other = vi.fn(() => true);
    table.items = [item("other", "test-ee.other-seat")];
    table.visibility = { other };
    expect(await visibleEditionNavItems(SEAT, ADMIN)).toStrictEqual([]);
    expect(other).not.toHaveBeenCalled();
  });
});
