# 0036 — Self-host distribution: two-track containers

Status: Accepted (2026-06-24; revised in place 2026-12-25 — core publishes no
container image, and Compose builds both; revised in place 2026-12-28 — the
guides name no release)

## Context

matchwire is AGPLv3 open-core and must be one-command self-hostable. We want the
managed deployment and the self-host distribution to be built from the **same
Dockerfiles**, so a bug fixed in the core is fixed in both and there is no
"managed-only" build path to drift. What the two tracks share is the build
definition, not the image: the managed image additionally carries the
Enterprise Edition, which the community distribution never contains
(ADR-0249).

## Decision

**Build from Dockerfiles on both tracks.** Managed production (Railway,
ADR-0028/0047) and the self-host distribution build the **same multi-stage
Dockerfiles** (the React Router 7 / Vite server build for the web image). The
self-host track adds **Docker Compose** for one-command bring-up, which builds
the community-edition images — no Enterprise Edition argument — on the
operator's machine; managed builds the same Dockerfiles on Railway with the two
Enterprise Edition build arguments, which install `@matchwire/ee` inside the
Dockerfile's `ee-install` stage (ADR-0249). Build-time env is declared once per
concern to avoid double-maintenance: the web image's build args have a single source in `docker/Dockerfile` (`ARG`), supplied by Railway
service variables (managed) or Compose (self-host); the turbo-cached CI lane
declares the same build-output-affecting variables in `apps/web/turbo.json` so
they enter the build hash.

**Core publishes no container image** (decided 2026-12-25). A release is the
source and its npm packages. The project hands out the Dockerfiles and does not
take on distributing the third-party components that a built image bundles. No
workflow pushes an image. The images that earlier releases pushed to ghcr.io
are outside this decision.

`docker/compose.yaml` therefore names two local images, `matchwire-web` and
`matchwire-backend`, tagged with the release of the checkout (ADR-0192). Each of
their services sets `pull_policy: never`: without it Compose asks a registry for
those names before it builds, and the project publishes nothing under them.
Compose builds an image that is missing and keeps one that exists, so a restart
builds nothing and a new release, with its new tag, is built. `migrate` alone carries the backend's
`build:`, because `backend` and `worker` run the same image and wait for it: the
image is built once, and starting either of them alone builds it too. The web
service passes the public web origin to its build, which the form-origin check
reads at build time.

No built image carries a list of its components. Until 2026-12-25 the build wrote
one into `/app/THIRD-PARTY-NOTICES`, for a person who received only an image, and
`docker.yml` checked it against the image. Nobody receives an image from the
project any more, so the list, its script and its check went with publishing.

**Neither the web image nor the backend image holds the Sentry CLI or the
Sentry build plugin.** The hosted web build uses both while the image is built,
and no program in either finished image loads them. In the Dockerfile of each of
the two images, the step that removes the `@sentry/cli` packages also removes
`@sentry/vite-plugin`, `@sentry/rollup-plugin`, `@sentry/bundler-plugin-core`
and `@sentry/babel-plugin-component-annotate`. The manifest of each of the four
declares MIT, and the licence file of each is headed MIT and holds the BSD
3-Clause conditions, so the two images do not carry them. The same step then
searches the tree the runner takes for a copy or a link of one of the four and
fails the build when it finds one. The server entry points of `@sentry/react-router` name
the plugin, so the build blanks those lines and loads both entry points before
it goes on.

**The guides name no release** (decided 2026-12-28). The self-hosting guide,
`docker/README.md` and `docs/development/README.md` told the reader to clone
one named release for eight days while 144 releases followed it, and no
document said who raises that name or when. The manuals and the two READMEs are now
written for the newest release. Their commands ask GitHub for the newest
release tag when the reader runs them, keep it in the shell variable
`release_tag` and clone that tag. No person checks a release before the guides
send readers to it. Every change in a release has already passed the test that
compares the screen words quoted in the role guide with the app's catalogs in
four languages, the end-to-end tests of both roles and the migrations.

