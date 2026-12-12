FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY mcp/package.json mcp/package-lock.json ./mcp/
RUN npm ci --prefix mcp
COPY tools/load.mjs ./tools/load.mjs
COPY tools/timeline-api.mjs tools/timeline-api.d.mts ./tools/
COPY src/core ./src/core
COPY src/locales/ru.json ./src/locales/ru.json
COPY mcp/tsconfig.json ./mcp/tsconfig.json
COPY mcp/src ./mcp/src
RUN npm --prefix mcp run build

FROM node:22-alpine
ENV NODE_ENV=production PORT=8080 HOST=0.0.0.0 BACKUP_DIR=/data/backups AUDIT_PATH=/var/log/marketkernel-mcp/audit.jsonl
WORKDIR /app
RUN mkdir -p /data/backups /var/log/marketkernel-mcp && chown -R node:node /data /var/log/marketkernel-mcp
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/mcp/node_modules ./mcp/node_modules
COPY --from=build --chown=node:node /app/mcp/package.json /app/mcp/package.json
COPY --from=build --chown=node:node /app/mcp/dist ./mcp/dist
COPY --from=build --chown=node:node /app/tools/load.mjs ./tools/load.mjs
COPY --from=build --chown=node:node /app/tools/timeline-api.mjs ./tools/timeline-api.mjs
COPY --from=build --chown=node:node /app/src/core ./src/core
COPY --from=build --chown=node:node /app/src/locales/ru.json ./src/locales/ru.json
USER node
EXPOSE 8080
CMD ["node", "/app/mcp/dist/server.js"]
