# Build stage
# Node 22.24.0 security release, immutable Trixie base verified by run
# 48447049433/job 148813337793. Candidate until exact-image qualification.
FROM node@sha256:d09116e794549cf944cff440eefab7edd3bc111ee53ecc9cca27dafdc22ad534 AS builder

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
FROM node@sha256:d09116e794549cf944cff440eefab7edd3bc111ee53ecc9cca27dafdc22ad534 AS production-deps
WORKDIR /app
COPY package.json package-lock.json ./
# protobufjs 6.11.6 ships a private CLI dependency tree inside its tarball.
# It is code-generation tooling, not required by the ONNX runtime.
# Remove only this version-checked package's CLI and its bin shims after
# installation; keep the runtime and its license intact.
RUN npm ci --omit=dev \
    && node -e 'const fs=require("node:fs");const p=require("./node_modules/protobufjs/package.json");if(p.version!=="6.11.6")throw Error("review protobuf CLI pruning for changed version");for(const name of ["pbjs","pbts"]){const shim="node_modules/.bin/"+name;try{const dest=fs.readlinkSync(shim);if(dest.startsWith("../protobufjs/"))fs.unlinkSync(shim);else throw Error("unexpected protobuf bin target: "+name)}catch(e){if(e.code!=="ENOENT")throw e}}' \
    && rm -rf node_modules/protobufjs/cli \
    && npm cache clean --force

# Nonactivated candidate: final base digest is pinned by the proof runner.
# Copy only the official, tested glibc Node binary and production payload.
RUN install -d -m 0750 /runtime-cache
FROM gcr.io/distroless/cc-debian13@sha256:46bae1955087b0be4992274c775bbc94896c664fad4a45c0ab0cbbb6d4cf47ea
WORKDIR /app
COPY --from=builder /usr/local/bin/node /usr/local/bin/node
COPY package.json ./
COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY --from=production-deps --chown=65532:65532 /runtime-cache /var/cache/papel/embeddings
ENV PATH=/usr/local/bin:/usr/bin:/bin
ENV HF_CACHE_DIR=/var/cache/papel/embeddings
ENV HOME=/home/nonroot
ENV NODE_ENV=production PORT=3001 SEARCH_BACKEND=opensearch REDPANDA_COMPRESSION=zstd REDPANDA_ZSTD_LEVEL=1
USER 65532:65532
EXPOSE 3001
HEALTHCHECK --interval=30s --timeout=10s --start-period=10s --retries=3 CMD ["/usr/local/bin/node","-e","fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health',{signal:AbortSignal.timeout(5000)}).then(r=>{if(!r.ok)process.exitCode=1}).catch(()=>{process.exitCode=1})"]
ENTRYPOINT []
CMD ["/usr/local/bin/node","dist/index.js"]
