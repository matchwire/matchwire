import { configDefaults, defineConfig } from "vitest/config";
import { forkEngineArgs, unitLaneDefaults } from "../../vitest.base";

// Unit tests only — the integration tests (real DB, ADR-0056) run via
// `pnpm test:int` with vitest.integration.config.ts (`just test-int`), and
// the tests that pin the release version (`*.release.test.ts`) run via
// `pnpm test:release` with vitest.release.config.ts, the one lane whose turbo
// task hashes the files a release commit writes (ADR-0062).
export default defineConfig({
  test: {
    ...unitLaneDefaults,
    exclude: [
      ...configDefaults.exclude,
      "src/**/*.integration.test.ts",
      "src/**/*.release.test.ts",
    ],
    // Boot parity: a decided edition (community) before any request handler
    // runs, exactly like server.ts's bootEdition() in production (ADR-0131).
    setupFiles: ["./src/testing/edition-setup.ts"],
    // The parent and forks use the same Node version, so check support once in the parent
    // (ADR-0178).
    execArgv: forkEngineArgs(process.versions.v8),
  },
});
