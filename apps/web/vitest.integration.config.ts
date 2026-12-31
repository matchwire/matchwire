import {
  INTEGRATION_HOOK_TIMEOUT_MS,
  INTEGRATION_LANE_ENV,
  INTEGRATION_LANE_WIDTH,
  INTEGRATION_TEST_TIMEOUT_MS,
} from "@matchwire/db/testing/lane-env";
import { defineConfig } from "vitest/config";

// Loader-seam integration tests (ADR-0056): real Postgres/ParadeDB via the
// shared `@matchwire/db/testing` harness (build @matchwire/db first — the
// harness is a dist subpath export). Run with a database available:
// `just up`, then `just test-int`.
export default defineConfig({
  test: {
    include: ["app/**/*.integration.test.ts"],
    globalSetup: ["./app/testing/globalSetup.ts"],
    // Boot parity: a decided edition (community) before any loader runs,
    // exactly like entry.server.tsx does in production.
    // `load-setup.ts` stretches the two limits below by the machine's load
    // when each file starts (ADR-0056).
    setupFiles: ["./app/testing/load-setup.ts", "./app/testing/edition-setup.ts"],
    // The lane's product variables, held unset whatever a `.env` or the shell
    // carries (ADR-0125).
    env: { ...INTEGRATION_LANE_ENV },
    pool: "forks",
    maxWorkers: INTEGRATION_LANE_WIDTH,
    testTimeout: INTEGRATION_TEST_TIMEOUT_MS,
    hookTimeout: INTEGRATION_HOOK_TIMEOUT_MS,
  },
});
