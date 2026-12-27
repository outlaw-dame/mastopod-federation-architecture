# The speech runtime is built for glibc, so Debian rather than Alpine.
FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e AS models
WORKDIR /app
COPY models.json ./
COPY src/fetchModels.ts ./src/
# Baked in: starting the service then needs no other server. The build fails on a file that isn't the pinned one.
RUN node src/fetchModels.ts /models

FROM node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY --from=models /models /models
COPY src ./src
ENV NODE_ENV=production CAPTIONS_MODELS=/models
USER node
EXPOSE 8790
CMD ["node", "src/main.ts"]
