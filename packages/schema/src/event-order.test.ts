import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { type FoldOrderedEvent, isLaterEvent } from "./event-order";

const T0 = new Date("2026-01-01T00:00:00Z");
const T1 = new Date("2026-01-01T00:01:00Z");

function event(overrides: Partial<FoldOrderedEvent> = {}): FoldOrderedEvent {
  return { occurredAt: T0, createdAt: T0, id: "aaa", ...overrides };
}

describe("isLaterEvent explicit tiebreaks", () => {
  it("a later occurredAt wins regardless of the other keys", () => {
    const earlier = event({ createdAt: T1, id: "zzz" });
    const later = event({ occurredAt: T1, createdAt: T0, id: "aaa" });
    expect(isLaterEvent(later, earlier)).toBe(true);
    expect(isLaterEvent(earlier, later)).toBe(false);
  });

  it("ties on occurredAt fall through to createdAt", () => {
    const earlier = event({ id: "zzz" });
    const later = event({ createdAt: T1, id: "aaa" });
    expect(isLaterEvent(later, earlier)).toBe(true);
    expect(isLaterEvent(earlier, later)).toBe(false);
  });

  it("ties on occurredAt AND createdAt fall through to lexicographic id", () => {
    const earlier = event({ id: "aaa" });
    const later = event({ id: "bbb" });
    expect(isLaterEvent(later, earlier)).toBe(true);
    expect(isLaterEvent(earlier, later)).toBe(false);
  });
});

function dateAtStep(step: number) {
  return new Date(Date.UTC(2026, 0, 1) + step * 60_000);
}

/** Small date pool so occurredAt/createdAt ties actually occur. */
const dateArb = fc.integer({ min: 0, max: 3 }).map((step) => dateAtStep(step));

const eventArb: fc.Arbitrary<FoldOrderedEvent> = fc.record({
  id: fc.uuid(),
  occurredAt: dateArb,
  createdAt: dateArb,
});

const keysOf = (e: FoldOrderedEvent) =>
  `${e.occurredAt.getTime()}:${e.createdAt.getTime()}:${e.id}`;

describe("isLaterEvent is a strict total order (fast-check)", () => {
  it("is irreflexive: isLaterEvent(a, a) === false", () => {
    fc.assert(
      fc.property(eventArb, (a) => {
        expect(isLaterEvent(a, a)).toBe(false);
      }),
    );
  });

  it("is asymmetric: isLaterEvent(a, b) implies !isLaterEvent(b, a)", () => {
    fc.assert(
      fc.property(eventArb, eventArb, (a, b) => {
        if (isLaterEvent(a, b)) expect(isLaterEvent(b, a)).toBe(false);
      }),
    );
  });

  it("is transitive: a>b and b>c imply a>c", () => {
    fc.assert(
      fc.property(eventArb, eventArb, eventArb, (a, b, c) => {
        if (isLaterEvent(a, b) && isLaterEvent(b, c)) {
          expect(isLaterEvent(a, c)).toBe(true);
        }
      }),
    );
  });

  it("is total: distinct key triples compare one way, equal triples neither", () => {
    fc.assert(
      fc.property(eventArb, eventArb, (a, b) => {
        if (keysOf(a) === keysOf(b)) {
          expect(isLaterEvent(a, b)).toBe(false);
          expect(isLaterEvent(b, a)).toBe(false);
        } else {
          expect(isLaterEvent(a, b) !== isLaterEvent(b, a)).toBe(true);
        }
      }),
    );
  });
});
