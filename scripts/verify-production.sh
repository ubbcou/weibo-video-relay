#!/bin/sh

set -eu

domain=${APP_DOMAIN:-wb.ifnet.top}
origin_ip=${ORIGIN_IP:-101.35.246.254}

require_command() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

require_command curl
require_command dig
require_command nc

resolved=$(dig +short A "$domain" | sort -u)
if [ "$resolved" != "$origin_ip" ]; then
  echo "DNS mismatch: $domain resolves to ${resolved:-nothing}, expected $origin_ip" >&2
  exit 1
fi
resolved_ipv6=$(dig +short AAAA "$domain" | sort -u)
if [ -n "$resolved_ipv6" ]; then
  echo "Unexpected AAAA record for $domain: $resolved_ipv6" >&2
  exit 1
fi

http_headers=$(mktemp)
https_headers=$(mktemp)
range_headers=$(mktemp)
authorization_config=$(mktemp)
trap 'rm -f "$http_headers" "$https_headers" "$range_headers" "$authorization_config"' EXIT
chmod 600 "$authorization_config"

curl --silent --show-error --dump-header "$http_headers" --output /dev/null \
  --resolve "$domain:80:$origin_ip" "http://$domain/"
grep -Eq '^HTTP/[0-9.]+ 301' "$http_headers"
grep -Fqi "location: https://$domain/" "$http_headers"

curl --fail --silent --show-error --dump-header "$https_headers" --output /dev/null \
  --resolve "$domain:443:$origin_ip" "https://$domain/api/health/live"
grep -Eq '^HTTP/[0-9.]+ 200' "$https_headers"

wrong_host_status=$(
  curl --insecure --silent --output /dev/null --write-out '%{http_code}' \
    --resolve "wrong-host.invalid:443:$origin_ip" \
    https://wrong-host.invalid/ || true
)
case "$wrong_host_status" in
  000 | 400 | 404) ;;
  *)
    echo "Wrong Host was not rejected; received HTTP $wrong_host_status" >&2
    exit 1
    ;;
esac

internal_status=$(
  curl --silent --output /dev/null --write-out '%{http_code}' \
    --resolve "$domain:443:$origin_ip" \
    "https://$domain/protected-downloads/not-authorized/video.mp4"
)
if [ "$internal_status" != 404 ]; then
  echo "Internal download path returned HTTP $internal_status instead of 404" >&2
  exit 1
fi

for port in 3000 6379; do
  if nc -z -w 3 "$origin_ip" "$port"; then
    echo "Internal port $port is reachable from the public network" >&2
    exit 1
  fi
done

if [ -n "${TASK_ID:-}" ] && [ -n "${TASK_TOKEN:-}" ]; then
  printf 'header = "Authorization: Bearer %s"\n' "$TASK_TOKEN" >"$authorization_config"
  curl --fail --silent --show-error \
    --config "$authorization_config" \
    --range 0-0 \
    --dump-header "$range_headers" \
    --output /dev/null \
    --resolve "$domain:443:$origin_ip" \
    "https://$domain/api/tasks/$TASK_ID/download"
  grep -Eq '^HTTP/[0-9.]+ 206' "$range_headers"
  grep -Fqi 'accept-ranges: bytes' "$range_headers"
else
  echo "Range verification skipped: provide a completed TASK_ID and TASK_TOKEN" >&2
fi

echo "Public production checks passed for https://$domain"
