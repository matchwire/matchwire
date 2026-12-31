# 0037 — License: AGPL-3.0 open core; the commercial edition lives in a private repository behind the `@matchwire/edition` seam

Status: Accepted (2026-06-27)

## Context

matchwire uses an open-core model. The official market uses a private
Enterprise Edition (EE) package alongside the AGPL-3.0-or-later core.
The licensing boundary has to exist _before_ any EE code
does: retrofitting it is the highest-cost change, and the damage — AGPL
copyleft propagating into the commercial code once the core references it — is
hard to undo.

Two measures decide the boundary's shape. A layout in which the commercial
source is visible in the public tree is not a boundary: the seam the core
exposes is public, so anyone who reads the tree can write the same
registrations against it, and a license exception over a directory is a
notice, not a boundary. And a boundary that is not mechanical is not kept:
Documenso shipped AGPL code that referenced its `ee` package and hit exactly
that problem.

## Decision

- **The repository is AGPL-3.0-or-later, whole.** The EE code and its
  license notice live together in a separate private repository,
  `matchwire/matchwire-ee`. The EE is one npm package, `@matchwire/ee`,
  published to the org-private GitHub Packages registry on every release tag.
  The public packages are published to the same registry at the release's one
  version (`packages/README.md`), and the private side is written against
  those published packages — the published registry versions, named as
  peer dependencies — never against a checkout of this tree; the override in
  `pnpm-workspace.yaml` resolves each such peer to the deployed tree's own
  package (ADR-0248). `@matchwire/web`'s `exports` map
  (`apps/web/package.json`) is the entrance through which the EE's web code
  reaches the core app. A production image takes the build argument
  `MW_EE_VERSION` — an exact published version — and installs that package in
  the Dockerfile's `ee-install` stage; an argument-less build is the community
  image (ADR-0249). A local checkout connects the EE with `just ee-dev`, which
  installs the private tree's packed tarball with `file:` (ADR-0248). No
  manifest or lockfile naming `@matchwire/ee` as a dependency reaches `main`
  (`pnpm ee-pin:check`).
- **The AGPL core never imports the EE package.** The core knows one thing,
  `@matchwire/edition`, an AGPL micro-package of this tree; EE attaches to the
  core only across that seam, so the core has no compile-time dependency on
  EE. Enforced in `biome.json` (`noRestrictedImports` blocks every import
  specifier textually reaching the EE — the `@matchwire/ee` package name and
  its subpaths, and relative paths into a directory named `ee` — so a copy of
  the EE package dropped into the tree is stopped by the same rule). The
  rule's firing is pinned by `scripts/ee-boundary-lint.test.mjs`, which lints
  violation, negative and seam fixtures against a copy of the real `biome.json`
  under root `pnpm test` — `@matchwire/edition` and `packages/edition` are
  the negative fixtures, pinned not to fire — so a config edit that silently
  disables the boundary fails CI.

### The seam's execution form

The seam above has one concrete mechanism for everything a process decides
when it boots, and one entrance for what only a build can decide, the web
app's route table and the UI copy its pages speak:

- **`@matchwire/edition`** (AGPL micro-package, `packages/edition` — a safe
  name for the boundary globs, pinned by a negative fixture) provides edition
  detection (`"community" | "ee"`), a **typed extension registry** of
  single-value slots and bundle slots (slot ids and their types are core
  assets, implementations are EE), and the generic boot loader.
- **Loading**: `MW_EE_MODULE` unset ⇒ edition `community`, no `import()` is
  attempted. Set ⇒ the loader dynamic-imports the value **verbatim** and calls
  the module's exported **`register(registry, host)`** — registering edition
  metadata (name/version) flips the edition to `ee`. A module that declares
  only the first parameter is still a valid one. No EE specifier literal ever
  appears in core source (the lint above would catch it); the specifier arrives
  via env only. How the module gets into a production image — a published
  version installed from the registry by build arguments, the dependency line
  living in the image's manifest and never in the tree — is
  `docs/decisions/0249`.
- **Bundle slots**: a slot holds either one value — `editionMetadataSlot`,
  `organizationRelationshipGateSlot`, `staffNonSsoSessionGateSlot`,
  `bearerKeyExtensionSlot`, `migrationJournalSlot`: the places where the core
  asks the edition one question — or one readonly array, a bundle:
  `mcpToolBundleSlot`, `httpRouteBundleSlot`, `workerTaskBundleSlot`,
  `notificationKindBundleSlot`, `notificationChannelBundleSlot`,
  `apiScopeBundleSlot`, and the route-intent, before-write-hook and
  after-commit-hook slots. Slot ids and item types are declared in
  `@matchwire/edition`, one file per kind; the implementations are the
  module's. The module registers a bundle once, as one array, inside
  `register(registry, host)`. The core reads each bundle at one composition
  point (`getExtensionBundle`), joins it after its own items, checks the whole
  bundle at boot and stops the boot on a broken one (ADR-0131). An
  unregistered slot reads as an empty frozen array, so community code has no
  branch. What follows from this form is observational equivalence: a
  community deployment is indistinguishable from a build in which the module
  never existed — no trace in the tool list, the HTTP paths, the crontab or
  the route data (ADR-0130, ADR-0131, ADR-0132). The web app's pages and copy
  are not a bundle; they go through the build-time entrance below.
