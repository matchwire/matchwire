import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildPairFeatures,
  FEATURE_REGISTRY_V1,
  LEARNED_ARTIFACT_ENV,
  LearnedArtifactError,
  loadLearnedArtifact,
  MATCH_ATTRIBUTION_WINDOW_DAYS,
  MATCH_PROPENSITY_V1,
  type PairSignalInput,
  propensityAt,
  resetLearnedArtifactCache,
  scoreLearned,
} from "./learned";
import { artifactFixture } from "./testing/learned-fixtures";

const signal = (id: string, forward: number, extra: Partial<PairSignalInput> = {}) => ({
  id,
  forward,
  reverse: 0.5,
  combined: 0.5,
  rankingCount: 4,
  retrieverCount: 2,
  topSectionWeight: 0.03,
  ...extra,
});

describe("feature registry v1", () => {
  it("locks the vocabulary (order and names are the contract)", () => {
    expect(FEATURE_REGISTRY_V1).toEqual([
      "forward",
      "reverse",
      "combined",
      "forwardRank",
      "rankingCount",
      "retrieverCount",
      "topSectionWeight",
    ]);
    expect(MATCH_ATTRIBUTION_WINDOW_DAYS).toBe(14);
    expect(MATCH_PROPENSITY_V1).toBe("match:propensity:v1");
  });

  it("buildPairFeatures is deterministic and resolves forwardRank by forward desc, stable on ties", () => {
    const pairs = [signal("a", 0.7), signal("b", 0.9), signal("c", 0.7)];
    const features = buildPairFeatures(pairs);
    expect(features).toEqual(buildPairFeatures(pairs)); // pure + deterministic
    expect(features.get("b")?.forwardRank).toBe(0);
    expect(features.get("a")?.forwardRank).toBe(1); // tie keeps input order
    expect(features.get("c")?.forwardRank).toBe(2);
    // Absent reverse evidence encodes as 0 — never NaN, never a floor guess.
    expect(buildPairFeatures([signal("x", 0.5, { reverse: null })]).get("x")?.reverse).toBe(0);
  });

  it("property: vectors carry exactly the registry keys, all finite", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            forward: fc.double({ min: 1e-6, max: 1, noNaN: true }),
            reverse: fc.option(fc.double({ min: 1e-6, max: 1, noNaN: true }), { nil: null }),
            combined: fc.double({ min: 1e-6, max: 1, noNaN: true }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (rows) => {
          const features = buildPairFeatures(
            rows.map((row, index) => signal(`id${index}`, row.forward, row)),
          );
          for (const vector of features.values()) {
            expect(Object.keys(vector).sort()).toEqual([...FEATURE_REGISTRY_V1].sort());
            for (const name of FEATURE_REGISTRY_V1) {
              expect(Number.isFinite(vector[name])).toBe(true);
            }
          }
        },
      ),
    );
  });
});

describe("scoreLearned / propensityAt", () => {
  it("scores the weighted logistic exactly (hand-derived: sigmoid(0.5) on combined-only weights)", () => {
    const artifact = artifactFixture();
    const vector = buildPairFeatures([signal("a", 0.9)]).get("a");
    expect(vector).toBeDefined();
    if (vector === undefined) return;
    // z = bias 0 + 1 × combined 0.5 → sigmoid(0.5) = 1 / (1 + e^-0.5)
    expect(scoreLearned(vector, artifact)).toBeCloseTo(1 / (1 + Math.exp(-0.5)), 12);
  });

  it("propensityAt is the versioned curve 1/log2(rank+2) and rejects bad ranks", () => {
    expect(propensityAt(0)).toBe(1);
    expect(propensityAt(2)).toBe(1 / 2);
    expect(propensityAt(6)).toBe(1 / 3);
    expect(() => propensityAt(-1)).toThrow(RangeError);
    expect(() => propensityAt(1.5)).toThrow(RangeError);
  });
});

describe("loadLearnedArtifact (env-pointed file, process memo)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mw-learned-"));
    resetLearnedArtifactCache();
  });
  afterEach(() => {
    delete process.env[LEARNED_ARTIFACT_ENV];
    resetLearnedArtifactCache();
    rmSync(dir, { recursive: true, force: true });
  });

  it("env unset → null (stage off), memoized", () => {
    expect(loadLearnedArtifact()).toBeNull();
    expect(loadLearnedArtifact()).toBeNull();
  });

  it("a valid file loads once per process (reload = restart)", () => {
    const path = join(dir, "artifact.json");
    writeFileSync(path, JSON.stringify(artifactFixture()));
    process.env[LEARNED_ARTIFACT_ENV] = path;
    const loaded = loadLearnedArtifact();
    expect(loaded?.artifactId).toBe("w1");
    // The memo, not the file, answers subsequent calls.
    writeFileSync(path, "{broken");
    expect(loadLearnedArtifact()).toBe(loaded);
  });

  it("a malformed artifact throws a typed error on EVERY call — never a silent fallback", () => {
    const path = join(dir, "broken.json");
    writeFileSync(path, JSON.stringify({ artifactId: "w1" }));
    process.env[LEARNED_ARTIFACT_ENV] = path;
    expect(() => loadLearnedArtifact()).toThrow(LearnedArtifactError);
    expect(() => loadLearnedArtifact()).toThrow(LearnedArtifactError); // not memoized
  });

  it("a missing file throws the same typed error", () => {
    process.env[LEARNED_ARTIFACT_ENV] = join(dir, "missing.json");
    expect(() => loadLearnedArtifact()).toThrow(LearnedArtifactError);
  });

  it("artifact ids violating the grammar segment are rejected by the schema", () => {
    expect(() => artifactFixture({ artifactId: "UPPER" })).toThrow();
    expect(() => artifactFixture({ artifactId: "a+b" })).toThrow();
  });
});
