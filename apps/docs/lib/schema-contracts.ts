import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/**
 * Canonical contract serving (ADR-0065).
 *
 * The committed snapshots `packages/schema/contracts/<contract>.v<major>.schema.json`
 * carry `$id: https://matchwire.dev/schema/<contract>/<major>`; the docs site
 * dereferences those URIs at `/schema/<contract>/<major>` from the prebuild
 * copy under `apps/docs/contracts/` (scripts/sync-contracts.mjs). The
 * filename ⇄ URI-path bijection below is what the drift gate
 * (scripts/schema-serving.test.mjs) verifies against the source dir.
 */

/** Filename convention `<contract>.v<major>.schema.json` (ADR-0065). */
export const CONTRACT_FILE_PATTERN = /^([a-z][a-z0-9-]*)\.v([1-9]\d*)\.schema\.json$/;

/** Directory the prebuild sync copies the snapshots into (gitignored). */
const SYNCED_CONTRACTS_DIR = join(process.cwd(), "contracts");

/**
 * Pure resolution: route params → snapshot filename, or null when the pair
 * cannot name a contract file (bad charset, traversal, non-numeric major).
 * Building the name and re-matching the pattern rejects any input containing
 * separators or dots, so a raw path join never sees attacker input.
 */
export function contractFileName(contract: string, major: string): string | null {
  const fileName = `${contract}.v${major}.schema.json`;
  return CONTRACT_FILE_PATTERN.test(fileName) ? fileName : null;
}

/** Inverse direction: snapshot filename → served route path, or null. */
export function servedPathFor(fileName: string): string | null {
  const match = CONTRACT_FILE_PATTERN.exec(fileName);
  return match ? `/schema/${match[1]}/${match[2]}` : null;
}

// The sync step supplies this directory. Tracing a dynamic path here would
// include the entire repository in the Next build.
function readSnapshot(dir: string, file: string) {
  const path = join(/* turbopackIgnore: true */ dir, file);
  return readFileSync(/* turbopackIgnore: true */ path);
}

export interface SchemaRow {
  name: string;
  major: number;
  id: string;
  path: string;
}

/** The document list includes frozen majors, ordered by name and then numeric major. */
export function schemaRows(dir = SYNCED_CONTRACTS_DIR): SchemaRow[] {
  const rows: SchemaRow[] = [];
  for (const file of readdirSync(/* turbopackIgnore: true */ dir)) {
    const match = CONTRACT_FILE_PATTERN.exec(file);
    const path = servedPathFor(file);
    if (!match || !path) continue;
    const [, name, major] = match;
    const id: unknown = JSON.parse(readSnapshot(dir, file).toString("utf8")).$id;
    if (!name || typeof id !== "string" || id !== `https://matchwire.dev${path}`)
      throw new Error(`Unexpected schema identifier in ${file}`);
    rows.push({ name, major: Number(major), id, path });
  }
  return rows.sort((a, b) => (a.name === b.name ? a.major - b.major : a.name < b.name ? -1 : 1));
}

/**
 * Resolve and read a contract body, byte-identical to the synced snapshot.
 * Null (→ 404) when the pair is malformed or names no existing file — the
 * membership check against the real directory listing means unknown
 * contracts, unknown majors, and traversal attempts all fall out here
 * without leaking directory contents.
 */
export function readContractBody(
  contract: string,
  major: string,
  dir: string = SYNCED_CONTRACTS_DIR,
): Uint8Array<ArrayBuffer> | null {
  const fileName = contractFileName(contract, major);
  if (fileName === null) return null;
  let entries: string[];
  try {
    entries = readdirSync(/* turbopackIgnore: true */ dir);
  } catch {
    return null;
  }
  if (!entries.includes(fileName)) return null;
  return new Uint8Array(readSnapshot(dir, fileName));
}
