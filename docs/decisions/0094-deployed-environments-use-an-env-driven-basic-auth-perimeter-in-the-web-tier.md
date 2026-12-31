# 0094 — Deployed environments use an env-driven Basic-auth perimeter in the web tier

Status: Accepted (2026-07-04), amended 2026-08-08 — MCP OAuth surface rides its own variable

## Context

Every Railway deployment is network-public: dev, per-PR previews, and prod.
The two application-auth realms (ADR-0098) protect product identities and
sessions, but they do not make non-production URLs private or keep crawlers,
scanners, and accidental visitors away from deployment surfaces. Dev and PR
environments can contain test candidate intent data, so they need an
independent perimeter. A public demo, if wanted, is a deliberately seeded and
reset environment rather than the development environment.

Constraints: Railway has no inbound protection of its own (no basic auth or IP
allowlist at the edge), and the PR environments live on ephemeral Railway-owned
domains that no custom-domain edge (Cloudflare) can front. The backend API needs
no gate — every data endpoint already requires a DB-backed bearer credential
(ADR-0073) and the `Authorization` header is reserved for it there.

## Decision

Gate the web tier with HTTP Basic auth driven by one environment variable.

- `MW_BASIC_AUTH="user:password"` set → root route middleware (`v8_middleware`)
  demands matching credentials on every route including `/signin`, replying
  `401` + `WWW-Authenticate: Basic realm="matchwire preview"` otherwise, and
  stamps `X-Robots-Tag: noindex, nofollow` on every response. Comparison is
  timing-safe over the whole decoded `user:password` string.
- Unset (the default) → zero behavior change; local dev, CI, and self-hosters
  are untouched. For self-hosters the variable doubles as a supported way to
  keep their own preview instances private.
- The variable is injected per environment by IaC (matchwire-infra): dev
  carries it and PR environments inherit it automatically. Prod may carry it
  before external operation and removes it as an operational configuration
  change once the application-auth and SMTP/email-verification posture is
  ready for public traffic.
- The machine-called MCP OAuth endpoints answer to their own variable,
  `MW_BASIC_AUTH_MCP`, and never consult `MW_BASIC_AUTH`. They are
  the same three for each of the two realms (ADR-0098), six paths in all:
  - the RFC 8414 discovery document —
    `/.well-known/oauth-authorization-server/api/auth` for the candidate realm
    and `/.well-known/oauth-authorization-server/api/org-auth` for the staff
    realm, because each realm's issuer carries its mount path (ADR-0175);
  - RFC 7591 registration — `/api/auth/oauth2/register` and
    `/api/org-auth/oauth2/register`;
  - token exchange — `/api/auth/oauth2/token` and `/api/org-auth/oauth2/token`.

  MCP clients (Claude connectors among them) fetch discovery and call
  register/token server-side and cannot answer a Basic challenge, so gating
  them behind the shared perimeter makes remote MCP unusable on every gated
  environment. A client cannot work around that by sending the perimeter
  credential either: the token endpoint reads an `Authorization: Basic` header
  as the client's own authentication (`client_secret_basic`). These endpoints
  are anonymous by design and carry OAuth's own protection (PKCE-required
  registration, code + PKCE verification at token) — the same class of surface
  as the deliberately ungated backend `/mcp`, `/mcp/org` and their RFC 9728
  metadata. A gated deployment that wants connectors (dev) leaves the MCP
  variable unset; setting it (any value) effectively disables remote
  connectors for that deployment. The browser-navigated legs (sign-in,
  consent, the authorize interceptor) stay behind the main gate — browsers
  can answer the challenge, so only people holding the deployment credential
  can reach consent.

- The revocation and introspection endpoints that both discovery documents
  name stay behind the main gate in both realms. No connection needs either to
  complete, and nothing calls introspection: the backend resolves a token in
  the database.
- The list of open paths is written out in the gate's own file. A test reads
  each realm's discovery document and fails when the document names an
  endpoint that has no ruling.

This is a deployment boundary, not application auth: one shared secret sits in
front of the existing session flow. Sessions, roles, and tenancy are unchanged
behind it, and application auth remains mandatory whether the perimeter is set
or not.

