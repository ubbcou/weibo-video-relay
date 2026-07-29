#!/bin/sh

set -eu

domain=${APP_DOMAIN:?APP_DOMAIN is required}
case "$domain" in
  '' | *[!a-z0-9.-]* | .* | *..* | *.)
    echo "APP_DOMAIN is not a valid lowercase DNS name" >&2
    exit 1
    ;;
esac

template=/opt/ifnet/production.conf.template
configuration=/etc/nginx/conf.d/default.conf

select_certificate() {
  live_directory="/etc/letsencrypt/live/$domain"
  if [ -s "$live_directory/fullchain.pem" ] && [ -s "$live_directory/privkey.pem" ]; then
    TLS_CERTIFICATE="$live_directory/fullchain.pem"
    TLS_PRIVATE_KEY="$live_directory/privkey.pem"
  else
    TLS_CERTIFICATE=/etc/nginx/bootstrap/fullchain.pem
    TLS_PRIVATE_KEY=/etc/nginx/bootstrap/privkey.pem
  fi
  export APP_DOMAIN TLS_CERTIFICATE TLS_PRIVATE_KEY
}

render_configuration() {
  select_certificate
  envsubst '${APP_DOMAIN} ${TLS_CERTIFICATE} ${TLS_PRIVATE_KEY}' \
    <"$template" >"$configuration"
}

certificate_fingerprint() {
  select_certificate
  sha256sum "$TLS_CERTIFICATE" | cut -d ' ' -f 1
}

render_configuration
last_fingerprint=$(certificate_fingerprint)

(
  while sleep 300; do
    current_fingerprint=$(certificate_fingerprint)
    if [ "$current_fingerprint" != "$last_fingerprint" ]; then
      render_configuration
      if nginx -t; then
        nginx -s reload
        last_fingerprint=$current_fingerprint
      fi
    fi
  done
) &

exec nginx -g 'daemon off;'
