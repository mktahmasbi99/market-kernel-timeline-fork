FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG SOURCE_COMMIT
RUN npm run build -- --library library

FROM node:22-alpine
WORKDIR /app
COPY --from=build /app/build/pages/ /app/public/
COPY server.mjs /app/server.mjs
COPY --from=build /app/LICENSE /usr/share/licenses/marketkernel-timeline/LICENSE
ENV PORT=80 TIMELINE_SAVE_DIR=/data/timelines
EXPOSE 80
CMD ["node", "/app/server.mjs"]
