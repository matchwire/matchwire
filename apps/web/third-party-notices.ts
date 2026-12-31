import { readFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import type { Plugin } from "vite";
import {
  installedManifest,
  stylesheetPackageFiles,
  THIRD_PARTY_NOTICES_FILE,
  thirdPartyNoticesText,
} from "./third-party-notices-text";

/**
 * Publishes the licence and notice texts of the third-party code in the
 * client build (docs/decisions/0276). The client build emits one text file at
 * the root of `build/client`, which the server already answers as a static
 * file, so a visitor reads it at `/third-party-notices.txt` without access to
 * the repository.
 *
 * What the build carries is read from the build itself: every module with
 * rendered code — the rule `payload-graph.ts` records chunks by — and every
 * asset that names the file it was made from. The stylesheet is added by
 * hand, because Tailwind inlines what `app/app.css` imports and no module
 * list names it. So is a package whose code a build plugin writes into a
 * chunk outside any module: the caller that adds such a plugin names the
 * package. How the files become text, and what stops the build, is in
 * `third-party-notices-text.ts`.
 */

export const THIRD_PARTY_NOTICES_PLUGIN = "matchwire:third-party-notices";

/** Below the app: the stylesheet whose imports are read, and the supplements. */
const STYLESHEET = "app/app.css";
const SUPPLEMENTS = "third-party-notices/supplements.json";

/**
 * Module ids that name no file, and the package whose code they are. Vite
 * writes its own helpers into a build under ids of its own: the CommonJS
 * interop functions and what it puts beside a dynamic import.
 */
const BUILD_TOOL_MODULES = /^(?:commonjsHelpers\.js$|vite\/)/;
const BUILD_TOOL = "vite";

/** A module that is a stylesheet, whatever a plugin put after its path. */
const STYLESHEET_MODULE = /\.(?:css|pcss|postcss|scss|sass|less|styl|stylus)(?:\?.*)?$/;

/**
 * The file a rendered module's code came from. A plugin marks an id it made
 * with a leading NUL and may add a query; behind both is either a file or a
 * name no file has. A name this function cannot place stops the build.
 */
export function moduleFile(id: string, root: string): string {
  const plain = id.replace(/^\0/, "").replace(/\?.*$/, "");
  if (isAbsolute(plain)) return plain;
  if (BUILD_TOOL_MODULES.test(plain)) return installedManifest(BUILD_TOOL, root);
  throw new Error(
    `third-party notices: the client build holds code from the module ${JSON.stringify(id)}, ` +
      "which is no file and no module of the build tool. Say in apps/web/third-party-notices.ts " +
      "whose code it is",
  );
}

/**
 * A package whose code a build plugin writes into a chunk outside any module.
 * A hook that puts a script of its own into a chunk adds nothing to the chunk's
 * module list, so the build cannot read the package from itself. pnpm links
 * the app only to the packages its manifest names: `from` is one of those, and
 * `name` is looked for among the packages `from` depends on.
 */
export interface WrittenOutsideModules {
  name: string;
  from: string;
}

/**
 * The manifest of the package `name` as the nearest dependency of `from` that
 * has it installs it: `from` as the app resolves it, then what `from` depends
 * on, then what those depend on. A name no dependency of `from` installs stops
 * the build.
 */
export function writtenPackageManifest({ name, from }: WrittenOutsideModules, root: string) {
  const manifests = [installedManifest(from, root)];
  const seen = new Set(manifests);
  for (const manifest of manifests) {
    const { dependencies } = JSON.parse(readFileSync(manifest, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    for (const dependency of Object.keys(dependencies ?? {})) {
      let found: string;
      try {
        found = installedManifest(dependency, dirname(manifest));
      } catch {
        continue;
      }
      if (dependency === name) return found;
      if (!seen.has(found)) {
        seen.add(found);
        manifests.push(found);
      }
    }
  }
  throw new Error(
    `third-party notices: a build plugin of ${from} writes code of the package ${name} into ` +
      `the client build, and no dependency of ${from} installs ${name}. Name in ` +
      "apps/web/vite.config.ts the package that plugin's code comes from now",
  );
}

export function thirdPartyNotices(written: readonly WrittenOutsideModules[] = []): Plugin {
  let root = process.cwd();
  return {
    name: THIRD_PARTY_NOTICES_PLUGIN,
    apply: "build",
    configResolved(config) {
      root = config.root;
    },
    generateBundle(_options, bundle) {
      if (this.environment.name !== "client") return;
      const files: string[] = [];
      for (const output of Object.values(bundle)) {
        if (output.type === "chunk") {
          for (const [id, rendered] of Object.entries(output.modules)) {
            // A stylesheet a script imports leaves the script's chunk empty
            // and reaches the build as a CSS asset that names no source.
            if (rendered.renderedLength > 0 || STYLESHEET_MODULE.test(id)) {
              files.push(moduleFile(id, root));
            }
          }
        } else {
          for (const original of output.originalFileNames) files.push(resolve(root, original));
        }
      }
      files.push(...stylesheetPackageFiles(resolve(root, STYLESHEET)));
      for (const entry of written) files.push(writtenPackageManifest(entry, root));
      this.emitFile({
        type: "asset",
        fileName: THIRD_PARTY_NOTICES_FILE,
        source: thirdPartyNoticesText({
          files,
          supplementsFile: resolve(root, SUPPLEMENTS),
        }),
      });
    },
  };
}
