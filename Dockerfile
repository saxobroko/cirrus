# ── Frontend build ─────────────────────────────────────
FROM node:22-alpine AS web-build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY index.html vite.config.ts tsconfig.json tsconfig.app.json tsconfig.node.json ./
COPY public ./public
COPY src ./src
# Web only — do not run full `npm run build` (that also builds server/)
RUN npm run build:web

# ── Backend build ──────────────────────────────────────
FROM node:22-alpine AS server-build
WORKDIR /app/server
COPY server/package.json server/package-lock.json* ./
RUN npm install
COPY server/tsconfig.json ./
COPY server/src ./src
RUN npx tsc

# ── Runtime ────────────────────────────────────────────
FROM node:22-alpine
# ffmpeg: mid-track streams for DLNA receivers that can't seek HTTP FLAC
RUN apk add --no-cache ffmpeg
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=9180
ENV CIRRUS_DATA=/app/data
# Public signup off by default; first account on empty DB becomes admin
ENV CIRRUS_ALLOW_REGISTER=false
# Built-in library path (mount your music here)
ENV CIRRUS_MUSIC_PATH=/music

COPY server/package.json ./server/
WORKDIR /app/server
RUN npm install --omit=dev
COPY --from=server-build /app/server/dist ./dist
# Static SPA next to server (served from ../../dist relative to dist/index.js → /app/dist)
COPY --from=web-build /app/dist /app/dist

RUN mkdir -p /app/data /music

WORKDIR /app/server
EXPOSE 9180
CMD ["node", "dist/index.js"]
