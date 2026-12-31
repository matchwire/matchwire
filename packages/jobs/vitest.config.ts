import { configDefaults, defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// Unit tests only — integration tests (real DB, ADR-0056) run via
// `pnpm test:int` with vitest.integration.config.ts (`just test-int`).
export default defineConfig({
  test: {
    ...unitLaneDefaults,
    exclude: [...configDefaults.exclude, "src/**/*.integration.test.ts"],
    // Boot parity: a decided edition (community) before any task body runs,
    // exactly like worker.ts does in production (ADR-0131).
    setupFiles: ["./src/testing/edition-setup.ts"],
  },
});
