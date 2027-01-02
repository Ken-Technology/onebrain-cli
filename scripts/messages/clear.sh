#!/usr/bin/env bash
# Whether an agent keeps its address and its messages when a person types /clear, /resume, /branch
# or /compact, with real Claude Code sessions. After each one it calls a tool, and then
# another agent asks it for a number that only its last prompt had. And whether one session that is
# open in two terminals is two agents, each with an address of its own, once one of them is cleared.
#
#   bash scripts/messages/clear.sh [--model haiku] [--runs 1]
#
# --runs: four sessions each, all side by side. For each action it prints the address before and
# after, whether the answer came, and how often the introduction stands in the transcript since. Of
# the two terminals, a run with an odd number clears the first, one with an even number the second.
# What it needs and what it leaves behind: slice.sh.
set -euo pipefail
model=haiku runs=1
while [ $# -gt 1 ]; do
  case "$1" in
    --model) model=$2 ;;
    --runs) runs=$2 ;;
    *) break ;;
  esac
  shift 2
done
[ $# -eq 0 ] || { echo "Usage: clear.sh [--model haiku] [--runs 1]" >&2; exit 2; }

setup="$(cd "$(dirname "$0")" && pwd)/slice-setup.ts"
folder="$(mktemp -d "${TMPDIR:-/tmp}/onebrain-clear.XXXXXX")"
tmux=(tmux -L "$(basename "$folder")")
mail="$folder/home/.config/onebrain/mail/claude-code"
sessions=()
clean() {
  [ ${#sessions[@]} -eq 0 ] || kill "${sessions[@]}" 2>/dev/null || true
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

# What follows runs once for each session, whose own variables it uses: `pane` in tmux, `claude`,
# the process id of its Claude Code, and `number`, which its last prompt told it.
id_now() { cut -d' ' -f1 "$mail/.$claude" 2>/dev/null; }
is_in() { [ "$(cat "$mail/$(id_now)/state" 2>/dev/null)" = "$1" ]; }
address() { sed -n 's/.*"address":"\([^"]*\)".*/\1/p' "$mail/$(id_now)/card.json" 2>/dev/null; }
transcript() { ls "$folder"/claude/projects/*/"$(id_now)".jsonl 2>/dev/null; }
lines() { wc -l <"$(transcript)" 2>/dev/null || echo 0; }
since() { tail -n "+$(($1 + 1))" "$(transcript)"; } # what is in the transcript after that many lines
introductions() {
  since "$1" | grep '"type":"hook_additional_context"' |
    grep -c 'One Brain: you are ' || true
}
type_in() {
  "${tmux[@]}" send-keys -t "$pane" -l "$1"
  sleep 0.5 # else Enter is a part of what was pasted
  "${tmux[@]}" send-keys -t "$pane" Enter
}
prompt() {
  number=$((RANDOM % 9000 + 1000))
  echo "Another agent may ask you something later: answer it with the One Brain tool message. What you know: the port is $number. Now read notes.txt with the Read tool and tell me its title in one line, nothing else."
}
started() { claude=$(pgrep -f -- "^[^ ]*claude .*$1" | head -1) && [ -n "$(address)" ]; }
open_claude() { # <pane> <what its command line has> <arguments>
  pane=$1
  local with=$2
  shift 2
  "${tmux[@]}" new-session -d -s "$pane" -x 160 -y 50 \
    node "$setup" claude "$folder" "$@" --model "$model" --allowedTools 'Read,mcp__onebrain__message'
  until_true 60 started "$with"
}
turn() {
  prompt >"$folder/$pane.prompt" # not in a subshell: it sets the number
  type_in "$(cat "$folder/$pane.prompt")"
  until_true 60 is_in working && until_true 90 is_in idle
}
# Another agent asks it for the number. Prints what it wrote down.
ask() {
  local file="$pane-$number.txt"
  timeout 60 node "$setup" claude "$folder" -p --model "$model" \
    --allowedTools 'Write,mcp__onebrain__message' -- \
    "Ask the agent $1 with the One Brain tool message, with needs_reply: \"Which port?\" When you have the answer, write the port and nothing else to $file with the Write tool. Do not guess." \
    </dev/null >"$folder/$pane.log" 2>&1 || true
  tr -d '[:space:]' 2>/dev/null <"$folder/work/$file" || echo nothing
}
is_other() { [ "$(id_now)" != "$1" ]; }
# How many lines after that have this. Not `grep -q`: it ends first, and with pipefail that is a no.
has() { [ "$(since "$1" | grep -c "$2")" != 0 ]; }
has_compacted() { has "$1" '"subtype":"compact_boundary"'; }

# Types one action, works and is asked: one line on how it went.
check() { # <what is typed> <the id it goes on with, when that is known>
  local typed=$1 back=${2:-} id before from=0 copied=0 after answer count verdict=ok
  id=$(id_now) before=$(address)
  if [ "$typed" = /compact ]; then
    from=$(lines)
  elif [ "$typed" = /branch ]; then
    copied=$(introductions 0) # the new transcript starts as a copy of this one
  elif [ -n "$back" ]; then
    from=$(wc -l <"$(ls "$folder"/claude/projects/*/"$back".jsonl)")
  fi
  type_in "$typed${back:+ $back}"
  if [ "$typed" = /compact ]; then until_true 60 has_compacted "$from"; else until_true 20 is_other "$id"; fi ||
    verdict='FAILED, it did not take effect'
  sleep 1 # Claude Code takes the next prompt
  turn || verdict='FAILED, no turn'
  after=$(address)
  answer=$(ask "$before")
  count=$(($(introductions "$from") - copied))
  if [ "$after" != "$before" ] || [ "$count" != 1 ]; then
    verdict=FAILED
  elif [ "$answer" != "$number" ]; then
    verdict='FAILED, it never saw the question'
    ! has "$from" 'question=.*Which port?' || verdict='FAILED, it saw the question and sent no answer'
  fi
  echo "$model $pane, $typed: $before before, ${after:-none} after, the answer $answer for $number, introduced $count time(s) since: $verdict"
  [ "$verdict" = ok ] || {
    echo "$pane" >>"$folder/failed"
    "${tmux[@]}" capture-pane -p -t "$pane"
    cat "$folder/$pane.log"
  }
}

new_id() { cat /proc/sys/kernel/random/uuid 2>/dev/null || uuidgen | tr '[:upper:]' '[:lower:]'; }
begin() {
  first=$(new_id)
  if open_claude "$1" "--session-id $first" --session-id "$first" && turn; then return; fi
  echo "$model $1: it never worked"
  echo "$1" >>"$folder/failed"
  "${tmux[@]}" capture-pane -p -t "$1"
  return 1
}
cleared() { begin "clear-$1" && check /clear && check /resume "$first"; }
compacted() { begin "compact-$1" && check /compact; }
branched() {
  begin "branch-$1" && check /branch
  # And in a new process: the id is not the one the address was given to.
  local id before
  id=$(id_now) before=$(address)
  type_in /exit
  until_true 20 test ! -e "$mail/.$claude" || true
  open_claude "again-$1" "--resume $id" --resume "$id" || true
  [ "$(address)" = "$before" ] || echo "$1" >>"$folder/failed"
  echo "$model again-$1, claude --resume <the new id>: $before before, $(address) after"
}

# One session in two terminals, and /clear in one of them.
terminals() {
  local shared id at one two after_one
  begin "first-$1" || return
  one=$claude shared=$(address) id=$first
  if ! open_claude "second-$1" "--resume $id" --resume "$id" || ! turn; then
    echo "$model second-$1: it never worked"
    echo "$1" >>"$folder/failed"
    "${tmux[@]}" capture-pane -p -t "second-$1"
    return
  fi
  two=$claude at=$(lines)
  [ $(($1 % 2)) = 0 ] || { pane="first-$1" claude=$one; }
  type_in /clear
  until_true 20 is_other "$id" || echo "$1" >>"$folder/failed"
  sleep 1 # Claude Code takes the next prompt
  one_of_two "first-$1" "$one" "$at"
  after_one=$after
  one_of_two "second-$1" "$two" "$at"
  [ "$after" != "$after_one" ] || {
    echo "$model first-$1 and second-$1: FAILED, both are $after"
    echo "$1" >>"$folder/failed"
  }
}
# One of the two, after the /clear: it works, and is asked at the address it has now. It was told
# that address once since, unless it is the one it had all along and nothing was cleared.
one_of_two() { # <pane> <its Claude Code> <the lines of the shared transcript at the /clear>
  local from=0 answer count wanted=1 verdict=ok how=cleared
  pane=$1 claude=$2
  [ "$(id_now)" != "$id" ] || { from=$3 how='not cleared'; }
  turn || verdict='FAILED, no turn'
  after=$(address)
  answer=$(ask "$after")
  count=$(since "$from" | grep '"type":"hook_additional_context"' | grep -c "One Brain: you are $after\\.") || true
  [ "$how" = cleared ] || [ "$after" != "$shared" ] || wanted=0
  [ "$count" = "$wanted" ] && [ "$answer" = "$number" ] || verdict="FAILED, wanted $wanted introduction(s) and $number"
  echo "$model $pane, one session in two terminals, $how: $shared before, ${after:-none} after, the answer $answer for $number, introduced $count time(s) since: $verdict"
  [ "$verdict" = ok ] || {
    echo "$pane" >>"$folder/failed"
    "${tmux[@]}" capture-pane -p -t "$pane"
    cat "$folder/$pane.log"
  }
}

for n in $(seq "$runs"); do
  for how in cleared compacted branched terminals; do "$how" "$n" 9>&- & sessions+=($!); done
done
wait "${sessions[@]}"
[ ! -e "$folder/failed" ]
