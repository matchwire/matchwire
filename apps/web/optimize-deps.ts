// Dev-cache-only optimizer discipline; builds unaffected. Guarded by
// optimize-deps-guard.test.ts, which fails when a route-graph-reachable
// runtime dependency is classified in neither list below.
//
// `include` lists the CLIENT-GRAPH-REAL deps only — every name was measured
// in the client crawl of a cold `DEBUG=vite:deps` start (all are discovered
// before the first browser connects; pre-bundling them keeps cold starts
// deterministic). Never add server-only names here.
//
// `exclude` closes the SSR→client optimizer leak: @react-router/dev's dev CSS
// collection (getStylesForPathname → findDeps) walks the SSR-touched route
// graph through Vite's backcompat mixed ModuleGraph.getModuleByUrl, which
// resolves every bare import — including server-only ones — through the
// CLIENT environment's resolver, and tryNodeResolve then calls
// depsOptimizer.registerMissingImport on the client optimizer. On a cold
// cache that mid-session re-optimization broadcasts `optimized dependencies
// changed. reloading`, which races e2e form submits / SPA navigations.
// Excluding the server-only packages makes tryNodeResolve skip registration
// (`exclude` matches the package name, so one root entry covers all its
// subpaths); client-real subpaths of the same packages (`better-auth/client`,
// `better-auth/plugins`, `@better-auth/passkey/client`) stay pre-bundled
// because manual `include` seeds them into the optimizer metadata at startup
// and tryOptimizedResolve resolves them from metadata BEFORE the exclude
// check is ever reached. Verified cold-cache with a browser-walk
// counterfactual: zero registrations, zero reloads.

export const OPTIMIZE_DEPS_INCLUDE: string[] = [
  "react",
  "react-dom",
  "react-dom/client",
  "react/jsx-runtime",
  "react/jsx-dev-runtime",
  "react-router",
  "react-router/dom",
  "radix-ui",
  "qrcode.react",
  "class-variance-authority",
  "clsx",
  "tailwind-merge",
  "@sentry/react-router",
  "better-auth/client",
  "better-auth/plugins",
  "@better-auth/passkey/client",
  "i18next",
  "react-i18next",
  "i18next-icu",
  "intl-messageformat",
  "zod",
];

// Server-only packages the SSR walk leaks into the client resolver —
// package-name granularity (a root entry covers every subpath, e.g.
// better-auth/api, drizzle-orm/pg-core). The browser never imports
// these, so excluding them only suppresses the spurious registration.
export const OPTIMIZE_DEPS_EXCLUDE: string[] = [
  "better-auth",
  "busboy",
  "@better-auth/cimd",
  "@better-auth/mcp",
  "@better-auth/oauth-provider",
  "@better-auth/passkey",
  "@better-auth/sso",
  "drizzle-orm",
  "nodemailer",
  "ai",
  "remix-i18next",
  // The SAML SP surface's XML libraries, reachable from the sign-in route's
  // server graph. Without these two the cold-cache registration lands
  // mid-walk and reloads the client exactly as the /org/signin identify step
  // submits — the VRT staff sign-in then never reaches the password step.
  "samlify",
  "fast-xml-parser",
  // The self-export archive's zip writer — a *.server.ts-only
  // Node streaming dependency the browser never imports.
  "yazl",
];
