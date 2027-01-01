# syntax=docker/dockerfile:1

# ---------------------------------------------------------------
# Stage 1 — install dependencies (cached until package*.json change)
# ---------------------------------------------------------------
FROM node:22-alpine AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

# ---------------------------------------------------------------
# Stage 2 — build
#
# NEXT_PUBLIC_* values are inlined into the client bundle at build
# time, so they must be provided as build args (docker-compose.yml
# forwards them from .env.local). Server-only secrets (service role
# key, ENCRYPTION_KEY, WHATSAPP_WORKER_SECRET, ...) are read at runtime and
# must NOT be baked into the image.
# ---------------------------------------------------------------
FROM node:22-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .

ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_SITE_URL
ARG NEXT_PUBLIC_APP_LOCALE=en
ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL \
    NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY \
    NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL \
    NEXT_PUBLIC_APP_LOCALE=$NEXT_PUBLIC_APP_LOCALE \
    NEXT_TELEMETRY_DISABLED=1

RUN npm run build

# ---------------------------------------------------------------
# Stage 3 — minimal runtime (standalone output)
# ---------------------------------------------------------------
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0

RUN addgroup -S nextjs && adduser -S nextjs -G nextjs

COPY --from=builder --chown=nextjs:nextjs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nextjs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nextjs /app/public ./public
# Live-verification harness, run inside the app container against the
# internal worker network:
#   docker compose exec app node scripts/verify-whatsapp-web.mjs
COPY --from=builder --chown=nextjs:nextjs /app/scripts/verify-whatsapp-web.mjs ./scripts/verify-whatsapp-web.mjs

USER nextjs
EXPOSE 3000
CMD ["node", "server.js"]

# ---------------------------------------------------------------
# Stage 4 — WhatsApp Web (Baileys) worker
#
# Separate Compose service (`target: worker`) built from the same
# repository. It owns the Baileys sockets and talks to the app over the
# internal Docker network only — no port is published. Build with:
#   docker compose --env-file .env.local up --build -d
# ---------------------------------------------------------------
FROM node:22-alpine AS worker-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:22-alpine AS worker-builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN npm run worker:build

FROM node:22-alpine AS worker
WORKDIR /app
ENV NODE_ENV=production

RUN addgroup -S worker && adduser -S worker -G worker

COPY --from=worker-deps --chown=worker:worker /app/node_modules ./node_modules
COPY --from=worker-builder --chown=worker:worker /app/dist/worker ./dist/worker
COPY --chown=worker:worker package.json ./

USER worker
EXPOSE 3100
CMD ["node", "dist/worker/index.mjs"]
