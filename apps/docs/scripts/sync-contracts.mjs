// Copy the committed canonical contract snapshots
// (packages/schema/contracts/*.schema.json, ADR-0065) into apps/docs/contracts/
// so the /schema/<contract>/<major> route serves them byte-identically
// from a self-contained docs build. Run by the pre{dev,build,typecheck,test} hooks
// alongside sync-mcp-tools.mjs. The packages/schema files are the single source
// of truth (their own contracts.test.ts pins them to the live Zod schemas);
// the drift gate here is scripts/schema-serving.test.mjs, which enumerates the
// source dir so a missed sync, a naming deviation, or an `$id` mismatch all
// fail the PR. The destination is gitignored and rebuilt from scratch on every
// run so removed contracts never linger. The hooks run this and a test never
// does: the servers the tests start are answering out of this directory.
import { copyFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const src = fileURLToPath(new URL("../../../packages/schema/contracts/", import.meta.url));
const dest = fileURLToPath(new URL("../contracts/", import.meta.url));

rmSync(dest, { recursive: true, force: true });
mkdirSync(dest, { recursive: true });

const files = readdirSync(src)
  .filter((f) => f.endsWith(".schema.json"))
  .sort();

for (const file of files) {
  copyFileSync(join(src, file), join(dest, file));
}

console.log(`[sync:contracts] ${files.length} contracts ${src} -> ${dest}`);
