import { CANDIDATE_DECISION_KINDS, SUGGESTION_RULE_KEYS } from "@matchwire/schema";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  compareDerivedDecisionsByArrival as compare,
  type DerivedDecisionArrivalKey,
  listCandidateDecisionsPage,
  mergeDerivedIntoPage,
} from "./candidate-decisions";

// Few instants, few refs: ties are the case under test, so the generators make them common.
const instant = fc.integer({ min: 0, max: 3 }).map((day) => new Date(Date.UTC(2026, 5, 1 + day)));
const factRef = fc.oneof(
  fc.constantFrom("skills", "desiredSalary", "languages", "education", "certificates"),
  fc.constantFrom("go", "rust", "sql").map((name) => `proficiency:${name}`),
  fc.uuid().map((id) => `question:${id}`),
);
const fact: fc.Arbitrary<DerivedDecisionArrivalKey> = fc.record({
  kind: fc.constant("fact" as const),
  ref: factRef,
  waitingSince: instant,
  suggestion: fc.record({ ruleKey: fc.constantFrom(...SUGGESTION_RULE_KEYS) }),
});
const frame: fc.Arbitrary<DerivedDecisionArrivalKey> = fc.record({
  kind: fc.constant("frame" as const),
  ref: fc.constantFrom("occupation", "location", "salary", "workstyle"),
  waitingSince: instant,
});
/** A round card holds its place; a card a proposal stands up holds none. */
const match: fc.Arbitrary<DerivedDecisionArrivalKey> = fc.oneof(
  fc.record({
    kind: fc.constant("match" as const),
    ref: fc.uuid(),
    waitingSince: instant,
    round: fc.integer({ min: 1, max: 3 }),
    position: fc.integer({ min: 0, max: 4 }),
  }),
  fc.record({
    kind: fc.constant("match" as const),
    ref: fc.uuid(),
    waitingSince: instant,
    round: fc.constant(null),
    position: fc.constant(null),
  }),
);
const card = fc.oneof(fact, frame, match);

const label = (entry: DerivedDecisionArrivalKey) => `${entry.kind} ${entry.ref}`;
/** One card per (kind, ref) — the queue's own identity: a fact, an axis, a job stands once. */
const queue = fc.uniqueArray(card, { minLength: 2, maxLength: 12, selector: label });
const shuffledQueue = queue.chain((entries) =>
  fc.tuple(fc.constant(entries), fc.shuffledSubarray(entries, { minLength: entries.length })),
);
const priorityOf = (entry: DerivedDecisionArrivalKey) =>
  entry.kind === "fact" ? SUGGESTION_RULE_KEYS.indexOf(entry.suggestion.ruleKey) : -1;
/** `Math.sign` without the negative zero `toBe` tells apart from 0. */
const sign = (value: number) => (value < 0 ? -1 : value > 0 ? 1 : 0);

describe("compareDerivedDecisionsByArrival total ordering", () => {
  it("compares each item equal to itself and reverses sign when arguments swap", () => {
    fc.assert(
      fc.property(card, card, (a, b) => {
        expect(compare(a, a)).toBe(0);
        expect(sign(compare(a, b))).toBe(sign(-compare(b, a)));
      }),
    );
  });

  it("preserves transitivity across different kinds at the same timestamp", () => {
    fc.assert(
      fc.property(card, card, card, instant, (a, b, c, at) => {
        // One instant for all three: the keys below the wait are where a cycle could open.
        const x = { ...a, waitingSince: at };
        const y = { ...b, waitingSince: at };
        const z = { ...c, waitingSince: at };
        fc.pre(compare(x, y) <= 0 && compare(y, z) <= 0);
        expect(compare(x, z)).toBeLessThanOrEqual(0);
      }),
      { numRuns: 2_000 },
    );
    fc.assert(
      fc.property(card, card, card, (a, b, c) => {
        fc.pre(compare(a, b) <= 0 && compare(b, c) <= 0);
        expect(compare(a, c)).toBeLessThanOrEqual(0);
      }),
      { numRuns: 1_000 },
    );
  });

  it("returns zero only for the same timestamp, kind and ref", () => {
    fc.assert(
      fc.property(card, card, (a, b) => {
        const same = a.waitingSince.getTime() === b.waitingSince.getTime() && label(a) === label(b);
        // A match's round and position ride under its ref: one job stands once in the queue.
        if (compare(a, b) === 0) expect(same).toBe(true);
        if (same && a.kind !== "match" && priorityOf(a) === priorityOf(b)) {
          expect(compare(a, b)).toBe(0);
        }
      }),
    );
  });

  it("older waiting times always precede kind, priority and ref", () => {
    fc.assert(
      fc.property(card, card, (a, b) => {
        fc.pre(a.waitingSince.getTime() < b.waitingSince.getTime());
        expect(compare(a, b)).toBeLessThan(0);
        expect(compare(b, a)).toBeGreaterThan(0);
      }),
    );
  });

  it("orders simultaneous facts by SUGGESTION_RULE_KEYS index then ref", () => {
    fc.assert(
      fc.property(fact, fact, instant, (a, b, at) => {
        const x = { ...a, waitingSince: at };
        const y = { ...b, waitingSince: at };
        const byPriority = priorityOf(x) - priorityOf(y);
        const expected = byPriority !== 0 ? byPriority : x.ref.localeCompare(y.ref);
        expect(sign(compare(x, y))).toBe(sign(expected));
      }),
    );
  });

  it("breaks ties across kinds by vocabulary order and keeps matches in round and position order", () => {
    fc.assert(
      fc.property(card, card, instant, (a, b, at) => {
        const x = { ...a, waitingSince: at };
        const y = { ...b, waitingSince: at };
        if (x.kind !== y.kind) {
          const byKind =
            CANDIDATE_DECISION_KINDS.indexOf(x.kind) - CANDIDATE_DECISION_KINDS.indexOf(y.kind);
          expect(sign(compare(x, y))).toBe(sign(byKind));
        } else if (x.kind === "match" && y.kind === "match") {
          // A proposal-origin card (no place) reads as before every round.
          const byRound =
            (x.round ?? 0) - (y.round ?? 0) || (x.position ?? -1) - (y.position ?? -1);
          if (byRound !== 0) expect(sign(compare(x, y))).toBe(sign(byRound));
        }
      }),
    );
  });

  it("produces the same chronological sequence for every input permutation", () => {
    fc.assert(
      fc.property(shuffledQueue, ([entries, shuffled]) => {
        const sorted = [...entries].sort(compare);
        expect([...shuffled].sort(compare).map(label)).toEqual(sorted.map(label));
        expect([...entries].reverse().sort(compare).map(label)).toEqual(sorted.map(label));
        const times = sorted.map((entry) => entry.waitingSince.getTime());
        expect(times).toEqual([...times].sort((p, q) => p - q));
      }),
    );
  });

  it("orders simultaneous skills, languages, education and certificates in that order", () => {
    const at = new Date(Date.UTC(2026, 5, 1));
    const four = (
      [
        ["certificates", "certificates_empty"],
        ["education", "education_empty"],
        ["languages", "languages_empty"],
        ["skills", "skills_empty"],
      ] as const
    ).map(([ref, ruleKey]) => ({
      kind: "fact" as const,
      ref,
      waitingSince: at,
      suggestion: { ruleKey },
    }));
    expect(four.sort(compare).map((entry) => entry.ref)).toEqual([
      "skills",
      "languages",
      "education",
      "certificates",
    ]);
  });
});

