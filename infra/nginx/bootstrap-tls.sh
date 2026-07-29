#!/bin/sh

set -eu

domain=${APP_DOMAIN:?APP_DOMAIN is required}
case "$domain" in
  '' | *[!a-z0-9.-]* | .* | *..* | *.)
    echo "APP_DOMAIN is not a valid lowercase DNS name" >&2
    exit 1
    ;;
esac

certificate=/etc/nginx/bootstrap/fullchain.pem
private_key=/etc/nginx/bootstrap/privkey.pem

if [ -s "$certificate" ] && [ -s "$private_key" ]; then
  exit 0
fi

mkdir -p /etc/nginx/bootstrap
openssl req \
  -x509 \
  -nodes \
  -newkey rsa:2048 \
  -days 1 \
  -keyout "$private_key" \
  -out "$certificate" \
  -subj "/CN=$domain" \
  -addext "subjectAltName=DNS:$domain" >/dev/null 2>&1
chmod 600 "$private_key"
