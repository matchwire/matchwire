import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // Two entry points off one build: the HTTP server and the worker (ADR-0048).
  entry: ["src/server.ts", "src/worker.ts"],
  format: ["esm"],
  target: "node22",
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  sourcemap: true,
}));
