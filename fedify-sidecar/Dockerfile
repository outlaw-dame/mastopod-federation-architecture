# Build stage
# Debian (glibc), not Alpine (musl): onnxruntime-node, which the topic model's process loads
# (topic-model/), ships glibc binaries only, and on Alpine the process died at startup
# ("Error loading shared library ld-linux-x86-64.so.2"). The interop image already runs on bookworm.
FROM node:22-bookworm-slim AS builder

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

# Production stage
FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist

# The topic model's own process and dependencies (src/discovery/TopicModel.ts). Its ONNX runtime
# would otherwise fetch CUDA libraries, and ships builds for other systems.
COPY topic-model ./topic-model
RUN cd topic-model && ONNXRUNTIME_NODE_INSTALL=skip npm ci --omit=dev && npm cache clean --force && \
    rm -rf node_modules/onnxruntime-node/bin/napi-v*/darwin node_modules/onnxruntime-node/bin/napi-v*/win32

RUN groupadd --system --gid 1001 nodejs && \
    useradd --system --uid 1001 --gid nodejs --no-create-home --shell /usr/sbin/nologin fedify

# Where the topic model is baked in, so a start loads it from disk.
ENV HF_CACHE_DIR=/app/models
RUN mkdir -p /app/models && chown fedify:nodejs /app/models

# EmbeddingGemma 2's text and picture parts (4-bit), pinned in topic-model/model.json.
# Without it the image still builds, and posts are sorted by hashtags and word lists alone.
RUN (node topic-model/prefetch.mjs /app/models \
      || (rm -rf /app/models/onnx-community && echo 'Topic model not baked in; it stays off')) && \
    chown -R fedify:nodejs /app/models

USER fedify

ENV NODE_ENV=production
ENV PORT=3001

# OS3: current Tier-3 public-query architecture is OpenSearch lexical/faceted.
# The sidecar runtime has one public search owner. Vector experiments run
# separately; obsolete dual/Qdrant runtime overrides are rejected.
ENV SEARCH_BACKEND=opensearch

# Node 22 provides native Zstandard support. Existing Redpanda evidence selected
# level 1 as the balanced event-log operating point.
ENV REDPANDA_COMPRESSION=zstd
ENV REDPANDA_ZSTD_LEVEL=1

EXPOSE 3001

HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 3001) + '/health').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]

CMD ["node", "dist/index.js"]
