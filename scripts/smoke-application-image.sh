#!/bin/sh

set -eu

repository_root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
image="ifnet-application-smoke:${GITHUB_RUN_ID:-local}-$$"

cleanup() {
  docker image rm "$image" >/dev/null 2>&1 || true
}
trap cleanup EXIT HUP INT TERM

docker build \
  --file "$repository_root/infra/node/Dockerfile" \
  --tag "$image" \
  "$repository_root"

docker run --rm "$image" wb-identity --help | grep -q '^Usage:$'