type Row = { kind: "row"; id: string; waitingSince: Date };
type Entry = Row | DerivedDecisionArrivalKey;

const row: fc.Arbitrary<Row> = fc.record({
  kind: fc.constant("row" as const),
  id: fc.uuid(),
  waitingSince: instant,
});
const byArrival = (p: Row, q: Row) =>
  p.waitingSince.getTime() - q.waitingSince.getTime() || p.id.localeCompare(q.id);
/** The rows as the SQL arms return them, in their total order. */
const rows = fc
  .uniqueArray(row, { maxLength: 12, selector: (entry) => entry.id })
  .map((entries) => [...entries].sort(byArrival));
const cards = fc.uniqueArray(card, { maxLength: 8, selector: label });
const limit = fc.integer({ min: 1, max: 5 });
const entryLabel = (entry: Entry) =>
  entry.kind === "row" ? `row ${entry.id}` : `${entry.kind} ${entry.ref}`;

/** One page as `listCandidateDecisionsPage` builds it: the oldest `size` rows and whether more follow. */
function readPage(
  all: readonly Row[],
  derived: readonly DerivedDecisionArrivalKey[],
  size: number,
): Entry[] {
  const pageRows = all.slice(0, size);
  return mergeDerivedIntoPage(
    pageRows,
    derived,
    pageRows.at(-1)?.waitingSince.toISOString(),
    all.length > size,
  );
}

function isSameInstantRow(next: Row | DerivedDecisionArrivalKey, entry: DerivedDecisionArrivalKey) {
  return next.kind === "row" && next.waitingSince.getTime() === entry.waitingSince.getTime();
}

describe("mergeDerivedIntoPage keeps every page the start of every wider page", () => {
  it("every limit returns its own rows and the start of the whole list, and the last page returns all of it", () => {
    fc.assert(
      fc.property(rows, cards, limit, (all, derived, size) => {
        const whole = mergeDerivedIntoPage(all, derived, undefined, false).map(entryLabel);
        const page = readPage(all, derived, size);
        expect(page.map(entryLabel)).toEqual(whole.slice(0, page.length));
        expect(page.filter((entry) => entry.kind === "row")).toEqual(all.slice(0, size));
        if (all.length <= size) expect(page).toHaveLength(whole.length);
      }),
      { numRuns: 1_000 },
    );
  });

  it("preserves row and arrival order chronologically with cards following all rows at the same time", () => {
    fc.assert(
      fc.property(rows, cards, (all, derived) => {
        const whole = mergeDerivedIntoPage(all, derived, undefined, false);
        expect(whole.filter((entry) => entry.kind === "row")).toEqual(all);
        expect(whole.filter((entry) => entry.kind !== "row").map(entryLabel)).toEqual(
          [...derived].sort(compare).map(entryLabel),
        );
        const times = whole.map((entry) => entry.waitingSince.getTime());
        expect(times).toEqual([...times].sort((p, q) => p - q));
        whole.forEach((entry, index) => {
          if (entry.kind === "row") return;
          const rowOfSameInstantLater = whole
            .slice(index + 1)
            .some((next) => isSameInstantRow(next, entry));
          expect(rowOfSameInstantLater).toBe(false);
        });
      }),
    );
  });
});

describe("listCandidateDecisionsPage", () => {
  /** The database double has no method: a refusal moved behind a query fails another way. */
  const untouchable = {} as never;
  const personId = "00000000-0000-4000-8000-00000000c001";

  it("refuses an out-of-range limit before it touches the database", async () => {
    for (const limit of [0, 101, 2.5]) {
      await expect(listCandidateDecisionsPage(untouchable, { personId, limit })).rejects.toThrow(
        RangeError,
      );
    }
  });
});
