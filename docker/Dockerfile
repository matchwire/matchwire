# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Self-host image for matchwire's web app (apps/web), React Router 7 (Vite) SSR build.
# Railway builds this same image for its web service; this is also the one-command
# self-host path (ADR-0036, ADR-0047). Build from the repo root:
#   docker build -f docker/Dockerfile -t matchwire-web .

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS base
RUN corepack enable
WORKDIR /app

# --- Install the frozen tree ---
FROM base AS deps
# `.` is the files scripts/image-inputs.mjs lists for this image: the
# Dockerfile.dockerignore beside this file, generated from that table.
COPY . .
# --ignore-scripts skips the root `prepare` (lefthook install needs git). This
# stage declares no ARG: nothing a deployment passes reaches the frozen install.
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
# stage's files alone. The user-level .npmrc is the carrier of the registry and
# the token, nothing else: it names the scope's registry and the token VARIABLE
# — pnpm expands it, the shell never does, so the value is on no command line —
# and the file is removed in the same RUN; $HOME is outside /app, so no COPY of
# /app can carry it either. No pnpm setting rides in it: pnpm 11 reads settings
# from pnpm-workspace.yaml alone, and that file — the age-policy exclusion for
# @matchwire/ee among them — is what every later pnpm (the peers' build and the
# web build in the `build` stage) compares the workspace state against; the two
# agree, so no build starts an install (the same net as the backend image's
# pre-deploy). Empty (the default) leaves this RUN a no-op and the image the
# community one. The image's manifest then names @matchwire/ee as a dependency;
# the tree never does (`pnpm ee-pin:check`), and the core still reaches the
# module only through MW_EE_MODULE at runtime (ADR-0037).
ARG MW_EE_VERSION=
ARG MW_EE_REGISTRY_TOKEN=
RUN if [ -n "$MW_EE_VERSION" ]; then \
      printf '%s\n' '@matchwire:registry=https://npm.pkg.github.com' '//npm.pkg.github.com/:_authToken=${MW_EE_REGISTRY_TOKEN}' > "$HOME/.npmrc" \
      && node -e 'const fs = require("node:fs"); const v = process.env.MW_EE_VERSION; if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(v)) { console.error(`MW_EE_VERSION must be an exact version, not a range or a dist-tag: ${JSON.stringify(v)}`); process.exit(1); } const f = "apps/web/package.json"; const m = JSON.parse(fs.readFileSync(f, "utf8")); m.dependencies["@matchwire/ee"] = v; fs.writeFileSync(f, `${JSON.stringify(m, null, 2)}\n`);' \
      && pnpm install --no-frozen-lockfile --ignore-scripts \
      && rm "$HOME/.npmrc"; \
    fi

