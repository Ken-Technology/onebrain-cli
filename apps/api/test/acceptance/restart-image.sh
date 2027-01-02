#!/usr/bin/env bash
# Restarts the API and the worker of one stack of the built image, which boot-image.sh started, and
# waits until both are back. image-setup.ts runs it before every acceptance file in CI job
# "Acceptance on the built image", for the stack the file runs on, so no file meets another's
# in-memory caches. Exits 1 when three attempts fail.
#   restart-image.sh <run id> <stack>
# Needs ONEBRAIN_ACCEPTANCE_API_URL, that stack's, which boot-image.sh wrote.
#
# The two share the -net container's network namespace (boot-image.sh), which holds their ports
# through a restart. Docker gives them 40 s to stop, as a server's stop_grace_period does: the
# worker's pg-boss stop waits up to 30 s for a running job, and Docker's default 10 s killed such
# a worker, after which Docker sometimes lost the container's exit event.
# An API that does not answer, or a worker that has not logged "Worker started" again within 60 s of
# the API answering, is restarted again, three times at most. A restart Docker itself refuses ("did
# not receive an exit event", "is zombie and can not be killed") counts as one of those attempts
# instead of failing the job. It can leave a container Docker still calls running with no worker in
# it, so the worker's own log line is the check, not the container's state.
# Both waits look every 0.2 s: once a second cost about a minute a run (DEV-34258). The worker logs a
# few lines a start, so reading its whole log that often costs little.
set -euo pipefail

run="${1:?the run id boot-image.sh was given}" stack="${2:?the number of the stack to restart}"
url="${ONEBRAIN_ACCEPTANCE_API_URL:?boot-image.sh writes it}"
api="onebrain-acceptance-$run-$stack-api" worker="onebrain-acceptance-$run-$stack-worker"
starts() { docker logs "$worker" 2>&1 | grep -c '"message":"Worker started"' || true; }

for attempt in 1 2 3; do
  before="$(starts)"
  if ! docker restart -t 40 "$api" "$worker" >/dev/null; then
    echo "::warning title=docker restart::Docker could not restart the API or the worker of stack $stack on attempt $attempt"
    sleep 5
    docker start "$api" "$worker" >/dev/null || true
  fi
  # -s without -S: a refused connection while the API starts is no news, five times a second.
  if ! timeout 60 bash -c "until curl -fs '$url/healthz' >/dev/null; do sleep 0.2; done"; then
    echo "::warning title=api restart::the API of stack $stack did not answer after restart $attempt"
    docker logs --tail 5 "$api" || true
    continue
  fi
  deadline=$((SECONDS + 60))
  while ((SECONDS < deadline)); do
    if (($(starts) > before)); then
      exit 0
    fi
    sleep 0.2
  done
  echo "::warning title=worker restart::the worker of stack $stack did not start within 60 s of restart $attempt"
  docker logs --tail 5 "$worker" || true
done
exit 1
