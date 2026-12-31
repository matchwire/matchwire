import { configDefaults, defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// DB-free unit tests run under `pnpm test`, the PR gate in
// ci.yml — no database, no globalSetup. The real-database integration suite
// stays in vitest.config.ts (`pnpm test:int`, ADR-0056).
export default defineConfig({
  test: {
    ...unitLaneDefaults,
    include: ["src/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "src/**/*.integration.test.ts"],
    setupFiles: ["./src/testing/edition-setup.ts"],
  },
});
