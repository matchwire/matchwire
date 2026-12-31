# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# Railway image for matchwire's Fumadocs-on-Next.js documentation site.
# It serves the public connection manuals at `/docs/connect/*`
# that the product's connection panels link to via MW_PUBLIC_DOCS_URL. Build from
# the repo root:
#   docker build -f apps/docs/Dockerfile -t matchwire-docs .

FROM node:22-alpine@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS base
RUN corepack enable
WORKDIR /app

# --- Build ---
FROM base AS build
# The operator's legal name for every page's JSON-LD (docs/decisions/0244).
# The site is generated statically, so the value is needed HERE, at build:
# Railway passes a service variable as a build argument once it is declared.
# Unset, the pages carry the organization node without `legalName`.
ARG MW_OFFICIAL_LEGAL_NAME
ENV MW_OFFICIAL_LEGAL_NAME=$MW_OFFICIAL_LEGAL_NAME
# The adjacent Dockerfile.dockerignore limits COPY to the files that
# scripts/image-inputs.mjs lists for this image.
COPY . .
# --ignore-scripts skips the root `prepare` (lefthook install needs git). turbo
# runs the docs `build` script — prebuild syncs the MCP tool snapshots and the
# schema contracts, then `fumadocs-mdx` writes `.source` and, once it has,
# `next build` starts — the same task CI's `pnpm build` runs.
RUN pnpm install --frozen-lockfile --ignore-scripts
RUN pnpm exec turbo run build --filter=@matchwire/docs

# --- Runtime (runs as the built-in non-root `node` user) ---
FROM base AS runner
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app ./
WORKDIR /app/apps/docs
USER node
EXPOSE 3000
ENV PORT=3000
# The runtime server binds PORT. Railway injects PORT=8080 into services that define
# no PORT variable, overriding this image default — the ADR-0095 pin map
# declares 8080 accordingly (matchwire-infra apply.yml, DOCS_TARGET_PORT).
# Invoke the binary directly (not via pnpm/corepack) so it runs cleanly as the
# non-root user, matching docker/Dockerfile.
CMD ["node", "--experimental-strip-types", "server.mts"]
