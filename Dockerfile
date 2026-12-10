# Not built or run yet: Docker was not available where this was written.
#
#   docker build -t chat-with-documents .
#   docker run -p 4000:4000 -v cwyd-data:/data -e ANTHROPIC_API_KEY chat-with-documents
#
# Run one container only: the embedded database cannot be shared. The first start downloads the
# embedding model into /data/models. NODE_ENV=production makes the session cookie Secure, so serve it
# over HTTPS (set TRUST_PROXY=1 behind a reverse proxy). See README.md.
FROM node:22-bookworm-slim AS build
WORKDIR /app
# The skipped script would download GPU libraries that are not used.
ENV ONNXRUNTIME_NODE_INSTALL=skip NEXT_TELEMETRY_DISABLED=1
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
WORKDIR /app
# HOST: a published port cannot reach a server that listens on the container's loopback only.
ENV NODE_ENV=production DATA_DIR=/data HOST=0.0.0.0
COPY --from=build /app /app
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 4000
CMD ["node", "scripts/start.mjs", "--serve"]
