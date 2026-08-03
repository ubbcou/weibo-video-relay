#!/bin/sh

set -eu
umask 077

if [ "$(id -u)" -ne 0 ]; then
  echo "Run this installer as root" >&2
  exit 1
fi

for command in curl sha256sum tar install mktemp; do
  command -v "$command" >/dev/null 2>&1 || {
    echo "Missing required command: $command" >&2
    exit 1
  }
done

cosign_version=3.1.2
oras_version=1.3.3
case "$(uname -m)" in
  x86_64)
    architecture=amd64
    cosign_sha256=f7622ed3cf22e55e1ae6377c080979ff77a22da9981c11df222a2e444991e7cf
    oras_sha256=9ce999f8d2de03fc03968b29d743077a58783e545e5eaa53917ca177352d0e59
    ;;
  aarch64 | arm64)
    architecture=arm64
    cosign_sha256=90e7ae0b5dfd60f20816b52c012addf7fc055ebcc7bea4ce81c428ca8518c302
    oras_sha256=ac7156f93a21e903f7ad606c792f3560f17e0cd0e36365634701b1e7cc4e4eca
    ;;
  *)
    echo "Unsupported architecture: $(uname -m)" >&2
    exit 1
    ;;
esac

temporary_directory=$(mktemp -d)
trap 'rm -rf "$temporary_directory"' EXIT HUP INT TERM

cosign_asset="cosign-linux-$architecture"
cosign_path="$temporary_directory/$cosign_asset"
curl --proto '=https' --tlsv1.2 --fail --location --show-error \
  --output "$cosign_path" \
  "https://github.com/sigstore/cosign/releases/download/v$cosign_version/$cosign_asset"
printf '%s  %s\n' "$cosign_sha256" "$cosign_path" | sha256sum --check --status
install -m 755 -o root -g root "$cosign_path" /usr/local/bin/cosign

oras_asset="oras_${oras_version}_linux_${architecture}.tar.gz"
oras_archive="$temporary_directory/$oras_asset"
curl --proto '=https' --tlsv1.2 --fail --location --show-error \
  --output "$oras_archive" \
  "https://github.com/oras-project/oras/releases/download/v$oras_version/$oras_asset"
printf '%s  %s\n' "$oras_sha256" "$oras_archive" | sha256sum --check --status
tar -xzf "$oras_archive" -C "$temporary_directory" oras
install -m 755 -o root -g root "$temporary_directory/oras" /usr/local/bin/oras

cosign version
oras version
