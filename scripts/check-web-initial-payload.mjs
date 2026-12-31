// Initial-payload guard for the sign-up entrances — the exit-code gate
// `pnpm payload:check` / CI runs after `pnpm build`.
//
// It reads the production client build of apps/web and answers two questions
// about what a first visit downloads before anything renders:
//
//   1. CONTENTS — the static closure of `entry.client` + `root` rides every
//      page of the app. It must not contain zod, `@matchwire/schema`'s main
//      entry, or the decision-card family. The
//      question is asked of the MODULES each chunk holds
//      (build/payload-graph.json, written by apps/web/payload-graph.ts), never
//      of chunk file names: rollup names a shared chunk after whichever module
//      it met first.
//   2. ENTRANCE CONTENTS — the closure of each of the two sign-up entrances
//      (entry + root + the route, static imports followed) must not contain
//      the hands that move focus once a face has closed or opened, or an
//      answer has taken its card away. An entrance draws no face.
//
// The closure is the one the framework itself preloads: each route's `module`,
// `imports` and `css` in the React Router manifest.
//
// Deterministic and dependency-free (node: built-ins only).
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

// MW_PAYLOAD_CHECK_BUILD is a test-only seam so the exit-code contract can be
// exercised against a fixture build; CI never sets it.
const BUILD_DIR =
  process.env.MW_PAYLOAD_CHECK_BUILD ??
  join(dirname(fileURLToPath(import.meta.url)), "..", "apps", "web", "build");

/** Route ids whose closure every page loads. */
export const RESIDENT_ROUTES = ["root"];

/** Route ids of the sign-up entrances, each judged with the resident closure. */
export const ENTRANCE_ROUTES = ["routes/signin", "routes/org-signup"];

/**
 * What the resident closure must not hold, matched against repo-relative
 * module paths. Each rule names the path shape, not an export: a module is in
 * or out whole.
 */
export const BANNED_IN_RESIDENT = [
  { name: "zod", test: (id) => /(^|\/)node_modules\/zod\//.test(id) },
  {
    // The package's main entry is every contract at once. Its import-free
    // entries (`./locale`, `./string-limits`) and the chunks they share with
    // the main entry are allowed; a contract hiding in one of those would
    // bring zod and trip the rule above.
    name: "@matchwire/schema main entry",
    test: (id) => /^packages\/schema\/(dist|src)\/index\.[a-z]+$/.test(id),
  },
  {
    name: "decision-card family",
    test: (id) =>
      /^apps\/web\/app\/components\/(candidate-room\/)?(decision-card|employer-decision-card|availability-calendar|hands-card)\.[a-z]+$/.test(
        id,
      ),
  },
];

/**
 * What neither entrance's closure may hold, in the same terms. The entrances
 * draw a `Banner`, which reads the closing interval from `overlay-closing`;
 * the hands that write it belong to pages that open a face.
 */
export const BANNED_IN_ENTRANCES = [
  {
    name: "overlay focus hand",
    test: (id) =>
      /^apps\/web\/app\/components\/ui\/(overlay-close-focus|overlay-open-focus|overlay-open-focus-delay|answer-leave-focus)\.[a-z]+$/.test(
        id,
      ),
  },
];

/**
 * The route manifest of THIS build. A cache restore writes a build over the
 * last one without clearing it, so earlier manifests can sit beside the
 * current one; the server build names the one it serves.
 */
function manifestName(buildDir, assetsDir) {
  const present = readdirSync(assetsDir).filter((name) => /^manifest-[^.]+\.js$/.test(name));
  if (present.length === 1) return present[0];
  const serverEntry = join(buildDir, "server", "index.js");
  const served = existsSync(serverEntry)
    ? new Set(readFileSync(serverEntry, "utf8").match(/manifest-[0-9a-f]+\.js/g) ?? [])
    : new Set();
  const current = present.filter((name) => served.has(name));
  if (current.length !== 1) {
    throw new Error(
      `expected one route manifest in ${assetsDir}: found ${present.length}, and the server build names ${current.length} of them`,
    );
  }
  return current[0];
}

export function readBuild(buildDir = BUILD_DIR) {
  const graphPath = join(buildDir, "payload-graph.json");
  const assetsDir = join(buildDir, "client", "assets");
  if (!existsSync(graphPath) || !existsSync(assetsDir)) {
    throw new Error(
      `no production build of apps/web at ${buildDir} — run \`pnpm turbo run build --filter=@matchwire/web\` first`,
    );
  }
  const source = readFileSync(join(assetsDir, manifestName(buildDir, assetsDir)), "utf8");
  const start = source.indexOf("{");
  const end = source.lastIndexOf("}");
  const manifest = JSON.parse(source.slice(start, end + 1));
  const graph = JSON.parse(readFileSync(graphPath, "utf8"));
  return { manifest, graph };
}

/** Served paths (`/assets/x.js`) one manifest entry loads up front. */
function entryFiles(entry) {
  return [entry.module, ...(entry.imports ?? []), ...(entry.css ?? [])];
}

/** The files a document for `routeIds` loads before it renders, deduplicated and sorted. */
export function closureFiles(manifest, routeIds) {
  const files = new Set(entryFiles(manifest.entry));
  for (const id of routeIds) {
    const route = manifest.routes[id];
    if (route === undefined) throw new Error(`route "${id}" is not in the route manifest`);
  }
  for (const id of routeIds) {
    const route = manifest.routes[id];
    for (const file of entryFiles(route)) files.add(file);
  }
  return [...files].sort();
}

export function closureModules(graph, files) {
  const modules = new Map();
  for (const file of files) {
    const chunk = graph.chunks[file.replace(/^\//, "")];
    if (chunk === undefined) {
      // Styles are not chunks. A script the record does not know cannot be judged.
      if (/\.css$/.test(file)) continue;
      throw new Error(`${file} is loaded first but the build record does not hold it`);
    }
    for (const id of chunk.modules) modules.set(id, file);
  }
  return modules;
}

export function judge({ manifest, graph }) {
  const problems = [];
  const resident = closureFiles(manifest, RESIDENT_ROUTES);
  const modules = closureModules(graph, resident);
  if (modules.size === 0)
    problems.push("the resident closure holds no modules — the build record is empty");
  for (const rule of BANNED_IN_RESIDENT) {
    const hits = [...modules].filter(([id]) => rule.test(id));
    for (const [id, file] of hits)
      problems.push(`${rule.name}: ${id} is in the root closure (${file})`);
  }
  for (const routeId of ENTRANCE_ROUTES) {
    const files = closureFiles(manifest, [...RESIDENT_ROUTES, routeId]);
    for (const rule of BANNED_IN_ENTRANCES) {
      const hits = [...closureModules(graph, files)].filter(([id]) => rule.test(id));
      for (const [id, file] of hits)
        problems.push(`${rule.name}: ${id} is in the closure of ${routeId} (${file})`);
    }
  }
  return { problems, modules };
}

function main() {
  let build;
  try {
    build = readBuild();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(2);
  }
  let verdict;
  try {
    verdict = judge(build);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
  const { problems, modules } = verdict;
  if (process.argv.includes("--modules")) {
    for (const [id, file] of [...modules].sort()) console.log(`${file}\t${id}`);
  }
  if (problems.length === 0) {
    console.log("payload:check OK");
    return;
  }
  for (const problem of problems) console.error(`::error::${problem}`);
  process.exit(1);
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) main();
