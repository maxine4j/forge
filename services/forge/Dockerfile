FROM node:24.22.0-trixie-slim AS base
WORKDIR /app
RUN corepack enable

FROM base AS manifests
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/backend-infrastructure/package.json packages/backend-infrastructure/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY services/forge/package.json services/forge/package.json
COPY services/forge-web/package.json services/forge-web/package.json
RUN apt-get update && apt-get install -y --no-install-recommends python3=3.13.5-1 make=4.4.1-2 g++=4:14.2.0-1 && rm -rf /var/lib/apt/lists/*
ENV npm_config_build_from_source=true

FROM manifests AS builder
RUN --mount=type=cache,id=forge-pnpm,target=/pnpm/store pnpm install --frozen-lockfile --store-dir /pnpm/store
COPY tsconfig.json ./
COPY scripts/build-info.mjs scripts/build-info.mjs
COPY packages packages
COPY services/forge services/forge
COPY services/forge-web services/forge-web
ARG BUILD_SHA
RUN pnpm --filter @forge/forge... --filter @forge/forge-web... build
RUN node services/forge/tests/install-lsp-fixture.mjs /tmp/forge-lsp-fixture

FROM manifests AS installer
RUN --mount=type=cache,id=forge-pnpm,target=/pnpm/store pnpm install --prod --frozen-lockfile --filter @forge/forge... --store-dir /pnpm/store
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/forge-playwright
RUN pnpm --filter @forge/forge exec playwright install chromium --only-shell && chmod -R a+rX "$PLAYWRIGHT_BROWSERS_PATH"

FROM docker:28.5.2-dind AS docker-engine
FROM docker/compose-bin:v2.39.4 AS docker-compose
FROM docker/buildx-bin:0.28.0 AS docker-buildx

FROM base AS act-installer
ARG TARGETARCH
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
RUN case "$TARGETARCH" in \
      amd64) arch=x86_64; checksum=67b4976a56f33ea7870b798912e738ec44eef38e7578ae7b532f2def1c73a5ad ;; \
      arm64) arch=arm64; checksum=44d48e3d4a6409053fdec6fc6518322467d79a2d5be8f72c021b0421e2ac113d ;; \
      *) exit 1 ;; \
    esac && \
    curl -fsSL "https://github.com/nektos/act/releases/download/v0.2.97/act_Linux_${arch}.tar.gz" -o /tmp/act.tar.gz && \
    printf '%s  /tmp/act.tar.gz\n' "$checksum" | sha256sum -c - && \
    tar -xzf /tmp/act.tar.gz -C /usr/local/bin act

FROM docker/sandbox-templates:codex@sha256:a68b972a59148c6359ade441387159033f6d196d48aef9dda06d2d4bb26eb41e AS runner
USER root
WORKDIR /app
COPY --from=act-installer /usr/local/bin/act /usr/local/bin/act
COPY --from=docker-engine /usr/local/bin/docker /usr/local/bin/dockerd /usr/local/bin/containerd /usr/local/bin/ctr /usr/local/bin/runc /usr/local/bin/docker-init /usr/local/bin/docker-proxy /usr/local/bin/containerd-shim-runc-v2 /usr/local/bin/
COPY --from=docker-engine /usr/local/bin/dind /usr/local/bin/dind
COPY --from=docker-compose /docker-compose /usr/local/lib/docker/cli-plugins/docker-compose
COPY --from=docker-buildx /buildx /usr/local/lib/docker/cli-plugins/docker-buildx
RUN apt-get update && apt-get install -y --no-install-recommends iptables kmod \
    libglib2.0-0t64 libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 \
    libdrm2 libdbus-1-3 libx11-6 libx11-xcb1 libxcb1 libxcomposite1 libxdamage1 \
    libxext6 libxfixes3 libxrandr2 libgbm1 libxkbcommon0 libasound2t64 \
    libatspi2.0-0t64 libcairo2 libpango-1.0-0 libfontconfig1 libfreetype6 fonts-liberation && rm -rf /var/lib/apt/lists/* && \
    printf '%s\n' '{"features":{"containerd-snapshotter":false}}' > /etc/forge-docker.json
ARG BUILD_SHA=unknown
LABEL org.opencontainers.image.revision=$BUILD_SHA
# Preserve the template's development tools while using Forge's tested Node runtime.
COPY --from=base /usr/local/bin/node /usr/local/bin/node
COPY --from=base /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx && ln -s ../lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack && corepack enable
ENV NVM_DIR=/opt/nvm
ENV NPM_CONFIG_PREFIX=""
RUN git clone --depth 1 --branch v0.40.8 https://github.com/nvm-sh/nvm.git "$NVM_DIR" && rm -rf "$NVM_DIR/.git"
# Give nvm the same Node distribution as Forge's system runtime.
COPY --from=base /usr/local/bin/node /opt/nvm/versions/node/v24.22.0/bin/node
COPY --from=base /usr/local/lib/node_modules /opt/nvm/versions/node/v24.22.0/lib/node_modules
COPY --from=base /usr/local/include/node /opt/nvm/versions/node/v24.22.0/include/node
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js "$NVM_DIR/versions/node/v24.22.0/bin/npm" && \
    ln -s ../lib/node_modules/npm/bin/npx-cli.js "$NVM_DIR/versions/node/v24.22.0/bin/npx" && \
    ln -s ../lib/node_modules/corepack/dist/corepack.js "$NVM_DIR/versions/node/v24.22.0/bin/corepack" && \
    /bin/bash -c '. "$NVM_DIR/nvm.sh" && nvm use 24.22.0 && nvm alias default 24.22.0' && \
    chown -R agent:agent "$NVM_DIR"
COPY services/forge/nvm-profile.sh /etc/profile.d/forge-nvm.sh
ENV NODE_ENV=production
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/forge-playwright
COPY --from=installer /opt/forge-playwright /opt/forge-playwright
COPY --from=installer /app/package.json ./
COPY --from=installer /app/node_modules ./node_modules
COPY --from=installer /app/packages/backend-infrastructure/package.json packages/backend-infrastructure/package.json
COPY --from=installer /app/packages/backend-infrastructure/node_modules packages/backend-infrastructure/node_modules
COPY --from=builder /app/packages/backend-infrastructure/dist packages/backend-infrastructure/dist
COPY --from=installer /app/packages/contracts/package.json packages/contracts/package.json
COPY --from=installer /app/packages/contracts/node_modules packages/contracts/node_modules
COPY --from=builder /app/packages/contracts/dist packages/contracts/dist
COPY --from=builder /app/services/forge-web/dist services/forge-web/dist
COPY --from=installer /app/services/forge/package.json services/forge/package.json
COPY --from=installer /app/services/forge/node_modules services/forge/node_modules
COPY --from=builder /app/services/forge/dist services/forge/dist
COPY --from=builder /tmp/forge-lsp-fixture /opt/forge-lsp-fixture
RUN mkdir -p /data && chown agent:agent /data && chmod 0700 /data && \
    install -d -m 0755 -o agent -g agent /run/forge && \
    git config --system --add include.path /run/forge/gitconfig
RUN chmod a+r /app/package.json /app/packages/backend-infrastructure/package.json /app/packages/contracts/package.json /app/services/forge/package.json /etc/profile.d/forge-nvm.sh
ENV PATH="/app/services/forge/node_modules/.bin:/usr/local/bin:${PATH}"
ENV DOCKER_HOST=unix:///run/forge/docker.sock
WORKDIR /app/services/forge
EXPOSE 8080
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "dist/main.js", "--container-git-config", "--supervise-docker"]
