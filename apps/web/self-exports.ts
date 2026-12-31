import { fileURLToPath } from "node:url";
import type { Plugin } from "vite";

/**
 * The EE web module, installed as a package, imports this app by its name —
 * `@matchwire/web/components/ui/button` — and Vite's resolver does not know
 * the one package that is the project itself. Node does: a package may refer
 * to itself by name wherever `exports` is declared, so `import.meta.resolve`
 * answers each such id from `package.json#exports` and nothing else. No alias
 * table, then, and one canon for the entrances: an id `exports` does not name
 * is Node's `ERR_PACKAGE_PATH_NOT_EXPORTED`, which fails the build or the dev
 * server where it is imported (`apps/web/README.md`, Entrances an EE module
 * imports).
 */

export const SELF_EXPORTS_PLUGIN = "matchwire:self-exports";

/** The ids this plugin answers; every other id is left to the resolvers after it. */
export const SELF_EXPORTS_PREFIX = "@matchwire/web/";

/**
 * The file an id of this package names, through `exports`, as an absolute
 * path; `null` for an id outside the package. Throws for a subpath `exports`
 * does not declare.
 */
export function resolveSelfExport(id: string): string | null {
  if (!id.startsWith(SELF_EXPORTS_PREFIX)) return null;
  return fileURLToPath(import.meta.resolve(id));
}

export function selfExportsPlugin(): Plugin {
  return {
    name: SELF_EXPORTS_PLUGIN,
    // Ahead of Vite's own resolver, which would look for the package under
    // node_modules and not find the project itself there.
    enforce: "pre",
    resolveId(id) {
      return resolveSelfExport(id);
    },
  };
}