- **Host services**: `host` is how the module reports an error or a message
  and logs, so EE code depends on no observability SDK. A boot site connects
  the SDK its process initialized with `createHostServices(sdk)` — apps/web
  and apps/backend (server and worker) connect Sentry; one that passes nothing
  — the stdio MCP, whose standard output is the protocol wire, and tests —
  gets services that write to standard error only. The core
  registers nothing for this and does not keep the host in the registry state:
  the module holds it, core code keeps calling its own SDK, and a later
  `loadEdition` call's host reaches no one.
- **Fail-fast**: a configured module that cannot be imported, lacks the
  `register` export, throws, or registers no metadata **aborts the boot** — a
  broken EE configuration is a deployment mistake, never a silent community
  fallback. Reads before the loader ran are hard errors too.
- **Single state under module duplication**: registry state lives on
  `globalThis` under `Symbol.for` keys, because apps/web observably evaluates
  workspace packages twice (SSR-bundled copy + `--import` preload copy); a
  module-scope singleton would split registrations into "registered but
  invisible". The loader is idempotent (first call wins) so dev re-evaluation
  cannot double-register.
- **Security posture**: env is the operator's trust boundary —
  `MW_EE_MODULE` is `DATABASE_URL`-equivalent; whoever sets the process
  environment already controls the process, so the loader grants no privilege
  beyond what Node's `import()` gives that operator.
- **Build-time entrance (web routes, UI copy, fragments, navigation items and style sources)**: apps/web's
  route table and its client JavaScript are fixed when the app is built, so a
  route registered at boot could be rendered on the server and never hydrated.
  What an EE module adds to the web app therefore goes through the build, not
  the registry: `MW_EE_WEB_MODULE` unset ⇒ no `import()` is attempted and the
  build uses the core table and the core catalog themselves, and no point has
  a fragment. Set ⇒ the build's configuration dynamic-imports the value
  **verbatim** and takes its five exports from one and the same read.
  `routes` is joined to the core table — in front of the catch-all, or inside
  a signed-in shell when the entry says so. `catalogs` is the copy those pages
  speak, one entry per namespace in every language the app speaks: the build
  writes it into the server's code only, and the server joins it to the core
  catalog, so the documents and the rest-catalog address carry it and no
  client JavaScript does. A namespace has one owner: an entry cannot take a
  core namespace's name, so a module neither replaces a core catalog nor adds
  a key to one, and the public catalog check never has to know a key it cannot
  see. A module's namespace travels with the rest of the catalog unless its
  entry declares it for the sign-up entrance. Copy is read by the same build
  as the routes, not registered at boot, so that a build cannot carry a
  module's pages without their words. `fragments` is the UI a module puts
  inside the core's own pages. The core declares each place by name — a point,
  with the props the page hands over and, where the page's loader asks the
  fragment for data, the arguments and the data — and renders it; an entry
  names a declared point and the files of its component and its `load`. A
  point has one owner and takes one fragment; a module cannot add a place.
  The build puts the components into the server's code and the client's, and
  the `load` functions into the server's only; the data a `load` answers
  travels in the page's route data under the point's id. A build without the
  variable renders nothing at a point and adds no key to any route data: its
  client JavaScript carries the points its pages name and an empty table, and
  no fragment. A point of the text kind renders nothing: server code asks the
  module's function there for a sentence — the words for a reason only the
  module knows — and gets `null` from a build without the module. It rides
  the build, not the registry, because the copy a sentence is made of does. A
  fragment may import the web app's own components; the core
  promises a point's types and nothing about those components. The entry
  types, the points and the seats live in `@matchwire/edition`; they declare
  no slot. `navItems` is the links a module adds to the core's own navigations: the
  core declares each navigation by name — a seat, with the path prefix its
  items' pages live under — and an item names a seat, one of the module's own
  routes, a key of the module's own catalogs and a test id, with an optional
  server-only `visible` function the shell's loader asks with the viewer's
  role; the items go after the core's own, in the module's order, and a build
  without the variable renders every navigation unchanged. `styleSources` is
  the directories a module has the core's Tailwind build read: the app has
  one stylesheet, compiled from a walk of the app's own files, so a utility
  class only the module's files spell reaches it only when the module names
  their directory, and a directory of the app itself is refused because the
  walk already has it. A build without the variable walks the app alone.
  The variable is the build operator's, with the same posture as
  `MW_EE_MODULE`. A build made with it states so in its own server code, and a
  server started from such a build without `MW_EE_MODULE` **aborts the boot**;
  an EE module on a build made without it boots, which is every deployment
  whose module adds nothing to the web app. What the core applies to a joined
  route is declared on its entry and carried in the same statement — today,
  that a route reading its own request body is not held to the form-only
  content-type rule — so the core names no EE path. A bundle any export fails
  its check refuses the build whole.

