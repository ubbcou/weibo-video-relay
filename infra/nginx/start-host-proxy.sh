#!/bin/sh

set -eu

domain=${APP_DOMAIN:?APP_DOMAIN is required}
case "$domain" in
  '' | *[!a-z0-9.-]* | .* | *..* | *.)
    echo "APP_DOMAIN is not a valid lowercase DNS name" >&2
    exit 1
    ;;
esac

export APP_DOMAIN
envsubst '${APP_DOMAIN}' \
  </opt/ifnet/host-proxy.conf.template \
  >/etc/nginx/conf.d/default.conf

exec nginx -g 'daemon off;'
