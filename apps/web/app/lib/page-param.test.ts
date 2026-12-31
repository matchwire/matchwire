import { describe, expect, it, vi } from "vitest";
import { clampPage, pageCountOf, readClampedPage } from "./page-param";

describe("clampPage — the one ?page=N reading rule", () => {
  it("reads a non-number, zero and a negative as the first page", () => {
    expect(clampPage("abc", 5)).toBe(1);
    expect(clampPage("0", 5)).toBe(1);
    expect(clampPage("-3", 5)).toBe(1);
    expect(clampPage(null, 5)).toBe(1);
    expect(clampPage("", 5)).toBe(1);
  });

  it("rounds a page past the end down to the last page, and keeps one in range", () => {
    expect(clampPage("9", 5)).toBe(5);
    expect(clampPage("3", 5)).toBe(3);
    expect(clampPage("5", 5)).toBe(5);
  });

  it("never returns below 1 even for an empty list", () => {
    expect(clampPage("4", 0)).toBe(1);
  });
});

describe("pageCountOf", () => {
  it("is at least 1, rounds up, and honours the cap", () => {
    expect(pageCountOf(0, 10)).toBe(1);
    expect(pageCountOf(10, 10)).toBe(1);
    expect(pageCountOf(11, 10)).toBe(2);
    expect(pageCountOf(101, 10)).toBe(11);
    expect(pageCountOf(101, 10, 10)).toBe(10);
    expect(pageCountOf(5, 10, 10)).toBe(1);
  });
});

describe("readClampedPage — the numbered pager over an offset read", () => {
  const readOf = (total: number) => vi.fn(async (offset: number) => ({ total, offset }));

  it("reads once at (page - 1) × size when the page is in range", async () => {
    const read = readOf(45);
    expect(await readClampedPage("2", 20, read)).toEqual({
      result: { total: 45, offset: 20 },
      page: 2,
    });
    expect(read.mock.calls).toEqual([[20]]);
  });

  it("reads a non-number, zero, a negative and an absent page as the first page", async () => {
    for (const raw of ["abc", "0", "-3", "", null]) {
      const read = readOf(45);
      expect((await readClampedPage(raw, 20, read)).page).toBe(1);
      expect(read.mock.calls).toEqual([[0]]);
    }
  });

  it("reads again at the last page when the page is past the end", async () => {
    const read = readOf(45);
    expect(await readClampedPage("99", 20, read)).toEqual({
      result: { total: 45, offset: 40 },
      page: 3,
    });
    expect(read.mock.calls).toEqual([[1960], [40]]);
  });

  it("lands an empty list on page 1", async () => {
    const read = readOf(0);
    expect((await readClampedPage("3", 20, read)).page).toBe(1);
    expect(read.mock.calls).toEqual([[40], [0]]);
  });

  it("keeps the offset an exact integer for a page number too large to multiply", async () => {
    const read = readOf(45);
    expect((await readClampedPage("9".repeat(30), 20, read)).page).toBe(3);
    expect(read.mock.calls.every(([offset]) => Number.isSafeInteger(offset))).toBe(true);
  });
});
