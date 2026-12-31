// Outbound requests on the Playwright lanes (docs/decisions/0125).
//
// The lanes stand a loopback stand-in in front of every outside service a
// spec needs: the embedding and LLM stub, the object store, the mail decoy.
// Product code that fetches a host a person wrote — a link row's icon, a
// webhook — has no stand-in, and a lane server would dial that host from
// whichever machine runs it. So every lane server reads its proxy from the
// environment and the proxy is a closed loopback port: a fetch to any host
// that is not loopback is refused at once, and the product takes the failure
// path it already has. Loopback stays direct.
//
// This closes `fetch` and requests on Node's default `http`/`https` agent. A
// client that brings its own agent or dispatcher is not routed, and neither
// is a raw socket; the database connection is one, and reaches loopback as
// before.
//
// Both spellings are pinned: Node reads the lower-case name first, and a
// machine that exports one must not decide where a lane server dials.

/** Nothing listens on port 1 — the mail decoy's port (helpers/vrt-legal.ts). */
const CLOSED_PROXY = "http://127.0.0.1:1";
const DIRECT = "localhost,127.0.0.1,::1,[::1]";

export const E2E_OUTBOUND_CLOSED = {
  NODE_USE_ENV_PROXY: "1",
  HTTP_PROXY: CLOSED_PROXY,
  HTTPS_PROXY: CLOSED_PROXY,
  http_proxy: CLOSED_PROXY,
  https_proxy: CLOSED_PROXY,
  NO_PROXY: DIRECT,
  no_proxy: DIRECT,
} as const;
