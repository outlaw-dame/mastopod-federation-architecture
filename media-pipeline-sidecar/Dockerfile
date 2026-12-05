FROM node:20-alpine

WORKDIR /app

# SVT-AV1 and Opus make the royalty-free renditions for our own apps; the
# build fails rather than shipping an ffmpeg that would silently skip them.
RUN apk add --no-cache ffmpeg \
    && ffmpeg -hide_banner -encoders | grep -q ' libsvtav1 ' \
    && ffmpeg -hide_banner -encoders | grep -q ' libopus '

COPY package*.json ./
RUN npm ci

COPY src ./src
COPY scripts ./scripts
COPY tsconfig.json ./

ENV NODE_ENV=production \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe
EXPOSE 8090

CMD ["npm", "start"]
