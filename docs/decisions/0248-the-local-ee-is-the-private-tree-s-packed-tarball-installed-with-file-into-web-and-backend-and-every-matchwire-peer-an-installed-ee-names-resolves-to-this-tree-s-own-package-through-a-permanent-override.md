# 0248 — The local EE is the private tree's packed tarball installed with file: into web and backend, and every @matchwire/\* peer an installed EE names resolves to this tree's own package through a permanent override

Status: Accepted (2026-10-14)

## Context

The Enterprise Edition is one npm package in the private repository
(ADR-0037): `@matchwire/ee` exports the module `MW_EE_MODULE` names, the
`./migrate` entrance the host's migrate script calls, and the `./web` bundle
the web build folds in. Its manifest declares the core packages it was written
against — `@matchwire/db`, `edition`, `mail`, `mcp`, `rag`, `schema`, `web` —
as peer dependencies at the published major, plus React, react-router,
i18next, drizzle-orm and zod. Running the public app as EE locally means
installing that package into `apps/web` and `apps/backend` of a public
checkout and pointing the two environment variables at the installed copies.

Four ways of doing that were measured on a public checkout against the
private tree's `origin/main`, and three of them fail:

- `file:<private checkout>/packages/ee` — a directory — is refused by pnpm:
  the private manifest carries `catalog:` ranges, and a package outside the
  workspace may not use the catalog protocol. Only `pnpm pack` and
  `pnpm publish` rewrite `catalog:` into real ranges.
- `pnpm add @matchwire/ee@file:…` under `catalogMode: strict` writes
  `"@matchwire/ee": "catalog:"` into both manifests and an absolute `file:`
  path into the workspace catalog — machine-specific, and the catalog is the
  shared dependency ledger (ADR-0059).
- The default `auto-install-peers` sends pnpm to the registry for every peer
  the importer itself does not depend on (`@matchwire/mail` for the backend,
  `@matchwire/web` and `@matchwire/mcp` for the web app, React for the
  backend) and fails on the first 404. Switching it off flips
  `settings.autoInstallPeers` in the lockfile and rewrites a thousand lines of
  unrelated resolution, after which `--frozen-lockfile` refuses every install.

The fourth works: the private tree's own `pnpm --filter @matchwire/ee pack`
tarball — the artifact its CI installs into an empty project with strict
peers to prove the package — installed with `file:` into both apps, with the
seven `@matchwire/*` peers pinned to this tree's packages through
`pnpm-workspace.yaml`'s `overrides`. The lockfile grows by the EE entries
alone; every peer resolves to `link:packages/<x>`; what an importer does not
itself depend on reaches the EE copy through pnpm's default hoist; React is
the app's one copy. A second concern is folded in: the published EE wants
`^30` of each core package while the tree's manifests read `0.0.0`, and the
override is what makes that irrelevant.

## Decision

- **A local EE is a tarball, never a directory.** `just ee-dev <private
checkout>` builds `@matchwire/ee` there, packs it, and installs the tarball
  into `apps/web` and `apps/backend` with
  `"@matchwire/ee": "file:../../.ee-dev/matchwire-ee.tgz"`, written into the
  manifests directly (no `pnpm add`) and followed by a plain `pnpm install`.
  The tarball and the marker describing it live in the git-ignored
  `.ee-dev/` of that checkout, so the lockfile's specifier is the fixed
  relative string and never a machine path.
- **The seven core peers are overridden to the workspace, permanently.**
  `pnpm-workspace.yaml`'s `overrides` carries `@matchwire/{db,edition,mail,
mcp,rag,schema,web}: workspace:*`. On the tree itself the lines are an
  identity — every one of those packages is already a workspace link — and
  they are what makes an installed `@matchwire/ee` resolve its peers to this
  tree's packages rather than to a registry copy at another version.
- **The connected state is a working state of one checkout.** A manifest or
  lockfile naming `@matchwire/ee` as a dependency never reaches `main`:
  lefthook's `ee-pin` reads the index before every commit, and the guard's
  test reads the real tree in `pnpm test` and in CI
  (`scripts/check-ee-not-pinned.mjs`).
  The marker records the private checkout's HEAD and the core version it
  was built against, and `just dev` refuses the connection once either has
  moved. `just ee-off` removes the lines, reinstalls and deletes `.ee-dev/`.

## Alternatives considered

- **`peerDependencyRules.ignoreMissing` instead of the override** — stops the
  registry trip, but leaves the `^30` against `0.0.0` warning in place and
  does not close the production path, where `@matchwire/web@30.x` could
  arrive from the registry as a second copy beside the tree's.
- **`link:` to the private checkout's `packages/ee`** — resolves the EE's
  imports through the private tree's `node_modules`, a second registry
  instance and a second React.
- **Install from GitHub Packages** — needs a `read:packages` token on every
  developer machine and loses the source-to-dist freshness check the tarball
  path gives (`just dev` refuses a connected EE whose dist is older than its
  source); the registry is production's path (`docs/decisions/0249`), not the
  local one.

## Consequences

- The same override lines serve the production image: an EE installed from
  the registry at a published version resolves its core peers to the image's
  own packages.
- `.ee-dev/` is absent from a fresh clone and from CI, so a lockfile that did
  carry the tarball's entries would fail `pnpm install --frozen-lockfile`
  there — a second net behind the text gate.
- The root `db:migrate` script (`scripts/db-migrate.mjs`) finds the installed
  EE's `./migrate` from `apps/backend`, so a connected checkout migrates the
  EE journal through the same entrance production does.
- The two environment lines `just ee-dev` writes are a marked block in the
  existing `.env`; ADR-0125 states who may write there.
- The tarball has to be self-contained: `web/` is shipped as TypeScript the
  public web app's vite compiles, so an import that leaves the package
  (`../../src/…`) breaks every request of the EE web app the moment it is
  installed from the tarball rather than from the private workspace. The
  private package's smoke must resolve the `./web` entrance from the packed
  artifact, not only `./migrate`.
- A connection is not a build gate: `pnpm check` never reads the private
  checkout, and the freshness of a connection is `just dev`'s question.
