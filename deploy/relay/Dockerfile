# Build from the repository root: docker build -f deploy/relay/Dockerfile .
FROM node:24-alpine AS workspace
WORKDIR /vpad
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/protocol/package.json packages/protocol/
COPY apps/relay/package.json apps/relay/
RUN npm install --global "$(node -p 'require("./package.json").packageManager')"

FROM workspace AS build
RUN pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/protocol/ packages/protocol/
COPY apps/relay/ apps/relay/
RUN pnpm --filter @vpad/relay... build

FROM workspace AS production
RUN pnpm install --prod --frozen-lockfile

FROM node:24-alpine
WORKDIR /vpad
COPY --from=production /vpad/ ./
COPY --from=build /vpad/packages/protocol/dist/ packages/protocol/dist/
COPY --from=build /vpad/apps/relay/dist/ apps/relay/dist/
COPY scripts/relay-server.mjs scripts/
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "scripts/relay-server.mjs"]
