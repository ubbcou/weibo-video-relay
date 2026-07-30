FROM node:22-alpine AS web-builder

RUN corepack enable && corepack prepare pnpm@10.15.1 --activate

WORKDIR /app
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store \
  && pnpm install --frozen-lockfile \
  && pnpm --filter @ifnet/contracts build \
  && pnpm --filter @ifnet/web build

FROM nginx:1.29-alpine

RUN apk add --no-cache openssl

COPY infra/nginx/default.conf /etc/nginx/conf.d/default.conf
COPY infra/nginx/security-headers.conf /etc/nginx/ifnet-security-headers.conf
COPY infra/nginx/bootstrap-tls.sh /opt/ifnet/bootstrap-tls.sh
COPY infra/nginx/host-proxy.conf.template /opt/ifnet/host-proxy.conf.template
COPY infra/nginx/production.conf.template /opt/ifnet/production.conf.template
COPY infra/nginx/start-host-proxy.sh /opt/ifnet/start-host-proxy.sh
COPY infra/nginx/start-production.sh /opt/ifnet/start-production.sh
COPY --from=web-builder /app/apps/web/dist /usr/share/nginx/html

RUN mkdir -p /data/downloads
