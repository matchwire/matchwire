import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { reactRouter } from "@react-router/dev/vite";
import { sentryReactRouter, type SentryReactRouterBuildOptions } from "@sentry/react-router";
import tailwindcss from "@tailwindcss/vite";
import { type ConfigEnv, defineConfig, loadEnv, type PluginOption, runnerImport } from "vite";
import tsconfigPaths from "vite-tsconfig-paths";
import { devPort } from "./dev-port";
import { editionWebCatalogsDefine } from "./edition-web-catalogs";
import { editionWebFragmentsPlugin } from "./edition-web-fragments";
import { editionWebNavPlugin } from "./edition-web-nav";
import { editionWebBuildDefine } from "./edition-web-routes";
import { editionWebStylesPlugin } from "./edition-web-styles";
import { editionWebTabsPlugin } from "./edition-web-tabs";
import { OPTIMIZE_DEPS_EXCLUDE, OPTIMIZE_DEPS_INCLUDE } from "./optimize-deps";
import { payloadGraph } from "./payload-graph";
import { selfExportsPlugin } from "./self-exports";
import { sentryDebugIdMarks } from "./sentry-debug-id-marks";
import { thirdPartyNotices, type WrittenOutsideModules } from "./third-party-notices";

// The Sentry build plugin (ADR-0032), added when MW_SENTRY_SOURCEMAPS is not
// empty: it has the build write hidden source maps, the release name and each
// chunk's debug identifier into the bundle, and it sends nothing. This config
// reads no Sentry token and hands the plugin none; the two `release` switches
// and `sourcemaps.disable` keep the plugin from reaching Sentry even where a
// token is in the environment. The one build that sets the variable is the
// `build` stage of docker/Dockerfile, whose output passes through the
// `sentry-upload` stage: that stage uploads the maps and removes every one of
// them before the runner takes the output (ADR-0274). A build that sets it
// anywhere else leaves `.map` files in build/, the client's among the files
// the server would serve. Without the variable (dev / CI / an argument-less
// image build) the plugin is never added and the build is unchanged. Env vars
// that affect the build output (like this one) must be declared in
// apps/web/turbo.json `env` so they enter turbo's task hash. The release name
// is the root release-please version — the same string deploy-prod tags and
// the image's `sentry-inputs` stage writes for the upload — so uploaded
// artifacts, server events (instrument.server.mjs reads the same file) and
// browser events (plugin-injected SENTRY_RELEASE global) all line up.
//
// The plugin also writes code of its own into the browser's files: one short
// script that states the release name and the chunk's debug identifier, in
// each chunk that holds code. A hook writes it, so no module of the build
// names the package it comes from. `sentryBuild` below therefore hands the
// build the plugin together with that package's name, and the notices file of
// a build that runs the plugin holds the package's licence file (ADR-0276).
//
// `@sentry/react-router` turns the plugin's debug identifiers off by default,
// because its own build-end hook would write them with sentry-cli.
// `"disable-upload"` turns them on and leaves the plugin's upload off. The
// upload stage reads an identifier from a line at the end of a script and a
// field of its map, which the plugin writes only when it uploads itself, so
// `sentryBuild` adds the plugin that writes those two as well
// (sentry-debug-id-marks.ts). That plugin also keeps two chunks with the same
// code from stating one identifier.
const sentryConfig: SentryReactRouterBuildOptions = {
  org: "matchwire",
  project: "matchwire-web",
  telemetry: false,
  release: {
    name: `v${JSON.parse(readFileSync(fileURLToPath(new URL("../../package.json", import.meta.url)), "utf8")).version}`,
    create: false,
    finalize: false,
    // The Docker build context has no .git (.dockerignore), so the default
    // auto commit association would fail the build.
    setCommits: false,
  },
  unstable_sentryVitePluginOptions: { sourcemaps: { disable: "disable-upload" } },
};

// PR environments clone dev's VITE_SENTRY_ENVIRONMENT=development, but
// the browser bundle inlines the value at build time, so resolve it here the
// same way the runtime instrument files do: Railway names each project's
// primary environment "production" and PR environments after the PR.
// RAILWAY_ENVIRONMENT_NAME changes the build output, so it is declared in
// apps/web/turbo.json `env`; do the same for any future build-time
// env read.
const railwayEnvironment = process.env.RAILWAY_ENVIRONMENT_NAME;
const sentryEnvironment =
  railwayEnvironment && railwayEnvironment !== "production"
    ? railwayEnvironment
    : process.env.VITE_SENTRY_ENVIRONMENT;

