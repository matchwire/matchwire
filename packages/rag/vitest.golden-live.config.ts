import { defineConfig } from "vitest/config";

// `pnpm golden:live`: the live golden retrieval lane — the same
// harness + module runner as the deterministic gate and `golden:update`, but
// with the REAL embedding model injected at the seed seam. Needs a database
// and `OPENAI_API_KEY`; the timeout budgets real embedding API round-trips.
export default defineConfig({
  test: {
    include: ["src/testing/golden-retrieval/live-run.entry.ts"],
    globalSetup: ["./src/testing/globalSetup.ts"],
    pool: "forks",
    testTimeout: 300_000,
    hookTimeout: 60_000,
  },
});
