FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
ARG SOURCE_COMMIT
RUN npm run build -- --library library

FROM nginx:stable-alpine
COPY --from=build /app/build/pages/ /usr/share/nginx/html/
COPY --from=build /app/LICENSE /usr/share/licenses/marketkernel-timeline/LICENSE
