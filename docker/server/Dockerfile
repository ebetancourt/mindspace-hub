# The API, the worker and migrations: one image. `node src/server.ts` (default), `node src/worker.ts`, and
# `drizzle-kit migrate` in /app/packages/db (see deploy/compose.yaml). Node runs the TypeScript directly.
FROM node:24-slim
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
# drizzle-kit (a dev dependency of packages/db) runs the migrations, so dev dependencies stay in.
RUN pnpm install --frozen-lockfile --filter @mindspace-hub/server... && rm -rf /root/.cache /root/.local/share/pnpm
COPY apps/server apps/server
COPY packages/connectors packages/connectors
COPY packages/db packages/db
COPY packages/sdk packages/sdk
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3060
USER node
WORKDIR /app/apps/server
EXPOSE 3060
HEALTHCHECK --interval=5s --retries=30 CMD ["node", "-e", "fetch('http://127.0.0.1:3060/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "src/server.ts"]
