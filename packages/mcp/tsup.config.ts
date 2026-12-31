import { defineConfig } from "tsup";

// The build embeds no version: the handshake version is read at load time
// from release-version.json at the package root (src/version.ts), so dist/
// is the same bytes across releases and a replayed build names no release.
export default defineConfig((options) => ({
  // The second entry is the zod-only subpath (`./tool-error-envelope` in
  // package.json#exports): the error envelope's vocabulary, schema and reader
  // for a consumer that must not load the server's graph.
  entry: ["src/index.ts", "src/tool-error-envelope.ts"],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
  external: ["@modelcontextprotocol/server", "@matchwire/rag", "zod"],
}));
