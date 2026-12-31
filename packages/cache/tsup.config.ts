import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // client-address.ts (`./client-address`) is a separate entry because the web
  // server imports it as it starts: that file must not have `node:http` or
  // `node:net` resolved before its Sentry SDK instruments them, and the Redis
  // client of the index is no part of finding an address.
  entry: ["src/index.ts", "src/client-address.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
}));
