import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fairnessPolicySchema, fairnessRerank } from "./fairness";
import {
  auditSegments,
  buildAuditReport,
  foldServedLists,
  ndkl,
  QUALIFIED_POOL_PROXY,
  skewAtK,
} from "./fairness-audit";

/**
 * DetConstSort and the Geyik metrics against HAND-DERIVED fixtures — every
 * expected value below is computed on paper (independent arithmetic in the
 * comments), never by re-running the implementation.
 */

const item = (id: string) => ({ id });
const buckets = (entries: Record<string, string>) => new Map(Object.entries(entries));
const targets = (entries: Record<string, number>) => new Map(Object.entries(entries));

/**
 * Implementation-independent check of the feasibility-capped floors: the
 * input's top-j must already hold min(floor(j×target), the bucket's total
 * members) items of every targeted bucket, at every prefix depth j. Checking
 * is straightforward where solving is not — the fixed-point property leans
 * on that asymmetry.
 */
const satisfiesFloors = (
  ranked: ReadonlyArray<{ id: string }>,
  bucketMap: ReadonlyMap<string, string>,
  targetMap: ReadonlyMap<string, number>,
  k: number,
): boolean => {
  const prefix = Math.min(k, ranked.length);
  const memberOf = (id: string): string | undefined => {
    const bucket = bucketMap.get(id);
    return bucket !== undefined && targetMap.has(bucket) ? bucket : undefined;
  };
  const totals = new Map<string, number>();
  for (const entry of ranked) {
    const bucket = memberOf(entry.id);
    if (bucket !== undefined) totals.set(bucket, (totals.get(bucket) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  for (let j = 1; j <= prefix; j += 1) {
    const entryAtDepth = ranked[j - 1];
    const bucket = memberOf(entryAtDepth?.id ?? "");
    if (bucket !== undefined) seen.set(bucket, (seen.get(bucket) ?? 0) + 1);
    for (const [label, target] of targetMap) {
      const need = Math.min(Math.floor(j * target), totals.get(label) ?? 0);
      if ((seen.get(label) ?? 0) < need) return false;
    }
  }
  return true;
};

/**
 * The schema's whole shape space: partial coverage (unmapped items), an
 * always-untargeted bucket (g2), targets over g0/g1 each in (0, 1] with a
 * free sum (< 1, = 1, > 1 all arise), and k allowed past the list length.
 */
const rerankCase = fc
  .record({
    size: fc.integer({ min: 1, max: 12 }),
    k: fc.integer({ min: 1, max: 15 }),
    assignment: fc.array(fc.option(fc.constantFrom("g0", "g1", "g2"), { nil: undefined }), {
      minLength: 12,
      maxLength: 12,
    }),
    targetList: fc.array(fc.double({ min: 0.05, max: 1, noNaN: true }), {
      minLength: 0,
      maxLength: 2,
    }),
  })
  .map(({ size, k, assignment, targetList }) => {
    const ranked = Array.from({ length: size }, (_, index) => item(`i${index}`));
    const bucketMap = new Map<string, string>();
    ranked.forEach((entry, index) => {
      const bucket = assignment[index];
      if (bucket !== undefined) bucketMap.set(entry.id, bucket);
    });
    const targetMap = new Map<string, number>(
      targetList.map((target, index) => [`g${index}`, target]),
    );
    return { ranked, bucketMap, targetMap, k };
  });

describe("fairnessRerank (DetConstSort family)", () => {
  it("reproduces the hand-traced constrained order on a Geyik-style fixture", () => {
    // Score order A > B > C > D > E; groups: A,B,D = g1; C,E = g2;
    // targets 50/50, k = 4. Hand trace: j=2 places A then C (mins 1,1);
    // j=4 places B (blocked from passing C — C's feasible max is 2) then E.
    // Leftover D follows in input order.
    const ranked = ["a", "b", "c", "d", "e"].map(item);
    const result = fairnessRerank(
      ranked,
      buckets({ a: "g1", b: "g1", c: "g2", d: "g1", e: "g2" }),
      targets({ g1: 0.5, g2: 0.5 }),
      4,
    );
    expect(result.map((entry) => entry.id)).toEqual(["a", "c", "b", "e", "d"]);
  });

  it("is deterministic and preserves within-bucket relative order", () => {
    const ranked = ["a", "b", "c", "d", "e", "f"].map(item);
    const bucketMap = buckets({ a: "g1", b: "g2", c: "g1", d: "g2", e: "g1", f: "g2" });
    const targetMap = targets({ g1: 0.4, g2: 0.6 });
    const first = fairnessRerank(ranked, bucketMap, targetMap, 6);
    expect(fairnessRerank(ranked, bucketMap, targetMap, 6)).toEqual(first);
    for (const group of ["g1", "g2"]) {
      const order = first
        .filter((entry) => bucketMap.get(entry.id) === group)
        .map((entry) => entry.id);
      const input = ranked
        .filter((entry) => bucketMap.get(entry.id) === group)
        .map((entry) => entry.id);
      expect(order).toEqual(input);
    }
  });

  it("degrades feasibly: an exhausted bucket / unmapped items fill remaining slots by score order", () => {
    // Only Y belongs to the (fully-targeted) g1; X and Z are unconstrained.
    const result = fairnessRerank(
      ["x", "y", "z"].map(item),
      buckets({ y: "g1" }),
      targets({ g1: 1 }),
      3,
    );
    expect(result.map((entry) => entry.id)).toEqual(["y", "x", "z"]);
    // Infeasible target on a bucket with zero members = pure score order.
    const untouched = fairnessRerank(["x", "z"].map(item), buckets({}), targets({ g1: 1 }), 2);
    expect(untouched.map((entry) => entry.id)).toEqual(["x", "z"]);
  });

  it("keeps an input order that already satisfies the floors (no over-correction)", () => {
    // Ten items, only i9 in g1, target 0.1, k = 10. Hand trace: floor(j×0.1)
    // = 0 for j ≤ 9 (0.1…0.9 floor to 0), so no floor binds and the fill
    // seats i0…i8 in input order; at j = 10, floor(1) = 1 binds and g1's
    // queue head i9 IS the input-next item — slot 10. Nothing moves: g1's
    // top-1 share stays 0, not the 100% a leading i9 would give it.
    const ranked = Array.from({ length: 10 }, (_, index) => item(`i${index}`));
    const result = fairnessRerank(ranked, buckets({ i9: "g1" }), targets({ g1: 0.1 }), 10);
    expect(result.map((entry) => entry.id)).toEqual(ranked.map((entry) => entry.id));
  });

  it("partial coverage: constrained buckets no longer monopolize the top slots", () => {
    // Ten items, only i2→a, i5→b, i8→a mapped; targets a: 0.5, b: 0.5;
    // k = 10. Hand trace: j=1 floors floor(0.5) = 0 → fill i0 (rank 1 stays
    // with the best item); j=2 floor(1) = 1 binds both, next-best a (i2)
    // before b (i5) — b's floor lands one slot late, only one slot was
    // open; j=4 floor(2) = 2 binds a again → i8; every later floor finds
    // its queue exhausted, so the fill seats i1,i3,i4,i6,i7,i9 in order.
    const ranked = Array.from({ length: 10 }, (_, index) => item(`i${index}`));
    const result = fairnessRerank(
      ranked,
      buckets({ i2: "a", i5: "b", i8: "a" }),
      targets({ a: 0.5, b: 0.5 }),
      10,
    );
    expect(result.map((entry) => entry.id)).toEqual([
      "i0",
      "i2",
      "i5",
      "i8",
      "i1",
      "i3",
      "i4",
      "i6",
      "i7",
      "i9",
    ]);
  });

  it("promotes to the position the floor demands, not to the top (unmapped items, targets sum below 1)", () => {
    // u0,u1,u2 unmapped; g1a → g1 with target 0.4; k = 4. Hand trace:
    // floor(0.4) = floor(0.8) = 0 → fill u0, u1; j=3 floor(1.2) = 1 binds →
    // g1a seats at slot 3, exactly where the floor first demands it;
    // j=4 fills u2, which cannot bubble past g1a (feasible max 3 < 4).
    const result = fairnessRerank(
      ["u0", "u1", "u2", "g1a"].map(item),
      buckets({ g1a: "g1" }),
      targets({ g1: 0.4 }),
      4,
    );
    expect(result.map((entry) => entry.id)).toEqual(["u0", "u1", "g1a", "u2"]);
  });

  it("treats a bucket without a target as unconstrained (targets sum below 1, full coverage)", () => {
    // b0,b1,b2 → bucket b with NO target — unconstrained; a0 → a with
    // target 0.5; k = 4. Hand trace: j=1 floor(0.5) = 0 → fill b0; j=2
    // floor(1) = 1 binds → a0 at slot 2; j=3 fills b1, blocked from
    // passing a0 (feasible max 2 < 3); j=4 floor(2) = 2 finds a's queue
    // empty → fill b2.
    const result = fairnessRerank(
      ["b0", "b1", "b2", "a0"].map(item),
      buckets({ b0: "b", b1: "b", b2: "b", a0: "a" }),
      targets({ a: 0.5 }),
      4,
    );
    expect(result.map((entry) => entry.id)).toEqual(["b0", "a0", "b1", "b2"]);
  });

  it("property: an input that already satisfies every capped floor passes through unchanged", () => {
    let exercised = 0;
    fc.assert(
      fc.property(rerankCase, ({ ranked, bucketMap, targetMap, k }) => {
        if (!satisfiesFloors(ranked, bucketMap, targetMap, k)) return;
        exercised += 1;
        const result = fairnessRerank(ranked, bucketMap, targetMap, k);
        expect(result.map((entry) => entry.id)).toEqual(ranked.map((entry) => entry.id));
      }),
    );
    // The fixed-point branch really ran — the guard above is not vacuous.
    expect(exercised).toBeGreaterThan(0);
  });

  it("property: permutation, per-pool order preserved, tail untouched unless a floor pulls past it", () => {
    fc.assert(
      fc.property(rerankCase, ({ ranked, bucketMap, targetMap, k }) => {
        const snapshot = ranked.map((entry) => entry.id);
        const result = fairnessRerank(ranked, bucketMap, targetMap, k);
        const ids = result.map((entry) => entry.id);
        // (a) A permutation of the input …
        expect([...ids].sort()).toEqual([...snapshot].sort());
        // (d) … computed without mutating it.
        expect(ranked.map((entry) => entry.id)).toEqual(snapshot);
        // (b) Relative order inside every targeted bucket and inside the
        // unconstrained pool (unmapped or untargeted bucket) is preserved.
        // The empty string cannot be a bucket label (schema min length 1).
        const poolOf = (id: string): string => {
          const bucket = bucketMap.get(id);
          return bucket !== undefined && targetMap.has(bucket) ? bucket : "";
        };
        for (const pool of new Set(snapshot.map(poolOf))) {
          expect(ids.filter((id) => poolOf(id) === pool)).toEqual(
            snapshot.filter((id) => poolOf(id) === pool),
          );
        }
        // (c) Beyond-prefix items keep input order untouched unless a floor
        // pulled a deeper item into the prefix.
        const prefix = Math.min(k, ranked.length);
        const inputPosition = new Map(snapshot.map((id, index) => [id, index]));
        const pulled = ids.slice(0, prefix).some((id) => (inputPosition.get(id) ?? 0) >= prefix);
        if (!pulled) expect(ids.slice(prefix)).toEqual(snapshot.slice(prefix));
      }),
    );
  });

  it("policy schema: grammar-locked policyId, positive targets, k ≥ 1", () => {
    const valid = {
      policyId: "gender-v1",
      buckets: { "33333333-3333-4333-8333-333333333333": "g1" },
      targets: { g1: 0.5 },
      k: 10,
    };
    expect(fairnessPolicySchema.parse(valid)).toEqual(valid);
    expect(() => fairnessPolicySchema.parse({ ...valid, policyId: "UPPER" })).toThrow();
    expect(() => fairnessPolicySchema.parse({ ...valid, targets: { g1: 0 } })).toThrow();
    expect(() => fairnessPolicySchema.parse({ ...valid, k: 0 })).toThrow();
  });
});

describe("skewAtK / ndkl (hand-derived Geyik metrics)", () => {
  const twoItems = ["a1", "a2"];
  const map = buckets({ a1: "g1", a2: "g2" });
  const even = targets({ g1: 0.5, g2: 0.5 });

  it("skewAtK: ln(share/target); a bucket absent from the top k reports null", () => {
    const skew = skewAtK(twoItems, map, even, 1);
    // top-1 = a1 → g1 share 1 vs target 0.5 → ln 2; g2 absent → null.
    expect(skew.get("g1")).toBeCloseTo(Math.log(2), 12);
    expect(skew.get("g2")).toBeNull();
    const balanced = skewAtK(twoItems, map, even, 2);
    expect(balanced.get("g1")).toBeCloseTo(0, 12);
    expect(balanced.get("g2")).toBeCloseTo(0, 12);
  });

  it("ndkl: position-discounted KL, hand-derived on the two-item list", () => {
    // Prefix 1: {g1: 1} vs {0.5, 0.5} → KL = ln 2. Prefix 2: perfectly even → 0.
    // Z = 1/log2(2) + 1/log2(3); NDKL = ln2 / Z.
    const prefixTwoDiscount = 1 / Math.log2(3);
    const z = 1 + prefixTwoDiscount;
    expect(ndkl(twoItems, map, even)).toBeCloseTo(Math.log(2) / z, 12);
    // Mass on a zero-target bucket → Infinity (the audit reports null).
    expect(ndkl(twoItems, map, targets({ g1: 0.5 }))).toBe(Number.POSITIVE_INFINITY);
  });

  it("foldServedLists + auditSegments: hand-derived concentration and aggregate-only shape", () => {
    const occurredAt = new Date("2026-07-20T00:00:00.000Z");
    const rows = [0, 1].map((rank) => ({
      viewerToken: "vvvvvvvv-vvvv-4vvv-8vvv-vvvvvvvvvvvv",
      setHash: "h1",
      occurredAt,
      rankerVersion: "match:reciprocal-rrf:1",
      surface: "web:fixture-rail",
      rank,
      itemRef: rank === 0 ? "a1" : "a2",
    }));
    const lists = foldServedLists(rows);
    expect(lists).toEqual([
      {
        rankerVersion: "match:reciprocal-rrf:1",
        surface: "web:fixture-rail",
        items: ["a1", "a2"],
      },
    ]);
    const [segment] = auditSegments(lists, { buckets: map, targets: even, k: 1 });
    expect(segment).toBeDefined();
    if (segment === undefined) return;
    // Exposure weights 1 and 1/log2(3): a1's share = 1 / (1 + 0.63093…).
    const w2 = 1 / Math.log2(3);
    const topShare = 1 / (1 + w2);
    expect(segment.exposure.topShare).toBeCloseTo(topShare, 12);
    const herfindahl = topShare ** 2 + (1 - topShare) ** 2;
    expect(segment.exposure.herfindahl).toBeCloseTo(herfindahl, 12);
    expect(segment.fairness?.skewAtK).toEqual({ g1: Math.log(2), g2: null });
    const z = 1 + w2;
    expect(segment.fairness?.ndkl).toBeCloseTo(Math.log(2) / z, 12);
    // Aggregate-only: no viewer identity anywhere in the serialized segment.
    expect(JSON.stringify(segment)).not.toContain("vvvvvvvv");
  });
});

describe("buildAuditReport (the JSON the audit CLI serializes as-is)", () => {
  const window = {
    from: new Date("2026-06-20T00:00:00.000Z"),
    to: new Date("2026-07-20T00:00:00.000Z"),
  };
  const lists = foldServedLists(
    [0, 1].map((rank) => ({
      viewerToken: "vvvvvvvv-vvvv-4vvv-8vvv-vvvvvvvvvvvv",
      setHash: "h1",
      occurredAt: new Date("2026-07-10T00:00:00.000Z"),
      rankerVersion: "match:reciprocal-rrf:1",
      surface: "web:fixture-rail",
      rank,
      itemRef: rank === 0 ? "a1" : "a2",
    })),
  );

  it("stamps the qualified-pool proxy CONSTANT and the window as ISO-8601 strings", () => {
    const report = buildAuditReport(lists, window);
    // Identity with the exported constant — a report can never drift from the
    // one proxy statement the module declares.
    expect(report.qualifiedPoolProxy).toBe(QUALIFIED_POOL_PROXY);
    expect(report.window).toEqual({
      from: "2026-06-20T00:00:00.000Z",
      to: "2026-07-20T00:00:00.000Z",
    });
  });

  it("omits the policyId KEY without a policy and delegates segments to auditSegments", () => {
    const report = buildAuditReport(lists, window);
    // Key absence, not `undefined`: the serialized JSON must not carry the key.
    expect("policyId" in report).toBe(false);
    expect(Object.keys(report)).toEqual(["qualifiedPoolProxy", "window", "segments"]);
    // Hand-derived floor first (one ranker×surface segment of two impressions),
    // then full-content delegation to the mapping-free auditSegments result.
    expect(report.segments).toHaveLength(1);
    expect(report.segments[0]?.impressions).toBe(2);
    expect(report.segments[0]?.fairness).toBeUndefined();
    expect(report.segments).toEqual(auditSegments(lists));
  });

  it("carries the policyId and the mapped segments when a policy is supplied", () => {
    const mapping = {
      buckets: buckets({ a1: "g1", a2: "g2" }),
      targets: targets({ g1: 0.5, g2: 0.5 }),
      k: 1,
    };
    const report = buildAuditReport(lists, window, { policyId: "gender-v1", mapping });
    expect(report.policyId).toBe("gender-v1");
    expect(Object.keys(report)).toEqual(["qualifiedPoolProxy", "window", "policyId", "segments"]);
    expect(report.segments[0]?.fairness?.k).toBe(1);
    expect(report.segments).toEqual(auditSegments(lists, mapping));
  });
});
