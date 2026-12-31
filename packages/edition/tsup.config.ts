import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // `src/testing.ts` ships as the `@matchwire/edition/testing` subpath: the
  // state reset, the inline boot of a fake EE module and the per-kind fakes that
  // every package's tests share.
  entry: ["src/index.ts", "src/testing.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
}));
