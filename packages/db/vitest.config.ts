import { defineConfig } from "vitest/config";
import {
  INTEGRATION_HOOK_TIMEOUT_MS,
  INTEGRATION_LANE_ENV,
  INTEGRATION_LANE_WIDTH,
  INTEGRATION_TEST_TIMEOUT_MS,
} from "./src/testing/lane-env";

// Integration tests (ADR-0056): real Postgres/ParadeDB, one cloned database per
// test file. Kept separate from the default `test` script because they need a
// database: locally `just up` then `just test-int`; in CI the merge-blocking
// `db-int` job in .github/workflows/ci.yml runs this suite against a
// ParadeDB service container on every PR.
export default defineConfig({
  test: {
    include: ["src/**/*.integration.test.ts"],
    globalSetup: ["./src/testing/globalSetup.ts"],
    // `load-setup.ts` stretches the two limits below by the machine's load
    // when each file starts (ADR-0056).
    setupFiles: ["./src/testing/load-setup.ts", "./src/testing/edition-setup.ts"],
    // The lane's product variables, held unset whatever a `.env` or the shell
    // carries (ADR-0125).
    env: { ...INTEGRATION_LANE_ENV },
    pool: "forks",
    maxWorkers: INTEGRATION_LANE_WIDTH,
    testTimeout: INTEGRATION_TEST_TIMEOUT_MS,
    hookTimeout: INTEGRATION_HOOK_TIMEOUT_MS,
  },
});
