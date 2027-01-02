#!/usr/bin/env bash
# The emulators the cloud adapters' tests run against, in one Docker Compose project
# (scripts/emulators.compose.yml):
#   azurite       Azure Blob Storage     AZURITE_URL, AZURITE_ACCOUNT, AZURITE_KEY
#   seaweedfs     S3                     SEAWEED_S3_URL
#   fake-gcs      Google Cloud Storage   FAKE_GCS_URL
#   lowkey-vault  Azure Key Vault        LOWKEY_VAULT_URL
#   local-kms     AWS KMS                LOCAL_KMS_URL
#
#   scripts/emulators.sh up     start them, wait until each answers, and check each is set up right
#   scripts/emulators.sh env    print the export lines the tests read: eval "$(scripts/emulators.sh env)"
#   scripts/emulators.sh down   stop them, drop their data and Azurite's key
#
# One project per checkout and user, and per CI job, with every port on 127.0.0.1 at a port Docker
# picks: several runs may share one machine, and none meets another's emulators. A test
# that needs one is skipped when its variable is unset, and fails when it is unset in CI.
#
# Azurite's account key is made up on `up` and kept in a file of mode 0600 in the project's own
# folder under $RUNNER_TEMP in CI, else $TMPDIR, outside the repository: no key is written into the
# repository, not even Azurite's published development one. `env` prints it, so treat that output
# as a secret, and it prints nothing when the key is missing.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
file="$root/scripts/emulators.compose.yml"
if [[ -n "${GITHUB_RUN_ID:-}" ]]; then
  # In CI the name carries the run id, the attempt and the job, so a cleanup can match it and remove
  # the containers of a job that died before `down`. The project makes no network or volume
  # (scripts/emulators.compose.yml), so the containers are all it leaves.
  project="$(printf 'onebrain-emulators-%s-%s-%s' "$GITHUB_RUN_ID" "${GITHUB_RUN_ATTEMPT:-1}" \
    "${GITHUB_JOB:-job}" | tr '[:upper:]' '[:lower:]' | tr -c 'a-z0-9-' '-')"
else
  tag="$(printf '%s' "${GITHUB_RUN_ID:-}-${GITHUB_RUN_ATTEMPT:-}-${GITHUB_JOB:-}-$(id -u)-$root" | cksum | cut -d ' ' -f 1)"
  project="onebrain-emulators-$tag"
fi
# The job's own temporary folder in CI, else this user's.
state="${RUNNER_TEMP:-${TMPDIR:-/tmp}}/$project"
key_file="$state/azurite.key"
account=onebrainemu

compose() { docker compose --project-name "$project" --file "$file" "$@"; }

# Azurite's account key, as `up` made it.
key() {
  if [[ ! -s "$key_file" ]]; then
    echo "emulators.sh: Azurite's key is missing; start the emulators with scripts/emulators.sh up" >&2
    exit 1
  fi
  cat "$key_file"
}

# 127.0.0.1 and the host port Docker gave a service's port.
address() {
  local published
  published="$(compose port "$1" "$2" 2>/dev/null | head -n 1)"
  if [[ -z "$published" ]]; then
    echo "emulators.sh: $1 is not running; start it with scripts/emulators.sh up" >&2
    exit 1
  fi
  echo "127.0.0.1:${published##*:}"
}

# The five addresses, as the tests read them.
urls() {
  local azurite seaweedfs gcs vault kms
  azurite="$(address azurite 10000)"
  seaweedfs="$(address seaweedfs 8333)"
  gcs="$(address fake-gcs 4443)"
  vault="$(address lowkey-vault 8443)"
  kms="$(address local-kms 8080)"
  AZURITE_URL="http://$azurite/$account"
  SEAWEED_S3_URL="http://$seaweedfs"
  FAKE_GCS_URL="http://$gcs"
  LOWKEY_VAULT_URL="https://$vault"
  LOCAL_KMS_URL="http://$kms"
}