# --- Build the SSR bundle (build/server + build/client) ---
FROM base AS build
# Railway passes service variables into Docker builds only through declared ARGs
# (docs.railway.com/builds/dockerfiles). VITE_* must exist at build time to be
# inlined into the browser bundle. All default to empty, so builds that pass no
# args (docker.yml's `build` job) are unchanged. No secret is
# declared in this stage: it runs the build tool and its plugins, code that a
# dependency update can change. The Sentry token belongs to the `sentry-upload`
# stage below and the registry token to `ee-install` above.
ARG VITE_SENTRY_DSN
ARG VITE_SENTRY_ENVIRONMENT
# PR-env Sentry environment split: vite.config.ts uses this to inline
# the Railway environment name (PR envs) instead of the cloned "development".
ARG RAILWAY_ENVIRONMENT_NAME
# The deployment's public hosts for React Router's action-origin allowlist
# (apps/web/action-origin-hosts.ts): behind Railway's TLS-terminating proxy the
# framework would otherwise refuse every form as a scheme mismatch. Read at
# build time from the origin pins the environment already holds.
ARG BETTER_AUTH_URL
ARG MW_PUBLIC_WEB_URL
ARG RAILWAY_PUBLIC_DOMAIN
# The installed tree, as files: the `ee-install` stage's /app, and the pnpm that
# `corepack enable` in `base` only left a shim for (the frozen install downloaded
# it into root's corepack cache). Nothing else of that stage arrives — not its
# ARGs, not its environment, not its $HOME.
COPY --from=ee-install /app /app
COPY --from=ee-install /root/.cache/node/corepack /root/.cache/node/corepack
# The version is not a secret, and this stage reads it twice: an EE build first
# builds the workspace packages the installed package names as peers. The
# installed dist is loaded at runtime through MW_EE_MODULE and imports its
# peers' dists, which the app's own filter below never reaches (@matchwire/mcp
# is not in the web closure); the set comes from the installed manifest
# (scripts/ee-peer-build-filters.mjs: its `packages/*` peers, in the EE's order
# — the app builds itself below), so this file never spells the private
# package's imports. That `pnpm exec` is the first pnpm after the EE install:
# pnpm verifies the workspace state against pnpm-workspace.yaml before running
# the binary — and, the COPY above having rounded the lockfile's mtime to the
# second, the raw manifests against the lockfile — and with the EE excluded
# from the age policy and every manifest specifier equal to the lockfile's, the
# two agree (ADR-0249). The token is not declared here.
ARG MW_EE_VERSION=
RUN if [ -n "$MW_EE_VERSION" ]; then \
      peers="$(node scripts/ee-peer-build-filters.mjs apps/web)" \
      && { [ -z "$peers" ] || pnpm exec turbo run build $peers; }; \
    fi
# The `...` filter builds every workspace dependency of the app (schema/db/jobs/rag
# — ADR-0077 makes the web tier a direct DB client) in topological order before the
# app itself, so their dist/ entries resolve. The tree carries no EE package to
# build; the module is read from MW_EE_MODULE (ADR-0037), which the deployments
# point at the installed package, and an EE build has already built what the
# installed package imports in the RUN above. MW_EE_WEB_MODULE names the
# installed package's web entrance when a version was given and stays empty
# otherwise (vite.config.ts reads empty as unset). MW_SENTRY_SOURCEMAPS is set
# exactly when the browser's Sentry is (a DSN is not a secret: the bundle
# carries it): that build writes hidden source maps beside its output, the
# release name and each script's debug identifier into the bundle, and sends
# nothing (ADR-0274).
RUN MW_EE_WEB_MODULE="${MW_EE_VERSION:+/app/apps/web/node_modules/@matchwire/ee/web/index.mjs}" \
    MW_SENTRY_SOURCEMAPS="${VITE_SENTRY_DSN:+1}" \
    pnpm --filter "@matchwire/web..." build
# Remove the build-only Sentry CLI and the four Sentry build plugin packages
# before the runner copies /app. The app's build above was the plugin's last
# use, and nothing in the image loads the four. pnpm also leaves links and
# shims inside the packages that depend on them. The last command searches
# /app for a store entry or a link of one of the four and fails the build on
# any.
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
RUN cd apps/web \
    && sed -i -E '/\.\/vite\/|^exports\.(sentryReactRouter|sentryOnBuildEnd|makeConfigInjectorPlugin) = /s/.*//' \
        node_modules/@sentry/react-router/build/esm/index.server.js \
        node_modules/@sentry/react-router/build/cjs/index.server.js \
    && node -e 'require("@sentry/react-router"); import("@sentry/react-router")'
# The web build's output leaves /app, so that the runner's copy of /app cannot
# carry it and it reaches the image through the `sentry-upload` stage alone.
RUN mv apps/web/build /web-build

# --- What the upload runs and names, taken before any dependency's code runs ---
FROM deps AS sentry-inputs
# The frozen install ran no package script, so the files here are the ones the
# lockfile's integrity hashes name. This stage takes the release name from the
# root manifest, the one vite.config.ts writes into the bundle, and the
# sentry-cli binary of this platform's package by its path: Node reads JSON and
# runs no package's code. Not the `build` stage: the build tool and its plugins
# run there and could rewrite either file before the token stage ran it. Zero
# or several binaries fail the build.
RUN node -p '"v" + require("./package.json").version' > /sentry-release \
    && set -- node_modules/.pnpm/@sentry+cli-linux-*/node_modules/@sentry/cli-linux-*/bin/sentry-cli \
    && if [ "$#" -ne 1 ] || [ ! -f "$1" ]; then echo "expected one sentry-cli binary for this platform, found: $*" >&2; exit 1; fi \
    && cp "$1" /sentry-cli

