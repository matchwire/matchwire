import { defineConfig } from "vitest/config";

// `pnpm golden:update`: regenerate the golden-retrieval baseline
// ledger on the SAME harness + module runner the integration gate uses (see
// src/testing/golden-retrieval/update-baseline.ts for why this is a vitest
// entry, not a tsx script). Needs a database: `just up`.
export default defineConfig({
  test: {
    include: ["src/testing/golden-retrieval/update-baseline.ts"],
    globalSetup: ["./src/testing/globalSetup.ts"],
    pool: "forks",
    testTimeout: 120_000,
    hookTimeout: 60_000,
  },
});