# Waits until the emulator itself answers, with any HTTP status: curl exits 0 then, and not on a
# refused or reset connection.
wait_for() {
  local service="$1" url="$2" waited
  for ((waited = 0; waited < 120; waited++)); do
    if curl --silent --insecure --output /dev/null --max-time 2 "$url"; then return 0; fi
    sleep 1
  done
  echo "emulators.sh: $service did not answer within 120 s" >&2
  compose logs --tail 20 "$service" >&2 || true
  exit 1
}

# One real call per emulator, after it answers: each answers 200 only when it is set up as the
# tests expect (graph 2.2), so a wrong setting fails here and not in a later adapter's tests.
# Azurite is proven by its own tests.
expect_ok() {
  local service="$1" what="$2" status
  shift 2
  status="$(curl --silent --insecure --output /dev/null --write-out '%{http_code}' --max-time 10 \
    "$@" || true)"
  if [[ "$status" != 200 ]]; then
    echo "emulators.sh: $service answered $status to $what, not 200: it is not set up as the tests expect" >&2
    compose logs --tail 20 "$service" >&2 || true
    exit 1
  fi
}

if ! docker compose version >/dev/null 2>&1; then
  echo "emulators.sh: needs Docker with Compose (docker compose)" >&2
  exit 1
fi

case "${1:-}" in
  up)
    # A folder of this user's own, readable by nobody else, made once and kept until `down`.
    mkdir -p -m 0700 "$state"
    if [[ ! -O "$state" ]]; then
      echo "emulators.sh: $state belongs to another user" >&2
      exit 1
    fi
    if [[ ! -s "$key_file" ]]; then
      (umask 077 && openssl rand -base64 64 | tr -d '\n' >"$key_file")
    fi
    AZURITE_KEY="$(key)" compose up --detach --quiet-pull --remove-orphans
    urls
    wait_for azurite "$AZURITE_URL?comp=list"
    wait_for seaweedfs "$SEAWEED_S3_URL/"
    wait_for fake-gcs "$FAKE_GCS_URL/storage/v1/b"
    wait_for lowkey-vault "$LOWKEY_VAULT_URL/ping"
    wait_for local-kms "$LOCAL_KMS_URL/"
    # An unsigned list of buckets: authentication is off.
    expect_ok seaweedfs "an unsigned S3 list of buckets" "$SEAWEED_S3_URL/"
    expect_ok fake-gcs "a list of buckets over plain http" "$FAKE_GCS_URL/storage/v1/b?project=test"
    # Any bearer token, and the default vault at whatever port Docker picked (relaxed ports).
    expect_ok lowkey-vault "a list of keys with any token" --header 'Authorization: Bearer x' \
      "$LOWKEY_VAULT_URL/keys?api-version=7.4"
    expect_ok local-kms "ListKeys" --request POST --header 'X-Amz-Target: TrentService.ListKeys' \
      --header 'Content-Type: application/x-amz-json-1.1' --data '{}' "$LOCAL_KMS_URL/"
    echo "emulators.sh: all five answer (project $project)" >&2
    ;;
  env)
    urls
    # On a line of its own, so a missing key stops the script before anything is printed.
    azurite_key="$(key)"
    printf 'export %s=%s\n' \
      AZURITE_URL "$AZURITE_URL" \
      AZURITE_ACCOUNT "$account" \
      AZURITE_KEY "$azurite_key" \
      SEAWEED_S3_URL "$SEAWEED_S3_URL" \
      FAKE_GCS_URL "$FAKE_GCS_URL" \
      LOWKEY_VAULT_URL "$LOWKEY_VAULT_URL" \
      LOCAL_KMS_URL "$LOCAL_KMS_URL"
    ;;
  down)
    # On a busy machine Docker can fail to stop a container that has just ended ("is zombie and can
    # not be killed"), which failed CI jobs whose tests had all passed. Moments later it
    # can, so this tries again, and still fails when the containers do not go away.
    for wait in 5 15 30 0; do
      if compose down --volumes --remove-orphans --timeout 5; then break; fi
      if [[ "$wait" == 0 ]]; then exit 1; fi
      echo "emulators.sh: Docker could not remove the emulators, trying again in $wait s" >&2
      sleep "$wait"
    done
    rm -rf "$state"
    ;;
  *)
    echo "Usage: scripts/emulators.sh up | env | down" >&2
    exit 2
    ;;
esac
