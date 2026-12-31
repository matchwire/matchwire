import { defineConfig } from "vitest/config";

// `pnpm golden:tokenizers`: measure the default/ICU/Lindera BM25
// tokenizer arms over the golden suite on the SAME harness + module runner as
// the integration gate (see src/testing/golden-retrieval/tokenizer-compare.ts).
// An on-demand measurement, not a CI gate — CI keeps only the adopted arm via
// 0001_bm25_index.sql. Needs a ParadeDB database: `just up`.
export default defineConfig({
  test: {
    include: ["src/testing/golden-retrieval/tokenizer-compare.ts"],
    globalSetup: ["./src/testing/globalSetup.ts"],
    pool: "forks",
    testTimeout: 600_000,
    hookTimeout: 60_000,
  },
});
