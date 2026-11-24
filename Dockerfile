# Wikshi server (API, WebSocket hub, Wikshi agent, worker, phone/web pages).
# The glasses app is a separate static build packed into an .ehpk.
FROM node:24-slim
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
RUN pnpm install --frozen-lockfile --prod --filter @wikshi/server...
COPY packages/shared packages/shared
COPY apps/server apps/server
ENV NODE_ENV=production \
    PORT=10000 \
    WIKSHI_AGENT_HOME=/tmp/wikshi-agent
EXPOSE 10000
WORKDIR /app/apps/server
CMD ["node", "src/main.ts"]
