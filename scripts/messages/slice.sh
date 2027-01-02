#!/usr/bin/env bash
# Agent messages end to end, with real Claude Code sessions: an idle session is asked by
# a headless run it is the orchestrator of, wakes, answers, and the run writes the answer down.
#
#   bash scripts/messages/slice.sh [--model haiku] [--runs 1] [--wait 0] [--crash]
#
# --runs: pairs side by side. --wait: seconds the orchestrator is idle before the question.
# Longer than about 8 hours needs CLAUDE_CODE_OAUTH_TOKEN, from claude setup-token: the sign-in the
# sessions get otherwise ends by then.
# --crash: nobody asks. The idle Claude Code is killed instead, and 2 seconds later nothing of it is
# left. It exits 1 when something is.
# It needs tmux, a signed-in claude, and a Postgres for tests (README, "Check it"). Everything it
# makes is in one throwaway folder, with a home and Claude settings of its own, and goes at the end.
set -euo pipefail
model=haiku runs=1 wait=0 crash=
while [ $# -gt 0 ]; do
  case "$1" in
    --crash) crash=yes && shift && continue ;;
    --model) model=${2:-} ;;
    --runs) runs=${2:-} ;;
    --wait) wait=${2:-} ;;
    *) break ;;
  esac
  shift 2 || break
done
[ $# -eq 0 ] || { echo "Usage: slice.sh [--model haiku] [--runs 1] [--wait 0] [--crash]" >&2; exit 2; }

setup="$(cd "$(dirname "$0")" && pwd)/slice-setup.ts"
folder="$(mktemp -d "${TMPDIR:-/tmp}/onebrain-slice.XXXXXX")"
tmux=(tmux -L "$(basename "$folder")")
mail="$folder/home/.config/onebrain/mail/claude-code"
pairs=()
clean() {
  [ ${#pairs[@]} -eq 0 ] || kill "${pairs[@]}" 2>/dev/null || true
  "${tmux[@]}" kill-server 2>/dev/null || true
  exec 9>&- # the stack stops when its stdin closes
  # Claude Code writes its last files while it goes.
  until_true 20 none_left || true
  rm -rf "$folder"
}
none_left() { ! pgrep -f "$folder" >/dev/null; }
trap clean EXIT

# Waits until a command succeeds, for at most $1 seconds.
until_true() {
  local end=$((SECONDS + $1))
  shift
  until "$@"; do
    [ $SECONDS -lt $end ] || return 1
    sleep 0.1
  done
}

mkfifo "$folder/open"
TMPDIR="$folder" node "$setup" stack "$folder" <"$folder/open" >"$folder/stack.log" 2>&1 &
exec 9>"$folder/open"
until_true 90 test -s "$folder/ready" || { cat "$folder/stack.log" >&2; exit 1; }
printf 'The shop\n\nIt sells tea.\n' >"$folder/work/notes.txt"

is_idle() { [ "$(cat "$mail/$1/state" 2>/dev/null)" = idle ]; }
address_of() { sed -n 's/.*"address":"\([^"]*\)".*/\1/p' "$mail/$1/card.json"; }
claude_of() { pgrep -f -- "^[^ ]*claude .*--session-id $1" | head -1; }
# What the shell that waits for an idle session costs: its own memory, and its share of the rest.
waiting_shell() {
  local claude pid
  claude=$(claude_of "$1") || return 0
  pid=$(pgrep -P "$claude" -f StopWake | head -1) || return 0
  [ ! -r "/proc/$pid/smaps_rollup" ] ||
    awk '/^Pss:/ { printf ", its waiting shell takes %d KB", $2 }' "/proc/$pid/smaps_rollup"
}

# The processes below another one, each as "<pid> <command>".
below() {
  local pid
  for pid in $(pgrep -P "$1"); do
    echo "$pid $(ps -o args= -p "$pid" | cut -c1-60 | head -1)"
    below "$pid"
  done
}
# Kills the idle Claude Code of a session and says what of it is still there 2 seconds later.
crash() {
  local claude all pid line left=
  claude=$(claude_of "$2")
  all=$(below "$claude")
  kill -KILL "$claude"
  sleep 2
  while read -r pid line; do
    ! kill -0 "$pid" 2>/dev/null || left+=" $pid ($line)"
  done <<<"$all"
  echo "$model $1: killed while idle for $wait s with $(grep -c . <<<"$all") processes below it, after 2 s there is${left:- nothing} left"
  [ -z "$left" ]
}

pair() {
  local n=$1 id address memory from ended port answer
  id=$(cat /proc/sys/kernel/random/uuid 2>/dev/null || uuidgen | tr '[:upper:]' '[:lower:]')
  "${tmux[@]}" new-session -d -s "pair-$n" -x 160 -y 50 \
    node "$setup" claude "$folder" --session-id "$id" --model "$model" \
    --allowedTools 'Read,mcp__onebrain__message' -- \
    'You coordinate the work on a small shop. An agent that works for you may ask you something later. What you know: the port is 9090. Now read notes.txt with the Read tool and tell me its title in one line, nothing else.'
  until_true 90 is_idle "$id" || { echo "$model $n: the orchestrator never got idle"; "${tmux[@]}" capture-pane -p -t "pair-$n"; return; }
  address=$(address_of "$id")
  sleep "$wait"
  memory=$(waiting_shell "$id")
  [ -z "$crash" ] || { crash "$n" "$id"; return; }
  from=$SECONDS
  mkdir -p "$folder/work/$n"
  ONEBRAIN_PARENT="$address" timeout 700 node "$setup" claude "$folder" -p --model "$model" \
    --allowedTools "Write,mcp__onebrain__message" -- \
    "Ask your orchestrator with the One Brain tool message, with needs_reply: \"Port 8080 or 9090?\" When you have the answer, write the port and nothing else to $n/port.txt with the Write tool. Do not guess." \
    <"/dev/null" >"$folder/$n.log" 2>&1 || true
  ended=$SECONDS
  port=$(tr -d '[:space:]' <"$folder/work/$n/port.txt" 2>/dev/null || echo nothing)
  echo "$address" >"$folder/open"
  until_true 20 test -s "$folder/$address" || true
  answer=$(cat "$folder/$address" 2>/dev/null || echo "no answer")
  echo "$model $n: $answer, port.txt says $port, the run took $((ended - from)) s, idle for $wait s before$memory"
  [ "$port" = 9090 ] || { cat "$folder/$n.log"; "${tmux[@]}" capture-pane -p -t "pair-$n"; }
}

for n in $(seq "$runs"); do pair "$n" 9>&- & pairs+=($!); done
failed=0
for one in "${pairs[@]}"; do wait "$one" || failed=1; done
exit $failed
