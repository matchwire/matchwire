import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // `src/testing/precompute-all.ts` ships as the `@matchwire/rag/testing`
  // subpath (the `@matchwire/db/testing` posture): the web / mcp integration
  // lanes and web-e2e warm `match_rankings` fixtures through the real
  // precompute engine, and nothing in production imports it.
  entry: ["src/index.ts", "src/testing/precompute-all.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
  external: ["@matchwire/schema", "@matchwire/db", "ai", "@ai-sdk/openai", "drizzle-orm"],
}));
