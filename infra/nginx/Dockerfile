FROM node:22-alpine AS web-builder

RUN corepack enable && corepack prepare pnpm@10.15.1 --activate

WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile \
  && pnpm --filter @ifnet/contracts build \
  && pnpm --filter @ifnet/web build

FROM nginx:1.29-alpine

COPY infra/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY --from=web-builder /app/apps/web/dist /usr/share/nginx/html

RUN mkdir -p /data/downloads
