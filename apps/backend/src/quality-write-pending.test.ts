import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { OTHER_REASON, PENDING_REASONS, pendingCounts } from "./testing/quality-write-pending";

const trials = (...reasons: string[]) =>
  reasons.map((reason, index) => ({ occurrence: `occurrence-${index}`, reason }));

describe("the writer's pending counts", () => {
  it("lists exactly the fourteen reasons the writer's own files give, in print order", () => {
    expect(PENDING_REASONS).toEqual([
      "restore-unread",
      "operation-in-progress",
      "unprocessed",
      "unconfirmed",
      "trial-unconfirmed",
      "settled-outcome-mismatch",
      "diagnosis-missing",
      "original-unreplayable",
      "diagnosis-stale",
      "ambiguous-pr-owner",
      "diagnosis-incomplete",
      "cause-unconfirmed",
      "pr-owner-changed",
      "existing-pr-owner",
    ]);
    expect(PENDING_REASONS).not.toContain(OTHER_REASON);
    expect(OTHER_REASON).toBe("other");
  });

  it("counts by reason in the list's order, whatever order the trials came in", () => {
    const counts = pendingCounts(trials("diagnosis-stale", "diagnosis-missing", "diagnosis-stale"));
    expect(JSON.stringify(counts)).toBe('{"diagnosis-missing":1,"diagnosis-stale":2}');
  });

  it("reads a reason up to its first colon and leaves the rest out", () => {
    const message = "outcome occurrence-7 is not in the inventory: sha256:abc";
    const counts = pendingCounts(trials(`settled-outcome-mismatch:${message}`));
    expect(counts).toEqual({ "settled-outcome-mismatch": 1 });
    expect(JSON.stringify(counts)).not.toContain("occurrence-7");
    expect(JSON.stringify(counts)).not.toContain("sha256");
  });

  it.each([
    "tracker-RATELIMITED",
    "github-403",
    "the tracker refused the write",
    "occurrence-0",
    "",
    "__proto__",
    "constructor",
    "toString",
    "other",
    "Diagnosis-stale",
    "diagnosis-stale ",
    ":diagnosis-stale",
  ])("counts the unlisted reason %j under other and prints none of it", (reason) => {
    const counts = pendingCounts(trials(reason, "diagnosis-stale"));
    expect(Object.entries(counts)).toEqual([
      ["diagnosis-stale", 1],
      ["other", 1],
    ]);
    expect(JSON.stringify(counts)).toBe('{"diagnosis-stale":1,"other":1}');
  });

  it("prints other last and nothing for a word that did not occur", () => {
    expect(
      JSON.stringify(pendingCounts(trials("zzz", "existing-pr-owner", "restore-unread"))),
    ).toBe('{"restore-unread":1,"existing-pr-owner":1,"other":1}');
    expect(pendingCounts([])).toEqual({});
  });

  it("holds its keys to the list and its sum to the trials, for any reasons", () => {
    const allowed = new Set<string>([...PENDING_REASONS, OTHER_REASON]);
    const reason = fc.oneof(
      fc.string(),
      fc.constantFrom(...PENDING_REASONS),
      fc
        .tuple(fc.constantFrom(...PENDING_REASONS, "__proto__", ""), fc.string())
        .map(([word, rest]) => `${word}:${rest}`),
    );
    fc.assert(
      fc.property(fc.array(reason), (reasons) => {
        const counts = pendingCounts(trials(...reasons));
        const entries = Object.entries(counts);
        expect(entries.every(([key]) => allowed.has(key))).toBe(true);
        expect(entries.reduce((sum, [, count]) => sum + (count ?? 0), 0)).toBe(reasons.length);
        expect(JSON.stringify(counts)).toMatch(/^\{("[a-z-]+":[0-9]+,?)*\}$/);
        const order = entries.map(([key]) =>
          [...PENDING_REASONS, OTHER_REASON].indexOf(key as never),
        );
        expect(order).toEqual([...order].sort((a, b) => a - b));
      }),
    );
  });
});