/**
 * What the EE web module adds, from one read this process has seen pass every
 * check: its routes, composed with the core table, its catalog namespaces,
 * held against the core namespaces and languages, its fragments, held
 * against the points the app declares, and its navigation items, held against
 * the seats the app declares and the module's own routes and catalogs. The server acts on what the build
 * states about the module, so it is stated only from that read: this
 * evaluates app/edition-web-module.ts once and takes what that same
 * evaluation read. A bundle any of the checks refuses stops the build here,
 * before anything is written.
 *
 * Only a build pointed at a module does any of this. The file is loaded
 * through Vite's runner, by path, so that neither it nor what it imports —
 * app/routes.ts, the i18n constants — becomes a dependency of this config: a
 * dev server would otherwise restart whole on every edit of the route table
 * instead of letting React Router reload it.
 */
async function editionWebModule() {
  if (process.env.MW_EE_WEB_MODULE === undefined || process.env.MW_EE_WEB_MODULE === "") {
    return { routes: [], catalogs: [], fragments: [], navItems: [], tabs: [], styleSources: [] };
  }
  const moduleFile = fileURLToPath(new URL("./app/edition-web-module.ts", import.meta.url));
  // The file's evaluation reads the module, composes the table and checks the
  // catalogs, the fragments, the items, the tabs and the directories before
  // it ends, so a module that came back is one whose six exports stand.
  const { module } = await runnerImport<typeof import("./app/edition-web-module")>(moduleFile);
  return {
    routes: module.editionWebRoutes,
    catalogs: module.editionWebCatalogs,
    fragments: module.editionWebFragments,
    navItems: module.editionWebNavItems,
    tabs: module.editionWebTabs,
    styleSources: module.editionWebStyleSources,
  };
}

/**
 * The Sentry build plugin, the plugin that marks each script and its map with
 * the debug identifier the first one wrote, and the packages whose code the
 * first one writes into a chunk outside any module, as one value: a build
 * takes all three or none. The app depends on `@sentry/react-router` alone, so
 * each package is found from it.
 */
function sentryBuild(configEnv: ConfigEnv): {
  plugins: PluginOption[];
  written: WrittenOutsideModules[];
} {
  if (!process.env.MW_SENTRY_SOURCEMAPS) return { plugins: [], written: [] };
  return {
    // @sentry/react-router does not declare vite as a peer, so its plugin
    // type resolves against whichever vite instance pnpm's hidden hoist
    // happens to expose (vite 8 via other packages' vitest) — cast back to
    // this app's vite. Type-only; runtime is unaffected.
    plugins: [
      // Ahead of the Sentry plugin: its first hook must read a chunk before
      // that plugin derives the chunk's identifier (sentry-debug-id-marks.ts).
      sentryDebugIdMarks(),
      sentryReactRouter(sentryConfig, configEnv) as unknown as PluginOption,
    ],
    written: [{ name: "@sentry/bundler-plugin-core", from: "@sentry/react-router" }],
  };
}

