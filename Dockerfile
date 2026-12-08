# syntax=docker/dockerfile:1

FROM oven/bun:1-alpine AS deps
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

FROM oven/bun:1-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ENV NODE_ENV=production
# Safe throwaway build-time placeholders (never baked into client bundles).
ENV TURSO_DATABASE_URL=file:/tmp/build.db
ENV APP_ENCRYPTION_KEY=0000000000000000000000000000000000000000000000000000000000000000
ENV WALLET_MASTER_KEY=0000000000000000000000000000000000000000000000000000000000000000
ENV WEBHOOK_SECRET=00000000000000000000000000000000
ENV PAYMENT_MODE=SANDBOX
RUN bun run build

FROM oven/bun:1-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=5173
ENV HOSTNAME=0.0.0.0

RUN addgroup -S app && adduser -S app -G app

COPY --from=builder --chown=app:app /app/package.json /app/bun.lock ./
COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/.next ./.next
COPY --from=builder --chown=app:app /app/public ./public
COPY --from=builder --chown=app:app /app/next.config.mjs ./next.config.mjs
COPY --from=builder --chown=app:app /app/db ./db
COPY --from=builder --chown=app:app /app/server ./server
COPY --from=builder --chown=app:app /app/worker ./worker
COPY --from=builder --chown=app:app /app/scripts/db-migrate.ts ./scripts/db-migrate.ts
COPY --from=builder --chown=app:app /app/scripts/promote-admin.ts ./scripts/promote-admin.ts
COPY --from=builder --chown=app:app /app/src/onchain-facts.ts ./src/onchain-facts.ts
COPY --from=builder --chown=app:app /app/src/lib/arcChain.ts ./src/lib/arcChain.ts
COPY --from=builder --chown=app:app /app/src/lib/themeIds.ts ./src/lib/themeIds.ts
COPY --from=builder --chown=app:app /app/src/lib/textSizeIds.ts ./src/lib/textSizeIds.ts

USER app
EXPOSE 5173

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:5173/api/health || exit 1

CMD ["bun", "run", "start"]
