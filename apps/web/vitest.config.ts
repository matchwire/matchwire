import { configDefaults, defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// Unit tests only — the loader-seam integration tests (real DB, ADR-0056)
// run via `pnpm test:int` with vitest.integration.config.ts (`just test-int`),
// and the tests that pin the release version (`*.release.test.ts`) run via
// `pnpm test:release` with vitest.release.config.ts, the one lane whose turbo
// task hashes the files a release commit writes (ADR-0062).
export default defineConfig({
  test: {
    ...unitLaneDefaults,
    exclude: [
      ...configDefaults.exclude,
      "app/**/*.integration.test.ts",
      "app/**/*.release.test.ts",
    ],
  },
});
