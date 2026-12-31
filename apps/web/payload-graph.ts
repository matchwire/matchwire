import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import type { Plugin } from "vite";

/**
 * Records which source modules the client build put into which chunk. A chunk's file name says nothing
 * about its contents, so the initial-payload check (`scripts/check-web-initial-payload.mjs`) reads this
 * record instead. Written beside `build/client`, never inside it: the record is not a served asset.
 */
export const PAYLOAD_GRAPH_FILE = "build/payload-graph.json";

export type PayloadGraph = {
  chunks: Record<string, { modules: string[]; imports: string[] }>;
};

export function payloadGraph(): Plugin {
  let root = process.cwd();
  return {
    name: "matchwire:payload-graph",
    apply: "build",
    configResolved(config) {
      root = config.root;
    },
    generateBundle(_options, bundle) {
      if (this.environment.name !== "client") return;
      const repoRoot = resolve(root, "../..");
      const graph: PayloadGraph = { chunks: {} };
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== "chunk") continue;
        graph.chunks[fileName] = {
          // A module tree-shaken down to nothing is still listed by rollup; only rendered code counts.
          modules: Object.entries(output.modules)
            .filter(([, rendered]) => rendered.renderedLength > 0)
            .map(([id]) => relative(repoRoot, id.replace(/^\0/, "").replace(/\?.*$/, "")))
            .sort(),
          imports: [...output.imports].sort(),
        };
      }
      const target = resolve(root, PAYLOAD_GRAPH_FILE);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify(graph, null, 1)}\n`);
    },
  };
}