export default defineConfig(async (configEnv) => {
  const { command, mode } = configEnv;
  const sentry = sentryBuild(configEnv);
  // Dev-only: surface the repo-root .env (see .env.example) to server code —
  // loaders/actions read process.env (DATABASE_URL, …). Variables already set
  // in the shell take precedence; builds never read a .env file.
  if (command === "serve") {
    const envDir = fileURLToPath(new URL("../..", import.meta.url));
    for (const [key, value] of Object.entries(loadEnv(mode, envDir, ""))) {
      process.env[key] ??= value;
    }
  }
  const edition = await editionWebModule();
  // Compile-time substitutions. Empty for a plain build, and then the config
  // carries no `define` at all.
  const define = {
    // PR-environment override for the inlined Sentry environment, only when
    // resolved, so the plain VITE_* inlining keeps working everywhere else.
    ...(sentryEnvironment
      ? { "import.meta.env.VITE_SENTRY_ENVIRONMENT": JSON.stringify(sentryEnvironment) }
      : {}),
    // A build pointed at an EE web module states so, for the server code to
    // read back (edition-web-routes.ts). MW_EE_WEB_MODULE changes the build
    // output, so it is declared in apps/web/turbo.json `env`.
    ...editionWebBuildDefine(process.env, edition.routes),
  };
  // Substitutions for the server's code only: the module's catalogs, every
  // language of every namespace, which must not reach a module the browser
  // loads (edition-web-catalogs.ts). Empty for a plain build.
  const serverDefine = editionWebCatalogsDefine(process.env, edition.catalogs);
  return {
    // The SERVER environment only (node >= 20): allow top-level await — the
    // graphile_worker schema bootstrap in db.server.ts awaits at
    // module load so the first request cannot race it. The client bundle
    // keeps vite's default browser target.
    environments: {
      ssr: {
        build: { target: "es2022" },
        ...(Object.keys(serverDefine).length > 0 ? { define: serverDefine } : {}),
      },
    },
    // The worker-only thumbnail renderers (ADR-0154) ride @matchwire/jobs'
    // module graph behind dynamic imports the web tier never executes
    // (db.server.ts imports only the schema bootstrap). Bundling them breaks
    // rollup on their native bindings (playwright-core's optional fsevents,
    // @napi-rs/canvas' platform .node) — keep both runtime-resolved.
    ssr: { external: ["playwright-core", "@napi-rs/canvas"] },
    ...(Object.keys(define).length > 0 ? { define } : {}),
    plugins: [
      // `@matchwire/web/...`, the name the EE web module imports this app by,
      // answered from package.json#exports (self-exports.ts). Ahead of
      // reactRouter(), which reads the module's route files and so meets
      // those ids first; a community build imports no such id and never
      // reaches it.
      selfExportsPlugin(),
      // The module's fragments, put into the app's two fragment tables
      // (edition-web-fragments.ts). Only a build that has any: without the
      // plugin the tables are the empty files themselves.
      ...(edition.fragments.length > 0 ? [editionWebFragmentsPlugin(edition.fragments)] : []),
      // The module's navigation items, put into the app's two navigation
      // tables (edition-web-nav.ts), on the same terms.
      ...(edition.navItems.length > 0 ? [editionWebNavPlugin(edition.navItems)] : []),
      // The module's tabs, put into the app's two tab tables
      // (edition-web-tabs.ts), on the same terms.
      ...(edition.tabs.length > 0 ? [editionWebTabsPlugin(edition.tabs)] : []),
      // The module's directories, appended to app/app.css as `@source` lines
      // for Tailwind's walk (edition-web-styles.ts), on the same terms — and
      // ahead of Tailwind's plugins, which read the stylesheet.
      ...(edition.styleSources.length > 0 ? [editionWebStylesPlugin(edition.styleSources)] : []),
      // Tailwind v4 design tokens (ADR-0097) must load before reactRouter().
      tailwindcss(),
      reactRouter(),
      tsconfigPaths(),
      // Chunk contents for the initial-payload check; see payload-graph.ts.
      payloadGraph(),
      // The licence texts of the third-party code in the client build, as one
      // served file; see third-party-notices.ts.
      thirdPartyNotices(sentry.written),
      ...sentry.plugins,
    ],
    // Dev-cache-only optimizer discipline; the lists and their invariant live
    // in optimize-deps.ts, guarded by optimize-deps-guard.test.ts.
    optimizeDeps: {
      include: OPTIMIZE_DEPS_INCLUDE,
      exclude: OPTIMIZE_DEPS_EXCLUDE,
    },
    // Per-checkout dev port injected by `just dev`; an explicit --port (e.g.
    // from the Playwright webServer command) still wins. A malformed value
    // throws rather than silently binding 5173 (see dev-port.ts).
    server: {
      port: devPort(process.env.MW_WEB_PORT),
      // Pre-transform the route graph at startup so dependency discovery does
      // not trigger mid-session re-optimization (mixed-chunk hydration errors
      // on a cold cache — seen when the e2e suite hits a fresh server).
      // layouts/ are route modules too; outside the glob they get
      // discovered mid-run and re-trigger exactly that failure. Non-test
      // `.tsx` ONLY: a broader glob would crawl the colocated tests into the
      // CLIENT graph (vitest/pg/server-only modules → pre-transform errors
      // on `.server` imports and guaranteed re-optimize).
      warmup: {
        clientFiles: [
          "./app/root.tsx",
          "./app/routes/!(*.test).tsx",
          "./app/layouts/!(*.test).tsx",
        ],
      },
    },
  };
});
