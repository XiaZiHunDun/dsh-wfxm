# syntax=docker/dockerfile:1.7
# dsh-wfxm core runtime (docs/30 P2, docs/16 Docker section).
#
# Build:  docker build -t dsh-wfxm:local .
# Run:    docker compose -f compose.yaml up -d
#
# The final image has no pnpm/TypeScript toolchain and runs as an unprivileged
# user. Persistent state lives under /data and /backups only.

ARG NODE_VERSION=24-bookworm-slim

FROM node:${NODE_VERSION} AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app

# Native modules need a compiler only if prebuilds are unavailable. Keep them
# in the builder; runtime stays slim.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY plugins ./plugins
RUN corepack enable \
    && corepack pnpm install --frozen-lockfile --prod=false
COPY scripts ./scripts
COPY config ./config
COPY deploy ./deploy
COPY docs ./docs
COPY README.md AGENTS.md ./
# Build first with the default isolated linker, then switch to the same prod
# hoisted layout as release-artifact runtime packages. `pnpm prune` removes the
# dev-only links that currently provide dsh-tools to plugins at runtime.
RUN corepack pnpm build \
    && CI=true NODE_ENV=production corepack pnpm install --prod --frozen-lockfile --node-linker=hoisted

# The prod-hoisted dependency tree includes the pinned dsh CLI through the SDK
# client. The runtime assertion below verifies its exact version and entrypoint.

FROM node:${NODE_VERSION} AS runtime
ENV NODE_ENV=production \
    HOME=/data/home \
    DSH_HOME=/data/home/.dsh \
    DSH_WFXM_DATA_DIR=/data \
    DSH_WFXM_BACKUP_DIR=/backups \
    DSH_WFXM_DSH_BIN=/app/node_modules/@deepseek-ai/dsh/lib/bin.js \
    PATH=/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_COMPILE_CACHE=/tmp/node-compile-cache
WORKDIR /app

# tini gives SIGTERM forwarding/reaping without running as root; CA certificates
# are needed by outbound model/Feishu connections and passwd creates uid 10001.
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini tar ca-certificates passwd \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 dshwfxm \
    && useradd --uid 10001 --gid dshwfxm --home-dir /data/home --create-home --shell /usr/sbin/nologin dshwfxm \
    && mkdir -p /data /backups /tmp/node-compile-cache \
    && chown -R 10001:10001 /data /backups /tmp/node-compile-cache

COPY --from=build --chown=root:root /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml ./
COPY --from=build --chown=root:root /app/node_modules ./node_modules
COPY --from=build --chown=root:root /app/plugins ./plugins
COPY --from=build --chown=root:root /app/scripts ./scripts
COPY --from=build --chown=root:root /app/config ./config
COPY --from=build --chown=root:root /app/deploy ./deploy
COPY --from=build --chown=root:root /app/docs ./docs
COPY --from=build --chown=root:root /app/README.md /app/AGENTS.md ./
COPY --chmod=0755 deploy/docker/docker-entrypoint.sh /usr/local/bin/dsh-wfxm-entrypoint
COPY --chmod=0644 deploy/docker/container-healthcheck.mjs /usr/local/bin/dsh-wfxm-healthcheck.mjs

# Fail the build if the pinned dsh entrypoint or primary bundle is absent.
RUN test -x /app/node_modules/@deepseek-ai/dsh/lib/bin.js \
    && test -f /app/plugins/host/lib/index.js \
    && node -e "const p=require('/app/node_modules/@deepseek-ai/dsh/package.json'); if(p.version!=='0.2.1-rc.2') throw new Error('unexpected dsh '+p.version)" \
    && node --input-type=module -e "await import('/app/plugins/calendar/lib/tools.js')" \
    && node --check /app/scripts/serve.mjs

USER 10001:10001
VOLUME ["/data", "/backups"]
EXPOSE 3080
ENTRYPOINT ["/usr/bin/tini", "-s", "--", "/usr/local/bin/dsh-wfxm-entrypoint"]
CMD ["serve"]
