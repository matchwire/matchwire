import { defineConfig } from "vitest/config";
import { forkEngineArgs, unitLaneDefaults } from "../../vitest.base";

// The tests that pin the release this service names to Sentry and Langfuse
// against the release-please root version (`pnpm test:release`). They are the
// only tests of this package whose result depends on the files a release
// commit writes, so they are the only ones whose turbo task hashes those
// files (ADR-0062); the unit lane excludes them by the same name and
// everything else about the lane is the unit lane's.
export default defineConfig({
  test: {
    ...unitLaneDefaults,
    include: ["src/**/*.release.test.ts"],
    // Boot parity: a decided edition (community) before any request handler
    // runs, exactly like server.ts's bootEdition() in production (ADR-0131).
    setupFiles: ["./src/testing/edition-setup.ts"],
    // The parent and forks use the same Node version, so check support once in the parent
    // (ADR-0178).
    execArgv: forkEngineArgs(process.versions.v8),
  },
});
