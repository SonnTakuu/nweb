FROM python:3.12-slim AS web
RUN pip install --no-cache-dir Pillow==11.3.0
ARG GIT_COMMIT=
ENV NWEB_COMMIT=$GIT_COMMIT
WORKDIR /src
COPY VERSION .
COPY backend/src/deployment-schema.json backend/src/deployment-schema.json
COPY frontend/ frontend/
WORKDIR /src/frontend
RUN python -B build.py

FROM node:22-bookworm-slim AS dependencies
WORKDIR /app/backend
COPY backend/package*.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# FFmpeg/ffprobe handle video edits. The HEIF tools decode HEIC previews.
# Inspect the shipped version and flags with dpkg-query -W ffmpeg and ffmpeg -buildconf.
# Package notices are under /usr/share/doc/ffmpeg/copyright.
FROM node:22-bookworm-slim AS media-runtime
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg libheif-examples \
    && rm -rf /var/lib/apt/lists/*

FROM media-runtime
WORKDIR /app/backend
ENV NODE_ENV=production NWEB_BRAND=/run/nweb-brand NWEB_WEB_DIR=/app/web
COPY --from=dependencies /app/backend/node_modules ./node_modules
COPY backend/package*.json backend/i18n-*.json ./
COPY backend/src ./src
COPY backend/vendor ./vendor
COPY backend/scripts/reset-password.mjs backend/scripts/isolated-user.mjs backend/scripts/collab-token.mjs backend/scripts/import-memos.mjs backend/scripts/sync-auto-participants.mjs ./scripts/
COPY backend/LICENSES ./LICENSES
COPY VERSION LICENSE NOTICE THIRD_PARTY_NOTICES /app/
COPY licenses/ /app/licenses/
COPY brands/example /run/nweb-brand
COPY --from=web /src/frontend/out/web /app/web
RUN mkdir -p /data/files && chown -R node:node /data
USER node
EXPOSE 18080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.NWEB_PORT||18080)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["node","src/server.mjs"]
