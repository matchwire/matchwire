import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // locale.ts and string-limits.ts are separate import-free entries (`./locale`, `./string-limits`): a
  // browser bundle that needs only those constants must not pull zod and the contracts along.
  entry: ["src/index.ts", "src/locale.ts", "src/string-limits.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
}));
