import { defineConfig } from "vitest/config";
import { unitLaneDefaults } from "../../vitest.base";

// The release lane (`pnpm test:release`) holds two kinds of test. The ones
// that pin the release version: the value in release-version.json against the
// root manifest, the handshake, and the built bundle placed where a registry
// install puts it. And the sweep of the docker operator copy for the retired
// founding claims, whose result depends on the prose of a file the release
// commit rewrites beside its version line. They are the only tests of this
// package whose result depends on the files a release commit writes, so they
// are the only ones whose turbo task hashes those files (ADR-0062); the unit
// lane excludes them by the same name.
export default defineConfig({
  test: {
    ...unitLaneDefaults,
    include: ["src/**/*.release.test.ts"],
    // Boot parity: a decided edition (community) before any server is
    // constructed, exactly like the boot entries do in production (ADR-0131).
    setupFiles: ["./src/testing/edition-setup.ts"],
  },
});
