#!/bin/sh

set -eu

repository_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
environment_file=${ENV_FILE:-"$repository_root/.env.production"}
project_name=${COMPOSE_PROJECT_NAME:-wb-ifnet}
deployment_strategy=${DEPLOY_STRATEGY:-build}

if [ ! -f "$environment_file" ]; then
  echo "Missing $environment_file; copy .env.production.example and fill it first" >&2
  exit 1
fi

read_environment() {
  key=$1
  sed -n "s/^${key}=//p" "$environment_file" | tail -n 1
}

domain=$(read_environment APP_DOMAIN)
email=$(read_environment CERTBOT_EMAIL)
port=$(read_environment APP_PORT)
secret=$(read_environment PREVIEW_TOKEN_SECRET)

case "$domain" in
  '' | *[!a-z0-9.-]* | .* | *..* | *.)
    echo "APP_DOMAIN must be a lowercase DNS name" >&2
    exit 1
    ;;
esac
case "$email" in
  *@*.*) ;;
  *)
    echo "CERTBOT_EMAIL must be a valid operations email" >&2
    exit 1
    ;;
esac
if [ "$port" != 80 ]; then
  echo "APP_PORT must be 80 in production" >&2
  exit 1
fi
if [ "${#secret}" -lt 32 ] || [ "$secret" = replace-with-output-from-openssl-rand-base64-48 ]; then
  echo "PREVIEW_TOKEN_SECRET must be a generated secret of at least 32 characters" >&2
  exit 1
fi

cd "$repository_root"
release_tag=${RELEASE_TAG:-$(git rev-parse --short=12 HEAD)}
export RELEASE_TAG

compose() {
  docker compose \
    --project-name "$project_name" \
    --env-file "$environment_file" \
    -f compose.yaml \
    -f compose.production.yaml \
    "$@"
}

wait_for_http() {
  attempts=0
  until curl --fail --silent --show-error -H "Host: $domain" http://127.0.0.1/healthz \
    >/dev/null
  do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 30 ]; then
      echo "Timed out waiting for the HTTP edge" >&2
      return 1
    fi
    sleep 2
  done
}

wait_for_https() {
  attempts=0
  until curl --fail --silent --show-error \
    --resolve "$domain:443:127.0.0.1" \
    "https://$domain/api/health/live" >/dev/null
  do
    attempts=$((attempts + 1))
    if [ "$attempts" -ge 30 ]; then
      echo "Timed out waiting for the HTTPS API" >&2
      return 1
    fi
    sleep 2
  done
}

compose config --quiet
case "$deployment_strategy" in
  build)
    compose build
    ;;
  pull)
    compose pull edge api worker redis certbot-renew
    ;;
  *)
    echo "DEPLOY_STRATEGY must be build or pull" >&2
    exit 1
    ;;
esac
compose run --rm tls-bootstrap
compose up -d --remove-orphans redis api worker edge
wait_for_http

compose run --rm --entrypoint certbot certbot-renew \
  certonly \
  --webroot \
  --webroot-path /var/www/certbot \
  --domain "$domain" \
  --email "$email" \
  --agree-tos \
  --no-eff-email \
  --non-interactive \
  --keep-until-expiring

compose restart edge
compose up -d certbot-renew
wait_for_https
compose ps

echo "Production release $release_tag ($deployment_strategy) is running at https://$domain"
