import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // `src/testing/fixtures.ts` ships as the `@matchwire/vc/testing` subpath so
  // sibling packages' tests can mint signed fixture credentials without
  // depending on jose themselves.
  entry: ["src/index.ts", "src/testing/fixtures.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
  external: ["@matchwire/schema", "jose"],
}));
