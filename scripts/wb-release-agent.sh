#!/bin/sh

set -eu
umask 077

deployment_repository=${DEPLOYMENT_REPOSITORY:-ghcr.io/ubbcou/weibo-video-relay-deployment}
trusted_repository=${TRUSTED_REPOSITORY:-ubbcou/weibo-video-relay}
trusted_image_prefix=${TRUSTED_IMAGE_PREFIX:-ghcr.io/ubbcou/weibo-video-relay}
promotion_workflow=${PROMOTION_WORKFLOW:-promote-production.yml}
build_workflow=${BUILD_WORKFLOW:-ci.yml}
oidc_issuer=${COSIGN_OIDC_ISSUER:-https://token.actions.githubusercontent.com}
deployment_mode_was_set=${DEPLOYMENT_MODE+x}
deployment_mode=${DEPLOYMENT_MODE:-observe}
agent_environment_file=${AGENT_ENV_FILE:-/etc/wb-release-agent/agent.env}
state_directory=${DEPLOYMENT_STATE_DIR:-/var/lib/wb-release-agent}
runtime_directory=${DEPLOYMENT_RUNTIME_DIR:-/usr/local/lib/wb-release-agent/runtime}
environment_file=${ENV_FILE:-/etc/wb-release-agent/production.env}
deploy_script=${DEPLOY_SCRIPT:-$runtime_directory/scripts/deploy-production.sh}
oras_bin=${ORAS_BIN:-oras}
cosign_bin=${COSIGN_BIN:-cosign}
docker_bin=${DOCKER_BIN:-docker}
jq_bin=${JQ_BIN:-jq}

promotion_identity="https://github.com/$trusted_repository/.github/workflows/$promotion_workflow@refs/heads/main"
working_directory=
lock_directory=

log() {
  printf '%s wb-release-agent: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2
}

cleanup() {
  if [ -n "$working_directory" ] && [ -d "$working_directory" ]; then
    rm -rf "$working_directory"
  fi
  if [ -n "$lock_directory" ] && [ -d "$lock_directory" ]; then
    rmdir "$lock_directory" 2>/dev/null || true
  fi
}
trap cleanup EXIT HUP INT TERM

require_command() {
  command -v "$1" >/dev/null 2>&1 || {
    log "missing required command: $1"
    exit 1
  }
}

require_file() {
  [ -f "$1" ] || {
    log "missing required file: $1"
    exit 1
  }
}

acquire_lock() {
  mkdir -p "$state_directory"
  lock_directory="$state_directory/.lock"
  if ! mkdir "$lock_directory" 2>/dev/null; then
    log "another release-agent operation is already running"
    exit 1
  fi
}

read_number() {
  file=$1
  field=$2
  if [ -f "$file" ]; then
    "$jq_bin" -er ".$field | numbers" "$file" 2>/dev/null || printf '0\n'
  else
    printf '0\n'
  fi
}

is_newer() {
  candidate_run=$1
  candidate_attempt=$2
  state_file=$3
  current_run=$(read_number "$state_file" runId)
  current_attempt=$(read_number "$state_file" runAttempt)

  [ "$candidate_run" -gt "$current_run" ] || {
    [ "$candidate_run" -eq "$current_run" ] && [ "$candidate_attempt" -gt "$current_attempt" ]
  }
}

validate_image_reference() {
  expected_repository=$1
  image_reference=$2
  case "$image_reference" in
    "$expected_repository"@sha256:*) ;;
    *) return 1 ;;
  esac
  digest=${image_reference#*@sha256:}
  printf '%s\n' "$digest" | grep -Eq '^[0-9a-f]{64}$'
}

