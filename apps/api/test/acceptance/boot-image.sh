#!/usr/bin/env bash
# Boots the built image against an empty Postgres for the acceptance files (CI job
# "Acceptance on the built image") and prints KEY=value lines for $GITHUB_ENV.
#   boot-image.sh <image> <admin database url> <run id> <docker network> <admin database url on that network>
# The first URL is how this process and the tests reach Postgres (its published port on
# 127.0.0.1), the second how a container on <docker network> does (the job's service network and
# the service's name there).
#
# It boots ONEBRAIN_ACCEPTANCE_STACKS stacks, one when unset, numbered from 1 (DEV-35565): the
# acceptance files run on all of them at once, each Vitest worker on a stack of its own
# (image.config.ts). A stack is the containers onebrain-acceptance-<run id>-<stack>-{net,api,worker,
# issuer,model}, the volume onebrain-acceptance-<run id>-<stack>-anchors (the audit anchors, and the
# originals in originals/), a database, a key file and ports of its own. The job's clean-up step
# removes exactly those. Stack 1 has the database the URLs name, and each other stack one beside it,
# <name>_<stack>, made here. Every stack's KEY=value lines go to <folder>/<stack>/env, which
# image-setup.ts reads for the stack of its worker, and stack 1's are printed too: the job's other
# steps (the admin page, the browser test) use stack 1. A file that stops its stack's API learns the
# container's name from them (agent-messages-world.ts).
#
# No container uses the host's network (DEV-2876). On rootless Docker the "host" network is
# RootlessKit's namespace: a port a container listens on there never reaches this process, and a
# container cannot reach a server on the host's loopback. So one container, -net, owns a
# network namespace on <docker network> and publishes the API's, the issuer's and the fake model's
# ports on the host's 127.0.0.1, and the other four join its namespace. Inside it and on the host,
# http://127.0.0.1:<port> names the same server, which the issuer's URL has to: the API in the
# namespace and the browser on the host both use it. It works the same on a rootful daemon.
set -euo pipefail

image="$1" host_admin_url="$2" run="$3" network="${4:?the docker network Postgres is on}"
admin_url="${5:?the admin database url as a container on that network reaches it}"
root="$(cd "$(dirname "$0")/../../../.." && pwd)"
stacks="${ONEBRAIN_ACCEPTANCE_STACKS:-1}"
[[ "$stacks" =~ ^[1-9][0-9]*$ ]] || { echo "ONEBRAIN_ACCEPTANCE_STACKS is '$stacks', not a count of stacks" >&2; exit 1; }
# One stack a call: the call without a stack's number makes one for each, one after another, so a
# stack's -net container holds its ports before the next stack looks for free ones.
if [[ -z "${6:-}" ]]; then
  for stack in $(seq 1 "$stacks"); do
    bash "$0" "$image" "$host_admin_url" "$run" "$network" "$admin_url" "$stack"
  done
  exit 0
fi
stack="$6"
# The stack's own folder, in the run's: the run's holds what the stacks share (image-setup.ts).
dir="${RUNNER_TEMP:-/tmp}/onebrain-acceptance-$run/$stack"
mkdir -p "$dir"
# What every container and the volume of this stack is named by.
prefix="onebrain-acceptance-$run-$stack"

