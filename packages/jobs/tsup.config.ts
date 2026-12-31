import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // The avatar render lane's decode sandbox builds as its OWN entry: the
  // worker spawns `dist/render-avatar-display-child.js` as a disposable
  // child process (ADR-0158) — it must exist as a runnable file, not a
  // chunk of the library bundle.
  entry: ["src/index.ts", "src/render-avatar-display-child.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
  external: [
    "graphile-worker",
    "@matchwire/connectors",
    "@matchwire/db",
    "@matchwire/rag",
    "@matchwire/schema",
    "drizzle-orm",
    "zod",
  ],
}));
