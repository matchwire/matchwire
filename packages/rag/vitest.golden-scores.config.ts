import { defineConfig } from "vitest/config";

// `pnpm golden:scores`: print the golden corpus's combined-score distribution
// (the MATCH_SCORE_BAND_THRESHOLDS material) on the SAME harness + module
// runner the integration gate uses (see
// src/testing/golden-retrieval/score-distribution.ts). Needs a database:
// `just up`. Prints only — writes nothing — so the reporter is named: the one
// Vitest picks when an agent runs it drops the output of a passing test.
export default defineConfig({
  test: {
    include: ["src/testing/golden-retrieval/score-distribution.ts"],
    globalSetup: ["./src/testing/globalSetup.ts"],
    pool: "forks",
    reporters: ["default"],
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
