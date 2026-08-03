#!/bin/sh

set -eu

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this installer as root" >&2
  exit 1
fi

repository_root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
runtime_directory=${DEPLOYMENT_RUNTIME_DIR:-/usr/local/lib/wb-release-agent/runtime}
config_directory=${DEPLOYMENT_CONFIG_DIR:-/etc/wb-release-agent}
state_directory=${DEPLOYMENT_STATE_DIR:-/var/lib/wb-release-agent}

for command in cosign oras jq docker systemctl systemd-analyze; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "Missing required command: $command" >&2
    exit 1
  }
done

install -d -m 755 -o root -g root "$runtime_directory/scripts" "$runtime_directory/infra/certbot"
install -d -m 700 -o root -g root "$config_directory" "$config_directory/docker" "$state_directory"
install -m 755 -o root -g root "$repository_root/scripts/wb-release-agent.sh" /usr/local/sbin/wb-release-agent
install -m 755 -o root -g root "$repository_root/scripts/deploy-production.sh" "$runtime_directory/scripts/deploy-production.sh"
install -m 644 -o root -g root "$repository_root/compose.yaml" "$runtime_directory/compose.yaml"
install -m 644 -o root -g root "$repository_root/compose.host-production.yaml" "$runtime_directory/compose.host-production.yaml"
install -m 644 -o root -g root "$repository_root/compose.production.yaml" "$runtime_directory/compose.production.yaml"
install -m 755 -o root -g root \
  "$repository_root/infra/certbot/renew-loop.sh" \
  "$runtime_directory/infra/certbot/renew-loop.sh"
install -m 644 -o root -g root \
  "$repository_root/infra/release-agent/wb-release-agent.service" \
  /etc/systemd/system/wb-release-agent.service
install -m 644 -o root -g root \
  "$repository_root/infra/release-agent/wb-release-agent.timer" \
  /etc/systemd/system/wb-release-agent.timer

if [ ! -f "$config_directory/agent.env" ]; then
  install -m 600 -o root -g root \
    "$repository_root/infra/release-agent/agent.env.example" \
    "$config_directory/agent.env"
fi

systemd-analyze verify /etc/systemd/system/wb-release-agent.service /etc/systemd/system/wb-release-agent.timer
systemctl daemon-reload

if [ ! -f "$config_directory/production.env" ]; then
  echo "Installed in observe-only mode. Copy the existing production environment to:" >&2
  echo "  $config_directory/production.env" >&2
  echo "Keep it owned by root with mode 600 before enabling apply mode." >&2
fi

echo "Release agent installed. Enable shadow polling with:" >&2
echo "  systemctl enable --now wb-release-agent.timer" >&2
