import { InvalidCursorError } from "@matchwire/db";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { DEFAULT_LIST_LIMIT, LIST_LIMIT_MAX, pageFromArray } from "./pagination";

/**
 * The in-memory keyset slicer used by legacy full-scan list
 * tools page through. The property test is the load-bearing one — walking
 * pages from `cursor: undefined` to `nextCursor: null` is exhaustive,
 * ordered, disjoint, and capped, for ANY item set, key fn, and limit.
 */

interface Item {
  id: string;
  label: string;
}

const items = (n: number): Item[] =>
  Array.from({ length: n }, (_, i) => ({ id: `id-${i}`, label: `item ${i}` }));

const keyOf = (item: Item): string => item.id;

/** Walk pages until `nextCursor: null`; hard-capped so a broken slicer cannot loop forever. */
function walk(all: readonly Item[], limit?: number): { pages: Item[][]; collected: Item[] } {
  const pages: Item[][] = [];
  const collected: Item[] = [];
  let cursor: string | undefined;
  for (let i = 0; i <= all.length + 1; i++) {
    const page = pageFromArray(all, { limit, cursor, cursorKey: keyOf });
    pages.push(page.items);
    collected.push(...page.items);
    if (page.nextCursor === null) return { pages, collected };
    cursor = page.nextCursor;
  }
  throw new Error("walk did not terminate");
}

describe("pageFromArray keyset slicing", () => {
  it("omitted limit defaults to DEFAULT_LIST_LIMIT (20)", () => {
    const all = items(DEFAULT_LIST_LIMIT + 5);
    const page = pageFromArray(all, { cursorKey: keyOf });
    expect(page.items).toHaveLength(DEFAULT_LIST_LIMIT);
    expect(page.items).toEqual(all.slice(0, DEFAULT_LIST_LIMIT));
    expect(page.nextCursor).not.toBeNull();
  });

  it("the final page has nextCursor: null — including an exactly-full final page", () => {
    const all = items(6);
    const first = pageFromArray(all, { limit: 3, cursorKey: keyOf });
    expect(first.items).toEqual(all.slice(0, 3));
    expect(first.nextCursor).not.toBeNull();
    const second = pageFromArray(all, {
      limit: 3,
      cursor: first.nextCursor ?? undefined,
      cursorKey: keyOf,
    });
    expect(second.items).toEqual(all.slice(3, 6));
    // Exactly-full last page: nothing remains past it, so it is final.
    expect(second.nextCursor).toBeNull();
  });

  it("empty input yields { items: [], nextCursor: null }", () => {
    expect(pageFromArray([], { limit: 5, cursorKey: keyOf })).toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it("a malformed token throws InvalidCursorError (not-base64url JSON, wrong JSON type, empty key)", () => {
    const all = items(3);
    for (const bad of [
      "definitely-not-a-token",
      Buffer.from("not json", "utf8").toString("base64url"),
      Buffer.from(JSON.stringify({ id: "id-0" }), "utf8").toString("base64url"),
      Buffer.from(JSON.stringify(42), "utf8").toString("base64url"),
      Buffer.from(JSON.stringify(""), "utf8").toString("base64url"),
    ]) {
      expect(() => pageFromArray(all, { limit: 2, cursor: bad, cursorKey: keyOf })).toThrow(
        InvalidCursorError,
      );
    }
  });

  it("its own token with characters outside the alphabet or padding added throws InvalidCursorError", () => {
    const all = items(5);
    const { nextCursor } = pageFromArray(all, { limit: 2, cursorKey: keyOf });
    for (const bad of [`${nextCursor}!!`, `${nextCursor}==`, `!!${nextCursor}`, `${nextCursor} `]) {
      expect(() => pageFromArray(all, { limit: 2, cursor: bad, cursorKey: keyOf })).toThrow(
        InvalidCursorError,
      );
    }
  });

  it("a vanished anchor (the row deleted between calls) throws InvalidCursorError", () => {
    const all = items(5);
    const first = pageFromArray(all, { limit: 2, cursorKey: keyOf });
    const survivors = all.filter((item) => item.id !== "id-1"); // the anchor row is gone
    expect(() =>
      pageFromArray(survivors, {
        limit: 2,
        cursor: first.nextCursor ?? undefined,
        cursorKey: keyOf,
      }),
    ).toThrow(InvalidCursorError);
  });

  it("property: the walk is exhaustive, in input order, disjoint, page-capped, and only the last page is short", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 130 }),
        fc.integer({ min: 1, max: LIST_LIMIT_MAX }),
        (count, limit) => {
          const all = items(count);
          const { pages, collected } = walk(all, limit);
          // Exhaustive, exactly once, in input order.
          expect(collected).toEqual(all);
          // Every page respects the cap; only the LAST page may be short —
          // and it is empty only when the whole set is empty.
          pages.forEach((page, index) => {
            expect(page.length).toBeLessThanOrEqual(limit);
            if (index < pages.length - 1) expect(page).toHaveLength(limit);
          });
          if (count > 0) expect(pages.at(-1)?.length).toBeGreaterThan(0);
        },
      ),
    );
  });
});
