import { describe, expect, it } from "vitest";
import { foldVanishing, MATCH_FADE_MS, MATCH_REFRESH_INTERVAL_MS, settle } from "./vanishing";

const keyOf = (entry: { id: string }) => entry.id;

describe("foldVanishing — a card that left the read fades before it drops", () => {
  it("keeps current order and appends removed entries as leaving", () => {
    const previous = [
      { entry: { id: "a" }, leaving: false },
      { entry: { id: "b" }, leaving: false },
      { entry: { id: "c" }, leaving: false },
    ];
    const folded = foldVanishing(
      [{ id: "c" }, { id: "a" }],
      previous,
      keyOf,
      new Map([["b", 1_000]]),
      1_100,
    );
    expect(folded).toEqual([
      { entry: { id: "c" }, leaving: false },
      { entry: { id: "a" }, leaving: false },
      { entry: { id: "b" }, leaving: true },
    ]);
  });

  it("drops faded entries and restores returning entries", () => {
    const previous = [
      { entry: { id: "a" }, leaving: false },
      { entry: { id: "b" }, leaving: true },
    ];
    expect(
      foldVanishing([{ id: "a" }], previous, keyOf, new Map([["b", 0]]), MATCH_FADE_MS + 1),
    ).toEqual([{ entry: { id: "a" }, leaving: false }]);
    expect(
      foldVanishing([{ id: "a" }, { id: "b" }], previous, keyOf, new Map([["b", 0]]), 10),
    ).toEqual([
      { entry: { id: "a" }, leaving: false },
      { entry: { id: "b" }, leaving: false },
    ]);
  });

  it("sets refresh to 15 seconds and fade to 0.3 seconds (R6)", () => {
    expect(MATCH_REFRESH_INTERVAL_MS).toBe(15_000);
    expect(MATCH_FADE_MS).toBe(300);
  });
});

describe("settle — the re-render bypass keeps the previous state when nothing moved", () => {
  const a = { id: "a" };
  const b = { id: "b" };

  it("returns previous to skip rendering for unchanged length, identity and state", () => {
    const previous = [
      { entry: a, leaving: false },
      { entry: b, leaving: true },
    ];
    const next = [
      { entry: a, leaving: false },
      { entry: b, leaving: true },
    ];
    expect(settle(previous, next)).toBe(previous);
  });

  it("returns next for any length, state or identity change", () => {
    const previous = [{ entry: a, leaving: false }];
    // Length.
    expect(settle(previous, [])).toEqual([]);
    // Face.
    const face = [{ entry: a, leaving: true }];
    expect(settle(previous, face)).toBe(face);
    // Identity: the SAME content read again is a new object, and the fold must
    // hand it on — the card's optimistic hide keys on it.
    const reread = [{ entry: { id: "a" }, leaving: false }];
    expect(settle(previous, reread)).toBe(reread);
  });
});
