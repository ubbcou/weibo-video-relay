#!/bin/sh

set -eu
umask 077

repository_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
environment_file=${ENV_FILE:-"$repository_root/.env.production"}
project_name=${COMPOSE_PROJECT_NAME:-wb-ifnet}
backup_root=${BACKUP_ROOT:-/var/backups/wb-ifnet}

if [ ! -f "$environment_file" ]; then
  echo "Missing $environment_file" >&2
  exit 1
fi

read_environment() {
  key=$1
  fallback=$2
  value=$(sed -n "s/^${key}=//p" "$environment_file" | tail -n 1)
  if [ -n "$value" ]; then
    printf '%s\n' "$value"
  else
    printf '%s\n' "$fallback"
  fi
}

downloads_volume=$(read_environment DOWNLOADS_VOLUME_NAME wb_ifnet_downloads)
redis_volume=$(read_environment REDIS_VOLUME_NAME wb_ifnet_redis_data)
letsencrypt_volume=$(read_environment LETSENCRYPT_VOLUME_NAME wb_ifnet_letsencrypt)
deployment_mode=$(read_environment PRODUCTION_DEPLOYMENT_MODE standalone)
timestamp=$(date -u +%Y%m%dT%H%M%SZ)
backup_directory="$backup_root/$timestamp"

mkdir -p "$backup_directory"
backup_directory=$(CDPATH= cd -- "$backup_directory" && pwd)

cd "$repository_root"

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
    *)
      echo "Unsupported PRODUCTION_DEPLOYMENT_MODE: $deployment_mode" >&2
      exit 1
      ;;
  esac
}

resume_services() {
  compose start redis
  compose start api worker
  if [ "$deployment_mode" = standalone ]; then
    compose start edge certbot-renew
  else
    compose start edge
  fi

  for service in redis api worker edge; do
    wait_for_healthy "$service"
  done
}

wait_for_healthy() {
  service=$1
  attempts=0
  while [ "$attempts" -lt 60 ]; do
    container_id=$(compose ps -q "$service")
    if [ -n "$container_id" ]; then
      status=$(
        docker inspect \
          --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' \
          "$container_id"
      )
      case "$status" in
        healthy | running) return 0 ;;
      esac
    fi
    attempts=$((attempts + 1))
    sleep 2
  done

  echo "Timed out waiting for $service to recover after backup" >&2
  return 1
}

count_identity_records() {
  pattern=$1
  count=$(compose exec -T redis sh -c 'redis-cli --scan --pattern "$1" | wc -l' sh "$pattern")
  count=$(printf '%s' "$count" | tr -d '[:space:]')
  case "$count" in
    '' | *[!0-9]*)
      echo "Could not count identity records for backup" >&2
      return 1
      ;;
  esac
  printf '%s\n' "$count"
}

trap resume_services EXIT HUP INT TERM

if [ "$deployment_mode" = standalone ]; then
  compose stop edge certbot-renew worker api
else
  compose stop edge worker api
fi
compose exec -T redis redis-cli SAVE >/dev/null

identity_summary="$backup_directory/identity-record-counts.txt"
{
  echo 'schema=identity:v1'
  printf 'members=%s\n' "$(count_identity_records 'identity:v1:member:*')"
  printf 'credentials=%s\n' "$(count_identity_records 'identity:v1:credential:*')"
  printf 'sessions=%s\n' "$(count_identity_records 'identity:v1:session:*')"
} >"$identity_summary"

compose stop redis

archive_volume() {
  volume=$1
  output=$2
  docker run --rm \
    --volume "$volume:/source:ro" \
    --volume "$backup_directory:/backup" \
    alpine:3.22 \
    tar -C /source -czf "/backup/$output" .
}

archive_volume "$downloads_volume" downloads.tar.gz
archive_volume "$redis_volume" redis-data.tar.gz
if [ "$deployment_mode" = standalone ]; then
  archive_volume "$letsencrypt_volume" letsencrypt.tar.gz
fi

git rev-parse HEAD >"$backup_directory/release.txt"
if [ "$deployment_mode" = standalone ]; then
  sha256sum \
    "$backup_directory/downloads.tar.gz" \
    "$backup_directory/identity-record-counts.txt" \
    "$backup_directory/redis-data.tar.gz" \
    "$backup_directory/letsencrypt.tar.gz" >"$backup_directory/SHA256SUMS"
else
  sha256sum \
    "$backup_directory/downloads.tar.gz" \
    "$backup_directory/identity-record-counts.txt" \
    "$backup_directory/redis-data.tar.gz" >"$backup_directory/SHA256SUMS"
fi

trap - EXIT HUP INT TERM
resume_services

echo "Backup created at $backup_directory"
echo "Store .env.production separately in an encrypted secret manager"