The tag alone is enough for what the guides' commands fetch by it. The source
is the tag itself. `docker/compose.yaml` builds both images from the checkout
and names them with the version that the release commit carries, so nothing is
pulled under the tag. The libraries are the exception: `publish.yml` starts on
the tag and sends them to GitHub Packages afterwards. On the three releases of
2026-12-28 that were measured, the libraries were there about two minutes after
the tag, and the 300 newest runs on a tag all passed. For that time a request
for the library at the tag's version finds nothing. The library check in the
guide therefore reads the newest published version and names no version.

## Alternatives considered

For the release that the guides take:

- **A scheduled agent run that raises the named release each week**, after
  walking both roles in a browser: it leaves up to a week of fixes out, costs a
  walk at each raise and needs a text in four languages each time.
- **The release stamps its number into the guides**, as it stamps
  `docker/compose.yaml`: the release pull request is approved only when every
  changed line carries the mark `x-release-please-version`. MDX has no comment
  that the llms generator admits, so the mark would show in the commands, and
  four pages and `llms-full.txt` would change at every release.
- **A check that turns red when the named release is old**: it makes an
  unrelated pull request red because time passed.
- **The release that GitHub marks as latest**, in place of the newest tag:
  release-please creates the GitHub Release together with the tag, before the
  libraries are published, so it names the same release at the same moment,
  and reading it needs the GitHub CLI or an API token where Git alone reads
  the tags.
- **The release that production runs**: the `production` branch moves to a tag
  before its smoke test, and core keeps no marker of a release that passed it.

For the containers:

- **Platform-native managed build, Dockerfile only for self-host**: gives the
  managed track a build path the self-hoster can't reproduce, forking the two
  and letting them drift — the opposite of the shared-Dockerfile goal.
- **No self-host containers (managed build only)**: breaks the open-core /
  one-command self-host promise.
- **Publishing prebuilt community images on ghcr.io**, as this record decided
  until 2026-12-25: the quickest start for an operator, and it has the project hand
  out every third-party component that the images bundle. The cost of building instead
  falls on the operator: `docker/README.md` states the memory, disk and time that
  a build took.
- **`pull_policy: build`**: it rebuilds on every `up`, so a restart would wait for
  the builder.
- **A `build:` block on each of the three backend services**: Compose runs the
  build once and exports the image three times.
- **Keeping the four Sentry build plugin packages and waiting for their
  publisher to settle the terms**: no date is known, and nothing in the image
  needs them.
- **A test that reads the Dockerfiles for the removal**: a check of a
  configuration file's text (ADR-0264). The build step's own search runs in
  every image build and reads the tree that the runner takes.

## Consequences

- Managed and self-host build the same Dockerfiles: an operator's images are
  the community edition, and the managed image is that build with the
  Enterprise Edition added (ADR-0249); self-hosters get a one-command Compose
  stack.
- A first start and every upgrade wait for a build, and a machine that cannot
  hold the build needs another one to build on.
- After a change of the public web origin the operator rebuilds the web image.
- A return to published images needs a decision on what the images say about
  their components.
- The newest tag is not a release that a person walked through the guide. The
  trial commands were walked once as written when this was decided, on
  v61.1.0: a fresh clone, a new database and both seeded accounts in a
  browser.
- A release whose production deploy fails stays the newest tag until the
  next release, so the guides' commands take it while the docs host still
  shows the guide of the release before it.
- A reader can meet a tag that is minutes newer than the page that the docs
  host shows: on the releases of 2026-12-28 the production deploy finished
  about eight minutes after the tag.
- No check runs the trial commands in order from a fresh clone yet.
- The rule that the guides name no release ends when core publishes a guide
  per release or keeps a support branch. Whoever edits the guides reads it in
  `docs/rules/readmes-and-llms.md`.
- One build path (Dockerfiles) shared across tracks; build-time env is named
  in exactly two places — the Dockerfile `ARG` list and the
  `apps/web/turbo.json` declaration (drift-guarded by
  `scripts/turbo-env-decl.test.mjs`).
