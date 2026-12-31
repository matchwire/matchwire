import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // `src/testing/harness.ts` ships as the `@matchwire/db/testing` subpath so
  // sibling packages' integration tests reuse the ADR-0056 harness. Its output
  // must stay at dist/testing/ — the harness resolves `../../drizzle` relative
  // to its own location. `src/testing/dates.ts` additionally ships alone as
  // `@matchwire/db/testing/dates`: e2e specs need only the ADR-0140 date
  // helpers, without loading the database harness and its migration runtime.
  // `src/testing/lane-env.ts` ships alone as `@matchwire/db/testing/lane-env`
  // for the same reason: every integration lane's config loads it
  // (ADR-0125), before the harness has a database to reach.
  entry: [
    "src/index.ts",
    "src/testing/harness.ts",
    "src/testing/dates.ts",
    "src/testing/lane-env.ts",
  ],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
  // Keep graphile-worker's CommonJS dynamic requires in its native package;
  // bundling them into ESM breaks standalone Node harness consumers.
  external: ["pg", "drizzle-orm", "@matchwire/schema", "graphile-worker"],
}));
