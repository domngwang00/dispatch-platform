FROM node:20-alpine AS builder

WORKDIR /app

# Copy dependency manifests first (layer-cache friendly)
COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

# Copy and compile TypeScript
COPY tsconfig.json ./
COPY fargate/snapshot/index.ts ./src/index.ts
# Shared modules needed at runtime
COPY lambdas/shared ./lambdas/shared

RUN npx tsc --project tsconfig.json --outDir dist --rootDir . || \
    npx tsc \
      --target ES2022 \
      --module commonjs \
      --esModuleInterop \
      --strict \
      --outDir dist \
      --skipLibCheck \
      src/index.ts

# ── Runtime image ──────────────────────────────────────────────────────────────
FROM node:20-alpine AS runtime

# Non-root user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup

WORKDIR /app

# Only copy compiled output and production node_modules
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

USER appuser

# Health check: the task is expected to complete and exit, not run indefinitely
# ECS will mark the task as failed if it exits non-zero.
CMD ["node", "dist/src/index.js"]