### The boundary principle

We keep the features that people need to run and participate in a market
in the core. We reserve additional organizational controls for EE. The
list below assigns responsibilities. It does not describe which features
are available today.

- **AGPL core — the product's main value**: the one chat per
  candidate–company where the parties and their own agents talk, matching,
  the MCP server the parties' agents connect through, interop
  schemas/projectors (`@matchwire/schema`), notifications and interview
  coordination, the shared-marketplace operation, basic auth, the
  docker-compose self-host path.
- **EE — organizational governance**: SSO-only organization policy
  (organization-IdP _login_ itself — OIDC and SAML alike — is core basic
  auth, protocol-neutral, ADR-0098); SCIM; cross-organization RBAC; audit-log
  UI; multi-organization admin console; billing (the billing engine — Stripe
  Checkout, invoicing, the prepaid credit-balance ledger — is EE; the capture
  tables it reads, `interview_confirmations` and `match_outcomes`, appended
  inside the core chokes, stay AGPL core, and every count over them for
  billing or usage is the module's, while the core reads
  `interview_confirmations` for the employer report and the job funnel only;
  ADR-0132, ADR-0133); advanced analytics, including market
  transparency (the read model, its contract and floors, both report cards,
  the tool and the weekly ping are the module's, and the core holds only the
  two insertion points; ADR-0130); the agent edition (recruitment-agency
  operations).
- **Legal-gate seams are core; their governance UI is EE.** The disclosure
  gate (`canDisclose`, `disclosure_events`), `person_link`, and the
  visibility model stay AGPL — trust in the
  marketplace's compliance posture must not be paywalled — while the
  admin/audit consoles over them are EE.
- **White-label is on neither side — not offered at all.** Name/logo
  replacement is not a product feature in any tier. AGPL forks can rename
  themselves regardless; use of the matchwire name is a trademark-policy
  matter, not a feature. Instance color override stays permanent core
  (ADR-0123).

## Alternatives considered

- **Single AGPL license, no commercial edition**: simplest, but forecloses a
  compliant commercial edition; separating one out later, once code is
  entangled, is far harder.
- **An isolated, separately licensed directory in the public repository** —
  a `packages/ee/` excepted from the AGPL by a preamble in the root `LICENSE`,
  the Cal.com / Documenso / PostHog shape. The lint cuts the compile-time
  dependency, but the commercial source is visible to everyone who reads the
  AGPL tree, and anyone can write the same registrations against the
  published seam, so the exception is a notice rather than a boundary. It
  also needs a preamble on the root `LICENSE`, GitHub stops detecting the
  license as plain AGPL, and every public document has to explain the
  exception.
- **Document the boundary but don't enforce it**: Documenso shipped AGPL code
  that referenced its `ee` package and hit exactly this problem; a lint rule makes
  the boundary mechanical rather than a matter of vigilance.
- **The private repository vendoring the core at a fixed SHA (a submodule)**
  and deploying production itself: a copy of the release gate, the migration
  job, the promotion and the smoke for one install line; withdrawn by the
  maintainer (ADR-0249). The private side is written against the registry's
  published versions instead.

## Consequences

- The official market can load the private package without changing the
  license of the core.
- The AGPL tree is plain AGPL: the root `LICENSE` is the AGPL text alone,
  GitHub detects the license as AGPL-3.0, and the commercial `LICENSE` lives
  in the private repository beside the code it governs.
- Contributors get a clear, enforced rule: the core never imports the EE
  package, and the CLA's sublicensable grant is what keeps the commercial
  edition shippable over core contributions (ADR-0005, ADR-0090).
- The public tree carries the seam's types, the composition points and the
  fixtures that boot an inline module (`@matchwire/edition/testing`); the EE's
  own inventory is readable only from the private side, and a unit that
  touches EE behaviour is verified on a `just ee-dev` checkout (ADR-0248).
- A seam change is a public release first and a private bump second: the
  cross-repository wiring is the price of the boundary, and
  `scripts/ee-consumed-api.mjs` pins the names the private side is written
  against.
- The module's vocabulary stays out of the core
  (`scripts/ee-vocabulary-guard.mjs`, ADR-0132).
