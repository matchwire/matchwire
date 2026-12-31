import { defineConfig } from "tsup";

export default defineConfig((options) => ({
  // scrub.ts and sentry-sample-rate.ts are separate browser-safe entries
  // (`./scrub` / `./sentry-sample-rate` subpaths) — keep them out of index so
  // client bundles never pull in the OTel/Node imports. lane-latency.ts is a
  // separate entry for the same reason with a weaker bound: it imports the
  // OTel API only, so consumers (`@matchwire/db`) never pull the tracer SDK.
  // provider-failure.ts is a separate entry on the same bound, for the
  // package that makes the model calls (`@matchwire/agent`).
  // testing/event-capture.ts ships as the `./testing` subpath so the apps'
  // instrument tests share one envelope sink and one child-process harness;
  // testing/throwing-scrub.ts is the `--import` preamble that harness names,
  // and testing/throwing-scrub-hooks.ts the loader hooks it registers;
  // testing/global-export.ts is the second preamble it names, and
  // testing/local-names.ts the third.
  // scrub-hooks.ts (`./scrub-hooks`) wraps scrub.ts for the inits.
  // fetch-breadcrumb-scope.ts (`./fetch-breadcrumb-scope`) is the server
  // inits' alone: it imports node:diagnostics_channel, so it stays out of
  // scrub-hooks, which the browser init loads too.
  // server-drain.ts (`./server-drain`) is the servers' way of closing their
  // connections as they stop. It imports types only and its build imports
  // nothing: the web server must not have `node:http` resolved before its
  // Sentry SDK instruments it.
  entry: [
    "src/index.ts",
    "src/scrub.ts",
    "src/scrub-hooks.ts",
    "src/fetch-breadcrumb-scope.ts",
    "src/sentry-sample-rate.ts",
    "src/server-drain.ts",
    "src/lane-latency.ts",
    "src/provider-failure.ts",
    "src/testing/event-capture.ts",
    "src/testing/throwing-scrub.ts",
    "src/testing/throwing-scrub-hooks.ts",
    "src/testing/global-export.ts",
    "src/testing/local-names.ts",
  ],
  format: ["esm"],
  dts: true,
  sourcemap: true,
  // scrub-hooks.ts imports the scrubber by its built name, `./scrub.js`, and
  // the import stays in the output as written: with two entries sharing one
  // module the build would otherwise cut the scrubber into a shared chunk,
  // whose name nothing can resolve ahead of time — and the wire tests swap
  // `dist/scrub.js` alone, by URL (testing/throwing-scrub-hooks.ts).
  external: ["./scrub.js"],
  // Every entry is a bundle of its own, with no chunk shared between two:
  // lane-latency.ts, provider-failure.ts and index.ts all reach
  // own-tracer.ts, and each carries its copy — the running provider is found
  // through a registered symbol and the active span under a context key the
  // API makes from its name, neither through a module variable — so neither
  // of the two API-only entries imports a file that imports the tracer SDK.
  splitting: false,
  // Never wipe dist under a live watcher: parallel dev tasks import each
  // other's dist and a startup clean leaves a resolution gap.
  clean: !options.watch,
  treeshake: true,
}));
