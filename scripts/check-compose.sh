#!/bin/sh

set -eu

repository_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
cd "$repository_root"

docker compose -f compose.yaml config --quiet

APP_DOMAIN=wb.ifnet.top \
APP_PORT=80 \
CERTBOT_EMAIL=ci@example.com \
PREVIEW_TOKEN_SECRET=ci-only-secret-with-at-least-32-characters \
VISITOR_SUBJECT_SECRET=ci-only-stable-visitor-secret-at-least-32-characters \
APP_IMAGE_REF=ghcr.io/example/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
EDGE_IMAGE_REF=ghcr.io/example/edge@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb \
docker compose -f compose.yaml -f compose.production.yaml config --quiet

APP_DOMAIN=wb.ifnet.top \
APP_BIND_ADDRESS=127.0.0.1 \
APP_PORT=18080 \
CERTBOT_EMAIL=ci@example.com \
PREVIEW_TOKEN_SECRET=ci-only-secret-with-at-least-32-characters \
VISITOR_SUBJECT_SECRET=ci-only-stable-visitor-secret-at-least-32-characters \
APP_IMAGE_REF=ghcr.io/example/app@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa \
EDGE_IMAGE_REF=ghcr.io/example/edge@sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb \
docker compose -f compose.yaml -f compose.host-production.yaml config --quiet

for script in \
  infra/host-nginx/reload-nginx.sh \
  infra/node/wb-identity \
  infra/release-agent/install.sh \
  infra/release-agent/install-tools.sh \
  infra/certbot/renew-loop.sh \
  infra/nginx/bootstrap-tls.sh \
  infra/nginx/start-host-proxy.sh \
  infra/nginx/start-production.sh \
  scripts/backup-production.sh \
  scripts/deploy-production.sh \
  scripts/smoke-application-image.sh \
  scripts/wb-release-agent.sh \
  scripts/verify-production.sh
do
  sh -n "$script"
done