# Free ports, because several runs may share a host and Docker publishes three of the four on its
# 127.0.0.1. Taken from 30000 up to just below the kernel's ephemeral range, never from listen(0):
# a port in the ephemeral range can be a connection's source port by the time Docker binds it, and
# a rootless Docker daemon may pick its own published ports below 30000, which an explicit port
# there could meet. Each port is checked by binding it on 127.0.0.1 and on the wildcard address.
# The -net container holds the published
# ports for the whole run, so a restarted API or worker finds its port free.
# The count of ports, then the range's start.
free_ports() {
  node -e '
    const net = require("node:net");
    const [count, low] = process.argv.slice(1).map(Number);
    const bound = (port, host) => new Promise((ok) => {
      const s = net.createServer().once("error", () => ok(0));
      s.listen({ port, host }, () => { const p = s.address().port; s.close(() => ok(p)); });
    });
    (async () => {
      const ports = [];
      while (ports.length < count) {
        let port = 0;
        for (let n = 0; !port && n < 50; n++) {
          const p = low > 30000 ? 30000 + Math.floor(Math.random() * (low - 30000)) : await bound(0, "127.0.0.1");
          if (p && !ports.includes(p) && (await bound(p, "127.0.0.1")) && (await bound(p))) port = p;
        }
        if (!port) throw new Error("no free port in 50 tries");
        ports.push(port);
      }
      console.log(ports.join(" "));
    })();' "$1" "$2"
}
ephemeral_low="$(cut -f1 /proc/sys/net/ipv4/ip_local_port_range 2>/dev/null || echo 32768)"
if ((ephemeral_low <= 30000)); then
  echo "the ephemeral port range starts at $ephemeral_low: the ports come from listen(0)" >&2
