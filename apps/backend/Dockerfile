# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Self-host / Railway image for matchwire's backend (apps/backend). One image runs
# both the HTTP server and the worker (ADR-0048); the Railway service overrides the
# start command (server vs worker). Build from the repo root:
#   docker build -f apps/backend/Dockerfile -t matchwire-backend .

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS base
RUN corepack enable
WORKDIR /app

# --- Install the frozen tree ---
FROM base AS deps
# The adjacent Dockerfile.dockerignore limits COPY to the files that
# scripts/image-inputs.mjs lists for this image.
COPY . .
# --ignore-scripts skips the root `prepare` (lefthook install needs git), and
# every package's install script with it: this stage runs pnpm's install and no
# code of the tree or of a dependency. Nothing else belongs here. The
# `ee-install` stage below starts with this stage's files, so a file that a
# build tool wrote here would be on disk when the registry token's RUN starts
# node and pnpm. This stage declares no ARG: nothing a deployment passes
# reaches the frozen install.
RUN pnpm install --frozen-lockfile --ignore-scripts

# --- Install the Enterprise Edition: the one stage that sees the registry token ---
FROM deps AS ee-install
# The Enterprise Edition arrives as two build arguments (ADR-0249). A non-empty
# MW_EE_VERSION is an exact published version of @matchwire/ee on GitHub Packages:
# it is written into this app's manifest and installed on top of the frozen tree.
# MW_EE_REGISTRY_TOKEN is declared in this stage and in no other, and this
# stage's one RUN runs pnpm's install with --ignore-scripts and nothing else: no
# build tool, no plugin and no package script runs where the token is in the
# environment — pnpm and Node themselves are what remains. An ARG cannot be
# withdrawn inside its stage and a stage that continues this one with FROM
# inherits it, so the `build` stage below starts from `base` and takes this
# stage's files alone. A changed argument re-runs this install and the `build`
# stage after it: the peers' build and the app's build. The user-level .npmrc is the carrier of the registry and the
# token, nothing else: it names the scope's registry and the token VARIABLE —
# pnpm expands it, the shell never does, so the value is on no command line —
# and the file is removed in the same RUN; $HOME is outside /app, so no COPY of
# /app can carry it either. No pnpm setting rides in it: pnpm 11 reads settings
# from pnpm-workspace.yaml alone, and that file — the age-policy exclusion for
# @matchwire/ee among them — is the same one the `build` stage and the runner
# read, so the workspace state the install writes matches what the peers' build
# (the `pnpm exec` in the `build` stage, the first pnpm after this install) and
# the runner's pre-deploy (`pnpm run railway:predeploy`, the first pnpm as the
# non-root user) compare it with, and no install starts. Empty (the default)
# leaves this RUN a no-op and the image the community one. The image's manifest
# then names @matchwire/ee as a dependency; the tree never does
# (`pnpm ee-pin:check`), and the core still reaches the module only through
# MW_EE_MODULE at runtime (ADR-0037).
ARG MW_EE_VERSION=
ARG MW_EE_REGISTRY_TOKEN=
RUN if [ -n "$MW_EE_VERSION" ]; then \
      printf '%s\n' '@matchwire:registry=https://npm.pkg.github.com' '//npm.pkg.github.com/:_authToken=${MW_EE_REGISTRY_TOKEN}' > "$HOME/.npmrc" \
      && node -e 'const fs = require("node:fs"); const v = process.env.MW_EE_VERSION; if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) { console.error(`MW_EE_VERSION must be an exact version, not a range or a dist-tag: ${JSON.stringify(v)}`); process.exit(1); } const f = "apps/backend/package.json"; const m = JSON.parse(fs.readFileSync(f, "utf8")); m.dependencies["@matchwire/ee"] = v; fs.writeFileSync(f, `${JSON.stringify(m, null, 2)}\n`);' \
      && pnpm install --no-frozen-lockfile --ignore-scripts \
      && rm "$HOME/.npmrc"; \
    fi

# --- Build what the installed Enterprise Edition imports, then the app ---
FROM base AS build
# The installed tree, as files: the `ee-install` stage's /app, and the pnpm that
# `corepack enable` in `base` only left a shim for (the frozen install downloaded
# it into root's corepack cache; the runner stage takes it from here). Nothing
# else of that stage arrives — not its ARGs, not its environment, not its $HOME.
COPY --from=ee-install /app /app
COPY --from=ee-install /root/.cache/node/corepack /root/.cache/node/corepack
# The version is not a secret: an EE build builds the workspace packages the
# installed package names as peers. The installed dist is loaded at runtime
# through MW_EE_MODULE and imports its peers' dists, so the set comes from the
# installed manifest (scripts/ee-peer-build-filters.mjs: its `packages/*`
# peers, in the EE's order — the app is built by the RUN after it) and this
# file never spells the private package's imports. Today the backend's closure
# holds every one of them, so the app's build below builds the same packages
# again (CI measures no turbo cache hit there); the day the EE names a peer
# outside the closure, this is the line that builds it.
# That `pnpm exec` is the first pnpm after the EE install: pnpm verifies the
# workspace state against pnpm-workspace.yaml before running the binary — and,
# the COPY above having rounded the lockfile's mtime to the second, the raw
# manifests against the lockfile — and the two agree (ADR-0249). The token is
# not declared here, and neither ARG is declared in the runner stage: the final
# image's history and environment never see them.
ARG MW_EE_VERSION=
RUN if [ -n "$MW_EE_VERSION" ]; then \
      peers="$(node scripts/ee-peer-build-filters.mjs apps/backend)" \
      && { [ -z "$peers" ] || pnpm exec turbo run build $peers; }; \
    fi
