FROM node:22-alpine

RUN apk add --no-cache ffmpeg yt-dlp

RUN corepack enable && corepack prepare pnpm@10.15.1 --activate

WORKDIR /app

COPY . .

RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
  pnpm config set store-dir /pnpm/store \
  && pnpm install --frozen-lockfile \
  && pnpm --filter @ifnet/contracts build \
  && pnpm --filter @ifnet/download-accounting build \
  && pnpm --filter @ifnet/observability build \
  && pnpm --filter @ifnet/api build \
  && pnpm --filter @ifnet/worker build

RUN install -m 755 infra/node/wb-identity /usr/local/bin/wb-identity

RUN mkdir -p /data/downloads \
  && chown -R node:node /app /data/downloads

USER node
