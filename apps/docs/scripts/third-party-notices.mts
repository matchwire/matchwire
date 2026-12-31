import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  installedManifest,
  stylesheetPackageFiles,
  THIRD_PARTY_NOTICES_FILE,
  thirdPartyNoticesText,
} from "../lib/third-party-notices-text.ts";

/**
 * The last step of the docs build (docs/decisions/0276). It writes
 * `public/third-party-notices.txt`, the licence and notice texts of the
 * third-party code in the scripts and the stylesheet the site sends a
 * browser, and then takes the browser source maps out of the build.
 *
 * Next writes no list of the modules it bundled, so the build turns browser
 * source maps on (`next.config.mjs`) and this step reads the sources each map
 * names. The maps exist for that reading alone: every map under
 * `.next/static` is deleted and the comment that names one is cut from the
 * end of each file there, so the site publishes no map. The step ends by
 * walking `.next/static` again and fails when a map, or the words of such a
 * comment, are still there.
 */

const DOCS_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATIC_DIR = join(DOCS_ROOT, ".next", "static");
const STYLESHEET = join(DOCS_ROOT, "app", "global.css");
const SUPPLEMENTS = join(DOCS_ROOT, "third-party-notices", "supplements.json");
const TARGET = join(DOCS_ROOT, "public", THIRD_PARTY_NOTICES_FILE);

/** The directory Turbopack calls `[project]`: the one `next.config.mjs` hands it, else the workspace root. */
const PROJECT_ROOT = resolve(process.env.MW_DOCS_TURBOPACK_ROOT || join(DOCS_ROOT, "..", ".."));

/**
 * Packages whose code writes rules into the stylesheet through a script the
 * stylesheet reader records and does not read, each with the package that
 * depends on it: fumadocs-ui's preset plugs in `dist/tailwind/typography.js`,
 * which is `@fumadocs/tailwind`'s typography plugin.
 */
const STYLESHEET_PLUGIN_PACKAGES = [["@fumadocs/tailwind", "fumadocs-ui"]] as const;

/** How Turbopack spells a source: a file below the project, or a part of its own runtime. */
const PROJECT_SOURCE = "turbopack:///[project]/";
const RUNTIME_SOURCE = "turbopack:///[turbopack]/";

/** The words that mark a comment naming a source map, in a script or a stylesheet. */
const MAP_COMMENT_WORDS = "sourceMappingURL";
/** That comment as Turbopack ends a file with it, and nothing after. */
const TRAILING_MAP_COMMENT =
  /(?:\n*\/\/# sourceMappingURL=[^\n]*|\/\*# sourceMappingURL=[^*\n]*\*\/)\n?$/;

function stop(detail: string): never {
  throw new Error(detail);
}

/** Every file under `.next/static`, as an absolute path. */
const builtFiles = () =>
  (readdirSync(STATIC_DIR, { recursive: true }) as string[])
    .map((name) => join(STATIC_DIR, name))
    .filter((file) => statSync(file).isFile())
    .sort();

/** The sources one map names: its own, and those of each section of an indexed map. */
function sourcesOf(map: unknown, file: string): string[] {
  if (typeof map !== "object" || map === null) stop(`${file} is not a source map`);
  const { sources, sections } = map as {
    sources?: unknown;
    sections?: unknown;
  };
  if (Array.isArray(sections)) {
    return sections.flatMap((section: { map?: unknown }) => sourcesOf(section.map, file));
  }
  if (!Array.isArray(sources) || sources.some((source) => typeof source !== "string")) {
    stop(`${file} names no list of sources`);
  }
  return sources as string[];
}

/** The file a source came from. Turbopack's runtime is a part of `next`; any other spelling stops the build. */
function sourceFile(source: string, map: string, next: string): string {
  if (source.startsWith(PROJECT_SOURCE)) {
    return join(PROJECT_ROOT, decodeURIComponent(source.slice(PROJECT_SOURCE.length)));
  }
  if (source.startsWith(RUNTIME_SOURCE)) return next;
  return stop(
    `${map} names the source ${JSON.stringify(source)}, which is neither a file of the ` +
      "project nor Turbopack's runtime. Say in apps/docs/scripts/third-party-notices.mts whose code it is",
  );
}

function run(): string {
  const maps = builtFiles().filter((file) => file.endsWith(".map"));
  if (maps.length === 0) {
    stop(
      "the build wrote no source map under .next/static, so what it bundled cannot be read. " +
        "Run the package's `build` script, which sets MW_DOCS_NOTICES_SOURCE_MAPS=1 for `next build`",
    );
  }

  const next = installedManifest("next", DOCS_ROOT);
  const files = stylesheetPackageFiles(STYLESHEET);
  for (const [name, through] of STYLESHEET_PLUGIN_PACKAGES) {
    files.push(installedManifest(name, dirname(installedManifest(through, DOCS_ROOT))));
  }
  for (const map of maps) {
    for (const source of sourcesOf(JSON.parse(readFileSync(map, "utf8")), map)) {
      files.push(sourceFile(source, map, next));
    }
  }

  // The maps go before the text is written: a build that stops for a missing
  // text must not leave them where a server started on it would send them.
  for (const map of maps) rmSync(map);
  for (const file of builtFiles()) {
    // As bytes: a chunk is not held to be UTF-8, and only its end is changed.
    const built = readFileSync(file, "latin1");
    const cut = built.replace(TRAILING_MAP_COMMENT, "");
    if (cut !== built) writeFileSync(file, cut, "latin1");
  }

  const left = builtFiles().filter(
    (file) => file.endsWith(".map") || readFileSync(file, "latin1").includes(MAP_COMMENT_WORDS),
  );
  if (left.length > 0) {
    stop(
      `a source map, or a comment naming one, is still under .next/static:\n${left.join("\n")}\n` +
        "The build must not publish it",
    );
  }
  writeFileSync(TARGET, thirdPartyNoticesText({ files, supplementsFile: SUPPLEMENTS }));
  return `wrote public/${THIRD_PARTY_NOTICES_FILE} from ${maps.length} source maps and removed them`;
}

try {
  console.log(`[docs] ${run()}`);
} catch (error) {
  console.error(`[docs] ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
