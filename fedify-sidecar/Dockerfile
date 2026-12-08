# Build stage
# Match the tested Node 22 LTS release line; replace the digest after the
# announced December 9 security release is reviewed. Candidate only.
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS builder

WORKDIR /app

# npm ci installs exactly what package-lock.json records and fails if it is
# out of date, so every image build gets the same dependency tree. (The earlier
# `pnpm install --frozen-lockfile || npm install` had no pnpm lockfile to use and
# always fell through to an unpinned `npm install`.)
COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# Install the exact production dependency tree outside the runtime image.
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694 AS production-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# No package installation, compiler, or package manager is needed to execute
# the compiled sidecar or its topic bootstrap command.
FROM node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694
WORKDIR /app
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-v*
COPY package.json ./
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist

RUN addgroup -g 1001 -S nodejs && \
    adduser -S fedify -u 1001 -G nodejs

USER fedify

ENV NODE_ENV=production
ENV PORT=3001

# OS3: current Tier-3 public-query architecture is OpenSearch lexical/faceted.
# Explicit deployments can still override this environment variable for an
# isolated future-vector experiment, but the production image no longer falls
# into the historical dual/Qdrant topology when SEARCH_BACKEND is omitted.
ENV SEARCH_BACKEND=opensearch

# Node 22 provides native Zstandard support. Existing Redpanda evidence selected
# level 1 as the balanced event-log operating point.
ENV REDPANDA_COMPRESSION=zstd
ENV REDPANDA_ZSTD_LEVEL=1

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD wget --no-verbose --tries=1 --spider "http://127.0.0.1:${PORT:-3001}/health" || exit 1

CMD ["node", "dist/index.js"]