Search exclusion is independent of the perimeter. Non-secret
`MW_DEPLOYMENT_ENV=development` (or any nonempty unknown value) adds noindex;
`production` preserves the public routes' existing indexing policy. A nonempty
`RAILWAY_ENVIRONMENT_NAME` other than `production` takes precedence, including
PR clones of production. With no explicit value, development servers exclude
indexing; production builds and self-hosted delivery keep their existing policy.
This fallback preserves deployment compatibility, but cannot identify every
unconfigured hosted environment. Infrastructure must wire the explicit value.
Docs applies runtime headers at the Node HTTP entry point before Next handles
requests: Next custom headers alone miss early URL-normalization redirects.
The full-copy Docker image includes this server and its dependencies; standalone
output is not used. This trades Next's Automatic Static Optimization for the
complete response boundary; the docs App Router static/SSG build and its
production URL contracts remain covered by the build and HTTP tests. Web adds the rule at its
outer indexing middleware without changing private caching or OAuth access.
Site applies the same contract at Caddy delivery, including authentication
errors. Canonical and sitemap URLs remain pinned to production.

## Alternatives considered

- **Cloudflare Access (or any edge/IAP in front of a custom domain)** — per-user
  identity, free for small teams, but it cannot front the ephemeral
  `*.up.railway.app` PR-environment domains, and dev would need new DNS +
  proxied wiring (ADR-0009 keeps Railway CNAMEs unproxied). If more than a
  couple of people need dev access, a custom-domain access proxy can protect
  dev while this gate continues to cover PR environments.
- **VPN (Tailscale sidecar / private networking)** — strongest isolation, but
  heavy to wire into Railway services, awkward for occasional demo access, and
  equally blind to PR environments. Not worth it for a solo-maintained preview
  stack.
- **Passphrase page setting a signed cookie** (Vercel password-protection
  style) — nicer UX, but several times the code for zero security gain, and the
  gate page itself becomes public surface; a bare 401 leaks nothing and every
  HTTP client and browser already speaks Basic auth.
- **Removing the public dev domains** — a five-line IaC change, but it kills
  browser verification against deployed dev (ADR-0057) while leaving PR
  environments public; insufficient alone.
- **Relying on application auth alone** — protects product sessions but does
  not make non-production deployment URLs private or prevent discovery and
  automated probing.

## Consequences

- Every environment with the variable set becomes invisible to strangers,
  crawlers, and AI scrapers; rotating the credential is an IaC variable
  change, no code change.
- Browsers prompt once per session; automation passes `curl -u` /
  Playwright `httpCredentials`. Agent-driven browser verification against
  deployed environments must supply the credential.
- The gate covers route responses (documents + `.data`), not `/assets/*` static
  files — acceptable: content-hashed JS/CSS with no data. Revisit with a custom
  server entry if that ever changes.
- A single shared credential has coarse revocation and no per-person identity —
  acceptable for a keep-out door because application auth still owns identity.
- Follow-ups: infra injects `MW_BASIC_AUTH` (and the long-missing
  `MW_SESSION_SECRET`) via tofu; a public demo, if ever wanted, is built as its
  own seeded/reset environment rather than by reopening dev.
- The MCP split means a deployment gated only by `MW_BASIC_AUTH` exposes the
  six OAuth protocol endpoints to anonymous traffic: discovery discloses
  endpoint URLs and each realm's scope vocabulary (the same list the ungated
  backend's RFC 9728 metadata already serves), and open registration can write client rows — bounded, self-serve
  OAuth-spec behavior, revisitable with a registration rate limit if abuse
  appears. A registered client reads nothing until a person passes the
  perimeter, signs in and grants consent. The
  open endpoints skip the preview gate's `X-Robots-Tag: noindex, nofollow`
  stamp, keeping the two perimeter variables independent. The outer application
  indexing policy still applies `noindex` and `private, no-store` to these
  protocol responses; it does not add authentication. Self-hosters who want
  the old full-perimeter behavior set both
  variables to the same credential — at the documented cost of remote MCP
  connectors not working there.
- On a gated deployment the revocation a client sends when it disconnects
  answers 401, in both realms. The token lives until it expires, or until the
  person removes the connection in settings.
