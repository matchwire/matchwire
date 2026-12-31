# 0249 — Production's Enterprise Edition arrives as two build arguments: the version installs @matchwire/ee from the registry inside a stage that runs the install alone, and the token never leaves that stage

Status: Accepted (2026-10-15; amended 2026-10-16 — the first pnpm after the EE install; the installed package's peers are built and the tree's own EE is not; 2026-12-14 — the token's stage runs the install alone; 2026-12-20 — the stages that the token's stage continues run the frozen install alone, and the backend's app is built in `build`; 2026-12-20 — in `deploy-prod.yml` no dependency code runs on the runner before a step that holds the token; 2026-12-20 — `docker.yml`'s `ee` job runs on `main` in the `ee-build` environment and on no pull request; 2026-12-20 — `deploy-prod.yml`'s jobs that read the token run in the `prod-deploy` environment)

## Context

Production is built by Railway from this repository's `production` branch with
the same two Dockerfiles the self-host path uses (ADR-0035, ADR-0036). The
Enterprise Edition is one npm package in the private repository, published to
the org-private GitHub Packages registry on every release tag, and the public
app reaches it only at runtime through `MW_EE_MODULE` (ADR-0037). Locally it is
a packed tarball installed with `file:` (ADR-0248). Production needed a way to
put a published version of that package into the two images without the public
tree ever naming it, and without a registry token surviving into an image that
anyone with pull access can read layer by layer. The alternative — the private
repository deploying production from a submodule — would have copied the
release gate, the migration job, the promotion and the smoke, and was
withdrawn.

What was measured before the decision:

- A manifest line `"@matchwire/ee": "<version>"` in `apps/web` resolves to the
  registry, not to the same-named workspace package still in the tree: pnpm
  went to `npm.pkg.github.com` and answered 401 without a token. Reading needs
  a token as much as publishing does.
- `pnpm add` under `catalogMode: strict` rewrites the manifest to `catalog:`
  and the catalog to the version; writing the line directly and running
  `pnpm install --no-frozen-lockfile` adds exactly one package on top of the
  frozen tree, the way `just ee-dev` does.
- The workflow's own `GITHUB_TOKEN` cannot read the package: a GitHub Packages
  npm package inherits its source repository's permissions, and
  `@matchwire/ee` is published from the private repository. The mirror image is
  recorded there — its publish smoke cannot read this repository's packages
  with its job token either. Until a person grants the package Actions access
  from this repository, the only reader is a `read:packages` token placed as a
  secret, so the design takes that one path and no fallback.
- Railway passes service variables into a Dockerfile build only through
  declared `ARG`s, sealed variables included, and a `RUN` that can see an ARG
  records `|n NAME=value` in that stage's layer history. `--mount=type=secret`
  is not offered: `docs.railway.com/builds/dockerfiles`, read again on
  2026-12-14, documents the declared `ARG` as the one way a variable reaches a
  build and, of BuildKit's mounts, the cache mount alone. Writing the
  registry's `.npmrc` under `$HOME` (outside the `/app` a later stage copies)
  and removing it in the same `RUN` keeps the file out of every later stage.
  pnpm expands `${VAR}` in a user-level `.npmrc` only, so the file names the
  variable and the shell never expands it onto a command line.
- A declared `ARG` is in the environment of every `RUN` after it in its stage
  and cannot be withdrawn there. Across stages it follows `FROM` and nothing
  else (Docker 29.6.1, a three-stage image built with a marker value): a stage
  that continues the declaring stage with `FROM` has the value in its
  environment; a stage that starts from another base and takes the declaring
  stage's files with `COPY --from` does not, and the final image's history
  holds neither the value nor the name.
- The token's reach is what a dependency update's code can read. The images'
  builds run a build tool and its plugins (`turbo`, `tsup`, the web build) —
  code that an update pull request changes — and an EE build runs them in the
  same image build that is handed the real token: run 49011792444, on a
  Renovate branch, built both EE images with it. ADR-0209 keeps a secret out of any
  step where a dependency's code runs, so the token's stage may run pnpm's
  install with `--ignore-scripts` and nothing else. The same holds one level
  up: an action is a dependency too, so in the workflow the token belongs to
  the `env` of the steps that read it, never to a job's.
- The token's `RUN` runs what it finds on disk. `ee-install` starts `FROM deps`,
  and a stage that starts `FROM` another stage starts with that stage's files.
  Measured on 2026-12-19 with Docker 29.6.1 and pnpm 11.25.0, in a scratch
  image of the same shape and with a marker in place of the token: `deps` ran
  `pnpm install --ignore-scripts` and then a build script that wrote
  `/app/.pnpmfile.cjs`; `ee-install` declared the argument and ran
  `pnpm install --no-frozen-lockfile --ignore-scripts`; its build log printed
  the planted file's line with the marker's value. pnpm loads the workspace's
  `.pnpmfile.cjs` on an install, and `--ignore-scripts` does not stop that.
  The same two stages without the build script printed no such line. Until
  2026-12-20 the backend image's `deps` stage ran the app's build after the
  frozen install, so the code that a build runs could leave such a file for
  the token's `RUN`. A stage that `ee-install` continues may therefore run
  the frozen install without scripts and nothing else.
- The steps of a workflow job are to each other what those stages are: they
  run one after another on one runner, with one working tree, one home
  directory and one `PATH`. Measured on 2026-12-19 with pnpm 11.25.0, between
  two commands in one directory: a one-package workspace depended on a
  package whose `postinstall` writes `.pnpmfile.cjs` into the workspace root,
  and the workspace allowed its build. `pnpm install --frozen-lockfile` ran
  first; then `pnpm install --no-frozen-lockfile --ignore-scripts`, with a
  marker in `MW_EE_REGISTRY_TOKEN`, printed the planted file's line with the
  marker's value. With `--ignore-scripts` on the first command no file was
  written and no such line was printed. Until #7867, `deploy-prod.yml` ran
  the frozen install with install scripts before the EE install in
  `rc-verify` and in `migrate`, and in `rc-verify` it ran the build of
  `@matchwire/db` and the migrate before the two image builds, whose
  `docker build` reads the Dockerfile and the build context from the same
  tree. Not measured on a GitHub runner: no pull request runs that workflow,
  and a run of it reaches production.
- Nothing after the frozen install in those two jobs needs an install script.
  Measured on 2026-12-19 on macOS and on 2026-12-20 on Debian 12 with glibc
  and Node 22, in a fresh clone:
  `pnpm install --frozen-lockfile --ignore-scripts`, the build of
  `@matchwire/db`, `node scripts/db-migrate.mjs --plan` and
  `pnpm run db:migrate` against an empty database all exit 0. Both app images
  have always installed that way.
- `--config.strict-peer-dependencies=true` on that install is red for reasons
  unrelated to the EE: the tree already carries unmet peers (`better-call`,
  `better-auth`, `@opentelemetry/core`), and the EE's `@matchwire/mcp` and
  `@matchwire/web` peers — rewritten to `*` by the overrides — are not
  dependencies of the importer and reach the package through the hoist. The
  non-strict install exits 0 with pnpm's usual peer warning. The overrides
  decide what the peers resolve to (ADR-0248); strict peers are not a second
  net here.
- The root migrate's `ee-installed` arm needs `@matchwire/db`'s dist, which a
  bare `pnpm install --frozen-lockfile` does not build.
- A pull request's image verification has no database. What it can measure
  inside the image is which edition the loader answers and whether the web
  server bundle states the EE web build fact; the DB-connected boot and the
  health endpoints' `edition` are the release gate's.
- `@matchwire/ee@1.1.0` is the first published version whose `./web` entrance
  resolves from the packed copy (`src/` is in the tarball); 1.0.0 fails the web
  build.

What the first EE images measured after the decision (pnpm 11.25.0):

- pnpm 11 reads no setting from `.npmrc`: a `node-linker` or an age line
  written there leaves the workspace state at the defaults (`isolated`,
  24 hours), while the same two lines in `pnpm-workspace.yaml` take effect.
  The file carries the registry and the authentication lines only, so an age
  setting the first design wrote beside them did nothing, and the EE image's
  state held the default age.
- The age policy admits a young exact pin without the strict mode — the
  version was published 18 hours before the build — but APPENDS
  `@matchwire/ee@<version>` to `minimumReleaseAgeExclude` in the image's
  `pnpm-workspace.yaml`, after it has written the workspace state. The next
  `pnpm run` or `pnpm exec` compares the state with the file
  (`verify-deps-before-run`, default `install`), reads the exclusion as a
  changed setting and starts an install. In the backend image that pnpm is
  the runner stage's Railway pre-deploy (`pnpm run railway:predeploy`) as the
  non-root user: `/app` is root-owned (the base stage's `WORKDIR`;
  `--chown` reaches the copied contents only), the install's temp file is
  refused with `EACCES`, exit 243. In the web image it is the build stage's
  own `pnpm --filter … build`, as root with the `.npmrc` already removed:
  the install needs the registry's publish times for the policy and dies
  with a 401. The worker and the two servers start `node` directly and never
  meet it.
- The runner stage's `COPY --from=build` rounds mtimes to the second, and
  pnpm reads a lockfile whose mtime lacks milliseconds as "mtime + 1 s" when
  it asks whether the lockfile is newer than the state: the lockfile the EE
  install rewrote and the state written in the same second then compare as
  "possibly newer", and the deep check runs — the RAW manifests against the
  lockfile's importers, no override and no catalog applied. The root
  manifest's `"@xmldom/xmldom": "catalog:"` had no catalog entry; the install
  resolved it through the override to `^0.8.15` and recorded that as the
  importer's specifier, so the deep check read the two apart and started an
  install. Whether the deep check runs in the runner depends on which second
  the install landed in; in a checkout the lockfile keeps its milliseconds
  and the check never runs there, which is why a `touch pnpm-lock.yaml`
  followed by `pnpm run` reproduces it locally.
- The deep check also runs in a checkout whenever the lockfile is updated
  after the state (a pull, a Renovate merge): in the default mode it repairs
  silently with a `pnpm install`, which is why nobody had seen it.

Dropping the tree's own `@matchwire/ee` from the build filters showed that
no deployed image loads the `packages/ee/dist` the filters built —
every `MW_EE_MODULE` points at the installed package — but the web filter's
`...` was also the only path that built `@matchwire/mcp` into the web image
(turbo's dry run: 17 tasks with the EE filter, 15 without, the difference
`@matchwire/ee#build` and `@matchwire/mcp#build`; the backend's closure holds
all of them). The installed `dist/index.js` imports the dists of
`@matchwire/db`, `edition`, `mail`, `mcp`, `rag` and `schema`, so a web EE
image built from the app filter alone boots into `ERR_MODULE_NOT_FOUND` for
`@matchwire/mcp/dist/index.js`. Building the `packages/*` the installed
manifest names as peers — `pnpm exec turbo run build` with one
`--filter=<peer>...` per peer, derived in the image by
`scripts/ee-peer-build-filters.mjs` right after the install — boots `ee` in
both images with the same probes, costs the web EE build about a minute (the
peers are built again by the web build `RUN`, whose `pnpm --filter … build`
calls each package's `tsup` directly and reads no turbo cache) plus the turbo
cache that run writes under `/app/.turbo` and the runner copies (3.9 MB; the
web EE image measured 4.97 GB against the argument-less 4.95 GB, the package
itself included), and leaves no
`/app/packages/ee/dist` in any of the four images; the argument-less images
are unchanged.

## Decision

- **Both Dockerfiles take `ARG MW_EE_REGISTRY_TOKEN=` in one stage,
  `ee-install`, whose single `RUN` is the install, and nowhere else; the
  stages that build take that stage's files, never the stage.** Each file is
  `base`, then three stages and the runner. `deps` (`FROM base`) copies the
  tree and runs the frozen install with `--ignore-scripts`, and nothing else,
  in both images: no build tool, no package script and no `COPY --from`, and
  it declares no ARG. `base` enables corepack and sets the working directory.
  `ee-install` starts with the files of those two stages, so nothing that
  runs code of the tree or of a dependency belongs in them; a build belongs
  in a stage that takes the files with `COPY --from`. `ee-install`
  (`FROM deps`) declares
  `ARG MW_EE_VERSION=` and the token. A non-empty version is an exact
  published version (a range or a dist-tag is refused — a channel is not a
  pin, ADR-0040); the `RUN` writes a user-level `.npmrc` of exactly two
  lines — the scope's registry and the token variable; the file is the
  carrier of the registry and the token, and no pnpm setting rides in it —
  writes the version into that app's manifest (`apps/web` in the web image,
  `apps/backend` in the backend image), runs
  `pnpm install --no-frozen-lockfile --ignore-scripts`, and removes the
  `.npmrc`; it runs no build tool and no package script — pnpm and Node
  themselves are what remains there. `build`
  (`FROM base`, never `FROM ee-install` — that would inherit the token)
  takes `/app` and root's corepack cache from `ee-install` with
  `COPY --from`, declares `ARG MW_EE_VERSION=` again (the version is not a
  secret) and builds the workspace packages the installed package names as
  peers (`scripts/ee-peer-build-filters.mjs` derives one `--filter=<peer>...`
  per `packages/*` peer from the installed manifest). The app itself is built
  by its own line after the peers, in this stage, in both images: the web
  build `RUN`, and the backend's
  `pnpm exec turbo run build --filter=@matchwire/backend`. The web
  image's other build arguments are declared in `build`, and its
  web build is then given
  `MW_EE_WEB_MODULE=/app/apps/web/node_modules/@matchwire/ee/web/index.mjs`.
  No build filter names the tree's own `@matchwire/ee`: no image loads
  `packages/ee/dist` (ADR-0037 reads the module from `MW_EE_MODULE`), and
  `docker.yml`'s boot probes are red when it is in an image. An empty version
  leaves both `RUN`s no-ops and the image the community one. `deploy-prod.yml`'s
  two installs write the same two lines. `scripts/deploy-ee-args.test.mjs`
  pins the shape stage by stage: the token's name in `ee-install` alone, that
  stage's one `RUN` free of any build, no stage that starts `FROM` it, the
  peers' build after the `COPY --from`, and the backend's app build after the
  peers. For both files it also walks from `ee-install` to the image the file
  starts from, one `FROM` at a time, and compares every instruction of each
  stage on the way with what `deps` and `base` may hold, so a build, a second `RUN` or a
  `COPY --from` that comes back into `deps` or `base` is red.
- **The tree keeps the first pnpm after the EE install from installing.**
  pnpm's settings come from `pnpm-workspace.yaml`, which the `ee-install`
  stage, the `build` stage and the runner read as the same file, so the workspace state the install writes
  equals what the pre-deploy compares it with as long as nothing rewrites the
  file between the two. Two rules make that hold:
  `minimumReleaseAgeExclude` names `@matchwire/ee` — the one package an
  operator installs as a young exact pin; the age itself stays pnpm's
  default, because naming it turns the strict form on and a young version
  would be refused — so the install appends nothing; and every importer's
  direct-dependency specifier equals the lockfile importer's specifier, which
  rules out a `catalog:` that only an override resolves (the root names
  `@xmldom/xmldom`'s override range directly). `scripts/deploy-ee-args.test.mjs`
  pins both over the whole tree, and `pnpm ee-pin:check` keeps reading the
  exclusion as policy, not as a dependency.
- **The `runner` stage declares no ARG and bakes no `MW_EE_MODULE`.** The
  deployment's variables name the installed module —
  `/app/apps/<app>/node_modules/@matchwire/ee/dist/index.js` — for an EE
  build; an argument-less image boots community without it, and a web build
  made with the EE routes refuses to start as community (ADR-0037).
- **`docker.yml` verifies four things, three on a pull request and the fourth
  on `main`.** On every pull request whose diff
  reaches that image by the table its context is built from
  (`scripts/image-inputs.mjs`, so a web-only change runs nothing on the
  backend image), the release PR excepted (ADR-0041): the loaded
  argument-less app images answer `community` from the loader and the web
  bundle states no EE web build fact; the argument-less backend image's
  pre-deploy `pnpm run db:migrate --plan` passes as the image's user with the
  verification in `error` mode and the lockfile touched (so the deep check
  runs every time instead of on the runner's second-rounded mtimes), its plan
  holding the core arm and no installed EE; a build given an empty version
  and a per-run canary token leaves nothing of the value or of the argument's
  name in the final image's layer history, `Config.Env`, `.npmrc` locations
  or the install's records (`scripts/check-image-residue.mjs`, the needle
  through the environment). On a push to `main`, for each app image the push
  reaches by the same table, the `ee` job runs in the `ee-build` environment
  and no pull request starts it (ADR-0209). With the `MW_EE_VERSION` variable (or the
  `ee_version` dispatch input) and that environment's `MW_EE_REGISTRY_TOKEN` secret: the EE
  build answers `ee` for the installed module, the web bundle states the
  fact, the backend image's same pre-deploy probe passes with the
  `ee-installed` arm in its plan, and the real token is the residue needle;
  without them the job skips with a notice and a summary line, never red,
  never falling back to `GITHUB_TOKEN`. The secret is in the `env` of the
  three steps that read it — the skip, the build and the residue check — and
  of no job: the checkout and the builder's setup never see it. The web image needs no pre-deploy
  probe: its pnpm after the EE install are the `build` stage's two `RUN`s, the
  peers' build and the web build, so the build itself is the measurement. A
  manual run starts all four, and the environment refuses the fourth on a
  branch other than `main`. A version tag starts none of them: the
  pull requests that reached the images already ran the three, and the push
  to `main` that carried the tagged commit started the fourth
  (ADR-0035). No job of the workflow may write a package or ask for an OIDC
  token; every one holds `contents: read` alone.
- **`deploy-prod.yml` reads the same variable and secret.** `rc-verify` and
  `migrate` install the release's EE into `apps/backend` and build
  `@matchwire/db` before the root `db:migrate`, so the `ee-installed` arm
  applies the EE journal; `rc-verify` builds both images with the arguments,
  boots them with `MW_EE_MODULE` and checks `edition` with
  `scripts/check-app-edition.mjs`, on every tag and every manual run
  (ADR-0035); `smoke` compares production's `edition`
  with the variable's presence. A version without a token is an error, never a
  silent community release. The secret is in no job's `env`: it is named in
  the `env` of the steps that use it — the refusal, the install and
  `rc-verify`'s two image builds — and the install step ends when it removes
  the `.npmrc`, so the build of `@matchwire/db` and the check that the plan
  names the `ee-installed` arm run in the next step, which is handed no token
  (ADR-0209). No dependency code runs on the runner before one of those steps
  either. `rc-verify` runs, in this order: the ref refusal, the checkout, the
  toolchain setup, the token refusal, the two image builds, the frozen
  install, the EE install, the build of `@matchwire/db` with the
  confirmation, the migrate of the ephemeral database, the boots and the
  edition check. The images are built first, from the checkout, so no step
  restores the tree for them; the code their builds run stays inside the
  build's containers. `migrate` runs the checkout, the toolchain setup, the
  toolchain sanity, the token refusal, the frozen install and the EE install
  before anything else. Both frozen installs carry `--ignore-scripts`, and no
  later step of either job needs an install script. The same test walks every
  step before the last token-holding step of each job: each is a
  token-holding step, `actions/checkout` or `jdx/mise-action` as written, or
  a `run:` step that is line for line the ref refusal, the toolchain sanity
  or the frozen install without scripts. A dispatch on the `production` branch may name the
  version in an `ee_version` input, which `rc-verify` and `migrate` read
  before the variable: that is how a version's journal reaches production
  before the variable and the services' build argument move to it (ADR-0035).
  `smoke` keeps reading the variable — it compares presence, not the version.

## Alternatives considered

- **The private repository deploys production** (a copy of `deploy-prod.yml`
  over the submodule) — the whole release path duplicated for one install
  line; withdrawn by the maintainer.
- **`--mount=type=secret`** — the right tool on a BuildKit the operator
  controls: the token would be in no stage's environment or history.
  Railway's Dockerfile builds offer ARGs only, and keeping the ARG for
  Railway beside a mount for CI gives one Dockerfile two entrances for the
  token while Railway's — the build a merged update reaches within minutes —
  stays as it was. The day Railway offers the mount, the `ee-install` stage's
  one `RUN` is all that changes.
- **A token stage that only fetches the EE tarball, installed in `build` with
  `file:`** — copies one file instead of `/app`, so it is faster; but the
  manifest line changes from a version to `file:`, and everything measured
  above about the first pnpm after the install would be measured again. The
  next candidate if copying `/app` ever stops fitting the jobs' time limits.
- **One stage, with `env -u MW_EE_REGISTRY_TOKEN` on each later command** —
  the smallest diff; every `RUN` added later would have to remember it, and
  an ARG cannot be withdrawn inside its stage.
- **Building in a stage that continues `ee-install` with `FROM`** — no copy
  of `/app`; the continuing stage inherits the token (measured above).
- **`pnpm rebuild` after the token's step in `deploy-prod.yml`** — runs the
  install scripts later instead of never; no step of `rc-verify` or
  `migrate` needs one (measured above), so it would run code for no consumer.
- **The EE install as the job's one install, without the frozen install** —
  loses the frozen check of the committed lockfile, which is what stops a
  release whose lockfile and manifests disagree.
- **The EE install in a job of its own** — `node_modules` would reach the job
  that migrates only as an artifact of the whole install.
- **`rc-verify`'s image builds after the EE install, with the manifest and
  the lockfile copied aside and put back around them** — keeps every token
  step ahead of the builds' containers, but adds two steps that move files,
  and a slip there builds the images from the wrong lockfile.
- **The image builds in a job of their own** — moves several hundred megabytes
  of images between jobs for the same result.
- **Cleaning the tree before each token step (`git clean`, `git checkout`,
  a fixed `PATH`)** — `git clean -fdx` removes the `node_modules` that the
  EE install needs, and none of them reaches the home directory or a process
  that an earlier step left running.
- **One job whose `permissions` follow the ref** — `permissions` takes no
  expression; a reusable workflow for the publishing half is one more file
  for the same result as a second job.
- **`GITHUB_TOKEN` with a fallback** — reads nothing until a person grants the
  package Actions access from this repository; until then a fallback only adds
  failure shapes. The day it is granted, the fallback is one line.
- **`pnpm add @matchwire/ee@<version>`** — writes `catalog:` into the manifests
  under strict catalog mode; harmless inside an image, but the hand-written
  line is what `just ee-dev` does and what the lockfile guard understands.
- **Postgres in `docker.yml` for a real boot per PR** — minutes on every image
  PR for what the release gate measures once per release with a database it
  already has.
- **Strict peer dependencies on the install** — red on the tree's own unmet
  peers and on peers the hoist supplies; measured above.
- **A project-level `.npmrc` under `/app` for the age setting** — pnpm 11
  reads no setting from it, and the residue check counts any `.npmrc` under
  `/app` as residue whatever it holds.
- **Switching `verify-deps-before-run` off in the runner** — hides the
  difference instead of removing it, leaves the web build stage red, and
  takes the community image's safety check with it.
- **A pre-deploy that calls `node scripts/db-migrate.mjs` instead of
  `pnpm run`** — the script itself spawns `pnpm --filter`, which verifies
  too; and the web build `RUN` is unchanged by it.
- **An age of zero, or the strict mode, in `pnpm-workspace.yaml`** — zero
  turns the supply-chain policy off for every dependency in every checkout;
  strict refuses the young EE version, the opposite of the need. The
  exclusion is one package wide.
- **The exclusion on the install's command line** — recorded in the state,
  absent from the file the runner reads: the same difference.
- **`@xmldom/xmldom` in the catalog with the override set to `catalog:`** —
  the lockfile importer still records the override's range, so the raw
  `catalog:` differs from it just the same; measured.
- **Aging the lockfile's mtime in the EE `RUN`** — keeps the deep check from
  running in the runner, leaves the manifest difference in the tree and lets
  every checkout's `pnpm run` keep repairing it silently.

## Consequences

- The image's `apps/<app>/package.json` and lockfile name `@matchwire/ee`; the
  tree never does, and `pnpm ee-pin:check` keeps reading the tree alone.
- The version is infrastructure's: an Actions variable for the workflows and a
  Railway service variable for the builds, with the token as a secret and a
  sealed variable. `docker.yml`'s `ee` job reads the token from the `ee-build`
  environment, and `deploy-prod.yml`'s `rc-verify` and `migrate` read it from
  the `prod-deploy` environment. The variable must be repository- or
  organization-scoped, so that jobs in both environments read one value: held by
  `ee-build` alone, it would read as empty in `deploy-prod.yml`, and the release
  would be community without the refusal step seeing it. Versions below 1.1.0
  fail the web build; the first real EE build is run by hand through
  `docker.yml`'s `ee_version` input once the values exist, so a red is not met
  on a release tag.
- The first DB-connected boot of a tagged release's EE image is
  `rc-verify`'s, on every tag. A module whose `register` cannot run in the
  backend image, or whose bundle the release refuses, fails there before
  production changes, and every release fails there until the variable
  names a version that boots. A manual run is accepted on the
  `production` branch alone, after Railway has booted that release; with the
  `ee_version` input it is the first boot of that edition version, before
  production's database or the variable moves (ADR-0035).
- A changed argument re-runs every `RUN` after its declaration, and a stage
  that copies from that stage re-runs when the copied files differ. The
  residue build in CI rebuilds the web bundle. In the backend image the
  frozen install comes before the ARGs and is reused. With a version, the
  peers' build and the app's build both run after the install: run
  50539589385, an EE build of the backend image on a pull request, measured
  50.0 s for the peers' build (15 tasks) and 48.6 s for the app's build (16
  tasks), and turbo reported no cache hit in the second, although the app's
  closure holds the peers. With an empty version and a new canary, the
  install is a no-op that leaves the same files: in run 50530821511, before
  the app's build moved, the backend's residue build re-ran that `RUN` in
  0.1 s and took every later layer from the cache.
- The backend's image jobs fit their limits after the app's build moved. Run
  50539589385 was the first build of the changed file, so the layers after
  the frozen install were not in the cache: `build (backend)` took 2 min 8 s
  and `residue (backend)` 2 min 12 s, each with one app build of about 50 s,
  and `ee (backend)` took 3 min 6 s, against limits of 10, 15 and 15 minutes.
  Run 50530821511, on an unchanged file with every layer of the argument-less
  build in the cache, took 31 s, 26 s and 2 min 11 s. No run has yet measured
  the changed file with its layers in the cache.
- What the token's `RUN` runs is pnpm and Node themselves and what the tree
  holds. A `.pnpmfile.cjs` at the tree's root, or a `pnpmfile` setting, would
  run in that `RUN`. The tree has neither and no check reads for them: one
  would arrive through a reviewed change to the tree, as a change to the
  Dockerfile would.
- Every build of either image, the argument-less ones included, copies `/app`
  once more than the runner's copy: the `build` stage's `COPY --from`.
- The same Dockerfiles serve dev and PR environments: a version variable
  placed there makes those builds EE too.
- The pnpm invocations a build or a deploy makes after an EE install are of
  exactly four kinds — the peers' build in the `build` stage (both images),
  then the app's build in that stage (the web image's build `RUN`, the
  backend image's `turbo` line), and after it, in the backend image alone,
  the Railway pre-deploy; the servers and the worker start `node`
  directly. The only other pnpm in an image is the line an operator types in
  the backend image by hand (ADR-0048). Every one of them runs pnpm's
  verification first, so a setting in `pnpm-workspace.yaml` that an install rewrites, or a
  direct dependency whose manifest specifier differs from the lockfile's,
  turns up as a red there before it turns up in a deployment; the tree tests
  and the argument-less image's `docker.yml` probe keep it in the pull request,
  and the Enterprise image's probe shows it on `main` after the merge.
- A Renovate bump of `@xmldom/xmldom` moves the root manifest and the override
  in one branch (one package, one branch); a bump of either alone is red in
  the tree test and in the community image's probe.
