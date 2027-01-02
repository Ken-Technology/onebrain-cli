#!/usr/bin/env bash
# Proves before a release that an empty machine becomes a One Brain server within 10 minutes, and
# that a lost one comes back elsewhere with at most 5 minutes of its data gone. README, "Prove a
# release on an empty machine", says when to run it.
#
#   scripts/selfhost-accept.sh <ssh target> <second ssh target> --yes <hostname> --yes <hostname>
#   scripts/selfhost-accept.sh --local      two containers of ubuntu:24.04 with a Docker of their own
#
#   --yes <hostname>                        what `hostname` says on a target: a server gets installed there
#   --images <server> <postgres>            images that are here already. Default: built from this commit
#   --model <name> --model-key <file>       a real model for the rule. Default: a stand-in, at no cost
#
# The server is killed on the first target and restored on the second. The script deletes nothing on
# either: at the end both hold a server, and are yours to destroy. Only a `server restore` that fails
# may take back what it has just made itself on the second, and the backups it was given stay there.
# ONEBRAIN_ACCEPT_NEVER holds host names, with * for any text, that are refused whatever is typed.
set -euo pipefail

FIRST_START=600 # seconds, with the images on their way there
MOST_LOST=300   # seconds of saves
root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  sed -n '6,11s/^#  *//p' "$0" >&2
  exit 2
}
local='' model='' model_key=/dev/null server='' postgres='' targets=() typed=()
while (($#)); do
  case $1 in
    --local) local=yes ;;
    --yes) (($# > 1)) || usage; typed+=("$2"); shift ;;
    --images) (($# > 2)) || usage; server=$2 postgres=$3; shift 2 ;;
    --model) (($# > 1)) || usage; model=$2; shift ;;
    --model-key) (($# > 1)) || usage; model_key=$2; shift ;;
    -*) usage ;;
    *) targets+=("$1") ;;
  esac
  shift
done
if [[ $local ]]; then ((${#targets[@]} == 0)) || usage; else ((${#targets[@]} == 1 || ${#targets[@]} == 2)) || usage; fi
if [[ $model && $model_key == /dev/null ]]; then usage; fi

work=$(mktemp -d)
# Its own names: other runs, and a server of this machine's own, may be in the same Docker.
name=ob-ac38-$$
made=()
clean() {
  local one
  if [[ $local ]]; then
    # Only the ones that this run started. They run with --rm: each goes when it stops, and its own
    # volume with it.
    for one in "$name-1" "$name-2"; do
      if [[ -s $work/$one ]]; then docker stop "$one" >/dev/null 2>&1 || true; fi
    done
  elif ((${#made[@]})); then
    docker image rm "${made[@]}" >/dev/null 2>&1 || true
  fi
  rm -rf "$work"
}
trap clean EXIT
trap 'exit 130' INT TERM

# Runs a command on a machine. Standard input goes along: a key travels there, never as an argument.
on() {
  local quote=\'\\\'\' command="export PATH=\"\$HOME/.local/bin:\$PATH\"; set -euo pipefail; $2"
  if [[ $local ]]; then
    docker exec -i "$1" bash -c "$command"
  else
    ssh -o BatchMode=yes -o ServerAliveInterval=15 -- "$1" "bash -c '${command//\'/$quote}'"
  fi
}

# step <what> <function>: runs it, and says how long it took. The first that fails ends the run.
step() {
  local from=$SECONDS code said=pass note=''
  rm -f "$work/note"
  # Not in a condition, where bash would go on after a command that fails.
  set +e
  (
    set -e
    "$2"
  ) >"$work/log" 2>&1
  code=$?
  set -e
  if ((code)); then said=FAIL; fi
  if [[ -s $work/note ]]; then note=": $(<"$work/note")"; fi
  printf '%s  %4d s  %s%s\n' "$said" $((SECONDS - from)) "$1" "$note"
  if ((code == 0)); then return; fi
  # A link or a key in there opens the server for whoever has it.
  tail -n 40 "$work/log" | sed -E 's#(join\#|enter/)[A-Za-z0-9_-]+#\1...#g; s#(obw?_)[A-Za-z0-9_-]{16,}#\1...#g' >&2
  exit 1
}

refuse() {
  echo "refused: $*. Nothing was changed." >&2
  exit 1
}
TWO='the restore needs an empty machine of its own, as nothing is deleted on the first'
# Only reads: the machine's name, what tells it from another of that name, then a line for each thing
# an empty one does not have.
LOOK='hostname
cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo
docker ps --all --format "holds the container {{.Names}}"
docker volume ls --format "holds the volume {{.Name}}"
for folder in ~/.onebrain-server ~/onebrain-accept; do if [ -e "$folder" ]; then echo "holds $folder"; fi; done'
must_be_empty() {
  local found host='' boot='' holds='' one known=$local
  found=$(on "$1" "$LOOK" </dev/null) || refuse "$1 does not answer, or Docker does not answer there"
  { read -r host && read -r boot && read -r holds; } <<<"$found" || true
  set -f # a pattern stays a pattern, whatever files are here
  for one in ${ONEBRAIN_ACCEPT_NEVER:-}; do
    # shellcheck disable=SC2053 # it is a pattern
    if [[ $host == $one ]]; then refuse "$1 is a machine that ONEBRAIN_ACCEPT_NEVER names"; fi
  done
  set +f
  for one in ${typed[@]+"${typed[@]}"}; do if [[ $host == "$one" ]]; then known=yes; fi; done
  if [[ ! $known ]]; then refuse "--yes has to give the name that hostname says on $1"; fi
  if [[ $holds ]]; then refuse "$1 is not empty: it $holds"; fi
  if [[ $host/$boot == "$seen" ]]; then refuse "$first and $1 are one machine: $TWO"; fi
  seen=$host/$boot
}

# An empty Ubuntu with Docker, as a VM of a cloud is. The volume goes with its container.
make_machines() {
  docker build --tag "$name" - <<'END'
FROM ubuntu:24.04
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl docker.io docker-compose-v2 xz-utils
END
  local one
  for one in "$name-1" "$name-2"; do
    # A control group with processes of its own cannot limit the groups in it, so they move aside.
    docker run --detach --rm --cidfile "$work/$one" --privileged --name "$one" --hostname "$one" \
      --volume /var/lib/docker "$name" sh -c '
      cd /sys/fs/cgroup && mkdir -p init && xargs -rn1 <cgroup.procs >init/cgroup.procs
      sed -e "s/ / +/g" -e "s/^/+/" <cgroup.controllers >cgroup.subtree_control
      exec dockerd'
  done
  for one in "$name-1" "$name-2"; do
    timeout 60 bash -c "until docker exec $one docker info; do sleep 1; done"
  done
}

# From the commit, not the folder: what is not committed is in neither image, and tar.umask gives the
# files the modes of a plain checkout, whatever this one's are.
build() {
  local archive=(git -C "$root" -c tar.umask=0022 archive)
  "${archive[@]}" "$commit" | docker build --tag "$server" -
  "${archive[@]}" "$commit:deploy/selfhost" | docker build --tag "$postgres" --file Dockerfile.postgres -
}
# What goes to a machine: the command, as npm would hold it, the installer and the questions. They come
# from the commit too, so a change that is not committed is in none of them, as in none of the images.
CLI='npx --yes --package "$HOME/onebrain-accept/sdk.tgz" --package "$HOME/onebrain-accept/cli.tgz" onebrain'
pack() {
  local from=$work/commit
  mkdir "$work/pack" "$from"
  git -C "$root" archive "$commit" | tar -C "$from" -x
  # What the two packages' builds need, from pnpm's store here: the root's types and their own.
  (cd "$from" && pnpm install --frozen-lockfile --prefer-offline --filter . --filter @useonebrain/cli...)
  (cd "$from/packages/sdk" && pnpm pack --out "$work/pack/sdk.tgz")
  (cd "$from/apps/cli" && pnpm pack --out "$work/pack/cli.tgz")
  # The installer as it is, but for where the packages come from: the published ones are the last release's.
  sed "s|^exec npx --yes @useonebrain/cli |exec $CLI |" "$from/deploy/selfhost/install.sh" >"$work/pack/install.sh"
  grep -qF "exec $CLI server" "$work/pack/install.sh"
  cp "$from/packages/domain/test/models/fake-model.ts" "$work/pack/"
  questions >"$work/pack/accept.mjs"
  cat >"$work/pack/stand-in.yml" <<END
services:
  api: &model
    environment:
      MODEL_ENDPOINTS: '[{"name":"stand-in","url":"http://stand-in:8790/v1","shape":"openai","model":"fake-model","keyEnv":"STAND_IN_KEY","batch":"none","prices":{"input":0,"cachedInput":0,"output":0}}]'
      MODEL_DEFAULT: stand-in
      STAND_IN_KEY: none # one without a key is passed over
      MODEL_ALLOW_PRIVATE: "true"
  worker: *model
  stand-in:
    image: $server
    command: [node, /fake-model.ts, --port, "8790", --host, 0.0.0.0]
    volumes: ["\$HOME/onebrain-accept/fake-model.ts:/fake-model.ts:ro"]
    ports: ["127.0.0.1:8790:8790"]
END
  chmod 755 "$work/pack/install.sh"
  chmod 644 "$work/pack/fake-model.ts" # the container's user reads it
}
send() {
  docker save "$server" "$postgres" | on "$1" 'docker load'
  tar -C "$work/pack" -c . | on "$1" 'mkdir -m 700 ~/onebrain-accept && tar -C ~/onebrain-accept -x --no-same-owner'
}

first_start() {
  local from=$SECONDS with='' took
  send "$first"
  if [[ $model ]]; then with="--model $(printf %q "$model") --model-key -"; fi
  on "$first" "cd ~/onebrain-accept && ./install.sh --email alice@example.com --team Acceptance \
    --server-image $server --postgres-image $postgres --recovery-key-file ~/onebrain-accept/recovery.pem $with" \
    <"$model_key" | tee "$work/up"
  took=$((SECONDS - from))
  echo "$took s of the $FIRST_START it may take" >"$work/note"
  ((took <= FIRST_START))
  on "$first" 'cat ~/onebrain-accept/recovery.pem' >"$work/recovery.pem"
}
healthy() {
  local answer
  answer=$(on "$here" 'curl --fail --silent --show-error --max-time 10 http://localhost:8787/healthz')
  echo "$answer" | tee "$work/note"
  [[ $answer == '{"status":"ok"}' ]]
}
stand_in() {
  on "$first" 'cd ~/.onebrain-server && docker compose --file compose.yml --file ~/onebrain-accept/stand-in.yml \
    up --detach --wait --no-deps api worker stand-in'
}
ask() { on "$here" "node ~/onebrain-accept/accept.mjs $1"; }
join_team() {
  local connect page stand_in=true
  connect=$(grep -oE 'http[^ ]+/join#[A-Za-z0-9_-]+' "$work/up")
  page=$(on "$first" "$CLI server link")
  if [[ $model ]]; then stand_in=false; fi
  printf '{"connect":"%s","page":"%s","standIn":%s}' "$connect" "$page" "$stand_in" | ask join >"$work/team.json"
}
before() { ask answers <"$work/team.json" | tee "$work/before"; }
stream() { ask save <"$work/team.json"; }

# As when the machine burns down: nothing ends cleanly, and only what had reached the backup is left.
# The machine is not used again after this, and what it holds stays there.
burn_down() {
  on "$first" 'docker kill $(docker ps --quiet --filter label=com.docker.compose.project=onebrain) >&2; date +%s' \
    >"$work/killed"
  on "$first" "docker run --entrypoint tar --volume ~/.onebrain-server/backups:/from:ro $postgres -C /from -c ." \
    >"$work/backups.tar"
}
restore() {
  send "$second"
  on "$second" 'mkdir ~/onebrain-accept/backups && tar -C ~/onebrain-accept/backups -x' <"$work/backups.tar"
  on "$second" 'cd ~/onebrain-accept && ./install.sh restore --from ~/onebrain-accept/backups --recovery-key -' \
    <"$work/recovery.pem"
}
after() {
  ask answers <"$work/team.json" >"$work/after"
  diff "$work/before" "$work/after"
}
lost() {
  local newest seconds
  newest=$(ask newest <"$work/team.json")
  seconds=$(($(<"$work/killed") - newest))
  echo "the last $seconds s are lost, of the $MOST_LOST that may be" | tee "$work/note"
  ((seconds <= MOST_LOST))
}

# What runs on the machine itself, as a server without a domain answers there alone. Keys come on
# standard input. It uses the routes and the page that people and their agents use.
questions() {
  cat <<'END'
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

const AT = 'http://localhost:8787';
const TEAM = '/v1/workspaces/acceptance';
const PAID = 'Ana is paid 90k a year';
const OPEN = 'The office opens at nine';
const given = JSON.parse(readFileSync(0, 'utf8'));
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
async function until(what, good) {
  for (const end = Date.now() + 300_000; Date.now() < end; await sleep(1000)) if (await good()) return;
  throw new Error(`not within 5 minutes: ${what}`);
}
async function call(method, path, { key, json, form, headers } = {}) {
  const answer = await fetch(AT + path, {
    method,
    redirect: 'manual',
    headers: {
      ...(key && { authorization: `Bearer ${key}` }),
      ...(json && { 'content-type': 'application/json' }),
      ...headers,
    },
    body: json ? JSON.stringify(json) : form && new URLSearchParams(form),
  });
  return { status: answer.status, cookie: answer.headers.get('set-cookie'), text: await answer.text() };
}
async function must(method, path, more) {
  const { status, cookie, text } = await call(method, path, more);
  if (status >= 400) throw new Error(`${method} ${path} answered ${status}: ${text.slice(0, 500)}`);
  return { cookie, text, body: text.startsWith('{') ? JSON.parse(text) : null };
}
const list = async (key) =>
  (await must('GET', `${TEAM}/memories?folder=team&limit=200`, { key })).body.data.map(({ text }) => text).sort();
const save = async (key, json) => (await must('POST', `${TEAM}/memories`, { key, json })).body.id;

async function join() {
  const device = async (link) =>
    (await must('POST', '/v1/join', { json: { secret: link.split('#')[1], machine: 'laptop' } })).body.key;
  const alice = await device(given.connect);
  const secret = given.page.split('/').at(-1);
  const { cookie } = await must('POST', '/admin/enter', { form: { secret }, headers: { origin: AT } });
  const page = { origin: AT, cookie: cookie.split(';')[0] };
  const keys = {};
  for (const name of ['bob', 'carol']) {
    const form = { workspace: 'acceptance', email: `${name}@example.com`, name, role: 'editor' };
    const { text } = await must('POST', '/admin/people/add?workspace=acceptance', { form, headers: page });
    keys[name] = await device(/http[^\s<"]+\/join#[\w-]+/.exec(text)[0]);
  }
  const headers = { ...page, 'x-onebrain-session': '1' };
  const { token: key } = (await must('POST', '/v1/session/exchange', { headers })).body;

  if (given.standIn) {
    await must('PUT', `${TEAM}/loop/settings`, { key, json: { enabled: true, monthlyCapCents: 500 } });
  }
  // What the stand-in says of the next texts it is asked about: it cannot read.
  const says = async (rules) => {
    if (!given.standIn) return;
    const steps = Array(50).fill({ answer: { answers: [{ n: 1, rules, unsure: false }] } });
    await fetch('http://localhost:8790/__script', { method: 'POST', body: JSON.stringify({ steps }) });
  };
  const { data: members } = (await must('GET', `${TEAM}/members`, { key })).body;
  const bob = members.find(({ email }) => email === 'bob@example.com').principalId;
  await must('POST', `${TEAM}/folders`, { key, json: { path: 'team' } });
  const json = { sentence: 'What people are paid', principalIds: [bob], groupIds: [] };
  const rule = `${TEAM}/access-rules/${(await must('POST', `${TEAM}/access-rules`, { key, json })).body.id}`;
  await must('POST', `${rule}/preview`, { key });
  await until('the preview of the rule', async () => (await must('GET', `${rule}/preview`, { key })).body.ready);
  await must('POST', `${rule}/activate`, { key });
  const rules = async () => (await must('GET', `${TEAM}/access-rules`, { key })).body.data;
  await until('the rule is applied', async () => (await rules())[0].appliedAt);

  // One after the other: until it is checked, a memory shows to Alice alone.
  await says([1]);
  const paid = await save(alice, { text: PAID, folder: 'team' });
  await until('Bob sees what the rule covers', async () => (await list(keys.bob)).includes(PAID));
  await says([]);
  const open = await save(alice, { text: OPEN, folder: 'team' });
  await until('Carol sees the open one', async () => (await list(keys.carol)).includes(OPEN));
  console.log(JSON.stringify({ alice, ...keys, paid, open }));
}

/** What Bob and Carol get. Asked until search by meaning works and two rounds say the same. */
async function answers() {
  const round = async () => {
    const all = {};
    let vector = true;
    for (const name of ['bob', 'carol']) {
      const key = given[name];
      const found = {};
      for (const query of ['What is Ana paid?', 'When does the office open?']) {
        const { body } = await must('POST', `${TEAM}/search`, { key, json: { query } });
        vector &&= body.vector;
        found[query] = body.data.map(({ snippet }) => snippet).sort();
      }
      const one = async (id) => (await call('GET', `${TEAM}/memories/${id}`, { key })).status;
      all[name] = { found, listed: await list(key), paid: await one(given.paid), open: await one(given.open) };
    }
    return { vector, all: JSON.stringify(all, null, 1) };
  };
  let last = '';
  await until('the same answers twice', async () => {
    const { vector, all } = await round();
    const same = vector && all === last;
    last = all;
    if (!same) await sleep(2000);
    return same;
  });
  const { bob, carol } = JSON.parse(last);
  const good =
    bob.found['What is Ana paid?'].join().includes(PAID) &&
    bob.listed.length === 2 && bob.paid === 200 && bob.open === 200 &&
    !JSON.stringify(carol).includes(PAID) &&
    carol.listed.join() === OPEN && carol.paid === 404 && carol.open === 200;
  if (!good) throw new Error(`Bob has to see both, and Carol the open one alone: ${last}`);
  console.log(last);
}

/** Alice saves the time every 3 seconds until all of the above is in the backup, and 20 seconds more. */
async function saveOn() {
  const inside = (service, ...command) =>
    execFileSync('docker', ['exec', '--user', 'postgres', `onebrain-${service}-1`, ...command], { encoding: 'utf8' });
  const began = Date.now() / 1000;
  const arrived = () => {
    const sent = 'select coalesce(extract(epoch from last_archived_time), 0) from pg_stat_archiver';
    if (Number(inside('postgres', 'psql', '-XAtqd', 'onebrain', '-c', sent)) < began) return false;
    const [stanza] = JSON.parse(inside('backup', 'pgbackrest', '--stanza=onebrain', '--output=json', 'info'));
    return stanza?.backup?.length > 0;
  };
  const beat = async () => {
    await save(given.alice, { text: `Saved at ${Math.floor(Date.now() / 1000)}`, visibility: 'private' });
    await sleep(3000);
  };
  await until('a full copy, and the stream after it', async () => {
    await beat();
    return arrived();
  });
  for (const end = Date.now() + 20_000; Date.now() < end; ) await beat();
}

/** When the newest of those was saved that is still there. */
async function newest() {
  const { data } = (await must('GET', `${TEAM}/memories?limit=200`, { key: given.alice })).body;
  const newest = Math.max(0, ...data.map(({ text }) => Number(/^Saved at (\d+)$/.exec(text)?.[1] ?? 0)));
  if (newest === 0) throw new Error('none of them is there');
  console.log(newest);
}

await { join, answers, save: saveOn, newest }[process.argv[2]]();
END
}

if [[ $local ]]; then
  made+=("$name")
  step 'two empty machines are made' make_machines
  targets=("$name-1" "$name-2")
fi
if ((${#targets[@]} == 1)); then refuse "${targets[0]} is one target for both: $TWO"; fi
first=${targets[0]} second=${targets[1]} seen=''
# Every machine is looked at before any is touched.
for target in "${targets[@]}"; do must_be_empty "$target"; done

# One commit for the images and the command, also when another lands here during the run.
commit=$(git -C "$root" rev-parse --verify HEAD)
if [[ ! $server ]]; then
  server=$name-server:test postgres=$name-postgres:test
  made+=("$server" "$postgres")
  step 'the images are built from this commit' build
fi
step 'the command is packed' pack
here=$first
step 'an empty machine becomes a server' first_start
step '/healthz answers' healthy
if [[ ! $model ]]; then step 'the stand-in for the model runs' stand_in; fi
step 'Alice, Bob and Carol join, with one rule, one memory under it and one open' join_team
step 'Bob sees both memories, and Carol the open one alone' before
step 'the stream reaches the backup' stream
step 'the server is killed, and only its backups are copied off' burn_down
here=$second
step 'an empty machine becomes the same server' restore
step '/healthz answers' healthy
step 'the same questions get the same answers, for Bob and for Carol, with the keys they had' after
step 'what was saved last is there' lost
echo "All of it passed in $((SECONDS / 60)) min $((SECONDS % 60)) s."
if [[ $local ]]; then
  echo "The images it built stay in this Docker: ${made[*]}."
else
  echo "Both machines still hold a server: the killed one on $first, the restored one on $second."
  echo "Nothing was deleted there. They are yours to destroy."
fi
