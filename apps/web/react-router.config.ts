import type { Config } from "@react-router/dev/config";
import { actionOriginHosts } from "./action-origin-hosts";

// Server-rendered (SSR) by default; the build produces build/server + build/client,
// served by the app's own server (server.ts) in the Docker/Railway image (ADR-0001).
//
// On React Router v8 (ADR-0063) the former `future.v8_*` behaviors are the
// defaults — middleware, split route modules (top-level `splitRouteModules`,
// default true), Vite Environment API, pass-through requests, and
// trailing-slash-aware .data URLs — so no `future` block is needed;
// `unstable_*` flags are deliberately left off.
const config: Config = {
  ssr: true,
  // Behind a TLS-terminating proxy the framework's action-origin check would
  // refuse every form (scheme mismatch); the deployment's own public hosts,
  // read from its origin pins at build time, are the allowlist — see
  // action-origin-hosts.ts for the posture and the sources.
  allowedActionOrigins: actionOriginHosts(process.env),
  // Every route's manifest ships with the initial document as one hashed
  // asset instead of being discovered lazily per navigation/fetcher
  // (ADR-0233): a fetcher reading a resource route mid-discovery is
  // otherwise re-matched against the catch-all by an action's revalidation
  // and lands the page in its ErrorBoundary.
  routeDiscovery: { mode: "initial" },
};

export default config;
