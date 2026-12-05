# syntax=docker/dockerfile:1

# Multi-stage build: compile TypeScript in a full Node image, run in a slim
# one as a non-root user (issue #49).

FROM node:20-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build
# Prune to production dependencies for the runtime layer.
RUN npm prune --omit=dev

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000

# Create an unprivileged user and hand it the app directory.
RUN addgroup -S app && adduser -S -G app app

COPY --from=builder --chown=app:app /app/node_modules ./node_modules
COPY --from=builder --chown=app:app /app/dist ./dist
COPY --chown=app:app package.json ./
# Migrations are read by dist/db/migrate.ts relative to the build output.
COPY --chown=app:app migrations ./migrations

USER app
EXPOSE 3000

# Node's built-in signal handling plus the app's registerSignals hook drains
# SSE connections and queue workers before exit.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "dist/index.js"]
