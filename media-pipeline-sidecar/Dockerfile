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

# The media safety model (OwenElliott/image-safety-classifier-xs, about 13 MB) at a pinned
# revision, checked against its sha256; localVisualReview.ts checks the digest again on load.
# The build fails rather than shipping an image without it.
RUN mkdir -p /app/models && node -e "\
const url='https://huggingface.co/OwenElliott/image-safety-classifier-xs/resolve/606ad3dfd6a023215e3ab0797040437cc365977b/onnx/image-safety-classifier-xs.onnx';\
const want='8c28c49d9075f3ad15ebdc2961f02d5b3f99be944815b848b49c9f0e6f3fb689';\
(async()=>{for(let i=1;;i++){try{const r=await fetch(url);if(!r.ok)throw Error('HTTP '+r.status);\
const b=Buffer.from(await r.arrayBuffer());const got=require('crypto').createHash('sha256').update(b).digest('hex');\
if(got!==want)throw Error('digest '+got);require('fs').writeFileSync('/app/models/visual-review.onnx',b);\
console.log('visual review model',b.length,'bytes');return}catch(e){if(i>=3)throw e;console.log('retry',e.message);\
await new Promise(r=>setTimeout(r,2000*i))}}})().catch(e=>{console.error(e);process.exit(1)})"

FROM node:22.24.0-alpine@sha256:2dcba0c1231f6aeb65339ab6c76a46f4c1e5f697de5a48243abdcbf50edbc498 AS runtime
WORKDIR /app
RUN apk add --no-cache ffmpeg \
    && ffmpeg -hide_banner -encoders | grep -q ' libsvtav1 ' \
    && ffmpeg -hide_banner -encoders | grep -q ' libopus '
# Preserve npm until every hosted API/worker start override has been
# independently verified and migrated to the direct Node entrypoints.
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/models ./models
COPY package.json ./
COPY src ./src
COPY scripts ./scripts
COPY tsconfig.json ./

ENV NODE_ENV=production \
    FFMPEG_PATH=/usr/bin/ffmpeg \
    FFPROBE_PATH=/usr/bin/ffprobe \
    MEDIA_LOCAL_VISUAL_REVIEW_MODEL_PATH=/app/models/visual-review.onnx
EXPOSE 8090

CMD ["npm", "start"]
