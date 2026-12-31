# Container images

- An image reference's class is its blast radius, not its directory. What
  ships, or guards `main`, is pinned to a digest: the `FROM` lines, the
  `# syntax=` frontends, the database in `docker/compose.yaml` and the
  workflows' service containers. A reference of that class without a digest
  is wrong whatever is written beside it (ADR-0192).
- The development stack in `compose.yaml` takes a version tag, never `latest`
  and never no tag; a digest there is welcome and is never lowered to a tag
  (ADR-0192).
- No workflow pushes a container image. An operator builds both from the
  Dockerfiles with `docker/compose.yaml`, whose services for our own images set
  `pull_policy: never`, so Compose asks no registry for them (ADR-0036).
- Our own images in `docker/compose.yaml` default to the release they shipped
  with, `${MW_IMAGE_TAG:-<current release tag>}`, never to `latest`: Compose
  keeps a local image that exists, so with `latest` a newer checkout would
  start the old one. The release tooling moves that tag; prose does not
  carry it (ADR-0192).
- Renovate keeps the pins moving, and no check reads the tree's image
  references: when you add one, place it in one of the two classes above
  (ADR-0192).
- The Enterprise Edition reaches a production image only as build arguments.
  `MW_EE_VERSION`, an exact published version, installs `@matchwire/ee` from
  GitHub Packages; a build without arguments is the community image
  (ADR-0249).
- `MW_EE_REGISTRY_TOKEN` is declared in one stage, `ee-install`, whose single
  `RUN` is the install and nothing else. It reaches pnpm through a user-level
  `.npmrc` that the same `RUN` removes. The stages that build take that
  stage's files with `COPY --from` and never start `FROM` it, because a stage
  that continues it inherits the token, and a build runs code that a
  dependency update can change. The stages that `ee-install` continues hold
  the tree and the frozen install without scripts and nothing else, so a
  build belongs in a stage that takes the files with `COPY --from`. The
  runner stage declares neither argument (ADR-0249).
- `scripts/deploy-ee-args.test.mjs` fails on another shape of those stages,
  and `docker.yml` fails on any residue of the token in an image (ADR-0249).
- `SENTRY_AUTH_TOKEN` is declared in one stage of the web image,
  `sentry-upload`, whose single `RUN` runs the shell's builtins, `find` and
  `sentry-cli`, and nothing else: no Node, no pnpm, no package script. The `RUN`
  names the variable only as `${SENTRY_AUTH_TOKEN:+set}`, because a build log
  prints a `RUN` with its `ARG` references expanded. No stage starts `FROM`
  that stage, and the stage that builds the web app declares no secret
  (ADR-0274).
- What runs where the Sentry token is, the `sentry-cli` binary, comes from
  `sentry-inputs`, a stage that continues the frozen install, and never from a
  stage where a build tool or a package script ran: such code could replace
  it (ADR-0274).
- The web build's output reaches the runner stage through `sentry-upload`
  alone, whose `RUN` ends by removing every source map, so no build can skip
  the removal. `scripts/sentry-upload-stage.test.mjs` fails on another shape
  of those stages (ADR-0274).