prepare_candidate() {
  tag=$1
  candidate_run=$2
  candidate_attempt=$3
  candidate_directory="$working_directory/$tag"
  mkdir -p "$candidate_directory"

  intent_digest=$($oras_bin resolve "$deployment_repository:$tag") || return 1
  printf '%s\n' "$intent_digest" | grep -Eq '^sha256:[0-9a-f]{64}$' || return 1
  intent_reference="$deployment_repository@$intent_digest"
  "$cosign_bin" verify \
    --certificate-identity "$promotion_identity" \
    --certificate-oidc-issuer "$oidc_issuer" \
    "$intent_reference" >/dev/null || return 1
  "$oras_bin" pull --output "$candidate_directory" "$intent_reference" >/dev/null || return 1
  intent_file="$candidate_directory/deployment-intent.json"
  [ -f "$intent_file" ] || return 1

  "$jq_bin" -e \
    'type == "object" and
     .schemaVersion == 1 and
     (.runId | type == "number") and
     (.runAttempt | type == "number") and
     (.releaseTag | type == "string") and
     (.commit | type == "string") and
     (.appImage | type == "string") and
     (.edgeImage | type == "string") and
     (.createdAt | type == "string")' \
    "$intent_file" >/dev/null || return 1

  intent_run=$($jq_bin -r '.runId' "$intent_file")
  intent_attempt=$($jq_bin -r '.runAttempt' "$intent_file")
  release_tag=$($jq_bin -r '.releaseTag' "$intent_file")
  commit=$($jq_bin -r '.commit' "$intent_file")
  app_image=$($jq_bin -r '.appImage' "$intent_file")
  edge_image=$($jq_bin -r '.edgeImage' "$intent_file")

  [ "$intent_run" -eq "$candidate_run" ] || return 1
  [ "$intent_attempt" -eq "$candidate_attempt" ] || return 1
  printf '%s\n' "$release_tag" | grep -Eq '^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.-]+)?$' || return 1
  printf '%s\n' "$commit" | grep -Eq '^[0-9a-f]{40}$' || return 1
  validate_image_reference "${trusted_image_prefix}-app" "$app_image" || return 1
  validate_image_reference "${trusted_image_prefix}-edge" "$edge_image" || return 1

  image_identity="https://github.com/$trusted_repository/.github/workflows/$build_workflow@refs/tags/$release_tag"
  for image_reference in "$app_image" "$edge_image"; do
    "$cosign_bin" verify \
      --certificate-identity "$image_identity" \
      --certificate-oidc-issuer "$oidc_issuer" \
      "$image_reference" >/dev/null || return 1
  done

  prepared_intent_file=$intent_file
  prepared_intent_reference=$intent_reference
}

find_candidate() {
  comparison_file=$1
  rejected=0
  prepared_intent_file=
  prepared_intent_reference=
  working_directory=$(mktemp -d)

  if ! tags=$($oras_bin repo tags "$deployment_repository"); then
    log "failed to list deployment intent tags from $deployment_repository"
    return 3
  fi
  candidates=$(printf '%s\n' "$tags" |
    grep -E '^production-[0-9]{1,18}-[0-9]{1,6}$' |
    sort -t- -k2,2nr -k3,3nr || true)

  for tag in $candidates; do
    remainder=${tag#production-}
    candidate_run=${remainder%-*}
    candidate_attempt=${remainder##*-}
    if ! is_newer "$candidate_run" "$candidate_attempt" "$comparison_file"; then
      continue
    fi
    if prepare_candidate "$tag" "$candidate_run" "$candidate_attempt"; then
      log "accepted signed deployment intent $prepared_intent_reference"
      return 0
    fi
    rejected=1
    log "rejected invalid deployment intent tag $tag"
  done

  if [ "$rejected" -eq 1 ]; then
    return 2
  fi
  return 1
}

atomic_copy() {
  source_file=$1
  destination_file=$2
  temporary_file="$destination_file.tmp.$$"
  cp "$source_file" "$temporary_file"
  chmod 600 "$temporary_file"
  mv "$temporary_file" "$destination_file"
}

apply_intent() {
  intent_file=$1
  app_image=$($jq_bin -r '.appImage' "$intent_file")
  edge_image=$($jq_bin -r '.edgeImage' "$intent_file")
  release_tag=$($jq_bin -r '.releaseTag' "$intent_file")
  commit=$($jq_bin -r '.commit' "$intent_file")

  "$docker_bin" pull "$app_image"
  "$docker_bin" pull "$edge_image"
  (
    export APP_IMAGE_REF="$app_image"
    export EDGE_IMAGE_REF="$edge_image"
    export RELEASE_TAG="$commit"
    export RELEASE_VERSION="$release_tag"
    export DEPLOY_STRATEGY=pull
    export ENV_FILE="$environment_file"
    "$deploy_script"
  )
}

reconcile() {
  case "$deployment_mode" in
    observe | apply) ;;
    *)
      log "DEPLOYMENT_MODE must be observe or apply"
      exit 1
      ;;
  esac

  acquire_lock
  comparison_file="$state_directory/current.json"
  if [ "$deployment_mode" = observe ]; then
    comparison_file="$state_directory/observed.json"
  else
    require_file "$environment_file"
    require_file "$deploy_script"
  fi

  candidate_status=0
  find_candidate "$comparison_file" || candidate_status=$?
  case "$candidate_status" in
    0) ;;
    1)
      log "no newer signed deployment intent"
      return 0
      ;;
    2)
      log "new deployment intent tags were present but none passed verification"
      return 1
      ;;
    *) return "$candidate_status" ;;
  esac

  if [ "$deployment_mode" = observe ]; then
    atomic_copy "$prepared_intent_file" "$state_directory/observed.json"
    log "observe-only verification completed; production was not changed"
    return 0
  fi

  if apply_intent "$prepared_intent_file"; then
    if [ -f "$state_directory/current.json" ]; then
      atomic_copy "$state_directory/current.json" "$state_directory/previous.json"
    fi
    atomic_copy "$prepared_intent_file" "$state_directory/current.json"
    rm -f "$state_directory/observed.json"
    log "production deployment completed"
    return 0
  fi

  failed_run=$($jq_bin -r '.runId' "$prepared_intent_file")
  failed_attempt=$($jq_bin -r '.runAttempt' "$prepared_intent_file")
  atomic_copy "$prepared_intent_file" "$state_directory/failed-$failed_run-$failed_attempt.json"
  log "production deployment failed"
  if [ -f "$state_directory/current.json" ]; then
    log "attempting automatic rollback to the current verified release"
    if apply_intent "$state_directory/current.json"; then
      log "automatic rollback completed"
    else
      log "automatic rollback failed; operator intervention is required"
    fi
  fi
  return 1
}

