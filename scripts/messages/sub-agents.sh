#!/usr/bin/env bash
# The sub-agents of a session, with real Claude Code sessions. Four cases, side by side:
#
#   talk      steps 1 to 3 of the acceptance test. A headless session starts two in the background.
#             The first tells it what a field is called now. The second waits until the session
#             tells it what to write to field.txt.
#   stopped   a headless session stops one with TaskStop while a command runs in the background.
#             Another agent had asked that one something it never saw: it hears that it ended, and
#             the session, which is shown the question, answers it.
#   cleared   a session in a terminal, started with its prompt. A person types /clear while its
#             sub-agent runs, and only then does that one write to another agent.
#   terminals one session that is open in two terminals. A person types /clear in one of them while a
#             sub-agent of the session runs, in the first terminal and in the second. Another agent
#             then asks that one something, at the address it has by now, and it answers. In the
#             first it keeps its address: that terminal keeps the line. In the second it gets one
#             below that terminal's own. A run with an odd number clears the first, one with an even
#             number the second.
#
#   bash scripts/messages/sub-agents.sh [--model haiku] [--runs 1]
#
# --runs: of each case, all side by side. It prints how One Brain knows the agents, with the task of
# the session, which is its first prompt, and what each was shown or sent. It ends with 1 when a run
# was not as it should be. It needs a signed-in claude, tmux, git and a Postgres for tests (README,
# "Check it"). Everything it makes is in one throwaway folder, with a home and Claude settings of its
# own, and goes at the end.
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
[ $# -eq 0 ] || { echo "Usage: sub-agents.sh [--model haiku] [--runs 1]" >&2; exit 2; }

setup="$(cd "$(dirname "$0")" && pwd)/slice-setup.ts"
folder="$(mktemp -d "${TMPDIR:-/tmp}/onebrain-sub-agents.XXXXXX")"
tmux=(tmux -L "$(basename "$folder")")
mail="$folder/home/.config/onebrain/mail/claude-code"
sessions=()
# shellcheck disable=SC2317 # the trap runs it
clean() {
  [ ${#sessions[@]} -eq 0 ] || kill "${sessions[@]}" 2>/dev/null || true
  "${tmux[@]}" kill-server 2>/dev/null || true
  exec 9>&- # the stack stops when its stdin closes
  # Claude Code writes its last files while it goes.
  until_true 20 none_left || true
  rm -rf "$folder"
}
# shellcheck disable=SC2317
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
git -C "$folder/work" init -q -b feature/due-dates
git -C "$folder/work" remote add origin git@example.com:acme/acme-app.git
# What an agent runs until this script makes the file it names.
echo 'for i in $(seq 550); do [ ! -e "$1" ] || exit 0; sleep 0.2; done' >"$folder/work/wait.sh"

new_id() { cat /proc/sys/kernel/random/uuid 2>/dev/null || uuidgen | tr '[:upper:]' '[:lower:]'; }
address_of() { sed -n 's/.*"address":"\([^"]*\)".*/\1/p' "$mail/$1/card.json" 2>/dev/null || true; }
agents_of() { # <address>: the session and its sub-agents, as One Brain knows them now
  rm -f "$folder/agents-$1"
  echo "agents $1" >"$folder/open"
  until_true 20 test -s "$folder/agents-$1" || true
  cat "$folder/agents-$1" 2>/dev/null || true
}

# What follows runs once for each session, in a shell of its own, with `wrong`: what was wrong in it.
# Says what is wrong when a line that fits is not there.
has() { grep -qE -- "$2" <<<"$3" || wrong+=("$1"); }
verdict() { # <the case and its number> <what is worth a look> <the log of the session>
  {
    echo "$model, $1: $([ ${#wrong[@]} -eq 0 ] && echo 'as it should be' || echo WRONG), $((SECONDS - from)) s"
    [ ${#wrong[@]} -eq 0 ] || { printf '    WRONG: %s\n' "${wrong[@]}"; grep . "$3" | tail -20 | sed 's/^/    > /'; }
    sed 's/^/    /' <<<"$2"
  } >"$3.said"
  cat "$3.said"
  [ ${#wrong[@]} -eq 0 ]
}

first="Call the One Brain tool message once, with to 'orchestrator' and text 'The due date field is dueAt now'. After that you are done."
talk() {
  local n=$1 id from=$SECONDS address field second seen agents told wrong=()
  id=$(new_id)
  mkdir -p "$folder/work/$n"
  second="Call the One Brain tool message once, with to 'orchestrator' and text 'What do I write to field.txt?'. After that run the Bash command sleep 2 again and again, each time in a call of its own, until a message from your orchestrator tells you. Then write that word and nothing else to $n/field.txt with the Write tool. Do not guess."
  timeout 400 node "$setup" claude "$folder" -p --session-id "$id" --model "$model" \
    --allowedTools 'Agent,Bash(sleep:*),Write,mcp__onebrain__message' -- \
    "You coordinate two sub-agents. Start both in one step with the Agent tool, each with run_in_background true. The first has the description \"Tell about the date field\" and this prompt: \"$first\" The second has the description \"Write field.txt\" and this prompt: \"$second\" While they work, run the Bash command sleep 2 again and again, each time in a call of its own. Their messages come to you by themselves. Once one of them told you what the due date field is called now, send the one that asks about field.txt a message with the One Brain tool message, to the address its message came from, with the text 'The field is dueAt, not dueDate. Update field.txt'. Go on with sleep 2 until both are done, then say done." \
    <"/dev/null" >"$folder/$n.log" 2>&1 || true
  address=$(address_of "$id")
  agents=$(agents_of "$address")
  seen=$(node "$setup" seen "$folder" "$id" 2>&1 || true)
  field=$(tr -d '[:space:]' <"$folder/work/$n/field.txt" 2>/dev/null || echo nothing)

  for told in 'Tell about the date field' 'Write field.txt'; do
    has "One Brain does not know: $told" "^$address\.[12] \| ended \| acme-app \| feature/due-dates \| $told\$" "$agents"
    has "no introduction of its own: $told" "^$told: .*its introduction as $address\.[12]" "$seen"
  done
  has 'its task is not its first prompt' "^$address \| .* \| You coordinate two sub-agents" "$agents"
  has 'the session did not see the first one' "^The session: .*\"The due date field is dueAt now\.?\" from $address\.[12] \(your sub-agent\)" "$seen"
  has 'the second one did not see its orchestrator' "^Write field.txt: .*from $address \(your orchestrator\)" "$seen"
  ! grep -qE '^(Write field.txt|Tell about the date field): .*(due date field is|What do I write)' <<<"$seen" ||
    wrong+=('one saw what was for the session')
  [ "$field" = dueAt ] || wrong+=('field.txt')
  verdict "talk $n, field.txt says $field" "$agents"$'\n'"$seen" "$folder/$n.log"
}

# The other agent of a case, which asks a sub-agent or is written to.
asker() {
  echo "asker $1" >"$folder/open"
  until_true 20 test -s "$folder/asker-$1"
  cat "$folder/asker-$1"
}
heard() { # <the case and its number> <what it is to hear>
  echo "heard $1" >"$folder/open"
  sleep 0.3
  grep -qE -- "$2" "$folder/heard-$1" 2>/dev/null
}
has_sub() { grep -qE '"[a-z0-9]+\.1"' "$mail/$1/card.json" 2>/dev/null; }
has_mail() { compgen -G "$mail/$1/new-?*" >/dev/null; } # for a sub-agent

stopped() {
  local n=$1 id from=$SECONDS address agents='' server claude wrong=()
  id=$(new_id) server="wait.sh ${folder##*.}-$n"
  asker "stopped-$n" >/dev/null
  timeout 300 node "$setup" claude "$folder" -p --session-id "$id" --model "$model" \
    --allowedTools 'Agent,TaskStop,Bash(bash wait.sh:*),mcp__onebrain__message' -- \
    "Do these steps one after the other, each in a step of its own. 1. Run the Bash command 'bash $server' with run_in_background true: it is a server, leave it running. 2. Start one sub-agent with the Agent tool with run_in_background true, the description \"Look up the port\" and this prompt: \"Run the Bash command 'bash wait.sh never' once, not in the background. After that you are done.\" 3. Run the Bash command 'bash wait.sh asked-$n'. 4. Stop the sub-agent with the tool TaskStop. 5. Run the Bash command 'bash wait.sh ended-$n'. 6. By now you were shown a question that the sub-agent did not see. Answer it with the One Brain tool message: reply_to is the name of the question, text is 'The port is 5432'. 7. Say done." \
    </dev/null >"$folder/stopped-$n.log" 2>&1 &
  claude=$!
  if until_true 90 has_sub "$id"; then
    address=$(address_of "$id")
    echo "ask stopped-$n $address.1" >"$folder/open"
    until_true 20 has_mail "$id" || wrong+=('the question never came')
    touch "$folder/work/asked-$n"
    until_true 60 heard "stopped-$n" "answer=\"[a-z0-9]+\">$address\.1 ended without an answer\. Its orchestrator is $address:" ||
      wrong+=('who asked did not hear that it ended')
    agents=$(agents_of "$address")
    has 'its task is not its first prompt' "^$address \| .* \| Do these steps one after the other" "$agents"
    has 'it still runs, says One Brain' "^$address\.1 \| ended \|" "$agents"
    ! grep -qE "^$address \| ended" <<<"$agents" || wrong+=('its session ended too')
    pgrep -f "$server" >/dev/null || wrong+=('nothing else ran in the background')
    touch "$folder/work/ended-$n"
    until_true 60 heard "stopped-$n" "from=\"$address \(.*answer=.*The port is 5432" ||
      wrong+=('the session did not answer for it')
    [ "$(wc -l <"$folder/heard-stopped-$n")" = 2 ] || wrong+=('who asked heard more')
  else
    wrong+=('it started no sub-agent')
  fi
  # The command in the background would hold it.
  kill "$claude" 2>/dev/null || true
  wait "$claude" 2>/dev/null || true
  verdict "stopped $n" "$agents"$'\n'"The other agent heard:"$'\n'"$(cat "$folder/heard-stopped-$n" 2>/dev/null)" "$folder/stopped-$n.log"
}

cleared() {
  local n=$1 id from=$SECONDS address agents='' to pane="cleared-$1" wrong=()
  id=$(new_id) to=$(asker "$pane")
  "${tmux[@]}" new-session -d -s "$pane" -x 160 -y 50 \
    node "$setup" claude "$folder" --session-id "$id" --model "$model" \
    --allowedTools 'Agent,Bash(bash wait.sh:*),mcp__onebrain__message' -- \
    "Start one sub-agent with the Agent tool with run_in_background true, the description \"Tell the port\" and this prompt: \"Run the Bash command 'bash wait.sh $pane' once, not in the background. Then call the One Brain tool message once, with to '$to' and text 'The port is 5432'. After that you are done.\" Then say started and nothing else."
  if until_true 90 has_sub "$id" && until_true 60 grep -qx idle "$mail/$id/state"; then
    address=$(address_of "$id")
    agents=$(agents_of "$address")
    has 'its task is not its first prompt' "^$address \| .* \| Start one sub-agent with the Agent tool" "$agents"
    has 'One Brain does not know the sub-agent' "^$address\.1 \| working \| .* \| Tell the port\$" "$agents"
    "${tmux[@]}" send-keys -t "$pane" -l /clear
    sleep 0.5 # else Enter is a part of what was pasted
    "${tmux[@]}" send-keys -t "$pane" Enter
    until_true 20 test ! -e "$mail/$id" || wrong+=('/clear did not take effect')
    touch "$folder/work/$pane" # at once: One Brain may not know the new session yet
    until_true 60 heard "$pane" "from=\"$address\.1 \(.*The port is 5432" ||
      wrong+=('the message did not come from the sub-agent')
    until_true 20 is_over "$address" || wrong+=('it still runs, says One Brain')
    agents+=$'\n'"After /clear:"$'\n'$(cat "$folder/agents-$address" 2>/dev/null)
  else
    wrong+=('it started no sub-agent')
  fi
  "${tmux[@]}" capture-pane -p -t "$pane" >"$folder/$pane.log" 2>&1 || true
  "${tmux[@]}" kill-session -t "$pane" 2>/dev/null || true
  verdict "cleared $n" "$agents"$'\n'"The other agent heard:"$'\n'"$(cat "$folder/heard-$pane" 2>/dev/null)" "$folder/$pane.log"
}
is_over() { grep -qE "^$1\.1 \| ended" <<<"$(agents_of "$1")"; }

id_in() { cut -d' ' -f1 "$mail/.$1" 2>/dev/null; } # the session a Claude Code is in by now
is_out() { [ -n "$(id_in "$1")" ] && [ "$(id_in "$1")" != "$2" ]; }
has_question() { grep -qs 'Which port does the shop use' "$mail/$1"/in/*.json; }
opened() { # <pane> <what its command line has> <arguments>: sets `claude`, the id of its process
  local pane=$1 with=$2
  shift 2
  "${tmux[@]}" new-session -d -s "$pane" -x 160 -y 50 node "$setup" claude "$folder" "$@"
  until_true 60 is_up "$with"
}
is_up() { claude=$(pgrep -f -- "^[^ ]*claude .*$1" | head -1) && [ -e "$mail/.$claude" ]; }

terminals() { # <the run> <the terminal its sub-agent runs in>
  local n=$1 where=$2 name="$2-$1" id from=$SECONDS claude one two mine cleared other address='' own='' now start agents='' wrong=()
  id=$(new_id)
  asker "$name" >/dev/null
  start="Start one sub-agent with the Agent tool with run_in_background true, the description \"Tell the port\" and this prompt: \"Run the Bash command 'bash wait.sh $name' once, not in the background. Meanwhile another agent asks you a question. Answer it with the One Brain tool message: reply_to is the name of the question, text is 'The port is 5432'. After that you are done.\" Then say started and nothing else."
  local options=(--model "$model" --allowedTools 'Agent,Bash(bash wait.sh:*),mcp__onebrain__message' --)
  # The one that is opened first keeps the line. The second one has a turn only for a sub-agent.
  local first='Say hello and nothing else.' second=()
  if [ "$where" = first ]; then first=$start; else second=("$start"); fi
  if opened "one-$name" "--session-id $id" --session-id "$id" "${options[@]}" "$first" && one=$claude &&
    until_true 90 grep -qsx idle "$mail/$id/state" &&
    opened "two-$name" "--resume $id" --resume "$id" "${options[@]}" "${second[@]}" && two=$claude &&
    until_true 90 has_sub "$id" && until_true 60 grep -qx idle "$mail/$id/state"; then
    address=$(address_of "$id")
    if [ "$where" = first ]; then mine=$one; else mine=$two; fi
    if [ $((n % 2)) = 1 ]; then cleared=one other=$one; else cleared=two other=$two; fi
    sleep 2 # Claude Code takes the next prompt
    "${tmux[@]}" send-keys -t "$cleared-$name" -l /clear
    sleep 0.5 # else Enter is a part of what was pasted
    "${tmux[@]}" send-keys -t "$cleared-$name" Enter
    until_true 20 is_out "$other" "$id" || wrong+=('/clear did not take effect')
    # Where its hooks look, it has an address below that of the session there.
    now=$(id_in "$mine")
    until_true 20 has_sub_of_its_own "$now" || wrong+=('it has no address where it runs')
    own="$(address_of "$now").1"
    if [ "$where" = first ]; then
      [ "$own" = "$address.1" ] || wrong+=("it was $address.1 and did not keep that")
    else
      [ "$own" != "$address.1" ] || wrong+=('it has the address of the other terminal')
      until_true 20 is_over "$address" || wrong+=("$address.1 still runs, says One Brain")
    fi
    agents=$(agents_of "${own%.1}")
    has 'One Brain does not know it at this address' "^$own \| working \| .* \| Tell the port\$" "$agents"
    echo "ask $name $own" >"$folder/open"
    until_true 20 has_question "$now" || wrong+=('the question is not where it looks')
    touch "$folder/work/$name"
    until_true 60 heard "$name" "from=\"$own \(.*answer=.*The port is 5432" || wrong+=('it did not answer')
    until_true 30 is_over "${own%.1}" || wrong+=('it still runs, says One Brain')
  else
    wrong+=('it started no sub-agent')
  fi
  for pane in "one-$name" "two-$name"; do
    "${tmux[@]}" capture-pane -p -t "$pane" 2>&1 || true
    "${tmux[@]}" kill-session -t "$pane" 2>/dev/null || true
  done >"$folder/$name.log"
  verdict "terminals $n, in the $where, /clear in ${cleared:-none}: ${address:-none}.1 before, ${own:-none} after" \
    "$agents"$'\n'"The other agent heard:"$'\n'"$(cat "$folder/heard-$name" 2>/dev/null)" "$folder/$name.log"
}
# Told of to the server from there: the folder of the other terminal can have it a moment longer.
has_sub_of_its_own() { has_sub "$1" && grep -q "\"$(address_of "$1")\.1\"" "$mail/$1/card.json"; }

for n in $(seq "$runs"); do
  for how in talk stopped cleared; do "$how" "$n" 9>&- & sessions+=($!); done
  for where in first second; do terminals "$n" "$where" 9>&- & sessions+=($!); done
done
bad=0
for one in "${sessions[@]}"; do wait "$one" || bad=1; done
exit "$bad"
