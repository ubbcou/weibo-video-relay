#!/bin/sh

set -eu

: "${APP_DOMAIN:?APP_DOMAIN is required}"
: "${CERTBOT_EMAIL:?CERTBOT_EMAIL is required}"

while :; do
  certbot renew \
    --webroot \
    --webroot-path /var/www/certbot \
    --quiet || echo "Certificate renewal failed; retrying in 12 hours" >&2
  sleep 12h
done
