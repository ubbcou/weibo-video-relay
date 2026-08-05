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
deployment_mode=$(read_environment PRODUCTION_DEPLOYMENT_MODE)
bind_address=$(read_environment APP_BIND_ADDRESS)
port=$(read_environment APP_PORT)
secret=$(read_environment PREVIEW_TOKEN_SECRET)
visitor_subject_secret=$(read_environment VISITOR_SUBJECT_SECRET)
deployment_mode=${deployment_mode:-standalone}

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
case "$deployment_mode" in
  standalone)
    if [ "$port" != 80 ]; then
      echo "APP_PORT must be 80 in standalone production" >&2
      exit 1
    fi
    ;;
  host-proxy)
    if [ "$bind_address" != 127.0.0.1 ]; then
      echo "APP_BIND_ADDRESS must be 127.0.0.1 in host-proxy production" >&2
      exit 1
    fi
    case "$port" in
      '' | *[!0-9]*)
        echo "APP_PORT must be a numeric loopback port in host-proxy production" >&2
        exit 1
        ;;
    esac
    if [ "$port" -lt 1024 ] || [ "$port" -gt 65535 ]; then
      echo "APP_PORT must be between 1024 and 65535 in host-proxy production" >&2
      exit 1
    fi
    ;;
  *)
    echo "PRODUCTION_DEPLOYMENT_MODE must be standalone or host-proxy" >&2
    exit 1
    ;;
esac
if [ "${#secret}" -lt 32 ] || [ "$secret" = replace-with-output-from-openssl-rand-base64-48 ]; then
  echo "PREVIEW_TOKEN_SECRET must be a generated secret of at least 32 characters" >&2
  exit 1
fi
if [ "${#visitor_subject_secret}" -lt 32 ] || [ "$visitor_subject_secret" = replace-with-separate-output-from-openssl-rand-base64-48 ]; then
  echo "VISITOR_SUBJECT_SECRET must be a separate stable secret of at least 32 characters" >&2
  exit 1
fi

cd "$repository_root"
release_tag=${RELEASE_TAG:-$(git rev-parse --short=12 HEAD)}
export RELEASE_TAG

compose() {
  case "$deployment_mode" in
    standalone)
      docker compose \
        --project-name "$project_name" \
        --env-file "$environment_file" \
        -f compose.yaml \
        -f compose.production.yaml \
        "$@"
      ;;
    host-proxy)
      docker compose \
        --project-name "$project_name" \
        --env-file "$environment_file" \
        -f compose.yaml \
        -f compose.host-production.yaml \
        "$@"
      ;;
  esac
}

pull_images() {
  attempt=1
  while ! compose pull "$@"; do
    if [ "$attempt" -ge 4 ]; then
      echo "Failed to pull production images after $attempt attempts" >&2
      return 1
    fi

    delay=$((attempt * 10))
    echo "Image pull attempt $attempt failed; retrying in ${delay}s" >&2
    sleep "$delay"
    attempt=$((attempt + 1))
  done
}

require_digest_image() {
  variable_name=$1
  image_reference=$2

  if ! printf '%s\n' "$image_reference" | grep -Eq '^[^[:space:]@]+@sha256:[0-9a-f]{64}$'; then
    echo "$variable_name must be a full immutable image reference ending in @sha256:<64 lowercase hex characters>" >&2
    return 1
  fi
}

wait_for_http() {
  attempts=0
  until curl --fail --silent --show-error \
    -H "Host: $domain" \
    -H "X-Real-IP: 127.0.0.1" \
    -H "X-Forwarded-For: 127.0.0.1" \
    -H "X-Forwarded-Proto: https" \
    "http://127.0.0.1:$port/api/health/ready" >/dev/null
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
    "https://$domain/api/health/ready" >/dev/null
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
    require_digest_image APP_IMAGE_REF "${APP_IMAGE_REF:-}"
    require_digest_image EDGE_IMAGE_REF "${EDGE_IMAGE_REF:-}"
    if [ "$deployment_mode" = standalone ]; then
      pull_images edge api worker redis certbot-renew
    else
      pull_images edge api worker redis
    fi
    ;;
  *)
    echo "DEPLOY_STRATEGY must be build or pull" >&2
    exit 1
    ;;
esac
if [ "$deployment_mode" = standalone ]; then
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
else
  compose up -d --remove-orphans redis api worker edge
  wait_for_http
fi
wait_for_https
compose ps

echo "Production release $release_tag ($deployment_strategy, $deployment_mode) is running at https://$domain"
