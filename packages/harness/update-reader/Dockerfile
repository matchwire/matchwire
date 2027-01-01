# syntax=docker/dockerfile:1@sha256:572cebbc2b15e6f84c077742952674889cb63cd5e9b80abdffcbe587b6f19183
# The isolated update reader's one image (ADR-0209 rules 2 and 3). It plays
# three parts, chosen by the command `src/update-reader.mjs` starts it with:
# the agent, which sits on a network with no route out; and the two relays,
# which are the only ways out of that network. Build context is this directory
# alone, so no file of a pull request's branch reaches the build:
#   docker build -t matchwire-update-reader packages/harness/update-reader

FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

# git: the copy is a one-commit repository, and the tree's `prepare` script
# (lefthook) needs one. ca-certificates: the public certificate authorities,
# and the openssl that makes the certificate below.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git \
  && rm -rf /var/lib/apt/lists/*

# Both tools are installed here, with the network the build has, so that
# nothing inside the running container fetches a tool.
# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=11.25.0
# renovate: datasource=npm depName=@anthropic-ai/claude-code
ARG CLAUDE_CODE_VERSION=2.1.353
RUN npm install --global "pnpm@${PNPM_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && npm cache clean --force

# One mode for the directory and its files: `--chmod` also sets the mode of the
# directory that COPY creates, and a directory without the search bit hides its
# files from the user the agent runs as.
COPY --chmod=0555 PROMPT.md egress-proxy.mjs entrypoint.sh model-relay.mjs /opt/update-reader/

# The certificate the egress relay answers with as the package registry, so that
# it can forward reads alone. No variable of the image names it:
# `src/isolated-reader.mjs` has the agent's container trust it, and the relays
# do not. The key is no secret: the image is built where it runs and is pushed
# nowhere, and the key convinces only a container that was told to trust it.
RUN openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
    -subj /CN=registry.npmjs.org -addext subjectAltName=DNS:registry.npmjs.org \
    -keyout /opt/update-reader/registry.key -out /opt/update-reader/registry.crt \
  && chmod 0444 /opt/update-reader/registry.key /opt/update-reader/registry.crt

# Nothing in the image is a credential. The agent's settings switch off every
# request of Claude Code's that is not the model call.
ENV CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 \
    DISABLE_AUTOUPDATER=1 \
    CI=1

# A named volume takes the owner of the directory it is first mounted on, so
# the three mount points belong to the user the agent runs as.
RUN mkdir /work /in /out && chown node:node /work /in /out
USER node
WORKDIR /work
ENTRYPOINT ["/opt/update-reader/entrypoint.sh"]
