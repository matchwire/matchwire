import {
  INTEGRATION_HOOK_TIMEOUT_MS,
  INTEGRATION_LANE_ENV,
  INTEGRATION_LANE_WIDTH,
  INTEGRATION_TEST_TIMEOUT_MS,
} from "@matchwire/db/testing/lane-env";
import { defineConfig } from "vitest/config";

// Integration tests (ADR-0056): real Postgres/ParadeDB via the shared
// `@matchwire/db/testing` harness (build the workspace first — the harness is
// a dist subpath export). Run with a database available: `just up`, then
// `just test-int`.

// The lane runs at the width every integration lane takes (ADR-0056). Here
// the quality files each start a backend child, `tsx` children and database
// clones, and one of them a build in a second checkout, so a wider lane fills
// the machine by itself and its own timeouts go red.

export default defineConfig({
  test: {
    include: ["src/**/*.integration.test.ts"],
    globalSetup: ["./src/testing/globalSetup.ts"],
    // Boot parity: a decided edition (community) before any request handler
    // runs, exactly like server.ts's bootEdition() in production (ADR-0131).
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