rollback() {
  acquire_lock
  require_file "$environment_file"
  require_file "$deploy_script"
  require_file "$state_directory/current.json"
  require_file "$state_directory/previous.json"

  rollback_copy="$state_directory/rollback.$$.json"
  atomic_copy "$state_directory/previous.json" "$rollback_copy"
  if ! apply_intent "$rollback_copy"; then
    rm -f "$rollback_copy"
    log "rollback deployment failed"
    return 1
  fi
  atomic_copy "$state_directory/current.json" "$state_directory/previous.json"
  atomic_copy "$rollback_copy" "$state_directory/current.json"
  rm -f "$rollback_copy"
  log "manual rollback completed"
}

status() {
  mkdir -p "$state_directory"
  status_mode=$deployment_mode
  if [ -z "$deployment_mode_was_set" ] && [ -f "$agent_environment_file" ]; then
    while IFS='=' read -r key value; do
      [ "$key" != DEPLOYMENT_MODE ] || status_mode=$value
    done < "$agent_environment_file"
  fi
  current_file=/dev/null
  previous_file=/dev/null
  observed_file=/dev/null
  [ ! -f "$state_directory/current.json" ] || current_file="$state_directory/current.json"
  [ ! -f "$state_directory/previous.json" ] || previous_file="$state_directory/previous.json"
  [ ! -f "$state_directory/observed.json" ] || observed_file="$state_directory/observed.json"
  "$jq_bin" -n \
    --arg mode "$status_mode" \
    --slurpfile current "$current_file" \
    --slurpfile previous "$previous_file" \
    --slurpfile observed "$observed_file" \
    '{mode:$mode,current:($current[0] // null),previous:($previous[0] // null),observed:($observed[0] // null)}'
}

case "${1:-reconcile}" in
  reconcile)
    for required in "$oras_bin" "$cosign_bin" "$docker_bin" "$jq_bin" grep sort mktemp; do
      require_command "$required"
    done
    reconcile
    ;;
  rollback)
    for required in "$docker_bin" "$jq_bin"; do
      require_command "$required"
    done
    rollback
    ;;
  status)
    require_command "$jq_bin"
    status
    ;;
  *)
    echo "Usage: $0 [reconcile|rollback|status]" >&2
    exit 2
    ;;
esac
