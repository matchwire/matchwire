import { defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// Only the repair-learning helper's suites. The suites directly under `src/`
// use `node:test` and run in the root test lanes.
export default defineConfig({
  test: { ...unitLaneDefaults, include: ["src/learning/**/*.test.ts"] },
});
