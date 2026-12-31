import { defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// The tests that pin the release this app names to Sentry and Langfuse
// against the release-please root version (`pnpm test:release`). They are the
// only tests of this package whose result depends on the files a release
// commit writes, so they are the only ones whose turbo task hashes those
// files (ADR-0062); the unit lane excludes them by the same name and
// everything else about the lane is the unit lane's.
export default defineConfig({
  test: {
    ...unitLaneDefaults,
    include: ["app/**/*.release.test.ts"],
  },
});