# The app is built here, in a stage that takes the installed tree as files and
# never sees the token, and not in `deps`. turbo builds @matchwire/backend
# together with its workspace deps (schema/db/rag/mcp/jobs). The tree carries
# no EE package to build; the module is read from MW_EE_MODULE (ADR-0037),
# which the deployments point at the installed package. In the community build
# this is the first pnpm of the stage, and in an EE build the second.
RUN pnpm exec turbo run build --filter=@matchwire/backend
# Remove the build-only Sentry CLI and the four Sentry build plugin packages
# before the runner copies /app: nothing in the image loads them. pnpm also
# leaves links and shims inside the packages that depend on them. The last
# command searches /app for a store entry or a link of one of the four and
# fails the build on any.
RUN set -o pipefail \
    && rm -rf node_modules/.pnpm/@sentry+cli@* node_modules/.pnpm/@sentry+cli-*@* \
        node_modules/.pnpm/@sentry+vite-plugin@* node_modules/.pnpm/@sentry+rollup-plugin@* \
        node_modules/.pnpm/@sentry+bundler-plugin-core@* \
        node_modules/.pnpm/@sentry+babel-plugin-component-annotate@* \
    && find . \( -path '*/node_modules/@sentry/cli' -o -path '*/node_modules/@sentry/cli-*' \
        -o -path '*/.bin/sentry-cli' \
        -o -path '*/node_modules/@sentry/vite-plugin' -o -path '*/node_modules/@sentry/rollup-plugin' \
        -o -path '*/node_modules/@sentry/bundler-plugin-core' \
        -o -path '*/node_modules/@sentry/babel-plugin-component-annotate' \) -print0 | xargs -0 rm -f \
    && left="$(find /app \( -path '*/@sentry/vite-plugin' -o -path '*/@sentry/rollup-plugin' \
        -o -path '*/@sentry/bundler-plugin-core' -o -path '*/@sentry/babel-plugin-component-annotate' \
        -o -name '@sentry+vite-plugin@*' -o -name '@sentry+rollup-plugin@*' \
        -o -name '@sentry+bundler-plugin-core@*' \
        -o -name '@sentry+babel-plugin-component-annotate@*' \))" \
    && if [ -n "$left" ]; then printf 'a Sentry build plugin package is still under /app:\n%s\n' "$left" >&2; exit 1; fi
# Both server entry points eagerly load the CLI through their Vite exports.
# Blank those lines to keep source map positions, then load both runtime APIs.
RUN cd node_modules/.pnpm \
    && sed -i -E '/\.\/vite\/|^exports\.(sentryReactRouter|sentryOnBuildEnd|makeConfigInjectorPlugin) = /s/.*//' \
        node_modules/@sentry/react-router/build/esm/index.server.js \
        node_modules/@sentry/react-router/build/cjs/index.server.js \
    && node -e 'require("@sentry/react-router"); import("@sentry/react-router")'

# --- Runtime (runs as the built-in non-root `node` user) ---
FROM base AS runner
ENV NODE_ENV=production
# Import-thumbnail rendering (ADR-0154): the worker screenshots candidate
# URLs with this image-bundled Chromium (+ Noto CJK so Japanese pages render
# legibly); playwright-core drives the binary at MW_CHROMIUM_PATH — no
# browser download at build or run time. Swapping to a debian base (if
# alpine Chromium proves unstable) stays confined to this Dockerfile: job
# code reads only the env var.
RUN apk add --no-cache chromium font-noto-cjk
ENV MW_CHROMIUM_PATH=/usr/bin/chromium-browser
# tsup externalizes deps, so the runtime needs the installed workspace (node_modules
# + each package's dist). The start command invokes node directly (not pnpm), so
# the process is node itself, matching docker/Dockerfile. The default is the HTTP server;
# the Railway worker service overrides the start command with dist/worker.js (ADR-0048).
# Sentry loads via explicit --import on each start command, NOT a blanket image
# NODE_OPTIONS: Railway preDeploy (`pnpm db:migrate`) runs Node with a
# different CWD and a blanket relative --import would break it. --enable-source-maps
# de-minifies stack traces from tsup's in-image dist/*.js.map.
# MW_EE_MODULE is never baked here: the deployment's variables name the installed
# module (/app/apps/backend/node_modules/@matchwire/ee/dist/index.js) for an EE
# build, and an argument-less image boots community without it.
COPY --from=build --chown=node:node /app ./
# The image is also where an operator runs the documented
# `pnpm --filter @matchwire/<package> <script>` lines, and where the pre-deploy
# and the self-host `migrate` run `pnpm run` (ADR-0048). `corepack enable` in
# `base` leaves only shims: the pnpm they start was downloaded by the frozen
# install into root's corepack cache, which the build stage carries as a file
# and this stage does not inherit, so without these two lines
# every pnpm here would fetch itself from npm first — and stop to ask before
# doing so whenever a terminal is attached. The build stage's cache is the
# pnpm that root `package.json`'s `packageManager` named, so no version is
# spelled here. It lands in corepack's default place for each of the two users
# a shell can open as (the image's `node`, a platform console's `root`) rather
# than behind COREPACK_HOME: the default needs no environment variable to
# reach the shell.
COPY --from=build /root/.cache/node/corepack /root/.cache/node/corepack
COPY --from=build --chown=node:node /root/.cache/node/corepack /home/node/.cache/node/corepack
USER node
CMD ["node", "--import", "./apps/backend/instrument.mjs", "--enable-source-maps", "apps/backend/dist/server.js"]
