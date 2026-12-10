# Build context is the repo root (see docker-compose.yml) so documents and eval files are available.
FROM node:22-slim AS build
WORKDIR /app
COPY api/package.json api/package-lock.json ./
RUN npm ci
COPY api/tsconfig.json ./
COPY api/src ./src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production \
    DOCS_DIR=/data/docs \
    EVAL_DIR=/eval \
    MODEL_CACHE_DIR=/models
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY api/package.json ./
COPY data/docs /data/docs
COPY eval /eval
EXPOSE 8080
CMD ["node", "dist/server.js"]
