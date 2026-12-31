// Aggregate the committed MCP tool-surface snapshots
// (packages/mcp/contracts/tools/<name>.v<major>.json) into one JSON that the
// /docs/mcp index and the /docs/mcp/<name> tool pages render at build time
// (lib/mcp-tools.ts), plus a byte-identical copy
// under public/ served statically at /mcp-tools.json — the unauthenticated
// machine-readable discovery surface. Run by the pre{dev,build,
// typecheck,test} hooks alongside sync-contracts.mjs. The snapshots are the single
// source of truth: the tool-surface test pins them to the live server's
// tools/list on every PR, so neither output here can go stale silently (no
// extra drift gate needed — both outputs are gitignored and regenerated on
// every build). The hooks run this and a test never does: the servers the
// tests start are reading the aggregate.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The pinned wire surface contains exactly these six fields, verbatim.
const SURFACE_KEYS = ["name", "title", "description", "inputSchema", "outputSchema", "annotations"];

const contractsDir = fileURLToPath(
  new URL("../../../packages/mcp/contracts/tools/", import.meta.url),
);

// One file per tool at that tool's current contract major (the mcp index
// guard keeps a superseded major from surviving beside the current one).
const CONTRACT_FILE = /^(?<name>.+)\.v\d+\.json$/;

const files = readdirSync(contractsDir)
  .filter((f) => CONTRACT_FILE.test(f))
  .sort();

const tools = files.map((file) => {
  const snapshot = JSON.parse(readFileSync(join(contractsDir, file), "utf8"));
  const keys = Object.keys(snapshot);
  if (keys.length !== SURFACE_KEYS.length || SURFACE_KEYS.some((k) => !keys.includes(k))) {
    throw new Error(
      `[sync:mcp-tools] ${file}: unexpected snapshot shape (keys: ${keys.join(", ")})`,
    );
  }
  const expectedName = CONTRACT_FILE.exec(file)?.groups?.name;
  if (snapshot.name !== expectedName) {
    throw new Error(`[sync:mcp-tools] ${file}: snapshot name "${snapshot.name}" != file name`);
  }
  return snapshot;
});

tools.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

const serialized = `${JSON.stringify({ tools }, null, 2)}\n`;

const aggregateDest = fileURLToPath(new URL("../mcp-tools.json", import.meta.url));
mkdirSync(fileURLToPath(new URL("../public/", import.meta.url)), { recursive: true });
const publicDest = fileURLToPath(new URL("../public/mcp-tools.json", import.meta.url));

writeFileSync(aggregateDest, serialized);
writeFileSync(publicDest, serialized);
console.log(`[sync:mcp-tools] ${tools.length} tools -> ${aggregateDest}, ${publicDest}`);