fi
read -r api_port worker_port issuer_port model_port < <(free_ports 4 "$ephemeral_low")
echo "stack $stack ports: api $api_port, worker $worker_port, issuer $issuer_port, model $model_port (the ephemeral range starts at $ephemeral_low)" >&2
json() { node -e "console.log(JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8'))[process.argv[2]])" "$dir/issuer.json" "$1"; }
# An admin URL with another role (its default local password), and localhost as 127.0.0.1.
role_url() {
  node -e "const u = new URL(process.argv[1]); if (u.hostname === 'localhost') u.hostname = '127.0.0.1'; if (process.argv[2]) u.username = u.password = process.argv[2]; console.log(u.href)" "$1" "${2:-}"
}
# A stack after the first has a database of its own, made as the admin through the published port
# with the checkout's own Postgres client. Postgres holds every stack's connections: see ci.yml.
if ((stack > 1)); then
  beside() { node -e "const u = new URL(process.argv[1]); u.pathname += '_' + process.argv[2]; console.log(u.href)" "$1" "$stack"; }
  (cd "$root/packages/db" && node --input-type=module -e '
    import postgres from "postgres";
    const [server, database] = process.argv.slice(1).map((url) => new URL(url));
    if (server.hostname === "localhost") server.hostname = "127.0.0.1";
    const sql = postgres(server.href, { max: 1, onnotice: () => {} });
    await sql.unsafe(`create database "${database.pathname.slice(1).replaceAll(`"`, `""`)}"`);
    await sql.end();' "$host_admin_url" "$(beside "$host_admin_url")")
  admin_url="$(beside "$admin_url")" host_admin_url="$(beside "$host_admin_url")"
fi
# For the containers, on the network.
app_url="$(role_url "$admin_url" onebrain_app)" worker_url="$(role_url "$admin_url" onebrain_worker)"
loop_url="$(role_url "$admin_url" onebrain_loop)"
# For this process and the tests, through the published port.
host_admin_url="$(role_url "$host_admin_url")" host_app_url="$(role_url "$host_admin_url" onebrain_app)"
host_worker_url="$(role_url "$host_admin_url" onebrain_worker)" host_loop_url="$(role_url "$host_admin_url" onebrain_loop)"

# A key file for this run only. The containers and the test process (bootstrap) read the same one.
head -c 32 /dev/urandom | base64 >"$dir/kek"
chmod 644 "$dir/kek"
# The image runs with NODE_ENV=production, where the API and the worker need the /embed secret.
embed_token="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"

# The namespace the API, the worker, the issuer and the fake model share, with the three ports the
# tests and the browser use published on the host's 127.0.0.1.
net="$prefix-net"
docker run -d --name "$net" --network "$network" \
  -p "127.0.0.1:$api_port:$api_port" -p "127.0.0.1:$issuer_port:$issuer_port" \
  -p "127.0.0.1:$model_port:$model_port" \
  "$image" sleep infinity >/dev/null

# A test server from this checkout (the image holds no test files), in the namespace: the checkout is
# mounted read-only, and --host 0.0.0.0 because Docker forwards a published port to the container's
# own address, not its loopback. It prints one JSON line once it listens; that line goes to <dir>.
serve() {
  local name="$1" script="$2" port="$3" out="$dir/$1.json"
  docker run -d --name "$prefix-$name" --network "container:$net" \
    -v "$root:/checkout:ro" -w /checkout "$image" node "$script" --port "$port" --host 0.0.0.0 >/dev/null
  for _ in $(seq 1 100); do
    docker logs "$prefix-$name" 2>/dev/null >"$out" || true
    [[ -s "$out" ]] && return 0
    sleep 0.2
  done
  echo "the test $name did not start" >&2
  docker logs "$prefix-$name" >&2 || true
  return 1
}
serve issuer apps/api/test/issuer.ts "$issuer_port"
issuer="$(json issuer)" audience="$(json audience)" client_id="$(json clientId)"

# The fake model, started like the issuer: the loop's only model endpoint in these tests.
serve model packages/domain/test/models/fake-model.ts "$model_port"
model_url="$(node -e "console.log(JSON.parse(require('node:fs').readFileSync(process.argv[1], 'utf8')).url)" "$dir/model.json")"
# The same three entries, prices and calibration as modelEndpoints() in helpers.ts. The key is made up for this run.
model_endpoints="$(node -e '
  const entry = (name, path, verifier) => ({ name, url: process.argv[1] + path, shape: "openai", model: "fake-model",
    keyEnv: "FAKE_MODEL_KEY", batch: "openai", prices: { input: 1, cachedInput: 0.5, output: 2 },
    ...(verifier ? { verifier: { precision: 0.95, items: 100, measuredAt: "2026-11-22" } } : {}) });
  console.log(JSON.stringify([entry("fake", "/v1", true), entry("fake-uncalibrated", "/v1", false),
    entry("fake-down", "/down/v1", false)]));' "$model_url")"
model_key="fake-model-$(head -c 8 /dev/urandom | od -An -tx1 | tr -d ' \n')"
# For both containers: the worker calls the model, and the API checks an endpoint and its key when
# an admin saves the loop's settings. Only the worker gets the loop's database URL.
model_env=(-e MODEL_ENDPOINTS="$model_endpoints" -e MODEL_DEFAULT=fake -e MODEL_ALLOW_PRIVATE=true -e FAKE_MODEL_KEY="$model_key")

# The app roles' passwords are named because for this container Postgres is not on localhost, where migrate
# refuses its defaults (rolePasswords in packages/core/src/env.ts). They are those defaults, the ones role_url
# puts into the URLs above.
docker run --rm --network "$network" -e DATABASE_URL="$admin_url" \
  -e ONEBRAIN_APP_DB_PASSWORD=onebrain_app -e ONEBRAIN_WORKER_DB_PASSWORD=onebrain_worker \
  -e ONEBRAIN_LOOP_DB_PASSWORD=onebrain_loop \
  "$image" node packages/db/src/migrate.ts >&2

# The audit anchor file, as on the server: the worker appends to it and the API reads it in
# GET audit/verify, read-only. A named volume, so it works wherever the runner itself runs, owned by
# the image's user: the worker writes the file with mode 0600 and both run as that user.
anchors="$prefix-anchors"
anchor_file=/var/lib/onebrain/anchors/audit-anchors.log
docker volume create "$anchors" >/dev/null
# The originals live in the same volume, in originals/: one volume, so the job's clean-up step
# needs no new name. Mode 700, owned by the image's user.
originals_sub=originals
docker run --rm --user root -v "$anchors:/var/lib/onebrain/anchors" "$image" \
  sh -c "mkdir -p /var/lib/onebrain/anchors/$originals_sub \
    && chown node:node /var/lib/onebrain/anchors /var/lib/onebrain/anchors/$originals_sub \
    && chmod 700 /var/lib/onebrain/anchors/$originals_sub" >&2

# Created, given the key file, then started: docker cp works wherever the runner itself runs.
# The image runs as USER node, hence the file's mode 644. --init: CI restarts both before every
# acceptance file, and with node as PID 1 the restart sometimes found it a zombie Docker could not
# kill, which failed the job. Docker's init reaps it and forwards the signal.
start() {
  local name="$1"
  shift
  docker create --init --name "$name" --network "container:$net" -e ONEBRAIN_KEK_FILE=/tmp/kek "$@" >/dev/null
  docker cp "$dir/kek" "$name:/tmp/kek" >&2
  docker start "$name" >/dev/null
}
start "$prefix-worker" \
  -e DATABASE_WORKER_URL="$worker_url" -e DATABASE_LOOP_URL="$loop_url" -e WORKER_PORT="$worker_port" -e EMBEDDINGS=fake \
  -e WORKER_EMBED_TOKEN="$embed_token" \
  -e AUDIT_ANCHOR_FILE="$anchor_file" -v "$anchors:/var/lib/onebrain/anchors" \
  -e ORIGINALS_DIR="/var/lib/onebrain/anchors/$originals_sub" -e ORIGINALS_MIN_FREE_BYTES=0 \
  "${model_env[@]}" \
  "$image" node apps/worker/src/index.ts
# The API reads the anchors read-only, as on the server. It writes originals, so the same volume is
# mounted once more, writable, for originals/ only by its setting.
# OIDC_WEB_CLIENT_ID: the issuer's client id, so a browser signs in to the admin page
# (apps/web/e2e/admin.spec.ts).
start "$prefix-api" \
  -e DATABASE_APP_URL="$app_url" -e PORT="$api_port" -e PUBLIC_URL="http://127.0.0.1:$api_port" \
  -e OIDC_ISSUER="$issuer" -e OIDC_AUDIENCE="$audience" -e OIDC_WEB_CLIENT_ID="$client_id" \
  -e EMBEDDINGS=fake -e EMBED_URL="http://127.0.0.1:$worker_port/embed" \
  -e WORKER_EMBED_TOKEN="$embed_token" \
  -e AUDIT_ANCHOR_FILE="$anchor_file" -v "$anchors:/var/lib/onebrain/anchors:ro" \
  -v "$anchors:/var/lib/onebrain/shared" \
  -e ORIGINALS_DIR="/var/lib/onebrain/shared/$originals_sub" -e ORIGINALS_MIN_FREE_BYTES=0 \
  "${model_env[@]}" \
  "$image" node apps/api/src/index.ts

for _ in $(seq 1 60); do
  if curl --fail --silent --max-time 2 "http://127.0.0.1:$api_port/healthz" >/dev/null; then
    printf '%s\n' \
      "ONEBRAIN_ACCEPTANCE_API_URL=http://127.0.0.1:$api_port" \
      "ONEBRAIN_ACCEPTANCE_ISSUER_URL=$issuer" "ONEBRAIN_ACCEPTANCE_MODEL_URL=$model_url" \
      "ONEBRAIN_ACCEPTANCE_WORKER_URL=$host_worker_url" "ONEBRAIN_ACCEPTANCE_LOOP_URL=$host_loop_url" \
      "DATABASE_URL=$host_admin_url" "DATABASE_APP_URL=$host_app_url" "ONEBRAIN_KEK_FILE=$dir/kek" \
      "ONEBRAIN_ACCEPTANCE_API_CONTAINER=$prefix-api" >"$dir/env"
    ((stack > 1)) || cat "$dir/env"
    exit 0
  fi
  sleep 1
done
echo "stack $stack: the API did not answer /healthz within 60 seconds" >&2
docker logs "$prefix-api" >&2 || true
docker logs "$prefix-worker" >&2 || true
exit 1
