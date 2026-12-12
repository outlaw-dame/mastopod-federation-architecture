# Node 20 is EOL. Match the Node 22 line used by media CI and Fedify.
# Node 22.24.0 security release; immutable Alpine base verified by run
# 48447049433/job 148813337793. Candidate until exact-image qualification.
FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS dependencies

WORKDIR /app

# SVT-AV1 and Opus make the royalty-free renditions for our own apps; the
# build fails rather than shipping an ffmpeg that would silently skip them.
COPY package*.json ./
# Local development can use the npm fallback tools, but the container uses
# the explicit system FFmpeg/FFprobe paths below. Do not ship their redundant
# binary payloads (including the obsolete ffmpeg-static 7.0.2 executable).
# Remove within the install layer so bytes never enter the final image.
RUN npm ci \
    && rm -f node_modules/ffmpeg-static/ffmpeg \
    && rm -rf node_modules/ffprobe-static/bin \
    && npm cache clean --force

FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runtime
WORKDIR /app
RUN apk add --no-cache ffmpeg \
    && ffmpeg -hide_banner -encoders | grep -q ' libsvtav1 ' \
    && ffmpeg -hide_banner -encoders | grep -q ' libopus ' \
    && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /opt/yarn* \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY scripts ./scripts
COPY tsconfig.json ./

ENV NODE_ENV=production \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe
EXPOSE 8090

CMD ["node", "--import", "tsx", "src/server/queueIngress.ts"]