# --- Upload the source maps: the one stage that sees the Sentry token ---
FROM base AS sentry-upload
# SENTRY_AUTH_TOKEN is declared in this stage and in no other (ADR-0274). The
# stage starts from `base` and takes three paths as files — the sentry-cli
# binary and the release name from `sentry-inputs`, the web build's output
# from `build`; not /app, not node_modules — and its one RUN runs the shell's
# builtins, `find` and the sentry-cli binary: no Node, no pnpm, no package
# script runs where the token is in the environment, and no file it runs comes
# from a stage where one did. An ARG cannot be withdrawn inside its
# stage and a stage that continues this one with FROM inherits it, so no stage
# does. With a token and source maps to send, the RUN creates the release,
# uploads the maps under the release name and finalizes the release. It writes
# nothing into a script: the web build has already written each script's debug
# identifier, the line that names it and the same value into the map, and the
# upload reads those. sentry-cli reads the token from the environment by
# itself; the RUN's text names the variable only as `${SENTRY_AUTH_TOKEN:+set}`,
# because a build log prints a RUN with its ARG references expanded. A failed
# step does not stop the build — the image ships with minified stacks — and
# says so on a line of its own. The last command removes every map, whatever
# came before: the runner takes the web build's output from this stage only,
# so no `.map` reaches the image. Empty (the default) leaves the RUN that
# removal alone. The token's value stays in this stage's history, as
# MW_EE_REGISTRY_TOKEN's does in `ee-install`'s, so neither goes to a build
# that publishes its provenance or pushes those stages.
ENV SENTRY_ORG=matchwire
ENV SENTRY_PROJECT=matchwire-web
COPY --from=sentry-inputs /sentry-cli /usr/local/bin/sentry-cli
COPY --from=sentry-inputs /sentry-release /sentry-release
COPY --from=build /web-build /web-build
ARG SENTRY_AUTH_TOKEN
RUN if [ -n "${SENTRY_AUTH_TOKEN:+set}" ] && [ -n "$(find /web-build -name '*.map' -print -quit)" ]; then \
      read -r release < /sentry-release \
      && sentry-cli releases new "$release" \
      && sentry-cli sourcemaps upload --release "$release" /web-build \
      && sentry-cli releases finalize "$release" \
      || echo "[sentry] sourcemap upload failed"; \
    fi; \
    find /web-build -name '*.map' -delete

# --- Runtime image (runs as the built-in non-root `node` user) ---
FROM base AS runner
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app ./
COPY --from=sentry-upload --chown=node:node /web-build ./apps/web/build
WORKDIR /app/apps/web
USER node
EXPOSE 3000
ENV PORT=3000
# Load the Sentry server SDK before the app so it can instrument the runtime
# (ADR-0032). Env-gated: without SENTRY_DSN this import is a no-op. The package.json
# `start` script sets the same flag, but the image invokes the binary directly, so
# it must be set here too (CWD is /app/apps/web, where instrument.server.mjs lives).
ENV NODE_OPTIONS="--import ./instrument.server.mjs"
# The app's own server (server.ts) reads PORT (Railway injects it) and binds every
# interface unless HOST is set; Node strips the file's types itself. Invoke node
# directly (not via pnpm/corepack) so it runs cleanly as the non-root user.
# MW_EE_MODULE is never baked here: the deployment's variables name the installed
# module (/app/apps/web/node_modules/@matchwire/ee/dist/index.js) for an EE build,
# and an argument-less image boots community without it.
CMD ["node", "--experimental-strip-types", "server.ts"]
