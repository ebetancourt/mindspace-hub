# The public listener: Caddy terminates TLS, serves the built web app and proxies /v1, /mcp and /health to the API.
FROM node:24-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/client/package.json packages/client/
COPY packages/connectors/package.json packages/connectors/
COPY packages/db/package.json packages/db/
COPY packages/sdk/package.json packages/sdk/
COPY packages/ui/package.json packages/ui/
RUN pnpm install --frozen-lockfile --filter @mindspace-hub/web...
COPY apps/web apps/web
COPY packages/client packages/client
COPY packages/ui packages/ui
RUN pnpm --filter @mindspace-hub/web build

FROM caddy:2.11-alpine
COPY docker/web/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/web/dist /srv
