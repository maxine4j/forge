FROM node:24.22.0-trixie-slim AS manifests
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY --chmod=0644 packages/backend-infrastructure/package.json packages/backend-infrastructure/package.json
COPY services/ollama-relay/package.json services/ollama-relay/package.json

FROM manifests AS build
RUN --mount=type=cache,id=forge-pnpm,target=/pnpm/store pnpm install --frozen-lockfile --ignore-scripts --store-dir /pnpm/store
COPY tsconfig.json ./
COPY scripts/build-info.mjs scripts/build-info.mjs
COPY packages/backend-infrastructure/tsconfig*.json packages/backend-infrastructure/
COPY packages/backend-infrastructure/src packages/backend-infrastructure/src
COPY services/ollama-relay services/ollama-relay
ARG BUILD_SHA
RUN pnpm --filter @forge/ollama-relay... build
RUN --mount=type=cache,id=forge-pnpm,target=/pnpm/store pnpm --config.inject-workspace-packages=true --filter @forge/ollama-relay deploy --prod --offline --store-dir /pnpm/store /relay

FROM node:24.22.0-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chmod=0644 /relay/package.json ./package.json
COPY --from=build /relay/node_modules ./node_modules
COPY --from=build /relay/dist ./dist
USER node
EXPOSE 8080
CMD ["node", "dist/main.js"]
