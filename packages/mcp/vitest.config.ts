import { configDefaults, defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// Unit tests only — integration tests (real DB, ADR-0056) run via
// `pnpm test:int` with vitest.integration.config.ts (`just test-int`), and
// the tests whose result depends on a file a release commit writes
// (`*.release.test.ts`) run via `pnpm test:release` with
// vitest.release.config.ts, the one lane whose turbo task hashes those files
// (ADR-0062).
export default defineConfig({
  test: {
    // The tools/list snapshots, locale-equality discovery, and memoization
    // tests each pay for a cold full-registry Zod-to-JSON-Schema conversion
    // whose cost grows with the tool surface — this lane leans hardest on the
    // shared `testTimeout` floor.
    ...unitLaneDefaults,
    exclude: [
      ...configDefaults.exclude,
      "src/**/*.integration.test.ts",
      "src/**/*.release.test.ts",
    ],
    // Boot parity: a decided edition (community) before any server is
    // constructed, exactly like the boot entries do in production (ADR-0131).
    setupFiles: ["./src/testing/edition-setup.ts"],
  },
});
